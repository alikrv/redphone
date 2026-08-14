// static/app.js

(() => {
	// Build the ws URL relative to wherever this page is actually served from
	// (e.g. "/" at the domain root, or "/chat/" behind a reverse-proxy prefix),
	// so it keeps working whether redphone is mounted at root or under a subpath.
	const basePath = location.pathname.replace(/\/?$/, '/'); // ensure trailing slash
	const WS_URL = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${basePath}ws`;
	document.getElementById('serverEndpoint').textContent = WS_URL;

	const MAX_FILE_BYTES = 1024 * 1024 * 1024;

	// ---- state ----
	let ws = null;
	let connected = false;
	let loggedInUser = null;
	let loggedInDisplayName = null;
	let loggedInAdmin = false;
	let activeChannel = null;
	/** Channel display order as sent by the server (config.toml's `spot`). */
	let channelOrder = [];
	/** Channels the user has actually clicked into this session — a "joined"
	 *  announcement is only sent (and only sent once) for these, not for the
	 *  channels we're silently subscribed to at login. */
	let enteredChannels = new Set();
	/** channelName -> { messages: [], users: Set, unread: number } */
	const channels = new Map();

	// ---- DM state ----
	/** 'channels' | 'dms' — which sidebar tab (and therefore which kind of
	 *  conversation) is currently on screen. Channels and DMs each keep
	 *  their own "currently open" pointer below so switching tabs doesn't
	 *  lose your place in either. */
	let activeTab = 'channels';
	let activeDmUser = null;
	/** username -> { displayName, online } — every other registered user,
	 *  from user_list at login, kept current by presence events. */
	const dmUsers = new Map();
	/** username -> { messages: [], unread: number } — one entry per DM
	 *  conversation, keyed by the *other* person's username. */
	const dms = new Map();
	/** Users we've already requested history for this session (open_dm) —
	 *  requested once, like enteredChannels for "joined". Re-requesting on
	 *  every tab switch would re-prepend the same history on top of itself. */
	const requestedDms = new Set();

	// Desktop notifications are opt-in and persisted locally so the choice
	// survives a reload. Off by default.
	let notificationsEnabled =
		localStorage.getItem('redphone:notifications') === '1';

	// ---- elements ----
	const el = {
		loginOverlay: document.getElementById('loginOverlay'),
		username: document.getElementById('username'),
		password: document.getElementById('password'),
		connectBtn: document.getElementById('connectBtn'),
		loginError: document.getElementById('loginError'),
		lampDot: document.getElementById('lampDot'),
		statusText: document.getElementById('statusText'),
		whoText: document.getElementById('whoText'),
		logoutBtn: document.getElementById('logoutBtn'),
		sidebarTabs: document.getElementById('sidebarTabs'),
		dmTabBadge: document.getElementById('dmTabBadge'),
		channelList: document.getElementById('channelList'),
		dmList: document.getElementById('dmList'),
		myAvatar: document.getElementById('myAvatar'),
		myName: document.getElementById('myName'),
		chChannelName: document.getElementById('chChannelName'),
		chMeta: document.getElementById('chMeta'),
		messages: document.getElementById('messages'),
		emptyState: document.getElementById('emptyState'),
		composerForm: document.getElementById('composerForm'),
		messageInput: document.getElementById('messageInput'),
		sendBtn: document.getElementById('sendBtn'),
		uploadBtn: document.getElementById('uploadBtn'),
		imageInput: document.getElementById('imageInput'),
		uploadProgress: document.getElementById('uploadProgress'),
		uploadProgressLabel: document.getElementById('uploadProgressLabel'),
		uploadProgressFill: document.getElementById('uploadProgressFill'),
		uploadProgressCancel: document.getElementById('uploadProgressCancel'),
		notifToggle: document.getElementById('notifToggle'),
		notifToggleRow: document.getElementById('notifToggleRow'),
		typingIndicator: document.getElementById('typingIndicator'),
		replyPreview: document.getElementById('replyPreview'),
		replyPreviewAuthor: document.getElementById('replyPreviewAuthor'),
		replyPreviewText: document.getElementById('replyPreviewText'),
		replyPreviewCancel: document.getElementById('replyPreviewCancel'),
	};

	// A small set of quick-access emoji shown directly in the hover menu,
	// for the common case of one-tap reacting. Rendered by the OS/browser
	// emoji font, not custom images.
	const EMOJI_CHOICES = ['👍', '❤️', '😂', '😮', '😢', '🙏', '🎉', '👀'];

	// Full emoji set for the "more" picker, grouped by category with a few
	// search keywords per emoji. Not exhaustive, but covers the common
	// ranges so people aren't limited to the eight quick-pick emoji above.
	const EMOJI_CATEGORIES = [
		{
			name: 'Smileys',
			emojis: [
				['😀', 'grinning happy'],
				['😃', 'grinning happy'],
				['😄', 'happy laugh'],
				['😁', 'grin'],
				['😆', 'laugh xd'],
				['😅', 'sweat laugh'],
				['🤣', 'rofl laugh floor'],
				['😂', 'joy laugh cry'],
				['🙂', 'slight smile'],
				['🙃', 'upside down'],
				['😉', 'wink'],
				['😊', 'blush smile'],
				['😇', 'angel halo innocent'],
				['🥰', 'love hearts'],
				['😍', 'heart eyes love'],
				['🤩', 'star eyes starstruck'],
				['😘', 'kiss'],
				['😗', 'kiss'],
				['😚', 'kiss closed eyes'],
				['😙', 'kiss smile'],
				['😋', 'yum tongue tasty'],
				['😛', 'tongue'],
				['😜', 'wink tongue'],
				['🤪', 'zany crazy'],
				['😝', 'tongue closed eyes'],
				['🤑', 'money mouth rich'],
				['🤗', 'hug'],
				['🤭', 'giggle oops'],
				['🤫', 'shh quiet secret'],
				['🤔', 'think hmm'],
				['🤐', 'zip mouth silent'],
				['🤨', 'eyebrow suspicious'],
				['😐', 'neutral meh'],
				['😑', 'expressionless blank'],
				['😶', 'no mouth silent'],
				['😏', 'smirk'],
				['😒', 'unamused'],
				['🙄', 'eye roll'],
				['😬', 'grimace awkward'],
				['🤥', 'lying pinocchio'],
				['😌', 'relieved'],
				['😔', 'pensive sad'],
				['😪', 'sleepy'],
				['🤤', 'drool'],
				['😴', 'sleep zzz'],
				['😷', 'mask sick'],
				['🤒', 'thermometer sick'],
				['🤕', 'hurt bandage'],
				['🤢', 'nauseous sick'],
				['🤮', 'vomit sick'],
				['🥵', 'hot sweat'],
				['🥶', 'cold freezing'],
				['🥴', 'woozy drunk'],
				['😵', 'dizzy'],
				['🤯', 'mind blown'],
				['🤠', 'cowboy'],
				['🥳', 'party celebrate'],
				['🥸', 'disguise'],
				['😎', 'cool sunglasses'],
				['🤓', 'nerd geek'],
				['🧐', 'monocle'],
				['😕', 'confused'],
				['😟', 'worried'],
				['🙁', 'frown'],
				['☹️', 'frown sad'],
				['😮', 'wow surprised'],
				['😯', 'stunned'],
				['😲', 'astonished shock'],
				['😳', 'flushed embarrassed'],
				['🥺', 'pleading please puppy'],
				['😦', 'frown open mouth'],
				['😧', 'anguished'],
				['😨', 'fearful scared'],
				['😰', 'anxious sweat'],
				['😥', 'sad relieved'],
				['😢', 'cry sad'],
				['😭', 'sob cry'],
				['😱', 'scream shock'],
				['😖', 'confounded'],
				['😣', 'persevere'],
				['😞', 'disappointed'],
				['😓', 'sweat sad'],
				['😩', 'weary tired'],
				['😫', 'tired exhausted'],
				['🥱', 'yawn tired bored'],
				['😤', 'triumph mad'],
				['😡', 'angry mad rage'],
				['😠', 'angry mad'],
				['🤬', 'cursing angry swearing'],
				['😈', 'devil evil smile'],
				['👿', 'devil angry'],
				['💀', 'skull dead'],
				['☠️', 'skull crossbones dead'],
				['💩', 'poop'],
				['🤡', 'clown'],
				['👻', 'ghost'],
				['👽', 'alien'],
				['🤖', 'robot'],
			],
		},
		{
			name: 'Gestures & People',
			emojis: [
				['👍', 'thumbs up good yes'],
				['👎', 'thumbs down bad no'],
				['👌', 'ok'],
				['🤌', 'pinch fingers italian'],
				['✌️', 'peace victory'],
				['🤞', 'fingers crossed hope'],
				['🤟', 'love you gesture'],
				['🤘', 'rock on'],
				['🤙', 'call me shaka'],
				['👈', 'point left'],
				['👉', 'point right'],
				['👆', 'point up'],
				['👇', 'point down'],
				['☝️', 'point up one'],
				['✋', 'hand stop high five'],
				['🤚', 'raised back hand'],
				['🖐️', 'hand fingers splayed'],
				['🖖', 'vulcan salute spock'],
				['👋', 'wave hello bye'],
				['🤝', 'handshake deal'],
				['🙏', 'pray please thanks'],
				['✍️', 'writing hand'],
				['💅', 'nails'],
				['🤳', 'selfie'],
				['💪', 'muscle strong flex'],
				['🦾', 'mechanical arm'],
				['🖕', 'middle finger'],
				['👏', 'clap applause'],
				['🙌', 'raised hands celebrate'],
				['👐', 'open hands'],
				['🤲', 'open hands palms'],
				['👊', 'fist bump punch'],
				['✊', 'fist raised power'],
				['🫶', 'heart hands'],
				['🧠', 'brain smart'],
				['👀', 'eyes look watching'],
				['🗣️', 'speaking talking'],
				['👤', 'person silhouette'],
				['🧑', 'person'],
				['👶', 'baby'],
			],
		},
		{
			name: 'Hearts',
			emojis: [
				['❤️', 'heart love red'],
				['🧡', 'heart orange'],
				['💛', 'heart yellow'],
				['💚', 'heart green'],
				['💙', 'heart blue'],
				['💜', 'heart purple'],
				['🖤', 'heart black'],
				['🤍', 'heart white'],
				['🤎', 'heart brown'],
				['💔', 'broken heart sad'],
				['❣️', 'heart exclamation'],
				['💕', 'two hearts love'],
				['💞', 'revolving hearts'],
				['💓', 'beating heart'],
				['💗', 'growing heart'],
				['💖', 'sparkling heart'],
				['💘', 'heart arrow cupid'],
				['💝', 'heart gift ribbon'],
				['💯', 'hundred perfect'],
			],
		},
		{
			name: 'Animals & Nature',
			emojis: [
				['🐶', 'dog'],
				['🐱', 'cat'],
				['🐭', 'mouse'],
				['🐹', 'hamster'],
				['🐰', 'rabbit bunny'],
				['🦊', 'fox'],
				['🐻', 'bear'],
				['🐼', 'panda'],
				['🐨', 'koala'],
				['🐯', 'tiger'],
				['🦁', 'lion'],
				['🐮', 'cow'],
				['🐷', 'pig'],
				['🐸', 'frog'],
				['🐵', 'monkey'],
				['🐔', 'chicken'],
				['🐧', 'penguin'],
				['🐦', 'bird'],
				['🦅', 'eagle'],
				['🦉', 'owl'],
				['🦇', 'bat'],
				['🐺', 'wolf'],
				['🐴', 'horse'],
				['🦄', 'unicorn'],
				['🐝', 'bee'],
				['🦋', 'butterfly'],
				['🐌', 'snail'],
				['🐞', 'ladybug'],
				['🐢', 'turtle'],
				['🐍', 'snake'],
				['🐙', 'octopus'],
				['🐠', 'fish'],
				['🐬', 'dolphin'],
				['🐳', 'whale'],
				['🦈', 'shark'],
				['🐘', 'elephant'],
				['🌵', 'cactus plant'],
				['🌲', 'tree'],
				['🌸', 'flower blossom'],
				['🌈', 'rainbow'],
			],
		},
		{
			name: 'Food & Drink',
			emojis: [
				['🍏', 'apple green'],
				['🍎', 'apple red'],
				['🍌', 'banana'],
				['🍇', 'grapes'],
				['🍓', 'strawberry'],
				['🍒', 'cherries'],
				['🍑', 'peach'],
				['🍍', 'pineapple'],
				['🥑', 'avocado'],
				['🍅', 'tomato'],
				['🌽', 'corn'],
				['🥕', 'carrot'],
				['🍕', 'pizza'],
				['🍔', 'burger'],
				['🍟', 'fries'],
				['🌭', 'hot dog'],
				['🍿', 'popcorn'],
				['🥓', 'bacon'],
				['🍳', 'egg fried'],
				['🍜', 'noodles ramen'],
				['🍣', 'sushi'],
				['🍩', 'donut'],
				['🍪', 'cookie'],
				['🎂', 'cake birthday'],
				['🍰', 'cake slice'],
				['🍫', 'chocolate'],
				['🍬', 'candy'],
				['🍭', 'lollipop'],
				['🍺', 'beer'],
				['🍻', 'beers cheers'],
				['🍷', 'wine'],
				['🍸', 'cocktail martini'],
				['🍹', 'tropical drink'],
				['☕', 'coffee'],
				['🍵', 'tea'],
				['🍾', 'champagne bottle'],
			],
		},
		{
			name: 'Activities',
			emojis: [
				['⚽', 'soccer football'],
				['🏀', 'basketball'],
				['🏈', 'football'],
				['⚾', 'baseball'],
				['🎾', 'tennis'],
				['🏐', 'volleyball'],
				['🎱', 'pool 8ball'],
				['🏓', 'ping pong'],
				['🥊', 'boxing'],
				['🎮', 'video game controller'],
				['🎲', 'dice game'],
				['🎯', 'dart target'],
				['🎳', 'bowling'],
				['🎸', 'guitar music'],
				['🎹', 'piano music'],
				['🎤', 'microphone sing karaoke'],
				['🎧', 'headphones music'],
				['🎨', 'art paint palette'],
				['🎬', 'movie clapper film'],
				['🏆', 'trophy win'],
				['🥇', 'gold medal first'],
				['🎉', 'party tada celebrate'],
				['🎊', 'confetti party'],
				['🎈', 'balloon party'],
				['🎁', 'gift present'],
				['🎆', 'fireworks'],
				['✨', 'sparkles'],
			],
		},
		{
			name: 'Objects',
			emojis: [
				['💻', 'laptop computer'],
				['🖥️', 'desktop computer'],
				['⌨️', 'keyboard'],
				['🖱️', 'mouse computer'],
				['📱', 'phone mobile'],
				['☎️', 'telephone'],
				['💡', 'bulb idea light'],
				['🔦', 'flashlight'],
				['🔋', 'battery'],
				['🔌', 'plug'],
				['🛠️', 'tools'],
				['🔧', 'wrench'],
				['🔨', 'hammer'],
				['⚙️', 'gear settings'],
				['🔒', 'lock closed'],
				['🔓', 'lock open'],
				['🔑', 'key'],
				['📌', 'pin'],
				['📎', 'paperclip'],
				['✂️', 'scissors'],
				['📝', 'memo note'],
				['📚', 'books'],
				['📖', 'book open'],
				['🗑️', 'trash bin delete'],
				['💰', 'money bag'],
				['💵', 'dollar bill money'],
				['💳', 'credit card'],
				['💎', 'diamond gem'],
				['⏰', 'alarm clock time'],
				['📷', 'camera photo'],
				['🔔', 'bell notification'],
				['🔇', 'mute silent'],
			],
		},
		{
			name: 'Symbols',
			emojis: [
				['✅', 'check yes done'],
				['❌', 'x no cancel'],
				['❓', 'question mark'],
				['❗', 'exclamation mark'],
				['⚠️', 'warning caution'],
				['🚫', 'no entry prohibited'],
				['🔥', 'fire hot lit'],
				['💧', 'droplet water'],
				['⭐', 'star'],
				['🌟', 'glowing star'],
				['⚡', 'lightning bolt zap'],
				['💥', 'boom explosion'],
				['💫', 'dizzy stars'],
				['☀️', 'sun'],
				['🌙', 'moon'],
				['☁️', 'cloud'],
				['❄️', 'snowflake cold'],
				['🔴', 'red circle'],
				['🟠', 'orange circle'],
				['🟡', 'yellow circle'],
				['🟢', 'green circle'],
				['🔵', 'blue circle'],
				['🟣', 'purple circle'],
				['⚫', 'black circle'],
				['⚪', 'white circle'],
				['💤', 'sleep zzz'],
				['🆗', 'ok button'],
				['🆕', 'new button'],
				['♻️', 'recycle'],
				['🔞', 'age restricted'],
			],
		},
	];

	/** message id -> { kind, key, item } — every message/image we've ever
	 *  rendered (channel or DM), for O(1) lookup when rendering a reply
	 *  quote or applying an incoming reaction. sys/ping items have no id
	 *  and are never registered here. */
	const messagesById = new Map();

	/** The message currently queued to be quoted by the next thing typed
	 *  into the composer — { id, kind, key, authorLabel, previewText } or
	 *  null. Set by "Reply" in a message's action menu, cleared on send or
	 *  via the ✕ in the reply-preview bar. */
	let replyDraft = null;

	/** conversation key ("channel:#name" or "dm:username") -> Map(username
	 *  -> { displayName, timer }) of who's currently typing there. Purely
	 *  client-side bookkeeping — the server doesn't track "typing" state,
	 *  it just relays each typing event on, and we expire entries locally
	 *  a few seconds after the last one for that user. */
	const typingState = new Map();
	let lastTypingSentAt = 0;

	function convKey(kind, key) {
		return `${kind}:${key}`;
	}

	function initials(name) {
		return (name || '?').trim().slice(0, 2).toUpperCase();
	}

	// Initials render immediately; the <img> sits on top and quietly removes
	// itself if the user has no picture, leaving the initials visible. The
	// server figures out the actual file format (png/jpg/gif/webp/…) for
	// /pfp/<username>, so no extension is needed here.
	function avatarInner(username, displayName) {
		if (!username) return '?';
		const safeName = escapeHtml(displayName || username);
		const src = `pfp/${encodeURIComponent(username)}`;
		return `${escapeHtml(initials(displayName || username))}<img src="${src}" alt="${safeName}" loading="lazy" onerror="this.remove()" />`;
	}

	function fmtTime(d) {
		return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
	}

	function isSameDay(a, b) {
		return (
			a.getFullYear() === b.getFullYear() &&
			a.getMonth() === b.getMonth() &&
			a.getDate() === b.getDate()
		);
	}

	// WhatsApp-style date separator label: "Today" / "Yesterday" / a full
	// date, dropping the year when it's the current one.
	function fmtDate(d) {
		const now = new Date();
		if (isSameDay(d, now)) return 'Today';
		const yesterday = new Date(now);
		yesterday.setDate(now.getDate() - 1);
		if (isSameDay(d, yesterday)) return 'Yesterday';
		const opts =
			d.getFullYear() === now.getFullYear()
				? { weekday: 'long', month: 'long', day: 'numeric' }
				: {
						weekday: 'long',
						month: 'long',
						day: 'numeric',
						year: 'numeric',
					};
		return d.toLocaleDateString([], opts);
	}

	// ---- notifications (opt-in) ----
	el.notifToggle.checked = notificationsEnabled;

	function setNotificationsEnabled(on) {
		notificationsEnabled = on;
		localStorage.setItem('redphone:notifications', on ? '1' : '0');
		el.notifToggle.checked = on;
	}

	el.notifToggle.addEventListener('change', () => {
		if (el.notifToggle.checked) {
			if (!('Notification' in window)) {
				setNotificationsEnabled(false);
				return;
			}
			if (Notification.permission === 'granted') {
				setNotificationsEnabled(true);
			} else if (Notification.permission === 'denied') {
				// Browser-level block — flipping our toggle can't override that.
				setNotificationsEnabled(false);
			} else {
				Notification.requestPermission().then((perm) => {
					setNotificationsEnabled(perm === 'granted');
				});
			}
		} else {
			setNotificationsEnabled(false);
		}
	});

	// A short two-tone "ping" beep synthesized with WebAudio — no external
	// audio file needed. Only ever played if the user opted in.
	function playPingSound() {
		try {
			const Ctx = window.AudioContext || window.webkitAudioContext;
			if (!Ctx) return;
			const ctx = new Ctx();
			const now = ctx.currentTime;
			[
				[880, 0],
				[1320, 0.11],
			].forEach(([freq, delay]) => {
				const osc = ctx.createOscillator();
				const gain = ctx.createGain();
				osc.type = 'sine';
				osc.frequency.value = freq;
				gain.gain.setValueAtTime(0, now + delay);
				gain.gain.linearRampToValueAtTime(0.22, now + delay + 0.015);
				gain.gain.exponentialRampToValueAtTime(
					0.001,
					now + delay + 0.18,
				);
				osc.connect(gain);
				gain.connect(ctx.destination);
				osc.start(now + delay);
				osc.stop(now + delay + 0.2);
			});
			setTimeout(() => ctx.close(), 500);
		} catch {
			/* audio isn't critical — fail silently */
		}
	}

	function notifyPing(fromName, text) {
		if (notificationsEnabled) {
			playPingSound();
			if (
				'Notification' in window &&
				Notification.permission === 'granted'
			) {
				try {
					new Notification(`Ping from ${fromName}`, {
						body: text || '',
						tag: 'redphone-ping',
					});
				} catch {
					/* some platforms restrict constructing Notification directly — ignore */
				}
			}
		}
	}

	function setConnectionUI() {
		el.lampDot.classList.toggle('live', connected);
		el.statusText.textContent = connected
			? loggedInUser
				? 'online'
				: 'connected · not logged in'
			: 'disconnected';
		el.logoutBtn.disabled = !connected || !loggedInUser;
		const adminTag = loggedInAdmin
			? ' <span class="admin-tag">ADMIN</span>'
			: '';
		el.whoText.innerHTML = loggedInUser
			? `signed in as <b>${escapeHtml(loggedInDisplayName || loggedInUser)}</b>${adminTag}`
			: '';
		el.myName.textContent =
			loggedInDisplayName || loggedInUser || 'not connected';
		el.myAvatar.innerHTML = avatarInner(loggedInUser, loggedInDisplayName);
		el.loginOverlay.style.display = loggedInUser ? 'none' : 'flex';
		el.connectBtn.disabled =
			connected && !loggedInUser ? false : el.connectBtn.disabled;
	}

	function escapeHtml(s) {
		return s.replace(
			/[&<>"']/g,
			(c) =>
				({
					'&': '&amp;',
					'<': '&lt;',
					'>': '&gt;',
					'"': '&quot;',
					"'": '&#39;',
				})[c],
		);
	}

	function ensureChannel(name) {
		if (!channels.has(name)) {
			channels.set(name, { messages: [], users: new Set(), unread: 0 });
		}
		return channels.get(name);
	}

	function ensureDm(user) {
		if (!dms.has(user)) {
			dms.set(user, { messages: [], unread: 0 });
		}
		return dms.get(user);
	}

	function dmDisplayName(user) {
		if (user === loggedInUser) return loggedInDisplayName || loggedInUser;
		return dmUsers.get(user)?.displayName || user;
	}

	/** The conversation currently on screen, regardless of whether that's a
	 *  channel or a DM — {kind, key, data} or null if nothing's selected
	 *  (e.g. just switched to an empty DMs tab). Centralizing this is what
	 *  lets renderMessages/the composer/uploads stay a single code path for
	 *  both kinds of conversation instead of two parallel ones. */
	function activeConversation() {
		if (activeTab === 'dms') {
			return activeDmUser
				? {
						kind: 'dm',
						key: activeDmUser,
						data: ensureDm(activeDmUser),
					}
				: null;
		}
		return activeChannel
			? {
					kind: 'channel',
					key: activeChannel,
					data: ensureChannel(activeChannel),
				}
			: null;
	}

	function renderChannelList() {
		el.channelList.innerHTML = '';
		// Fall back to whatever's locally known (sorted) if we somehow haven't
		// heard the channel_list yet — keeps things sane during that brief
		// window right after connecting.
		const names = channelOrder.length
			? channelOrder
			: [...channels.keys()].sort();
		for (const name of names) {
			const data = ensureChannel(name);
			const li = document.createElement('li');
			const isActive = activeTab === 'channels' && name === activeChannel;
			li.className = 'channel-item' + (isActive ? ' active' : '');
			li.innerHTML =
				`<span class="hash">#</span><span class="chan-label"></span>` +
				(data.unread > 0 && !isActive
					? `<span class="unread">${data.unread}</span>`
					: '');
			li.querySelector('.chan-label').textContent = name.replace(
				/^#/,
				'',
			);
			li.addEventListener('click', () => switchChannel(name));
			el.channelList.appendChild(li);
		}
	}

	function renderDmList() {
		el.dmList.innerHTML = '';
		const names = [...dmUsers.keys()].sort((a, b) => {
			const infoA = dmUsers.get(a);
			const infoB = dmUsers.get(b);
			if (!!infoA.online !== !!infoB.online) return infoA.online ? -1 : 1;
			return (infoA.displayName || a).localeCompare(
				infoB.displayName || b,
			);
		});
		for (const user of names) {
			const info = dmUsers.get(user);
			const data = ensureDm(user);
			const isActive = activeTab === 'dms' && user === activeDmUser;
			const li = document.createElement('li');
			li.className = 'channel-item dm-item' + (isActive ? ' active' : '');
			li.innerHTML =
				`<span class="dm-avatar-wrap"><span class="avatar"></span>` +
				`<span class="dm-status-dot${info.online ? ' online' : ''}"></span></span>` +
				`<span class="chan-label"></span>` +
				(data.unread > 0 && !isActive
					? `<span class="unread">${data.unread}</span>`
					: '');
			li.querySelector('.avatar').innerHTML = avatarInner(
				user,
				info.displayName,
			);
			li.querySelector('.chan-label').textContent =
				info.displayName || user;
			li.addEventListener('click', () => switchDm(user));
			el.dmList.appendChild(li);
		}

		const totalUnread = [...dms.values()].reduce(
			(sum, d) => sum + d.unread,
			0,
		);
		el.dmTabBadge.textContent =
			totalUnread > 99 ? '99+' : String(totalUnread);
		el.dmTabBadge.classList.toggle('show', totalUnread > 0);
	}

	function renderTabs() {
		el.sidebarTabs.querySelectorAll('.sidebar-tab').forEach((btn) => {
			btn.classList.toggle('active', btn.dataset.tab === activeTab);
		});
		el.channelList.hidden = activeTab !== 'channels';
		el.dmList.hidden = activeTab !== 'dms';
	}

	function switchTab(tab) {
		if (tab === activeTab) return;
		activeTab = tab;
		renderTabs();
		updateConversationHeader();
		renderChannelList();
		renderDmList();
		renderMessages();
		updateComposerState();
	}

	el.sidebarTabs.addEventListener('click', (e) => {
		const btn = e.target.closest('.sidebar-tab');
		if (btn) switchTab(btn.dataset.tab);
	});

	function switchChannel(name, opts = {}) {
		const { announce = true } = opts;
		if (activeChannel !== name || activeTab !== 'channels')
			clearReplyDraft();
		activeTab = 'channels';
		activeChannel = name;
		const data = ensureChannel(name);
		data.unread = 0;
		renderTabs();
		updateConversationHeader();
		renderChannelList();
		renderDmList();
		renderMessages();
		updateComposerState();
		renderTypingIndicator();
		// Membership (receiving messages) already happened silently at login.
		// The "X joined #channel" system message only fires the first time the
		// user actually clicks into a channel, not on the automatic first
		// selection right after connecting.
		if (announce && !enteredChannels.has(name)) {
			enteredChannels.add(name);
			ws.send(JSON.stringify({ type: 'join', channel: name }));
		}
	}

	function switchDm(user) {
		if (activeDmUser !== user || activeTab !== 'dms') clearReplyDraft();
		activeTab = 'dms';
		activeDmUser = user;
		const data = ensureDm(user);
		data.unread = 0;
		renderTabs();
		updateConversationHeader();
		renderChannelList();
		renderDmList();
		renderMessages();
		updateComposerState();
		renderTypingIndicator();
		// Like enteredChannels/join above: history is only requested the
		// first time this conversation is opened this session, otherwise
		// re-opening it would re-prepend the same backlog on top of itself.
		if (!requestedDms.has(user)) {
			requestedDms.add(user);
			ws.send(JSON.stringify({ type: 'open_dm', with: user }));
		}
	}

	function updateConversationHeader() {
		const conv = activeConversation();
		if (!conv) {
			el.chChannelName.innerHTML =
				activeTab === 'dms' ? '—' : `<span class="hash">#</span>—`;
			el.chMeta.textContent = '';
			return;
		}
		if (conv.kind === 'channel') {
			el.chChannelName.innerHTML = `<span class="hash">#</span>${escapeHtml(conv.key.replace(/^#/, ''))}`;
			const count = conv.data.users.size;
			el.chMeta.textContent = count > 0 ? `${count} online` : '';
		} else {
			const info = dmUsers.get(conv.key);
			el.chChannelName.textContent = info?.displayName || conv.key;
			el.chMeta.textContent = info?.online ? 'online' : 'offline';
		}
	}

	function updateComposerState() {
		const conv = activeConversation();
		const canSend = connected && loggedInUser && !!conv;
		el.messageInput.disabled = !canSend;
		el.sendBtn.disabled = !canSend;
		el.uploadBtn.disabled = !canSend;
		if (!conv) {
			el.messageInput.placeholder =
				activeTab === 'dms'
					? 'Select someone to message…'
					: 'Join a channel to chat…';
		} else if (conv.kind === 'channel') {
			el.messageInput.placeholder = loggedInAdmin
				? `Message #${conv.key.replace(/^#/, '')}… (/kick user, /ping user)`
				: `Message #${conv.key.replace(/^#/, '')}…`;
		} else {
			el.messageInput.placeholder = `Message ${dmDisplayName(conv.key)}…`;
		}
	}

	function attachmentUrl(path) {
		if (!path) return '#';
		if (/^https?:\/\//i.test(path)) return path;
		const cleanPath = path.replace(/^\/+/, '');
		return `${location.origin}${basePath}${cleanPath}`;
	}

	function attachmentKind(filename) {
		const name = (filename || '').toLowerCase();
		if (/\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(name)) return 'image';
		if (/\.(mp4|webm|ogg|mov|m4v|avi|mkv)$/i.test(name)) return 'video';
		return 'file';
	}

	function buildReplyQuote(item) {
		if (!item.replyTo) return null;
		const indexed = messagesById.get(item.replyTo);
		// History and live events can arrive in separate WebSocket messages.
		// Resolve from the currently rendered conversation as a second source of
		// truth so a perfectly valid reply never becomes "Not available" merely
		// because the global index has not caught up yet.
		const conv = activeConversation();
		const localOriginal = conv?.data.messages.find(
			(message) => message.id === item.replyTo,
		);
		const original =
			indexed ||
			(localOriginal
				? { kind: conv.kind, key: conv.key, item: localOriginal }
				: null);
		const quote = document.createElement('div');
		quote.className = 'msg-reply-quote';
		const author = document.createElement('div');
		author.className = 'msg-reply-quote-author';
		const text = document.createElement('div');
		text.className = 'msg-reply-quote-text';
		if (original) {
			author.textContent =
				original.item.displayName || original.item.user;
			text.textContent = previewTextFor(original.item);
			quote.addEventListener('click', () => {
				const target = el.messages.querySelector(
					`[data-msg-id="${CSS.escape(original.item.id)}"]`,
				);
				if (target) {
					target.scrollIntoView({
						block: 'center',
						behavior: 'smooth',
					});
					target.classList.add('flash-highlight');
					setTimeout(
						() => target.classList.remove('flash-highlight'),
						900,
					);
				}
			});
		} else {
			author.textContent = 'Original message';
			text.textContent = 'Not available';
		}
		quote.appendChild(author);
		quote.appendChild(text);
		return quote;
	}

	function buildReactionsRow(item, kind, key) {
		const reactions = item.reactions;
		if (!reactions || Object.keys(reactions).length === 0) return null;
		const row = document.createElement('div');
		row.className = 'msg-reactions';
		for (const [emoji, users] of Object.entries(reactions)) {
			if (!users || users.size === 0) continue;
			const pill = document.createElement('button');
			pill.type = 'button';
			pill.className =
				'reaction-pill' + (users.has(loggedInUser) ? ' mine' : '');
			pill.innerHTML = `<span>${emoji}</span><span>${users.size}</span>`;
			pill.addEventListener('click', () =>
				sendReaction(kind, key, item.id, emoji),
			);
			row.appendChild(pill);
		}
		return row.childElementCount ? row : null;
	}

	/** Re-renders just the reactions row under one already-rendered message,
	 *  leaving every other row (and the scroll position) untouched. Used for
	 *  incoming reaction events so a reaction anywhere in the thread doesn't
	 *  cause a full re-render / scroll jump. */
	function updateReactionsInDom(kind, key, item) {
		if (!item.id) return;
		const row = el.messages.querySelector(
			`[data-msg-id="${CSS.escape(item.id)}"]`,
		);
		if (!row) return;
		const body = row.querySelector('.msg-body');
		if (!body) return;
		const existing = body.querySelector('.msg-reactions');
		const fresh = buildReactionsRow(item, kind, key);
		if (existing) {
			if (fresh) existing.replaceWith(fresh);
			else existing.remove();
		} else if (fresh) {
			body.appendChild(fresh);
		}
	}

	function sendReaction(kind, key, messageId, emoji) {
		if (!connected || !loggedInUser || !messageId) return;
		if (kind === 'dm') {
			ws.send(
				JSON.stringify({
					type: 'react_dm',
					with: key,
					message_id: messageId,
					emoji,
				}),
			);
		} else {
			ws.send(
				JSON.stringify({
					type: 'react_channel',
					channel: key,
					message_id: messageId,
					emoji,
				}),
			);
		}
	}

	function closeAllMsgMenus() {
		document.querySelectorAll('.msg-actions.open').forEach((wrap) => {
			wrap.classList.remove('open');
			const menu = wrap.querySelector('.msg-actions-menu');
			if (menu) menu.style.display = '';
			wrap.querySelector('.emoji-picker')?.classList.remove('open');
		});
		closeFullEmojiPicker();
	}

	// The full emoji picker floats above everything (appended to <body>,
	// positioned by coordinates) rather than living inside the message row,
	// so it isn't clipped by .messages' overflow-y:auto and can be as tall
	// as it needs regardless of where in the thread the message sits.
	let fullEmojiPickerEl = null;

	function closeFullEmojiPicker() {
		if (fullEmojiPickerEl) {
			fullEmojiPickerEl.remove();
			fullEmojiPickerEl = null;
		}
	}

	/** Opens the full categorized/searchable emoji chooser, anchored under
	 *  the position given by `anchorRect` (a DOMRect-like {top,bottom,right}
	 *  captured *before* the quick picker was closed), for reacting to
	 *  `item`. */
	function openFullEmojiPicker(anchorRect, kind, key, item) {
		closeAllMsgMenus();

		const panel = document.createElement('div');
		panel.className = 'full-emoji-picker';
		panel.addEventListener('click', (e) => e.stopPropagation());

		const searchWrap = document.createElement('div');
		searchWrap.className = 'full-emoji-search';
		const search = document.createElement('input');
		search.type = 'text';
		search.placeholder = 'Search emoji…';
		searchWrap.appendChild(search);
		panel.appendChild(searchWrap);

		const body = document.createElement('div');
		body.className = 'full-emoji-body';
		panel.appendChild(body);

		function pick(emoji) {
			sendReaction(kind, key, item.id, emoji);
			closeFullEmojiPicker();
		}

		function renderList(filter) {
			body.innerHTML = '';
			const q = filter.trim().toLowerCase();
			let any = false;
			for (const cat of EMOJI_CATEGORIES) {
				const matches = q
					? cat.emojis.filter(
							([e, kw]) =>
								kw.includes(q) ||
								cat.name.toLowerCase().includes(q),
						)
					: cat.emojis;
				if (matches.length === 0) continue;
				any = true;
				const header = document.createElement('div');
				header.className = 'full-emoji-cat-label';
				header.textContent = cat.name;
				body.appendChild(header);
				const grid = document.createElement('div');
				grid.className = 'full-emoji-grid';
				for (const [emoji] of matches) {
					const eBtn = document.createElement('button');
					eBtn.type = 'button';
					eBtn.textContent = emoji;
					eBtn.addEventListener('click', () => pick(emoji));
					grid.appendChild(eBtn);
				}
				body.appendChild(grid);
			}
			if (!any) {
				const empty = document.createElement('div');
				empty.className = 'full-emoji-empty';
				empty.textContent = 'No emoji found';
				body.appendChild(empty);
			}
		}

		search.addEventListener('input', () => renderList(search.value));
		search.addEventListener('click', (e) => e.stopPropagation());
		search.addEventListener('keydown', (e) => {
			if (e.key === 'Escape') closeFullEmojiPicker();
			e.stopPropagation();
		});

		renderList('');
		document.body.appendChild(panel);
		fullEmojiPickerEl = panel;

		// Position under the anchor button, clamped to stay on-screen.
		const rect = anchorRect;
		const pw = panel.offsetWidth || 260;
		const ph = panel.offsetHeight || 320;
		let left = rect.right - pw;
		let top = rect.bottom + 4;
		left = Math.max(8, Math.min(left, window.innerWidth - pw - 8));
		if (top + ph > window.innerHeight - 8) {
			top = rect.top - ph - 4;
		}
		top = Math.max(8, top);
		panel.style.left = `${left}px`;
		panel.style.top = `${top}px`;

		search.focus();
	}

	/** Builds the hover "⋯" button on a message row, with its Reply/React
	 *  dropdown and emoji picker. Only ever attached to items that have a
	 *  server-assigned id (i.e. not sys/ping lines). */
	function buildMsgActions(kind, key, item) {
		const wrap = document.createElement('div');
		wrap.className = 'msg-actions';

		const btn = document.createElement('button');
		btn.type = 'button';
		btn.className = 'msg-actions-btn';
		btn.textContent = '⋯';
		btn.setAttribute('aria-label', 'Message actions');

		const menu = document.createElement('div');
		menu.className = 'msg-actions-menu';

		const picker = document.createElement('div');
		picker.className = 'emoji-picker';
		for (const emoji of EMOJI_CHOICES) {
			const eBtn = document.createElement('button');
			eBtn.type = 'button';
			eBtn.textContent = emoji;
			eBtn.addEventListener('click', (e) => {
				e.stopPropagation();
				sendReaction(kind, key, item.id, emoji);
				closeAllMsgMenus();
			});
			picker.appendChild(eBtn);
		}
		const moreBtn = document.createElement('button');
		moreBtn.type = 'button';
		moreBtn.className = 'emoji-picker-more';
		moreBtn.textContent = '+';
		moreBtn.setAttribute('aria-label', 'More emoji');
		moreBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			// Capture position before closing the quick picker — closing it
			// hides moreBtn via CSS, which would zero out its rect if read
			// afterward.
			const rect = moreBtn.getBoundingClientRect();
			openFullEmojiPicker(rect, kind, key, item);
		});
		picker.appendChild(moreBtn);

		const replyBtn = document.createElement('button');
		replyBtn.type = 'button';
		replyBtn.innerHTML = '<span>↩</span><span>Reply</span>';
		replyBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			setReplyDraft(kind, key, item);
			closeAllMsgMenus();
		});

		const reactBtn = document.createElement('button');
		reactBtn.type = 'button';
		reactBtn.innerHTML = '<span>🙂</span><span>React</span>';
		reactBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			menu.style.display = 'none';
			picker.classList.add('open');
		});

		menu.appendChild(replyBtn);
		menu.appendChild(reactBtn);

		btn.addEventListener('click', (e) => {
			e.stopPropagation();
			const wasOpen = wrap.classList.contains('open');
			closeAllMsgMenus();
			if (!wasOpen) {
				wrap.classList.add('open');
				menu.style.display = 'flex';
				picker.classList.remove('open');
			}
		});

		wrap.appendChild(btn);
		wrap.appendChild(menu);
		wrap.appendChild(picker);
		return wrap;
	}

	function isNearBottom() {
		return (
			el.messages.scrollHeight -
				el.messages.scrollTop -
				el.messages.clientHeight <
			48
		);
	}

	function scrollMessagesToBottom(force = true) {
		if (!force && !isNearBottom()) return;
		const apply = () => {
			el.messages.scrollTop = el.messages.scrollHeight;
		};
		// The first layout pass can still be incomplete (especially when an
		// attachment is involved). Do it now and again after the browser has
		// committed the new DOM.
		apply();
		requestAnimationFrame(() => {
			apply();
			requestAnimationFrame(apply);
		});
	}

	function mergeHistoryMessages(historyMessages, liveMessages) {
		const result = [];
		const seen = new Set();
		for (const item of [...historyMessages, ...liveMessages]) {
			if (item.id && seen.has(item.id)) continue;
			if (item.id) seen.add(item.id);
			result.push(item);
		}
		return result;
	}

	function renderMessages({ forceBottom = true } = {}) {
		el.messages.innerHTML = '';
		const conv = activeConversation();
		if (!conv) {
			el.emptyState.innerHTML =
				activeTab === 'dms'
					? `<div class="glyph">✉</div>Pick someone from the DMs list to start chatting.`
					: `<div class="glyph">☏</div>Log in and join a channel to start talking.`;
			el.emptyState.style.display = '';
			el.messages.appendChild(el.emptyState);
			return;
		}
		const data = conv.data;
		if (data.messages.length === 0) {
			const empty = document.createElement('div');
			empty.className = 'empty-state';
			empty.innerHTML =
				conv.kind === 'channel'
					? `<div class="glyph">#</div>Nobody has said anything in <strong>${escapeHtml(conv.key)}</strong> yet.`
					: `<div class="glyph">✉</div>No messages with <strong>${escapeHtml(dmDisplayName(conv.key))}</strong> yet — say hi!`;
			el.messages.appendChild(empty);
			return;
		}

		let lastAuthor = null;
		let lastDate = null;
		for (const item of data.messages) {
			if (!lastDate || !isSameDay(lastDate, item.time)) {
				lastDate = item.time;
				lastAuthor = null;
				const sepRow = document.createElement('div');
				sepRow.className = 'date-sep-row';
				const sep = document.createElement('span');
				sep.className = 'date-sep';
				sep.textContent = fmtDate(item.time);
				sepRow.appendChild(sep);
				el.messages.appendChild(sepRow);
			}
			if (item.kind === 'sys' || item.kind === 'err') {
				lastAuthor = null;
				const row = document.createElement('div');
				row.className = 'sys-row';
				const pill = document.createElement('div');
				pill.className =
					'sys-pill' + (item.kind === 'err' ? ' err' : '');
				pill.innerHTML = item.html;
				row.appendChild(pill);
				el.messages.appendChild(row);
				continue;
			}
			if (item.kind === 'ping') {
				lastAuthor = null;
				const row = document.createElement('div');
				row.className = 'ping-row';
				const pill = document.createElement('div');
				pill.className = 'ping-pill';
				pill.innerHTML = `<span class="ping-bolt">⚡</span><span class="ping-from"></span><span class="ping-text"></span>`;
				pill.querySelector('.ping-from').textContent =
					`${item.fromDisplayName} pinged you`;
				pill.querySelector('.ping-text').textContent = item.text
					? `: ${item.text}`
					: '';
				row.appendChild(pill);
				el.messages.appendChild(row);
				continue;
			}
			const grouped = lastAuthor === item.user;
			lastAuthor = item.user;
			const row = document.createElement('div');
			row.className =
				'msg-row' +
				(grouped ? ' grouped' : '') +
				(item.user === loggedInUser ? ' mine' : '');
			if (item.id) row.dataset.msgId = item.id;

			const avatar = document.createElement('div');
			avatar.className = 'msg-avatar';
			avatar.innerHTML = avatarInner(item.user, item.displayName);
			row.appendChild(avatar);

			const body = document.createElement('div');
			body.className = 'msg-body';
			if (!grouped) {
				const meta = document.createElement('div');
				meta.className = 'msg-meta';
				meta.innerHTML = `<span class="msg-author">${escapeHtml(item.displayName || item.user)}</span><span class="msg-time">${fmtTime(item.time)}</span>`;
				body.appendChild(meta);
			}
			const replyQuote = buildReplyQuote(item);
			if (replyQuote) body.appendChild(replyQuote);
			if (item.kind === 'file') {
				const media = document.createElement('div');
				media.className = 'msg-attachment-media';
				const kind = attachmentKind(item.filename || item.path || '');
				const url = attachmentUrl(item.path);
				if (kind === 'image' || kind === 'video') {
					const wrap = document.createElement('div');
					wrap.className = 'attach-preview-wrap';
					if (kind === 'image') {
						const img = document.createElement('img');
						img.className = 'msg-attachment-preview';
						img.src = url;
						img.alt = item.filename || 'uploaded image';
						img.loading = 'lazy';
						img.onerror = () => img.remove();
						img.addEventListener('load', () =>
							scrollMessagesToBottom(false),
						);
						wrap.appendChild(img);
					} else {
						const video = document.createElement('video');
						video.className = 'msg-attachment-preview';
						video.controls = true;
						video.preload = 'metadata';
						video.src = url;
						video.onerror = () => video.remove();
						wrap.appendChild(video);
					}

					const menu = document.createElement('div');
					menu.className = 'attach-menu';
					const menuBtn = document.createElement('button');
					menuBtn.type = 'button';
					menuBtn.className = 'attach-menu-btn';
					menuBtn.textContent = '⋯';
					menuBtn.setAttribute('aria-label', 'Attachment options');
					menuBtn.addEventListener('click', (e) => {
						e.stopPropagation();
						const wasOpen = menu.classList.contains('open');
						document
							.querySelectorAll('.attach-menu.open')
							.forEach((m) => m.classList.remove('open'));
						if (!wasOpen) menu.classList.add('open');
					});
					const menuList = document.createElement('div');
					menuList.className = 'attach-menu-list';
					const dlLink = document.createElement('a');
					dlLink.href = url;
					dlLink.target = '_blank';
					dlLink.rel = 'noopener noreferrer';
					dlLink.download = item.filename || '';
					dlLink.innerHTML = `<span>📎</span><span class="attach-name">${escapeHtml(item.filename || 'download')}</span>`;
					menuList.appendChild(dlLink);
					menu.appendChild(menuBtn);
					menu.appendChild(menuList);
					wrap.appendChild(menu);

					media.appendChild(wrap);
				} else {
					const link = document.createElement('a');
					link.className = 'msg-attachment';
					link.href = url;
					link.target = '_blank';
					link.rel = 'noopener noreferrer';
					link.innerHTML = `<span>📎</span><span class="attach-name">${escapeHtml(item.filename || 'download')}</span>`;
					media.appendChild(link);
				}
				body.appendChild(media);
			} else {
				const text = document.createElement('div');
				text.className = 'msg-text';
				text.textContent = item.text;
				body.appendChild(text);
			}
			const reactionsRow = buildReactionsRow(item, conv.kind, conv.key);
			if (reactionsRow) body.appendChild(reactionsRow);
			row.appendChild(body);
			if (item.id) {
				row.appendChild(buildMsgActions(conv.kind, conv.key, item));
			}
			el.messages.appendChild(row);
		}
		scrollMessagesToBottom(forceBottom);
	}

	/** Indexes a message/image item by its server-assigned id, if it has
	 *  one (sys/ping items don't), so replies and reactions can look it up
	 *  later regardless of which conversation it lives in. */
	function registerMessage(kind, key, item) {
		if (item.id) {
			messagesById.set(item.id, { kind, key, item });
		}
	}

	/** Pushes a message/sys-line into a specific conversation (channel or
	 *  DM) — the one place that decides "is this on screen right now, or
	 *  does it just bump an unread badge". */
	function pushToConversation(kind, key, item) {
		registerMessage(kind, key, item);
		const data = kind === 'dm' ? ensureDm(key) : ensureChannel(key);
		data.messages.push(item);
		const isActive =
			kind === 'dm'
				? activeTab === 'dms' && activeDmUser === key
				: activeTab === 'channels' && activeChannel === key;
		if (isActive) {
			renderMessages();
		} else {
			data.unread += 1;
			if (kind === 'dm') renderDmList();
			else renderChannelList();
		}
	}

	function pushMessage(channelName, item) {
		pushToConversation('channel', channelName, item);
	}

	function pushSys(kind, key, html, sysKind = 'sys') {
		pushToConversation(kind, key, {
			kind: sysKind,
			html,
			time: new Date(),
		});
	}

	// ---- typing indicator ----
	const TYPING_EXPIRY_MS = 3000;

	/** Records that `user` is typing in conversation (kind, key), refreshing
	 *  their expiry timer, and re-renders the indicator if that conversation
	 *  is the one currently on screen. */
	function noteTyping(kind, key, user, displayName) {
		const ck = convKey(kind, key);
		let users = typingState.get(ck);
		if (!users) {
			users = new Map();
			typingState.set(ck, users);
		}
		const existing = users.get(user);
		if (existing) clearTimeout(existing.timer);
		const timer = setTimeout(
			() => clearTyping(kind, key, user),
			TYPING_EXPIRY_MS,
		);
		users.set(user, { displayName, timer });
		renderTypingIndicatorIfActive(kind, key);
	}

	/** Removes `user` from a conversation's typing set — called when their
	 *  expiry timer fires, or immediately once a real message from them
	 *  arrives (no point showing "typing..." right under their message). */
	function clearTyping(kind, key, user) {
		const ck = convKey(kind, key);
		const users = typingState.get(ck);
		if (!users || !users.has(user)) return;
		clearTimeout(users.get(user).timer);
		users.delete(user);
		if (users.size === 0) typingState.delete(ck);
		renderTypingIndicatorIfActive(kind, key);
	}

	function renderTypingIndicatorIfActive(kind, key) {
		const conv = activeConversation();
		if (conv && conv.kind === kind && conv.key === key) {
			renderTypingIndicator();
		}
	}

	function renderTypingIndicator() {
		const conv = activeConversation();
		if (!conv) {
			el.typingIndicator.innerHTML = '';
			return;
		}
		const users = typingState.get(convKey(conv.kind, conv.key));
		if (!users || users.size === 0) {
			el.typingIndicator.innerHTML = '';
			return;
		}
		const names = [...users.values()].map((v) => v.displayName);
		let label;
		if (names.length === 1) {
			label = `${escapeHtml(names[0])} is typing`;
		} else if (names.length === 2) {
			label = `${escapeHtml(names[0])} and ${escapeHtml(names[1])} are typing`;
		} else {
			label = `${names.length} people are typing`;
		}
		el.typingIndicator.innerHTML = `<span>${label}</span><span class="typing-dots"><span></span><span></span><span></span></span>`;
	}

	// ---- reply draft ----
	function previewTextFor(item) {
		if (item.kind === 'file') return `📎 ${item.filename || 'attachment'}`;
		return (item.text || '').slice(0, 140);
	}

	function setReplyDraft(kind, key, item) {
		replyDraft = {
			id: item.id,
			kind,
			key,
			authorLabel: item.displayName || item.user,
			previewText: previewTextFor(item),
		};
		el.replyPreviewAuthor.textContent = replyDraft.authorLabel;
		el.replyPreviewText.textContent = replyDraft.previewText;
		el.replyPreview.hidden = false;
		el.messageInput.focus();
	}

	function clearReplyDraft() {
		replyDraft = null;
		el.replyPreview.hidden = true;
		el.replyPreviewAuthor.textContent = '';
		el.replyPreviewText.textContent = '';
	}

	el.replyPreviewCancel.addEventListener('click', clearReplyDraft);

	// ---- websocket ----
	function connect() {
		el.connectBtn.disabled = true;
		el.loginError.textContent = '';
		ws = new WebSocket(WS_URL);

		ws.onopen = () => {
			connected = true;
			setConnectionUI();
			const username = el.username.value.trim();
			const password = el.password.value;
			if (!username || !password) {
				el.loginError.textContent = 'Enter a username and password.';
				el.connectBtn.disabled = false;
				return;
			}
			ws.send(JSON.stringify({ type: 'login', username, password }));
		};

		ws.onclose = () => {
			connected = false;
			loggedInUser = null;
			loggedInDisplayName = null;
			loggedInAdmin = false;
			activeChannel = null;
			channelOrder = [];
			enteredChannels = new Set();
			channels.clear();
			activeTab = 'channels';
			activeDmUser = null;
			dmUsers.clear();
			dms.clear();
			requestedDms.clear();
			messagesById.clear();
			for (const users of typingState.values()) {
				for (const info of users.values()) clearTimeout(info.timer);
			}
			typingState.clear();
			clearReplyDraft();
			setConnectionUI();
			el.connectBtn.disabled = false;
			renderTabs();
			renderChannelList();
			renderDmList();
			renderMessages();
			updateComposerState();
		};

		ws.onerror = () => {
			el.loginError.textContent = 'Connection error.';
		};

		ws.onmessage = (event) => {
			let payload;
			try {
				payload = JSON.parse(event.data);
			} catch {
				return;
			}
			handleServerMessage(payload);
		};
	}

	function handleServerMessage(msg) {
		switch (msg.type) {
			case 'login_ok': {
				loggedInUser = msg.user;
				loggedInDisplayName = msg.display_name || msg.user;
				loggedInAdmin = !!msg.admin;
				el.connectBtn.disabled = false;
				setConnectionUI();
				break;
			}
			case 'login_error': {
				el.loginError.textContent = msg.error || 'Login failed.';
				el.connectBtn.disabled = false;
				if (ws) ws.close();
				break;
			}
			case 'channel_list': {
				// The server's fixed, ordered channel roster (config.toml), plus
				// silent membership in all of them (handled server-side at login).
				// We just render the sidebar and land on the first channel without
				// announcing anything — announcing only happens on an actual click.
				channelOrder = Array.isArray(msg.channels)
					? msg.channels.slice()
					: [];
				for (const name of channelOrder) {
					ensureChannel(name);
				}
				if (!activeChannel && channelOrder.length) {
					switchChannel(channelOrder[0], { announce: false });
				} else {
					renderChannelList();
				}
				break;
			}
			case 'joined': {
				// Purely an ack of our own announced entry — nothing further to do,
				// we already switched to the channel locally when the user clicked.
				break;
			}
			case 'history': {
				// Backlog for a persistent channel, sent once right after
				// channel_list. Arrives as its own message (after channel_list has
				// already rendered), so re-render if this happens to be the
				// channel currently on screen.
				const data = ensureChannel(msg.channel);
				const items = Array.isArray(msg.items) ? msg.items : [];
				const historyMessages = items.map((item) =>
					item.kind === 'image'
						? {
								kind: 'file',
								id: item.id,
								user: item.user,
								displayName: item.display_name,
								filename: item.filename,
								path: item.path,
								time: new Date(item.at),
								reactions: {},
							}
						: {
								kind: 'msg',
								id: item.id,
								user: item.user,
								displayName: item.display_name,
								text: item.text,
								replyTo: item.reply_to || null,
								time: new Date(item.at),
								reactions: {},
							},
				);
				for (const item of historyMessages)
					registerMessage('channel', msg.channel, item);
				data.messages = mergeHistoryMessages(
					historyMessages,
					data.messages,
				);
				if (activeTab === 'channels' && msg.channel === activeChannel)
					renderMessages({ forceBottom: true });
				break;
			}
			case 'message': {
				pushMessage(msg.channel, {
					kind: 'msg',
					id: msg.id,
					user: msg.user,
					displayName: msg.display_name,
					text: msg.text,
					replyTo: msg.reply_to || null,
					time: msg.at ? new Date(msg.at) : new Date(),
					reactions: {},
				});
				clearTyping('channel', msg.channel, msg.user);
				break;
			}
			case 'image': {
				pushMessage(msg.channel, {
					kind: 'file',
					id: msg.id,
					user: msg.user,
					displayName: msg.display_name,
					filename: msg.filename,
					path: msg.path,
					time: msg.at ? new Date(msg.at) : new Date(),
					reactions: {},
				});
				break;
			}
			case 'user_joined': {
				const data = ensureChannel(msg.channel);
				data.users.add(msg.user);
				if (activeTab === 'channels' && msg.channel === activeChannel)
					updateConversationHeader();
				pushSys(
					'channel',
					msg.channel,
					`<span class="who">${escapeHtml(msg.display_name || msg.user)}</span> joined ${escapeHtml(msg.channel)}`,
				);
				break;
			}
			case 'user_left': {
				const data = ensureChannel(msg.channel);
				data.users.delete(msg.user);
				if (activeTab === 'channels' && msg.channel === activeChannel)
					updateConversationHeader();
				pushSys(
					'channel',
					msg.channel,
					`<span class="who">${escapeHtml(msg.display_name || msg.user)}</span> left ${escapeHtml(msg.channel)}`,
				);
				break;
			}
			case 'ping': {
				const fromName =
					msg.from_display_name || msg.from_user || 'someone';
				ensureChannel(msg.channel);
				pushMessage(msg.channel, {
					kind: 'ping',
					fromDisplayName: fromName,
					text: msg.text || '',
					time: new Date(),
				});
				notifyPing(fromName, msg.text || '');
				break;
			}
			case 'user_list': {
				// Every other registered user, for the DM tab — sent right
				// after channel_list at login. `online` here is a snapshot;
				// 'presence' events keep it current afterwards.
				dmUsers.clear();
				for (const u of Array.isArray(msg.users) ? msg.users : []) {
					dmUsers.set(u.user, {
						displayName: u.display_name || u.user,
						online: !!u.online,
					});
				}
				renderDmList();
				if (activeTab === 'dms') updateConversationHeader();
				break;
			}
			case 'presence': {
				const info = dmUsers.get(msg.user);
				if (info) {
					info.online = !!msg.online;
					renderDmList();
					if (activeTab === 'dms' && activeDmUser === msg.user) {
						updateConversationHeader();
					}
				}
				break;
			}
			case 'dm_history': {
				const other = msg.with;
				const data = ensureDm(other);
				const items = Array.isArray(msg.items) ? msg.items : [];
				const historyMessages = items.map((item) =>
					item.kind === 'image'
						? {
								kind: 'file',
								id: item.id,
								user: item.from,
								displayName: dmDisplayName(item.from),
								filename: item.filename,
								path: item.path,
								time: new Date(item.at),
								reactions: {},
							}
						: {
								kind: 'msg',
								id: item.id,
								user: item.from,
								displayName: dmDisplayName(item.from),
								text: item.text,
								replyTo: item.reply_to || null,
								time: new Date(item.at),
								reactions: {},
							},
				);
				for (const item of historyMessages)
					registerMessage('dm', other, item);
				// Same reasoning as channel history: prepend, don't replace —
				// a live DM could already have arrived (and been rendered)
				// before this backlog reply came back.
				data.messages = mergeHistoryMessages(
					historyMessages,
					data.messages,
				);
				if (activeTab === 'dms' && activeDmUser === other)
					renderMessages({ forceBottom: true });
				break;
			}
			case 'dm': {
				const other = msg.from === loggedInUser ? msg.to : msg.from;
				pushToConversation('dm', other, {
					kind: 'msg',
					id: msg.id,
					user: msg.from,
					displayName:
						msg.from === loggedInUser
							? loggedInDisplayName || loggedInUser
							: msg.from_display_name || msg.from,
					text: msg.text,
					replyTo: msg.reply_to || null,
					time: msg.at ? new Date(msg.at) : new Date(),
					reactions: {},
				});
				clearTyping('dm', other, msg.from);
				break;
			}
			case 'dm_image': {
				const other = msg.from === loggedInUser ? msg.to : msg.from;
				pushToConversation('dm', other, {
					kind: 'file',
					id: msg.id,
					user: msg.from,
					displayName:
						msg.from === loggedInUser
							? loggedInDisplayName || loggedInUser
							: msg.from_display_name || msg.from,
					filename: msg.filename,
					path: msg.path,
					time: msg.at ? new Date(msg.at) : new Date(),
					reactions: {},
				});
				break;
			}
			case 'info': {
				const conv = activeConversation();
				if (conv) {
					pushSys(
						conv.kind,
						conv.key,
						escapeHtml(msg.message || 'Done.'),
					);
				}
				break;
			}
			case 'kicked': {
				el.loginError.textContent = msg.by
					? `You were kicked by ${msg.by}.`
					: 'You were disconnected by the server.';
				if (ws) ws.close();
				break;
			}
			case 'error': {
				const conv = activeConversation();
				if (conv) {
					pushSys(
						conv.kind,
						conv.key,
						escapeHtml(msg.error || 'Unknown error'),
						'err',
					);
				} else {
					el.loginError.textContent = msg.error || 'Unknown error';
				}
				break;
			}
			case 'typing': {
				if (msg.user === loggedInUser) break; // ignore our own echo
				const kind = msg.channel ? 'channel' : 'dm';
				const key = msg.channel || msg.user; // DM typing is always from the sender
				noteTyping(kind, key, msg.user, msg.display_name || msg.user);
				break;
			}
			case 'reaction': {
				const entry = messagesById.get(msg.message_id);
				if (!entry) break;
				const reactions =
					entry.item.reactions || (entry.item.reactions = {});
				const users =
					reactions[msg.emoji] || (reactions[msg.emoji] = new Set());
				if (msg.added) users.add(msg.user);
				else users.delete(msg.user);
				if (users.size === 0) delete reactions[msg.emoji];
				const conv = activeConversation();
				if (
					conv &&
					conv.kind === entry.kind &&
					conv.key === entry.key
				) {
					// Patch just this message's reactions row in place rather
					// than calling renderMessages(): a full re-render tears
					// down and rebuilds every row in the thread, which resets
					// scroll position — very noticeable (and annoying) when
					// you're scrolled up reading history and someone reacts
					// to something.
					updateReactionsInDom(entry.kind, entry.key, entry.item);
				}
				break;
			}
		}
	}

	// ---- UI events ----
	el.connectBtn.addEventListener('click', () => {
		if (!connected) {
			connect();
		} else if (!loggedInUser) {
			const username = el.username.value.trim();
			const password = el.password.value;
			if (!username || !password) {
				el.loginError.textContent = 'Enter a username and password.';
				return;
			}
			ws.send(JSON.stringify({ type: 'login', username, password }));
		}
	});

	[el.username, el.password].forEach((input) => {
		input.addEventListener('keydown', (e) => {
			if (e.key === 'Enter') {
				e.preventDefault();
				el.connectBtn.click();
			}
		});
	});

	el.logoutBtn.addEventListener('click', () => {
		if (ws && connected) {
			ws.send(JSON.stringify({ type: 'logout' }));
		}
		if (ws) ws.close();
	});

	el.composerForm.addEventListener('submit', (e) => {
		e.preventDefault();
		sendMessage();
	});

	el.messageInput.addEventListener('keydown', (e) => {
		if (e.key === 'Enter' && !e.shiftKey) {
			e.preventDefault();
			sendMessage();
		}
	});

	// Throttled "typing" ping: fires at most once every 2.5s while the
	// composer has text in it, so a whole message's worth of keystrokes
	// doesn't spam the server with one event per character.
	const TYPING_SEND_INTERVAL_MS = 2500;

	el.messageInput.addEventListener('input', () => {
		el.messageInput.style.height = 'auto';
		el.messageInput.style.height =
			Math.min(el.messageInput.scrollHeight, 140) + 'px';

		if (!connected || !loggedInUser) return;
		const conv = activeConversation();
		if (!conv || !el.messageInput.value.trim()) return;
		const now = Date.now();
		if (now - lastTypingSentAt < TYPING_SEND_INTERVAL_MS) return;
		lastTypingSentAt = now;
		if (conv.kind === 'dm') {
			ws.send(JSON.stringify({ type: 'typing_dm', to: conv.key }));
		} else {
			ws.send(
				JSON.stringify({ type: 'typing_channel', channel: conv.key }),
			);
		}
	});

	// Chunk size for uploads. Sent as raw binary WebSocket frames (no base64,
	// no JSON) so a chunk is cheap to hold in memory regardless of how big
	// the overall file is.
	const UPLOAD_CHUNK_BYTES = 1 * 1024 * 1024; // 1 MB
	// Pause sending more chunks once this much data is still sitting unsent
	// in the browser's WebSocket send buffer, so a fast reader doesn't pile
	// up hundreds of MB in memory ahead of a slower network/server.
	const UPLOAD_BUFFER_HIGH_WATER = 8 * 1024 * 1024; // 8 MB

	let currentUpload = null; // { id, cancelled }

	function waitForBufferDrain(socket) {
		return new Promise((resolve) => {
			const check = () => {
				if (
					!socket ||
					socket.readyState !== WebSocket.OPEN ||
					socket.bufferedAmount <= UPLOAD_BUFFER_HIGH_WATER
				) {
					resolve();
				} else {
					setTimeout(check, 40);
				}
			};
			check();
		});
	}

	function setUploadProgress(fraction) {
		const pct = Math.max(0, Math.min(100, Math.round(fraction * 100)));
		el.uploadProgress.classList.add('active');
		el.uploadProgressFill.style.width = pct + '%';
		el.uploadProgressLabel.textContent = pct + '%';
	}

	function clearUploadProgress() {
		el.uploadProgress.classList.remove('active');
		el.uploadProgressFill.style.width = '0%';
		el.uploadProgressLabel.textContent = '0%';
	}

	async function sendFileUpload(file) {
		const conv = activeConversation();
		if (!file || !connected || !loggedInUser || !conv) return;
		if (file.size > MAX_FILE_BYTES) {
			pushSys(
				conv.kind,
				conv.key,
				'File is too large. Maximum size is 1 GB.',
				'err',
			);
			return;
		}
		if (currentUpload) {
			pushSys(
				conv.kind,
				conv.key,
				'An upload is already in progress. Wait for it to finish or cancel it.',
				'err',
			);
			return;
		}

		const uploadId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
		const { kind, key } = conv;
		const socket = ws;
		const upload = { id: uploadId, cancelled: false };
		currentUpload = upload;
		setUploadProgress(0);

		try {
			socket.send(
				JSON.stringify(
					kind === 'dm'
						? {
								type: 'dm_upload_start',
								upload_id: uploadId,
								to: key,
								filename: file.name,
								size: file.size,
							}
						: {
								type: 'upload_start',
								upload_id: uploadId,
								channel: key,
								filename: file.name,
								size: file.size,
							},
				),
			);

			let offset = 0;
			while (offset < file.size) {
				if (upload.cancelled) throw new Error('cancelled');
				const slice = file.slice(offset, offset + UPLOAD_CHUNK_BYTES);
				const buf = await slice.arrayBuffer();
				await waitForBufferDrain(socket);
				if (upload.cancelled) throw new Error('cancelled');
				if (!socket || socket.readyState !== WebSocket.OPEN)
					throw new Error('connection lost');
				socket.send(buf);
				offset += buf.byteLength;
				setUploadProgress(offset / file.size);
			}

			await waitForBufferDrain(socket);
			if (upload.cancelled) throw new Error('cancelled');
			socket.send(
				JSON.stringify({ type: 'upload_end', upload_id: uploadId }),
			);
			// An upload is a sent message too: don't leave the composer stuck
			// in the previous reply state after the file is accepted.
			clearReplyDraft();
		} catch (err) {
			const message =
				err && err.message === 'cancelled'
					? 'Upload cancelled.'
					: `Upload failed: ${err && err.message ? err.message : err}`;
			if (socket && socket.readyState === WebSocket.OPEN) {
				socket.send(
					JSON.stringify({
						type: 'upload_cancel',
						upload_id: uploadId,
					}),
				);
			}
			pushSys(kind, key, escapeHtml(message), 'err');
		} finally {
			if (currentUpload === upload) currentUpload = null;
			clearUploadProgress();
			el.imageInput.value = '';
		}
	}

	el.uploadProgressCancel.addEventListener('click', () => {
		if (currentUpload) currentUpload.cancelled = true;
	});

	el.uploadBtn.addEventListener('click', () => {
		el.imageInput.click();
	});

	el.imageInput.addEventListener('change', () => {
		const file = el.imageInput.files && el.imageInput.files[0];
		if (file) sendFileUpload(file);
	});

	const composer = document.querySelector('.composer');
	['dragenter', 'dragover', 'dragleave'].forEach((eventName) => {
		composer.addEventListener(eventName, (e) => {
			e.preventDefault();
			e.stopPropagation();
			composer.style.border = '1px dashed var(--red-dim)';
		});
	});
	['drop', 'dragend', 'dragleave'].forEach((eventName) => {
		composer.addEventListener(eventName, (e) => {
			e.preventDefault();
			e.stopPropagation();
			composer.style.border = '';
		});
	});
	composer.addEventListener('drop', (e) => {
		const file = e.dataTransfer?.files?.[0];
		if (file) sendFileUpload(file);
	});

	document.addEventListener('paste', (e) => {
		const items = e.clipboardData?.items || [];
		const file = Array.from(items)
			.find((item) => item.kind === 'file')
			?.getAsFile();
		if (file) {
			e.preventDefault();
			sendFileUpload(file);
		}
	});

	document.addEventListener('click', () => {
		document
			.querySelectorAll('.attach-menu.open')
			.forEach((m) => m.classList.remove('open'));
		closeAllMsgMenus();
	});

	function sendMessage() {
		if (!connected || !loggedInUser) return;
		const conv = activeConversation();
		if (!conv) return;
		const text = el.messageInput.value.trim();
		if (!text) return;
		// Only honor the reply draft if it was made in this same
		// conversation — switching conversations mid-draft would otherwise
		// silently attach a reply id that means nothing on the other thread.
		const replyTo =
			replyDraft &&
			replyDraft.kind === conv.kind &&
			replyDraft.key === conv.key
				? replyDraft.id
				: null;
		if (conv.kind === 'dm') {
			ws.send(
				JSON.stringify({
					type: 'dm',
					to: conv.key,
					text,
					reply_to: replyTo,
				}),
			);
		} else {
			// Slash-commands (/kick, /ping, …) are just sent as normal chat
			// text — the server recognizes the leading "/" and checks admin
			// rights itself, so there's nothing special to do here.
			ws.send(
				JSON.stringify({
					type: 'message',
					channel: conv.key,
					text,
					reply_to: replyTo,
				}),
			);
		}
		clearReplyDraft();
		el.messageInput.value = '';
		el.messageInput.style.height = 'auto';
	}

	// ---- init ----
	setConnectionUI();
	renderTabs();
	renderChannelList();
	renderDmList();
	renderMessages();
	updateComposerState();
})();
