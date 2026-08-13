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
		channelList: document.getElementById('channelList'),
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
	};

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
			li.className =
				'channel-item' + (name === activeChannel ? ' active' : '');
			li.innerHTML =
				`<span class="hash">#</span><span class="chan-label"></span>` +
				(data.unread > 0 && name !== activeChannel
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

	function switchChannel(name, opts = {}) {
		const { announce = true } = opts;
		activeChannel = name;
		const data = ensureChannel(name);
		data.unread = 0;
		el.chChannelName.innerHTML = `<span class="hash">#</span>${escapeHtml(name.replace(/^#/, ''))}`;
		updateChannelMeta();
		renderChannelList();
		renderMessages();
		updateComposerState();
		// Membership (receiving messages) already happened silently at login.
		// The "X joined #channel" system message only fires the first time the
		// user actually clicks into a channel, not on the automatic first
		// selection right after connecting.
		if (announce && !enteredChannels.has(name)) {
			enteredChannels.add(name);
			ws.send(JSON.stringify({ type: 'join', channel: name }));
		}
	}

	function updateChannelMeta() {
		if (!activeChannel) {
			el.chMeta.textContent = '';
			return;
		}
		const data = ensureChannel(activeChannel);
		const count = data.users.size;
		el.chMeta.textContent = count > 0 ? `${count} online` : '';
	}

	function updateComposerState() {
		const canSend = connected && loggedInUser && activeChannel;
		el.messageInput.disabled = !canSend;
		el.sendBtn.disabled = !canSend;
		el.uploadBtn.disabled = !canSend;
		if (!activeChannel) {
			el.messageInput.placeholder = 'Join a channel to chat…';
		} else if (loggedInAdmin) {
			el.messageInput.placeholder = `Message #${activeChannel.replace(/^#/, '')}… (/kick user, /ping user)`;
		} else {
			el.messageInput.placeholder = `Message #${activeChannel.replace(/^#/, '')}…`;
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

	function renderMessages() {
		el.messages.innerHTML = '';
		if (!activeChannel) {
			el.emptyState.style.display = '';
			el.messages.appendChild(el.emptyState);
			return;
		}
		const data = ensureChannel(activeChannel);
		if (data.messages.length === 0) {
			const empty = document.createElement('div');
			empty.className = 'empty-state';
			empty.innerHTML = `<div class="glyph">#</div>Nobody has said anything in <strong>${escapeHtml(activeChannel)}</strong> yet.`;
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
			row.appendChild(body);
			el.messages.appendChild(row);
		}
		el.messages.scrollTop = el.messages.scrollHeight;
	}

	function pushMessage(channelName, item) {
		const data = ensureChannel(channelName);
		data.messages.push(item);
		if (channelName === activeChannel) {
			renderMessages();
		} else {
			data.unread += 1;
			renderChannelList();
		}
	}

	function pushSys(channelName, html, kind = 'sys') {
		pushMessage(channelName, { kind, html, time: new Date() });
	}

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
			setConnectionUI();
			el.connectBtn.disabled = false;
			renderChannelList();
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
								user: item.user,
								displayName: item.display_name,
								filename: item.filename,
								path: item.path,
								time: new Date(item.at),
							}
						: {
								kind: 'msg',
								user: item.user,
								displayName: item.display_name,
								text: item.text,
								time: new Date(item.at),
							},
				);
				data.messages = historyMessages.concat(data.messages);
				if (msg.channel === activeChannel) renderMessages();
				break;
			}
			case 'message': {
				pushMessage(msg.channel, {
					kind: 'msg',
					user: msg.user,
					displayName: msg.display_name,
					text: msg.text,
					time: msg.at ? new Date(msg.at) : new Date(),
				});
				break;
			}
			case 'image': {
				pushMessage(msg.channel, {
					kind: 'file',
					user: msg.user,
					displayName: msg.display_name,
					filename: msg.filename,
					path: msg.path,
					time: msg.at ? new Date(msg.at) : new Date(),
				});
				break;
			}
			case 'user_joined': {
				const data = ensureChannel(msg.channel);
				data.users.add(msg.user);
				if (msg.channel === activeChannel) updateChannelMeta();
				pushSys(
					msg.channel,
					`<span class="who">${escapeHtml(msg.display_name || msg.user)}</span> joined ${escapeHtml(msg.channel)}`,
				);
				break;
			}
			case 'user_left': {
				const data = ensureChannel(msg.channel);
				data.users.delete(msg.user);
				if (msg.channel === activeChannel) updateChannelMeta();
				pushSys(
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
			case 'info': {
				if (activeChannel)
					pushSys(activeChannel, escapeHtml(msg.message || 'Done.'));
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
				if (activeChannel) {
					pushSys(
						activeChannel,
						escapeHtml(msg.error || 'Unknown error'),
						'err',
					);
				} else {
					el.loginError.textContent = msg.error || 'Unknown error';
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

	el.messageInput.addEventListener('input', () => {
		el.messageInput.style.height = 'auto';
		el.messageInput.style.height =
			Math.min(el.messageInput.scrollHeight, 140) + 'px';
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
		if (!file || !connected || !loggedInUser || !activeChannel) return;
		if (file.size > MAX_FILE_BYTES) {
			pushSys(
				activeChannel,
				'File is too large. Maximum size is 1 GB.',
				'err',
			);
			return;
		}
		if (currentUpload) {
			pushSys(
				activeChannel,
				'An upload is already in progress. Wait for it to finish or cancel it.',
				'err',
			);
			return;
		}

		const uploadId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
		const channel = activeChannel;
		const socket = ws;
		const upload = { id: uploadId, cancelled: false };
		currentUpload = upload;
		setUploadProgress(0);

		try {
			socket.send(
				JSON.stringify({
					type: 'upload_start',
					upload_id: uploadId,
					channel,
					filename: file.name,
					size: file.size,
				}),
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
			pushSys(channel, escapeHtml(message), 'err');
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
	});

	function sendMessage() {
		if (!connected || !loggedInUser || !activeChannel) return;
		const text = el.messageInput.value.trim();
		if (!text) return;
		// Slash-commands (/kick, /ping, …) are just sent as normal chat text —
		// the server recognizes the leading "/" and checks admin rights itself,
		// so there's nothing special to do here.
		ws.send(
			JSON.stringify({ type: 'message', channel: activeChannel, text }),
		);
		el.messageInput.value = '';
		el.messageInput.style.height = 'auto';
	}

	// ---- init ----
	setConnectionUI();
	renderChannelList();
	renderMessages();
	updateComposerState();
})();
