// src/main.rs

use anyhow::{Context, Result};
use argon2::{
    Argon2, PasswordVerifier,
    password_hash::{PasswordHash, PasswordHasher, SaltString},
};
use axum::Router;
use axum::body::Body;
use axum::extract::ws::{CloseFrame, Message, WebSocket};
use axum::extract::{Path as AxumPath, State, WebSocketUpgrade};
use axum::http::{HeaderMap, HeaderValue, StatusCode, header};
use axum::response::{Html, IntoResponse, Response};
use axum::routing::get;
use axum::serve;
use clap::{Parser, Subcommand};
use futures::{sink::SinkExt, stream::StreamExt};
use mime_guess::from_path;
use rand::rngs::OsRng;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncSeekExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::mpsc;
use tokio_tungstenite::{connect_async, tungstenite::protocol::Message as WsMessage};
use tokio_util::io::ReaderStream;
use url::Url;

#[derive(Parser)]
#[command(
    name = "redphone",
    version,
    about = "Redphone chat server and terminal client"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    Server {
        #[arg(long, default_value = "127.0.0.1:9000")]
        bind: String,
        /// Base directory holding all server data: users.toml, config.toml,
        /// userspfps/ (profile pictures), images/ (uploads), and
        /// channel_history/ (persistent channel logs). There is no
        /// default — you must point the server at a directory explicitly,
        /// e.g. `redphone server --dir=/etc/redphone/`.
        #[arg(long)]
        dir: PathBuf,
    },
    Client {
        #[arg(long, default_value = "wss://clan.texturawasd.net/ws")]
        server: String,
        #[arg(long)]
        username: Option<String>,
        #[arg(long)]
        password: Option<String>,
        #[arg(long, default_value = "#general")]
        channel: String,
    },
    HashPassword {
        #[arg(long)]
        password: Option<String>,
    },
}

#[derive(Debug, Clone)]
struct UserRecord {
    password_hash: String,
    display_name: String,
    admin: bool,
}

#[derive(Debug, Clone)]
struct AppState {
    users: HashMap<String, UserRecord>,
    sessions: HashMap<String, String>,
    connection_users: HashMap<String, String>,
    channels: HashMap<String, HashSet<String>>,
    /// Configured channel names in the order they should be displayed
    /// (from config.toml's `spot` field). `channels` above is the source of
    /// truth for membership; this is just display order over the same set
    /// of fixed, admin-configured channel names — users can no longer
    /// create a channel just by joining an arbitrary name.
    channel_order: Vec<String>,
    /// Channels with `persistent = true` in config.toml. Messages/images
    /// posted to these are appended to an on-disk log (see
    /// channel_history_path) and replayed to everyone at login, so
    /// announcements survive a restart and reach people who were offline
    /// when they were posted.
    persistent_channels: HashSet<String>,
    /// In-memory cache of each persistent channel's history — loaded from
    /// disk at startup, appended to as new messages/images arrive, and
    /// replayed to every connection right after login.
    channel_history: HashMap<String, Vec<HistoryItem>>,
    connections: HashMap<String, mpsc::UnboundedSender<Message>>,
    /// Channels whose config.toml entry has `show-user-join-messages` set
    /// to true (or omitted — it defaults to true). "{user} joined
    /// {channel}" / "{user} left {channel}" notices are only broadcast for
    /// channels in this set.
    show_join_messages_channels: HashSet<String>,
    pfp_dir: PathBuf,
    /// Where uploaded images/files are stored, as `images_dir/<username>/<filename>`.
    images_dir: PathBuf,
    /// Where persistent channels' on-disk history logs live.
    history_dir: PathBuf,
    /// In-memory cache of DM history between two users, keyed by their
    /// usernames sorted alphabetically (see dm_pair_key) so each pair has
    /// exactly one entry no matter who messages whom first. Loaded lazily
    /// from disk the first time either side opens or sends into that
    /// conversation this run.
    dm_history: HashMap<(String, String), Vec<DmHistoryItem>>,
    /// Where per-pair DM conversation logs are persisted.
    dm_history_dir: PathBuf,
    /// Append-only reaction events. Current reaction state is reconstructed
    /// from this log at startup, so reactions survive restarts/relogins.
    reaction_history_path: PathBuf,
    /// Current reaction state, keyed by message id, then emoji, then the set
    /// of usernames who reacted with it. The state is reconstructed from the
    /// append-only reaction event log at startup.
    reactions: HashMap<String, HashMap<String, HashSet<String>>>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
struct ReactionHistoryItem {
    message_id: String,
    emoji: String,
    user: String,
    display_name: String,
    added: bool,
}

#[derive(Deserialize)]
struct Config {
    users: Vec<UserConfig>,
}

#[derive(Deserialize)]
struct UserConfig {
    name: String,
    password_hash: String,
    /// Display name chosen by the user. Falls back to `name` when omitted,
    /// so existing users.toml files without this field keep working.
    #[serde(default)]
    display_name: Option<String>,
    /// Whether this user is an admin. Defaults to false so existing
    /// users.toml files without this field keep working.
    #[serde(default)]
    admin: bool,
}

/// Parsed shape of config.toml: an ordered, fixed list of channels. Channels
/// are no longer created ad hoc by whoever joins them first — this file is
/// the single source of truth for which channels exist and what order they
/// show up in.
#[derive(Deserialize)]
struct ChannelsFile {
    #[serde(rename = "channel")]
    channels: Vec<ChannelConfig>,
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize, Clone)]
struct ChannelConfig {
    name: String,
    spot: i64,
    /// If true, messages posted here are saved to disk and replayed to
    /// everyone at login — good for announcement-style channels. Defaults
    /// to false (the normal, ephemeral behavior) so existing config.toml
    /// files without this field keep working.
    #[serde(default)]
    persistent: bool,
    /// If false, "{user} joined {channel}" / "{user} left {channel}"
    /// notices are not broadcast for this channel. Defaults to true so
    /// existing config.toml files without this field keep working.
    #[serde(rename = "show-user-join-messages", default = "default_true")]
    show_user_join_messages: bool,
}

/// One saved message or image in a persistent channel's history.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum HistoryItem {
    Message {
        #[serde(default = "gen_history_id")]
        id: String,
        user: String,
        display_name: String,
        text: String,
        at: u64,
        #[serde(default)]
        reply_to: Option<String>,
    },
    Image {
        #[serde(default = "gen_history_id")]
        id: String,
        user: String,
        display_name: String,
        filename: String,
        path: String,
        at: u64,
    },
}

/// Fallback for `id` when deserializing history lines written before the
/// reactions/reply feature added the field. Each such line gets a fresh id
/// generated at load time rather than being rejected as malformed — those
/// old messages just won't have any reactions to reattach.
fn gen_history_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// One saved item in a DM conversation's on-disk log — a text message or
/// an image, mirroring HistoryItem above. Unlike channels, every DM
/// conversation is persisted — there's no per-conversation opt-in, since
/// the whole point of a DM thread is that it's there when you come back
/// to it.
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum DmHistoryItem {
    Message {
        #[serde(default = "gen_history_id")]
        id: String,
        from: String,
        to: String,
        text: String,
        at: u64,
        #[serde(default)]
        reply_to: Option<String>,
    },
    Image {
        #[serde(default = "gen_history_id")]
        id: String,
        from: String,
        to: String,
        filename: String,
        path: String,
        at: u64,
    },
}

/// One entry in the DM tab's user list: who they are and whether they're
/// currently connected, so the client can show an online/offline dot.
#[derive(Serialize, Deserialize, Clone, Debug)]
struct DmUserEntry {
    user: String,
    display_name: String,
    online: bool,
}

#[derive(Serialize, Deserialize, Debug)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ClientMessage {
    Login {
        username: String,
        password: String,
    },
    Join {
        channel: String,
    },
    Message {
        channel: String,
        text: String,
        /// Id of the message this is quoting/replying to, if any.
        #[serde(default)]
        reply_to: Option<String>,
    },
    /// Opens a DM conversation with `with` — the server replies with
    /// DmHistory. Mirrors Join, but for a 1:1 conversation instead of a
    /// channel: it doesn't change any membership, it just triggers a
    /// history replay for this connection.
    OpenDm {
        with: String,
    },
    Dm {
        to: String,
        text: String,
        #[serde(default)]
        reply_to: Option<String>,
    },
    UploadStart {
        upload_id: String,
        channel: String,
        filename: String,
        size: u64,
    },
    /// Same idea as UploadStart, but the destination is a DM conversation
    /// instead of a channel. Kept as a separate variant (rather than
    /// making `channel` optional) so the two upload flows can't be
    /// confused for each other on the wire.
    DmUploadStart {
        upload_id: String,
        to: String,
        filename: String,
        size: u64,
    },
    UploadEnd {
        upload_id: String,
    },
    UploadCancel {
        upload_id: String,
    },
    /// Sent while actively typing in a channel's composer. Fire-and-forget,
    /// throttled client-side — the server just relays it on, it keeps no
    /// state about who's "currently typing".
    TypingChannel {
        channel: String,
    },
    /// Same idea as TypingChannel, for a DM conversation.
    TypingDm {
        to: String,
    },
    /// Toggles the caller's reaction with `emoji` on `message_id` in a
    /// channel — reacting again with the same emoji removes it.
    ReactChannel {
        channel: String,
        message_id: String,
        emoji: String,
    },
    /// Same idea as ReactChannel, for a message in a DM conversation.
    ReactDm {
        with: String,
        message_id: String,
        emoji: String,
    },
    Logout,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(tag = "type", rename_all = "snake_case")]
enum ServerMessage {
    LoginOk {
        user: String,
        display_name: String,
        admin: bool,
    },
    LoginError {
        error: String,
    },
    /// The fixed, ordered set of channels from config.toml, sent right
    /// after a successful login so the client can render the full sidebar
    /// immediately instead of only ever showing channels it happens to
    /// have joined.
    ChannelList {
        channels: Vec<String>,
    },
    /// Every other registered user, for the DM tab's contact list — sent
    /// right after ChannelList. `online` reflects who's connected right
    /// now; Presence keeps it current afterwards.
    UserList {
        users: Vec<DmUserEntry>,
    },
    /// A user's connection count crossed zero in either direction. Lets
    /// the DM tab update its online/offline dot live without polling.
    Presence {
        user: String,
        online: bool,
    },
    /// Backlog for a persistent channel, sent once right after ChannelList
    /// for every channel with `persistent = true` — so announcements are
    /// visible even if they were posted before this login, or while the
    /// user was offline.
    History {
        channel: String,
        items: Vec<HistoryItem>,
    },
    /// Backlog for a DM conversation, sent in reply to OpenDm.
    DmHistory {
        with: String,
        items: Vec<DmHistoryItem>,
    },
    Joined {
        channel: String,
    },
    Message {
        id: String,
        channel: String,
        user: String,
        display_name: String,
        text: String,
        at: u64,
        #[serde(default)]
        reply_to: Option<String>,
    },
    Image {
        id: String,
        channel: String,
        user: String,
        display_name: String,
        filename: String,
        path: String,
        at: u64,
    },
    /// A DM, delivered to both the sender's own connection(s) (so it shows
    /// up in their own thread) and the recipient's, if they're online.
    /// Always persisted regardless of who's currently connected — see
    /// DmHistoryItem.
    Dm {
        id: String,
        from: String,
        from_display_name: String,
        to: String,
        text: String,
        at: u64,
        #[serde(default)]
        reply_to: Option<String>,
    },
    /// An image/file sent in a DM, delivered the same way as Dm above.
    DmImage {
        id: String,
        from: String,
        from_display_name: String,
        to: String,
        filename: String,
        path: String,
        at: u64,
    },
    UserJoined {
        channel: String,
        user: String,
        display_name: String,
    },
    UserLeft {
        channel: String,
        user: String,
        display_name: String,
    },
    Error {
        error: String,
    },
    /// Non-error feedback for the person who issued a command (e.g. a
    /// "/kick" or "/ping" confirmation), so success looks different from a
    /// failure in the UI.
    Info {
        message: String,
    },
    /// Sent to a connection right before the server force-closes it in
    /// response to "/kick", so the person sees *why* they were logged out
    /// instead of just going dark.
    Kicked {
        by: String,
    },
    /// A targeted, highlighted notice from "/ping" — delivered only to the
    /// named user's connection(s), never broadcast to the whole channel.
    Ping {
        channel: String,
        from_user: String,
        from_display_name: String,
        text: String,
    },
    /// Someone is typing. `channel` is Some for a channel, None for a DM
    /// (in which case this was sent only to the DM partner, so there's no
    /// ambiguity about which thread it belongs to). Purely transient — the
    /// client is expected to auto-expire it a few seconds after the last
    /// one for a given user/thread.
    Typing {
        channel: Option<String>,
        user: String,
        display_name: String,
    },
    /// A reaction was added or removed on a message. `added` distinguishes
    /// the two so the client can toggle its local tally without needing to
    /// re-fetch anything.
    Reaction {
        message_id: String,
        emoji: String,
        user: String,
        display_name: String,
        added: bool,
    },
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    match cli.command {
        Command::Server { bind, dir } => run_server(bind, dir).await,
        Command::Client {
            server,
            username,
            password,
            channel,
        } => run_client(server, username, password, channel).await,
        Command::HashPassword { password } => {
            let password = match password {
                Some(p) => p,
                None => ask("password")?,
            };
            let hash = hash_password(&password)?;
            println!("{}", hash);
            Ok(())
        }
    }
}

async fn run_server(bind: String, dir: PathBuf) -> Result<()> {
    if !dir.is_dir() {
        anyhow::bail!(
            "--dir {} does not exist or is not a directory — create it first \
             and put users.toml and config.toml inside it",
            dir.display()
        );
    }

    // Every path the server touches — config, uploaded images, profile
    // pictures, persistent channel history — lives under this one base
    // directory. There's deliberately no default for `dir` (see Cli); the
    // operator always says explicitly where a given server's data lives,
    // e.g. `redphone server --dir=/etc/redphone/`.
    let config_path = dir.join("users.toml");
    let channels_config_path = dir.join("config.toml");
    let pfp_dir = dir.join("userspfps");
    let images_dir = dir.join("images");
    let history_dir = dir.join("channel_history");
    let dm_history_dir = dir.join("dm_history");
    let reaction_history_path = dir.join("reactions.jsonl");

    fs::create_dir_all(&pfp_dir)
        .with_context(|| format!("creating pfp directory {}", pfp_dir.display()))?;
    fs::create_dir_all(&images_dir)
        .with_context(|| format!("creating images directory {}", images_dir.display()))?;
    fs::create_dir_all(&history_dir).with_context(|| {
        format!(
            "creating channel_history directory {}",
            history_dir.display()
        )
    })?;
    fs::create_dir_all(&dm_history_dir)
        .with_context(|| format!("creating dm_history directory {}", dm_history_dir.display()))?;

    let config_text = fs::read_to_string(&config_path)
        .with_context(|| format!("reading config file {}", config_path.display()))?;
    let config: Config = toml::from_str(&config_text)
        .map_err(|err| anyhow::anyhow!("parsing users config: {}", err))?;

    let users = config
        .users
        .into_iter()
        .map(|u| {
            let display_name = u.display_name.unwrap_or_else(|| u.name.clone());
            (
                u.name,
                UserRecord {
                    password_hash: u.password_hash,
                    display_name,
                    admin: u.admin,
                },
            )
        })
        .collect();

    let channels_text = fs::read_to_string(&channels_config_path).with_context(|| {
        format!(
            "reading channels config file {}",
            channels_config_path.display()
        )
    })?;
    let channels_file: ChannelsFile = toml::from_str(&channels_text)
        .map_err(|err| anyhow::anyhow!("parsing channels config: {}", err))?;

    let mut channel_configs = channels_file.channels;
    if channel_configs.is_empty() {
        anyhow::bail!(
            "{} defines no channels — add at least one [[channel]]",
            channels_config_path.display()
        );
    }
    channel_configs.sort_by_key(|c| c.spot);

    let mut channel_order = Vec::with_capacity(channel_configs.len());
    let mut channels = HashMap::with_capacity(channel_configs.len());
    let mut persistent_channels = HashSet::new();
    let mut show_join_messages_channels = HashSet::new();
    for cfg in channel_configs {
        let name = cfg.name.trim();
        if name.is_empty() {
            continue;
        }
        // Channels are addressed with a leading "#" throughout the wire
        // protocol and UI (e.g. "#general"); accept either form in
        // config.toml and normalize it here so the rest of the app only
        // ever has to deal with one convention.
        let name = if name.starts_with('#') {
            name.to_string()
        } else {
            format!("#{}", name)
        };
        if channels.contains_key(&name) {
            continue; // duplicate name in config — keep the first `spot`
        }
        channel_order.push(name.clone());
        channels.insert(name.clone(), HashSet::new());
        if cfg.persistent {
            persistent_channels.insert(name.clone());
        }
        if cfg.show_user_join_messages {
            show_join_messages_channels.insert(name);
        }
    }

    // Load any existing on-disk history for persistent channels so it
    // survives a server restart.
    let mut channel_history: HashMap<String, Vec<HistoryItem>> = HashMap::new();
    if !persistent_channels.is_empty() {
        for name in &persistent_channels {
            let path = channel_history_path(&history_dir, name);
            let Ok(contents) = fs::read_to_string(&path) else {
                continue; // no history yet for this channel — that's fine
            };
            let mut items = Vec::new();
            for (line_no, line) in contents.lines().enumerate() {
                if line.trim().is_empty() {
                    continue;
                }
                match serde_json::from_str::<HistoryItem>(line) {
                    Ok(item) => items.push(item),
                    Err(err) => eprintln!(
                        "warning: skipping malformed history line {}:{}: {}",
                        path.display(),
                        line_no + 1,
                        err
                    ),
                }
            }
            channel_history.insert(name.clone(), items);
        }
    }

    // Reconstruct reaction state from the append-only event log. This is
    // deliberately separate from message history so reactions can be
    // restored for both persistent channels and DMs without changing the
    // on-disk message format.
    let mut reactions: HashMap<String, HashMap<String, HashSet<String>>> = HashMap::new();
    if let Ok(contents) = fs::read_to_string(&reaction_history_path) {
        for (line_no, line) in contents.lines().enumerate() {
            if line.trim().is_empty() {
                continue;
            }
            match serde_json::from_str::<ReactionHistoryItem>(line) {
                Ok(event) => {
                    let emojis = reactions.entry(event.message_id).or_default();
                    let users = emojis.entry(event.emoji).or_default();
                    if event.added {
                        users.insert(event.user);
                    } else {
                        users.remove(&event.user);
                        if users.is_empty() {
                            // The empty emoji entry is cleaned below.
                        }
                    }
                    emojis.retain(|_, users| !users.is_empty());
                    if emojis.is_empty() {
                        // Keep the map tidy; the outer entry is removed below.
                    }
                }
                Err(err) => eprintln!(
                    "warning: skipping malformed reaction history line {}:{}: {}",
                    reaction_history_path.display(),
                    line_no + 1,
                    err
                ),
            }
        }
        reactions.retain(|_, emojis| !emojis.is_empty());
    }

    let state = Arc::new(Mutex::new(AppState {
        users,
        sessions: HashMap::new(),
        connection_users: HashMap::new(),
        channels,
        channel_order,
        persistent_channels,
        channel_history,
        connections: HashMap::new(),
        show_join_messages_channels,
        pfp_dir,
        images_dir,
        history_dir,
        dm_history: HashMap::new(),
        dm_history_dir,
        reaction_history_path,
        reactions,
    }));

    let app = Router::new()
        .route("/", get(index))
        .route("/app.css", get(app_css))
        .route("/chat/app.css", get(app_css))
        .route("/app.js", get(app_js))
        .route("/chat/app.js", get(app_js))
        .route("/ws", get(ws_handler))
        .route("/chat/ws", get(ws_handler))
        .route("/pfp/:username", get(pfp_handler))
        .route("/chat/pfp/:username", get(pfp_handler))
        .route("/images/:username/:filename", get(image_handler))
        .route("/chat/images/:username/:filename", get(image_handler))
        .with_state(state);

    let addr: SocketAddr = bind.parse().context("parse bind address")?;
    let listener = TcpListener::bind(addr).await.context("binding listener")?;
    println!("Redphone server listening on http://{}", addr);
    serve(listener, app.into_make_service())
        .await
        .context("starting server")?;
    Ok(())
}

async fn run_client(
    server: String,
    username: Option<String>,
    password: Option<String>,
    channel: String,
) -> Result<()> {
    let url = Url::parse(&server).context("parse server URL")?;
    let (ws_stream, _) = connect_async(url).await.context("connect to server")?;
    println!("Connected to server {}", server);

    let (mut write, mut read) = ws_stream.split();
    let username = match username {
        Some(name) => name,
        None => ask("username")?,
    };
    let password = match password {
        Some(pass) => pass,
        None => ask("password")?,
    };

    let login = ClientMessage::Login {
        username: username.clone(),
        password,
    };
    write
        .send(WsMessage::Text(serde_json::to_string(&login)?))
        .await?;

    let join_msg = ClientMessage::Join {
        channel: channel.clone(),
    };
    write
        .send(WsMessage::Text(serde_json::to_string(&join_msg)?))
        .await?;

    println!("Logged in as {} and joined {}", username, channel);
    println!("Type message text and press Enter. Use /join <channel> or /quit.");

    let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();
    tokio::spawn(async move {
        let stdin = BufReader::new(tokio::io::stdin());
        let mut lines = stdin.lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let _ = stdin_tx.send(line);
        }
    });

    let mut active_channel = channel;

    loop {
        tokio::select! {
            msg = read.next() => {
                match msg {
                    Some(Ok(WsMessage::Text(text))) => {
                        if let Ok(event) = serde_json::from_str::<ServerMessage>(&text) {
                            print_server_message(event);
                        } else {
                            println!("*** raw event: {}", text);
                        }
                    }
                    Some(Ok(_)) => {}
                    Some(Err(err)) => {
                        println!("*** WebSocket error: {}", err);
                        break;
                    }
                    None => {
                        println!("*** Server closed connection");
                        break;
                    }
                }
            }
            Some(line) = stdin_rx.recv() => {
                let line = line.trim();
                if line.is_empty() {
                    continue;
                }
                if line == "/quit" {
                    println!("Quitting");
                    break;
                }
                if let Some(channel_name) = line.strip_prefix("/join ") {
                    let join_msg = ClientMessage::Join { channel: channel_name.to_string() };
                    write.send(WsMessage::Text(serde_json::to_string(&join_msg)?)).await?;
                    active_channel = channel_name.to_string();
                    continue;
                }
                let chat = ClientMessage::Message {
                    channel: active_channel.clone(),
                    text: line.to_string(),
                    reply_to: None,
                };
                write.send(WsMessage::Text(serde_json::to_string(&chat)?)).await?;
            }
        }
    }

    Ok(())
}

fn ask(prompt: &str) -> Result<String> {
    println!("{}:", prompt);
    let mut input = String::new();
    std::io::stdin()
        .read_line(&mut input)
        .context("reading user input")?;
    Ok(input.trim().to_string())
}

fn hash_password(password: &str) -> Result<String> {
    let salt = SaltString::generate(&mut OsRng);
    let hash = Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map_err(|err| anyhow::anyhow!("hashing password: {}", err))?;
    Ok(hash.to_string())
}

fn print_server_message(message: ServerMessage) {
    match message {
        ServerMessage::LoginOk {
            user,
            display_name,
            admin,
        } => {
            let who = if display_name == user {
                user
            } else {
                format!("{} ({})", user, display_name)
            };
            if admin {
                println!("*** logged in as {} [admin]", who);
            } else {
                println!("*** logged in as {}", who);
            }
        }
        ServerMessage::LoginError { error } => {
            println!("*** login failed: {}", error);
        }
        ServerMessage::ChannelList { channels } => {
            println!("*** available channels: {}", channels.join(", "));
        }
        ServerMessage::UserList { users } => {
            let names: Vec<String> = users
                .iter()
                .map(|u| {
                    format!(
                        "{}{}",
                        u.display_name,
                        if u.online { " (online)" } else { "" }
                    )
                })
                .collect();
            println!("*** users: {}", names.join(", "));
        }
        ServerMessage::Presence { user, online } => {
            println!(
                "*** {} is now {}",
                user,
                if online { "online" } else { "offline" }
            );
        }
        ServerMessage::History { channel, items } => {
            println!("*** {} history ({} messages):", channel, items.len());
            for item in items {
                match item {
                    HistoryItem::Message {
                        display_name, text, ..
                    } => {
                        println!("  [{}] {}: {}", channel, display_name, text);
                    }
                    HistoryItem::Image {
                        display_name,
                        filename,
                        ..
                    } => {
                        println!(
                            "  [{}] {} sent an image: {}",
                            channel, display_name, filename
                        );
                    }
                }
            }
        }
        ServerMessage::Joined { channel } => {
            println!("*** joined {}", channel);
        }
        ServerMessage::DmHistory { with, items } => {
            println!("*** DM history with {} ({} messages):", with, items.len());
            for item in items {
                match item {
                    DmHistoryItem::Message { from, text, .. } => {
                        println!("  [dm:{}] {}: {}", with, from, text);
                    }
                    DmHistoryItem::Image { from, filename, .. } => {
                        println!("  [dm:{}] {} sent an image: {}", with, from, filename);
                    }
                }
            }
        }
        ServerMessage::Dm {
            from,
            from_display_name,
            text,
            ..
        } => {
            println!("[dm:{}] {}: {}", from, from_display_name, text);
        }
        ServerMessage::DmImage {
            from,
            from_display_name,
            filename,
            ..
        } => {
            println!(
                "[dm:{}] {} sent an image: {}",
                from, from_display_name, filename
            );
        }
        ServerMessage::Message {
            channel,
            display_name,
            text,
            ..
        } => {
            println!("[{}] {}: {}", channel, display_name, text);
        }
        ServerMessage::Image {
            channel,
            display_name,
            filename,
            ..
        } => {
            println!("[{}] {} sent an image: {}", channel, display_name, filename);
        }
        ServerMessage::UserJoined {
            channel,
            display_name,
            ..
        } => {
            println!("*** {} joined {}", display_name, channel);
        }
        ServerMessage::UserLeft {
            channel,
            display_name,
            ..
        } => {
            println!("*** {} left {}", display_name, channel);
        }
        ServerMessage::Error { error } => {
            println!("*** error: {}", error);
        }
        ServerMessage::Info { message } => {
            println!("*** {}", message);
        }
        ServerMessage::Kicked { by } => {
            println!("*** you were kicked by {} — disconnecting", by);
        }
        ServerMessage::Ping {
            channel,
            from_display_name,
            text,
            ..
        } => {
            println!(
                "*** [{}] PING from {}: {}",
                channel, from_display_name, text
            );
        }
        ServerMessage::Typing {
            channel,
            display_name,
            ..
        } => match channel {
            Some(channel) => println!("*** {} is typing in {}...", display_name, channel),
            None => println!("*** {} is typing...", display_name),
        },
        ServerMessage::Reaction {
            emoji,
            display_name,
            added,
            ..
        } => {
            println!(
                "*** {} {} {}",
                display_name,
                if added { "reacted" } else { "removed reaction" },
                emoji
            );
        }
    }
}

async fn index() -> impl IntoResponse {
    Html(include_str!("../static/index.html"))
}

async fn app_css() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/css; charset=utf-8")],
        include_str!("../static/app.css"),
    )
}

async fn app_js() -> impl IntoResponse {
    (
        [(
            header::CONTENT_TYPE,
            "application/javascript; charset=utf-8",
        )],
        include_str!("../static/app.js"),
    )
}

fn content_type_for_path(path: &Path) -> String {
    from_path(path).first_or_octet_stream().to_string()
}

/// Result of interpreting a client's `Range` header against a known file size.
enum RangeRequest {
    /// No (usable) Range header — serve the whole file.
    None,
    /// A single satisfiable byte range, inclusive on both ends.
    Satisfiable(u64, u64),
    /// A syntactically valid range that doesn't fit the file (start past EOF).
    Unsatisfiable,
}

/// Parses a `Range: bytes=...` header value against `file_size`. Only a
/// single range is supported (browsers only ever send one when seeking
/// video/audio); anything else — multiple ranges, garbage syntax — falls
/// back to `None` so the caller just serves the full file, which is always
/// a spec-compliant response to a Range request.
fn parse_range(header_value: &str, file_size: u64) -> RangeRequest {
    let Some(spec) = header_value.strip_prefix("bytes=") else {
        return RangeRequest::None;
    };
    if spec.contains(',') || file_size == 0 {
        return RangeRequest::None;
    }

    let mut parts = spec.splitn(2, '-');
    let start_str = parts.next().unwrap_or("").trim();
    let end_str = parts.next().unwrap_or("").trim();

    if start_str.is_empty() {
        // Suffix range, e.g. "bytes=-500" = last 500 bytes.
        let Ok(suffix_len) = end_str.parse::<u64>() else {
            return RangeRequest::None;
        };
        if suffix_len == 0 {
            return RangeRequest::Unsatisfiable;
        }
        let start = file_size.saturating_sub(suffix_len);
        return RangeRequest::Satisfiable(start, file_size - 1);
    }

    let Ok(start) = start_str.parse::<u64>() else {
        return RangeRequest::None;
    };
    if start >= file_size {
        return RangeRequest::Unsatisfiable;
    }
    let end = if end_str.is_empty() {
        file_size - 1
    } else {
        match end_str.parse::<u64>() {
            Ok(e) => e.min(file_size - 1),
            Err(_) => return RangeRequest::None,
        }
    };
    if end < start {
        return RangeRequest::Unsatisfiable;
    }
    RangeRequest::Satisfiable(start, end)
}

async fn image_handler(
    AxumPath((username, filename)): AxumPath<(String, String)>,
    State(state): State<Arc<Mutex<AppState>>>,
    headers: HeaderMap,
) -> Response {
    let safe = !username.is_empty()
        && username
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        && !filename.is_empty()
        && Path::new(&filename).components().count() == 1
        && !filename.contains('\0');
    if !safe {
        return StatusCode::BAD_REQUEST.into_response();
    }

    let images_dir = {
        let state = state.lock().unwrap();
        state.images_dir.clone()
    };
    let path = images_dir.join(&username).join(&filename);

    let file_size = match tokio::fs::metadata(&path).await {
        Ok(meta) => meta.len(),
        Err(_) => return StatusCode::NOT_FOUND.into_response(),
    };

    let content_type = HeaderValue::from_str(&content_type_for_path(&path))
        .unwrap_or_else(|_| HeaderValue::from_static("application/octet-stream"));

    let range = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(|v| parse_range(v, file_size))
        .unwrap_or(RangeRequest::None);

    match range {
        RangeRequest::Unsatisfiable => Response::builder()
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::CONTENT_RANGE, format!("bytes */{}", file_size))
            .body(Body::empty())
            .unwrap(),
        RangeRequest::Satisfiable(start, end) => {
            let mut file = match tokio::fs::File::open(&path).await {
                Ok(f) => f,
                Err(_) => return StatusCode::NOT_FOUND.into_response(),
            };
            if file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
                return StatusCode::INTERNAL_SERVER_ERROR.into_response();
            }
            let len = end - start + 1;
            let stream = ReaderStream::new(file.take(len));
            Response::builder()
                .status(StatusCode::PARTIAL_CONTENT)
                .header(header::CONTENT_TYPE, content_type)
                .header(header::CONTENT_LENGTH, len)
                .header(
                    header::CONTENT_RANGE,
                    format!("bytes {}-{}/{}", start, end, file_size),
                )
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CACHE_CONTROL, "public, max-age=300")
                .body(Body::from_stream(stream))
                .unwrap()
        }
        RangeRequest::None => {
            let file = match tokio::fs::File::open(&path).await {
                Ok(f) => f,
                Err(_) => return StatusCode::NOT_FOUND.into_response(),
            };
            let stream = ReaderStream::new(file);
            Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, content_type)
                .header(header::CONTENT_LENGTH, file_size)
                .header(header::ACCEPT_RANGES, "bytes")
                .header(header::CACHE_CONTROL, "public, max-age=300")
                .body(Body::from_stream(stream))
                .unwrap()
        }
    }
}

async fn pfp_handler(
    AxumPath(username): AxumPath<String>,
    State(state): State<Arc<Mutex<AppState>>>,
) -> impl IntoResponse {
    // `username` is a plain username with no extension — the server figures
    // out which image format (if any) is on disk for that user. Validated to
    // rule out path traversal and anything other than a plain user id.
    let safe = !username.is_empty()
        && username
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if !safe {
        return Err(StatusCode::BAD_REQUEST);
    }

    let pfp_dir = {
        let state = state.lock().unwrap();
        state.pfp_dir.clone()
    };

    if let Ok(mut entries) = tokio::fs::read_dir(&pfp_dir).await {
        while let Ok(Some(entry)) = entries.next_entry().await {
            let file_name = entry.file_name().to_string_lossy().to_string();
            if file_name.starts_with(&format!("{}.", username)) {
                let path = entry.path();
                if let Ok(bytes) = tokio::fs::read(&path).await {
                    let content_type = HeaderValue::from_str(&content_type_for_path(&path))
                        .expect("content type should be a valid header value");
                    return Ok((
                        [
                            (header::CONTENT_TYPE, content_type),
                            (
                                header::CACHE_CONTROL,
                                HeaderValue::from_static("public, max-age=300"),
                            ),
                        ],
                        bytes,
                    ));
                }
            }
        }
    }
    Err(StatusCode::NOT_FOUND)
}

// Files are uploaded in small chunks as raw binary WebSocket frames (see
// ActiveUpload / UploadStart / UploadEnd), not as one giant base64 message,
// so a single frame is at most one chunk (~1 MB) or a small JSON control
// message. This cap just needs comfortable headroom over that — it's not
// related to the overall (up to 1 GB) file size limit, which is enforced
// separately via MAX_UPLOAD_BYTES as chunks stream in.
const MAX_WS_MESSAGE_BYTES: usize = 8 * 1024 * 1024;

async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<Mutex<AppState>>>,
) -> impl IntoResponse {
    ws.max_message_size(MAX_WS_MESSAGE_BYTES)
        .max_frame_size(MAX_WS_MESSAGE_BYTES)
        .on_upgrade(|socket| handle_socket(socket, state))
}

// Server-side ceiling on upload size, independent of whatever the client
// enforces (a client-side check can always be bypassed).
const MAX_UPLOAD_BYTES: u64 = 1024 * 1024 * 1024; // 1 GiB

/// Where a chunked upload ends up once it's finished — a channel post or a
/// DM. Purely server-internal bookkeeping, not sent over the wire (the
/// client already knows which of UploadStart/DmUploadStart it sent).
enum UploadTarget {
    Channel(String),
    Dm(String),
}

/// Tracks a single in-progress chunked upload for one WebSocket connection.
/// Chunks arrive as raw binary frames and are streamed straight to disk as
/// they come in, so memory use stays bounded to one chunk regardless of the
/// overall file size.
struct ActiveUpload {
    upload_id: String,
    target: UploadTarget,
    filename: String,
    display_name: String,
    user: String,
    expected_size: u64,
    received: u64,
    file: tokio::fs::File,
    path: PathBuf,
}

/// Writes one incoming binary frame to whichever upload is currently active
/// on this connection. Returns an error (and aborts/cleans up the upload)
/// if there's no upload in progress or the client sends more data than it
/// declared in `upload_start`.
async fn handle_upload_chunk(
    active_upload: &mut Option<ActiveUpload>,
    chunk: Vec<u8>,
) -> Result<()> {
    let upload = active_upload
        .as_mut()
        .context("received file data with no upload in progress")?;

    let new_total = upload.received + chunk.len() as u64;
    if new_total > upload.expected_size {
        let path = upload.path.clone();
        *active_upload = None;
        let _ = tokio::fs::remove_file(&path).await;
        anyhow::bail!("upload exceeded declared size");
    }

    upload
        .file
        .write_all(&chunk)
        .await
        .context("writing upload chunk")?;
    upload.received = new_total;
    Ok(())
}

async fn handle_socket(stream: WebSocket, state: Arc<Mutex<AppState>>) {
    let (mut sender, mut receiver) = stream.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Message>();
    let id = uuid::Uuid::new_v4().to_string();

    {
        let mut state = state.lock().unwrap();
        state.connections.insert(id.clone(), tx);
    }

    let mut user_name: Option<String> = None;
    let mut joined_channels = HashSet::new();
    let mut active_upload: Option<ActiveUpload> = None;

    let send_task = tokio::spawn(async move {
        while let Some(message) = rx.recv().await {
            if sender.send(message).await.is_err() {
                break;
            }
        }
    });

    while let Some(Ok(message)) = receiver.next().await {
        match message {
            Message::Text(text) => match serde_json::from_str::<ClientMessage>(&text) {
                Ok(client_msg) => {
                    if let Err(err) = process_client_message(
                        &id,
                        &mut user_name,
                        &mut joined_channels,
                        &mut active_upload,
                        client_msg,
                        &state,
                    )
                    .await
                    {
                        send_error(&id, &state, err.to_string()).await;
                    }
                }
                Err(err) => {
                    send_error(&id, &state, format!("invalid json: {}", err)).await;
                }
            },
            Message::Binary(bytes) => {
                if let Err(err) = handle_upload_chunk(&mut active_upload, bytes).await {
                    send_error(&id, &state, err.to_string()).await;
                    active_upload = None;
                }
            }
            _ => {}
        }
    }

    // If the connection drops mid-upload, don't leave a half-written file
    // behind.
    if let Some(upload) = active_upload.take() {
        drop(upload.file);
        let _ = tokio::fs::remove_file(&upload.path).await;
    }

    let username = user_name.clone();
    let channels = joined_channels.clone();

    {
        let mut state = state.lock().unwrap();
        state.connections.remove(&id);
        state.connection_users.remove(&id);
        if let Some(user) = username {
            state.sessions.retain(|_, v| v != &user);
            leave_all_channels(&mut state, &user, &channels);
            broadcast_all(
                &state,
                &ServerMessage::Presence {
                    user,
                    online: false,
                },
            );
        }
    }

    let _ = send_task.await;
}

async fn process_client_message(
    id: &str,
    user_name: &mut Option<String>,
    joined_channels: &mut HashSet<String>,
    active_upload: &mut Option<ActiveUpload>,
    message: ClientMessage,
    state: &Arc<Mutex<AppState>>,
) -> Result<()> {
    match message {
        ClientMessage::Login { username, password } => {
            let mut state = state.lock().unwrap();
            if state.connection_users.contains_key(id) {
                send_to(
                    id,
                    &state,
                    ServerMessage::LoginError {
                        error: "already logged in".into(),
                    },
                );
                return Ok(());
            }
            let record = state.users.get(&username).context("unknown user")?;
            let parsed_hash = PasswordHash::new(&record.password_hash)
                .map_err(|err| anyhow::anyhow!("invalid stored password hash: {}", err))?;
            Argon2::default()
                .verify_password(password.as_bytes(), &parsed_hash)
                .map_err(|err| anyhow::anyhow!("invalid username or password: {}", err))?;
            let display_name = record.display_name.clone();
            let admin = record.admin;

            // Only one active login per account — boot whatever session(s)
            // are already logged in as this user before establishing the
            // new one, same mechanism as an admin's "/kick".
            let existing_conns = connections_for_user(&state, &username);
            for conn_id in &existing_conns {
                kick_connection(&state, conn_id, "a new login".to_string());
            }

            let session = SaltString::generate(&mut OsRng).as_str().to_string();
            state.sessions.insert(session, username.clone());
            state
                .connection_users
                .insert(id.to_string(), username.clone());
            user_name.replace(username.clone());

            // Silently make the user a member of every configured channel
            // so they receive messages/unread badges in the background.
            // This is deliberately quiet — no broadcast, no per-channel ack
            // — the "X joined #channel" announcement only fires later, when
            // the user actually opens a channel (see ClientMessage::Join).
            let channel_names = state.channel_order.clone();
            for name in &channel_names {
                if let Some(members) = state.channels.get_mut(name) {
                    members.insert(username.clone());
                }
            }

            send_to(
                id,
                &state,
                ServerMessage::LoginOk {
                    user: username.clone(),
                    display_name,
                    admin,
                },
            );
            // Let the client know the full, fixed channel roster right
            // away so it can render the sidebar without needing to guess
            // or discover channels by name.
            send_to(
                id,
                &state,
                ServerMessage::ChannelList {
                    channels: state.channel_order.clone(),
                },
            );
            // Every other registered user, for the DM tab's contact list,
            // with each one's current online status.
            let online: HashSet<String> = state.connection_users.values().cloned().collect();
            let dm_users: Vec<DmUserEntry> = state
                .users
                .keys()
                .filter(|name| name.as_str() != username.as_str())
                .map(|name| DmUserEntry {
                    user: name.clone(),
                    display_name: display_name_of(&state, name),
                    online: online.contains(name),
                })
                .collect();
            send_to(id, &state, ServerMessage::UserList { users: dm_users });
            // Replay backlog for persistent channels — this happens while
            // we still hold the lock from the silent-subscribe step above,
            // so it's a clean snapshot of "everything posted before this
            // login" with no chance of a concurrent live message sneaking
            // in between the snapshot and this send.
            for channel_name in &state.channel_order {
                if state.persistent_channels.contains(channel_name) {
                    let items = state
                        .channel_history
                        .get(channel_name)
                        .cloned()
                        .unwrap_or_default();
                    send_to(
                        id,
                        &state,
                        ServerMessage::History {
                            channel: channel_name.clone(),
                            items: items.clone(),
                        },
                    );
                    send_reactions_for_items(id, &state, items.iter().filter_map(history_item_id));
                }
            }
            // Tell everyone else this user is now online, so their DM tab
            // (if open) can update the dot live.
            broadcast_all(
                &state,
                &ServerMessage::Presence {
                    user: username,
                    online: true,
                },
            );
        }
        ClientMessage::Join { channel } => {
            let user = user_name.as_ref().context("not logged in")?.clone();
            let state = state.lock().unwrap();
            let channel_name = channel.trim().to_string();

            if !state.channels.contains_key(&channel_name) {
                send_to(
                    id,
                    &state,
                    ServerMessage::Error {
                        error: format!("unknown channel: {}", channel_name),
                    },
                );
                return Ok(());
            }

            // Everyone is already a member of every channel (granted
            // silently at login, for background message delivery) — this
            // "Join" really means "I'm actively opening this channel now".
            // Only announce + broadcast the first time THIS connection
            // does so, so logging in doesn't spam every channel with a
            // join notice; re-opening an already-opened channel is silent.
            if joined_channels.insert(channel_name.clone())
                && state.show_join_messages_channels.contains(&channel_name)
            {
                let display_name = display_name_of(&state, &user);
                broadcast(
                    &state,
                    &channel_name,
                    &ServerMessage::UserJoined {
                        channel: channel_name.clone(),
                        user: user.clone(),
                        display_name,
                    },
                );
            }
            send_to(
                id,
                &state,
                ServerMessage::Joined {
                    channel: channel_name,
                },
            );
        }
        ClientMessage::Message {
            channel,
            text,
            reply_to,
        } => {
            let user = user_name.as_ref().context("not logged in")?.clone();
            let mut state = state.lock().unwrap();
            let joined = state
                .channels
                .get(&channel)
                .map(|users| users.contains(&user))
                .unwrap_or(false);
            if !joined {
                send_to(
                    id,
                    &state,
                    ServerMessage::Error {
                        error: "not joined to channel".into(),
                    },
                );
                return Ok(());
            }

            if let Some(rest) = text.trim().strip_prefix('/') {
                handle_command(id, &user, &channel, rest, &mut state);
                return Ok(());
            }

            let display_name = display_name_of(&state, &user);
            let channel_name = channel.clone();
            let at = now_millis();
            let msg_id = uuid::Uuid::new_v4().to_string();

            if state.persistent_channels.contains(&channel_name) {
                append_history(
                    &mut state,
                    &channel_name,
                    HistoryItem::Message {
                        id: msg_id.clone(),
                        user: user.clone(),
                        display_name: display_name.clone(),
                        text: text.clone(),
                        at,
                        reply_to: reply_to.clone(),
                    },
                );
            }

            broadcast(
                &state,
                &channel_name,
                &ServerMessage::Message {
                    id: msg_id,
                    channel: channel_name.clone(),
                    user,
                    display_name,
                    text,
                    at,
                    reply_to,
                },
            );
        }
        ClientMessage::OpenDm { with } => {
            let user = user_name.as_ref().context("not logged in")?.clone();
            let mut state = state.lock().unwrap();
            if with == user {
                send_to(
                    id,
                    &state,
                    ServerMessage::Error {
                        error: "can't DM yourself".into(),
                    },
                );
                return Ok(());
            }
            if !state.users.contains_key(&with) {
                send_to(
                    id,
                    &state,
                    ServerMessage::Error {
                        error: format!("unknown user: {}", with),
                    },
                );
                return Ok(());
            }
            let items = load_dm_history(&mut state, &user, &with);
            send_to(
                id,
                &state,
                ServerMessage::DmHistory {
                    with: with.clone(),
                    items: items.clone(),
                },
            );
            send_reactions_for_items(id, &state, items.iter().filter_map(dm_history_item_id));
        }
        ClientMessage::Dm { to, text, reply_to } => {
            let user = user_name.as_ref().context("not logged in")?.clone();
            let mut state = state.lock().unwrap();
            if to == user {
                send_to(
                    id,
                    &state,
                    ServerMessage::Error {
                        error: "can't DM yourself".into(),
                    },
                );
                return Ok(());
            }
            if !state.users.contains_key(&to) {
                send_to(
                    id,
                    &state,
                    ServerMessage::Error {
                        error: format!("unknown user: {}", to),
                    },
                );
                return Ok(());
            }
            let text = text.trim().to_string();
            if text.is_empty() {
                return Ok(());
            }

            let from_display_name = display_name_of(&state, &user);
            let at = now_millis();
            let msg_id = uuid::Uuid::new_v4().to_string();
            append_dm_history(
                &mut state,
                &user,
                &to,
                DmHistoryItem::Message {
                    id: msg_id.clone(),
                    from: user.clone(),
                    to: to.clone(),
                    text: text.clone(),
                    at,
                    reply_to: reply_to.clone(),
                },
            );

            let dm = ServerMessage::Dm {
                id: msg_id,
                from: user.clone(),
                from_display_name,
                to: to.clone(),
                text,
                at,
                reply_to,
            };
            // Deliver to the recipient's connection(s), if they're online,
            // and echo back to the sender's own — that's how it shows up
            // in the sender's own thread without a client-side optimistic
            // insert.
            for conn_id in connections_for_user(&state, &to) {
                send_to(&conn_id, &state, dm.clone());
            }
            for conn_id in connections_for_user(&state, &user) {
                send_to(&conn_id, &state, dm.clone());
            }
        }
        ClientMessage::UploadStart {
            upload_id,
            channel,
            filename,
            size,
        } => {
            let user = user_name.as_ref().context("not logged in")?.clone();

            let (joined, display_name, images_dir) = {
                let state = state.lock().unwrap();
                let joined = state
                    .channels
                    .get(&channel)
                    .map(|users| users.contains(&user))
                    .unwrap_or(false);
                (
                    joined,
                    display_name_of(&state, &user),
                    state.images_dir.clone(),
                )
            };
            if !joined {
                send_error(id, state, "not joined to channel".into()).await;
                return Ok(());
            }
            if size > MAX_UPLOAD_BYTES {
                send_error(id, state, "file too large (max 1 GB)".into()).await;
                return Ok(());
            }
            if active_upload.is_some() {
                send_error(
                    id,
                    state,
                    "an upload is already in progress on this connection".into(),
                )
                .await;
                return Ok(());
            }

            // Use just the base filename — never trust a path from the
            // client (it could contain "../" and escape the upload dir).
            let filename = Path::new(&filename)
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| "upload".to_string());

            let img_dir = images_dir.join(&user);
            tokio::fs::create_dir_all(&img_dir)
                .await
                .context("creating image directory")?;
            let path = img_dir.join(&filename);
            let file = tokio::fs::File::create(&path)
                .await
                .context("creating upload file")?;

            *active_upload = Some(ActiveUpload {
                upload_id,
                target: UploadTarget::Channel(channel),
                filename,
                display_name,
                user,
                expected_size: size,
                received: 0,
                file,
                path,
            });
        }
        ClientMessage::DmUploadStart {
            upload_id,
            to,
            filename,
            size,
        } => {
            let user = user_name.as_ref().context("not logged in")?.clone();

            if to == user {
                send_error(id, state, "can't DM yourself".into()).await;
                return Ok(());
            }
            let (known, display_name, images_dir) = {
                let state = state.lock().unwrap();
                (
                    state.users.contains_key(&to),
                    display_name_of(&state, &user),
                    state.images_dir.clone(),
                )
            };
            if !known {
                send_error(id, state, format!("unknown user: {}", to)).await;
                return Ok(());
            }
            if size > MAX_UPLOAD_BYTES {
                send_error(id, state, "file too large (max 1 GB)".into()).await;
                return Ok(());
            }
            if active_upload.is_some() {
                send_error(
                    id,
                    state,
                    "an upload is already in progress on this connection".into(),
                )
                .await;
                return Ok(());
            }

            let filename = Path::new(&filename)
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .filter(|name| !name.is_empty())
                .unwrap_or_else(|| "upload".to_string());

            let img_dir = images_dir.join(&user);
            tokio::fs::create_dir_all(&img_dir)
                .await
                .context("creating image directory")?;
            let path = img_dir.join(&filename);
            let file = tokio::fs::File::create(&path)
                .await
                .context("creating upload file")?;

            *active_upload = Some(ActiveUpload {
                upload_id,
                target: UploadTarget::Dm(to),
                filename,
                display_name,
                user,
                expected_size: size,
                received: 0,
                file,
                path,
            });
        }
        ClientMessage::UploadEnd { upload_id } => {
            let upload = active_upload.take().context("no upload in progress")?;
            if upload.upload_id != upload_id {
                let _ = tokio::fs::remove_file(&upload.path).await;
                anyhow::bail!("upload id mismatch");
            }

            let mut file = upload.file;
            file.flush().await.context("flushing upload file")?;
            drop(file);

            if upload.received != upload.expected_size {
                let _ = tokio::fs::remove_file(&upload.path).await;
                anyhow::bail!(
                    "upload incomplete: received {} of {} declared bytes",
                    upload.received,
                    upload.expected_size
                );
            }

            let mut state = state.lock().unwrap();
            let image_path = format!("/images/{}/{}", upload.user, upload.filename);
            let at = now_millis();
            let msg_id = uuid::Uuid::new_v4().to_string();

            match upload.target {
                UploadTarget::Channel(channel) => {
                    if state.persistent_channels.contains(&channel) {
                        append_history(
                            &mut state,
                            &channel,
                            HistoryItem::Image {
                                id: msg_id.clone(),
                                user: upload.user.clone(),
                                display_name: upload.display_name.clone(),
                                filename: upload.filename.clone(),
                                path: image_path.clone(),
                                at,
                            },
                        );
                    }

                    broadcast(
                        &state,
                        &channel,
                        &ServerMessage::Image {
                            id: msg_id,
                            channel: channel.clone(),
                            user: upload.user.clone(),
                            display_name: upload.display_name.clone(),
                            filename: upload.filename.clone(),
                            path: image_path,
                            at,
                        },
                    );
                }
                UploadTarget::Dm(to) => {
                    append_dm_history(
                        &mut state,
                        &upload.user,
                        &to,
                        DmHistoryItem::Image {
                            id: msg_id.clone(),
                            from: upload.user.clone(),
                            to: to.clone(),
                            filename: upload.filename.clone(),
                            path: image_path.clone(),
                            at,
                        },
                    );

                    let dm_image = ServerMessage::DmImage {
                        id: msg_id,
                        from: upload.user.clone(),
                        from_display_name: upload.display_name.clone(),
                        to: to.clone(),
                        filename: upload.filename.clone(),
                        path: image_path,
                        at,
                    };
                    for conn_id in connections_for_user(&state, &to) {
                        send_to(&conn_id, &state, dm_image.clone());
                    }
                    for conn_id in connections_for_user(&state, &upload.user) {
                        send_to(&conn_id, &state, dm_image.clone());
                    }
                }
            }
        }
        ClientMessage::UploadCancel { upload_id } => {
            let matches = active_upload
                .as_ref()
                .map(|upload| upload.upload_id == upload_id)
                .unwrap_or(false);
            if matches {
                if let Some(upload) = active_upload.take() {
                    drop(upload.file);
                    let _ = tokio::fs::remove_file(&upload.path).await;
                }
            }
        }
        ClientMessage::TypingChannel { channel } => {
            let user = user_name.as_ref().context("not logged in")?.clone();
            let state = state.lock().unwrap();
            let joined = state
                .channels
                .get(&channel)
                .map(|users| users.contains(&user))
                .unwrap_or(false);
            if !joined {
                return Ok(());
            }
            let display_name = display_name_of(&state, &user);
            broadcast(
                &state,
                &channel,
                &ServerMessage::Typing {
                    channel: Some(channel.clone()),
                    user,
                    display_name,
                },
            );
        }
        ClientMessage::TypingDm { to } => {
            let user = user_name.as_ref().context("not logged in")?.clone();
            let state = state.lock().unwrap();
            if to == user || !state.users.contains_key(&to) {
                return Ok(());
            }
            let display_name = display_name_of(&state, &user);
            for conn_id in connections_for_user(&state, &to) {
                send_to(
                    &conn_id,
                    &state,
                    ServerMessage::Typing {
                        channel: None,
                        user: user.clone(),
                        display_name: display_name.clone(),
                    },
                );
            }
        }
        ClientMessage::ReactChannel {
            channel,
            message_id,
            emoji,
        } => {
            let user = user_name.as_ref().context("not logged in")?.clone();
            let mut state = state.lock().unwrap();
            let joined = state
                .channels
                .get(&channel)
                .map(|users| users.contains(&user))
                .unwrap_or(false);
            if !joined {
                return Ok(());
            }
            let display_name = display_name_of(&state, &user);
            let added = toggle_reaction(&mut state, &message_id, &emoji, &user);
            append_reaction_event(&mut state, &message_id, &emoji, &user, &display_name, added);
            broadcast(
                &state,
                &channel,
                &ServerMessage::Reaction {
                    message_id,
                    emoji,
                    user,
                    display_name,
                    added,
                },
            );
        }
        ClientMessage::ReactDm {
            with,
            message_id,
            emoji,
        } => {
            let user = user_name.as_ref().context("not logged in")?.clone();
            let mut state = state.lock().unwrap();
            if with == user || !state.users.contains_key(&with) {
                return Ok(());
            }
            let display_name = display_name_of(&state, &user);
            let added = toggle_reaction(&mut state, &message_id, &emoji, &user);
            append_reaction_event(&mut state, &message_id, &emoji, &user, &display_name, added);
            let reaction = ServerMessage::Reaction {
                message_id,
                emoji,
                user: user.clone(),
                display_name,
                added,
            };
            for conn_id in connections_for_user(&state, &with) {
                send_to(&conn_id, &state, reaction.clone());
            }
            for conn_id in connections_for_user(&state, &user) {
                send_to(&conn_id, &state, reaction.clone());
            }
        }
        ClientMessage::Logout => {
            let mut state = state.lock().unwrap();
            if let Some(user) = user_name.take() {
                state.sessions.retain(|_, v| v != &user);
                state.connection_users.remove(id);
                leave_all_channels(&mut state, &user, joined_channels);
                joined_channels.clear();
                broadcast_all(
                    &state,
                    &ServerMessage::Presence {
                        user,
                        online: false,
                    },
                );
            }
        }
    }
    Ok(())
}

/// Looks up a user's chosen display name, falling back to their login
/// username if they're somehow not found in the config (shouldn't happen
/// for an already-authenticated user, but keeps this infallible).
fn display_name_of(state: &AppState, user: &str) -> String {
    state
        .users
        .get(user)
        .map(|record| record.display_name.clone())
        .unwrap_or_else(|| user.to_string())
}

/// Toggles `user`'s reaction with `emoji` on `message_id`: adds it if they
/// hadn't reacted with that emoji yet, removes it if they had.
fn toggle_reaction(state: &mut AppState, message_id: &str, emoji: &str, user: &str) -> bool {
    let emojis = state.reactions.entry(message_id.to_string()).or_default();
    let users = emojis.entry(emoji.to_string()).or_default();
    if users.remove(user) {
        if users.is_empty() {
            emojis.remove(emoji);
        }
        if emojis.is_empty() {
            state.reactions.remove(message_id);
        }
        false
    } else {
        users.insert(user.to_string());
        true
    }
}

/// Append one reaction toggle to the durable reaction event log. The live
/// reaction state remains in memory for fast UI updates; the log is replayed
/// at startup to reconstruct that state.
fn append_reaction_event(
    state: &mut AppState,
    message_id: &str,
    emoji: &str,
    user: &str,
    display_name: &str,
    added: bool,
) {
    let event = ReactionHistoryItem {
        message_id: message_id.to_string(),
        emoji: emoji.to_string(),
        user: user.to_string(),
        display_name: display_name.to_string(),
        added,
    };
    if let Ok(line) = serde_json::to_string(&event) {
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&state.reaction_history_path)
        {
            use std::io::Write as _;
            let _ = writeln!(file, "{}", line);
        }
    }
}

fn history_item_id(item: &HistoryItem) -> Option<&str> {
    match item {
        HistoryItem::Message { id, .. } | HistoryItem::Image { id, .. } => Some(id),
    }
}

fn dm_history_item_id(item: &DmHistoryItem) -> Option<&str> {
    match item {
        DmHistoryItem::Message { id, .. } | DmHistoryItem::Image { id, .. } => Some(id),
    }
}

/// Replays the current reaction state for a set of messages after their
/// history has been delivered. Each active user/emoji pair is sent as an
/// `added` reaction, which lets the existing client-side renderer rebuild the
/// same reaction pills without introducing a second wire format.
fn send_reactions_for_items<'a, I>(id: &str, state: &AppState, message_ids: I)
where
    I: IntoIterator<Item = &'a str>,
{
    for message_id in message_ids {
        let Some(emojis) = state.reactions.get(message_id) else {
            continue;
        };
        for (emoji, users) in emojis {
            for user in users {
                send_to(
                    id,
                    state,
                    ServerMessage::Reaction {
                        message_id: message_id.to_string(),
                        emoji: emoji.clone(),
                        user: user.clone(),
                        display_name: display_name_of(state, user),
                        added: true,
                    },
                );
            }
        }
    }
}

/// Current time as milliseconds since the Unix epoch — used to timestamp
/// messages so history replay shows real send times, not "just now".
fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// On-disk path for a persistent channel's append-only history log.
/// Channel names are always "#"-prefixed internally; this strips that and
/// anything else that isn't safe in a filename.
fn channel_history_path(base: &Path, channel: &str) -> PathBuf {
    let safe: String = channel
        .trim_start_matches('#')
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect();
    let safe = if safe.is_empty() {
        "channel".to_string()
    } else {
        safe
    };
    base.join(format!("{}.jsonl", safe))
}

/// Records `item` in a persistent channel's history: appends it to the
/// in-memory cache (so it's replayed to anyone logging in from now on) and
/// best-effort appends it to the on-disk log too. A disk write failure
/// (full disk, permissions, …) doesn't stop the message from being
/// delivered live — it just might not survive a restart.
fn append_history(state: &mut AppState, channel: &str, item: HistoryItem) {
    state
        .channel_history
        .entry(channel.to_string())
        .or_default()
        .push(item.clone());

    if let Ok(line) = serde_json::to_string(&item) {
        let path = channel_history_path(&state.history_dir, channel);
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
        {
            use std::io::Write as _;
            let _ = writeln!(file, "{}", line);
        }
    }
}

/// Canonical key for a DM conversation between two users: their usernames
/// sorted alphabetically, so "alice"/"bob" and "bob"/"alice" both land on
/// the same cache entry and the same file regardless of who sent first.
fn dm_pair_key(a: &str, b: &str) -> (String, String) {
    if a <= b {
        (a.to_string(), b.to_string())
    } else {
        (b.to_string(), a.to_string())
    }
}

/// On-disk path for a DM conversation's append-only log.
fn dm_history_path(base: &Path, a: &str, b: &str) -> PathBuf {
    let (x, y) = dm_pair_key(a, b);
    let safe = |s: &str| -> String {
        s.chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                    c
                } else {
                    '_'
                }
            })
            .collect()
    };
    base.join(format!("{}__{}.jsonl", safe(&x), safe(&y)))
}

/// Returns the DM history between `a` and `b`, loading it from disk into
/// the in-memory cache the first time this pair is touched this run.
fn load_dm_history(state: &mut AppState, a: &str, b: &str) -> Vec<DmHistoryItem> {
    let key = dm_pair_key(a, b);
    if let Some(items) = state.dm_history.get(&key) {
        return items.clone();
    }
    let path = dm_history_path(&state.dm_history_dir, a, b);
    let mut items = Vec::new();
    if let Ok(contents) = std::fs::read_to_string(&path) {
        for (line_no, line) in contents.lines().enumerate() {
            if line.trim().is_empty() {
                continue;
            }
            match serde_json::from_str::<DmHistoryItem>(line) {
                Ok(item) => items.push(item),
                Err(err) => eprintln!(
                    "warning: skipping malformed dm history line {}:{}: {}",
                    path.display(),
                    line_no + 1,
                    err
                ),
            }
        }
    }
    state.dm_history.insert(key, items.clone());
    items
}

/// Records an item (message or image) in a DM conversation's history:
/// appends it to the in-memory cache and best-effort appends it to the
/// on-disk log. Unlike channels, every DM conversation is persisted —
/// there's no opt-out. `from`/`to` are passed explicitly rather than
/// pulled off `item` since DmHistoryItem is an enum (message vs image)
/// and both variants already carry the same from/to, just duplicated
/// per-variant for clean (de)serialization.
fn append_dm_history(state: &mut AppState, from: &str, to: &str, item: DmHistoryItem) {
    let key = dm_pair_key(from, to);
    // Make sure the cache is populated from disk before we push onto it,
    // otherwise a DM sent before either side has opened the conversation
    // this run would silently drop everything that was there before.
    if !state.dm_history.contains_key(&key) {
        load_dm_history(state, from, to);
    }
    state.dm_history.entry(key).or_default().push(item.clone());

    if let Ok(line) = serde_json::to_string(&item) {
        let path = dm_history_path(&state.dm_history_dir, from, to);
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)
        {
            use std::io::Write as _;
            let _ = writeln!(file, "{}", line);
        }
    }
}

/// Removes `user` from every channel's membership (routing only matters
/// while they're actually connected) but only broadcasts a "left" notice
/// for the channels in `entered` — the ones they'd actually opened this
/// session — mirroring how "joined" only announces on an intentional open.
fn leave_all_channels(state: &mut AppState, user: &str, entered: &HashSet<String>) {
    let display_name = display_name_of(state, user);
    let all_channels: Vec<String> = state.channels.keys().cloned().collect();
    for channel in &all_channels {
        if let Some(members) = state.channels.get_mut(channel) {
            members.remove(user);
        }
    }
    for channel in entered {
        if state.show_join_messages_channels.contains(channel) {
            broadcast(
                state,
                channel,
                &ServerMessage::UserLeft {
                    channel: channel.clone(),
                    user: user.to_string(),
                    display_name: display_name.clone(),
                },
            );
        }
    }
}

fn send_to(id: &str, state: &AppState, message: ServerMessage) {
    if let Some(tx) = state.connections.get(id) {
        let _ = tx.send(Message::Text(serde_json::to_string(&message).unwrap()));
    }
}

/// Handles a "/command args..." typed into the message box instead of
/// broadcasting it as chat. `rest` is everything after the leading '/'.
/// Every command here is admin-only (per users.toml's `admin` field).
fn handle_command(id: &str, user: &str, channel: &str, rest: &str, state: &mut AppState) {
    let is_admin = state.users.get(user).map(|r| r.admin).unwrap_or(false);
    if !is_admin {
        send_to(
            id,
            &*state,
            ServerMessage::Error {
                error: "you don't have permission to use commands".into(),
            },
        );
        return;
    }

    let mut parts = rest.splitn(2, char::is_whitespace);
    let command = parts.next().unwrap_or("").to_ascii_lowercase();
    let args = parts.next().unwrap_or("").trim();

    match command.as_str() {
        "kick" => handle_kick_command(id, user, args, state),
        "ping" => handle_ping_command(id, user, channel, args, state),
        "" => send_to(
            id,
            &*state,
            ServerMessage::Error {
                error: "empty command".into(),
            },
        ),
        other => send_to(
            id,
            &*state,
            ServerMessage::Error {
                error: format!("unknown command: /{}", other),
            },
        ),
    }
}

/// Finds every currently-connected connection id belonging to `username`
/// (there can be more than one — multiple tabs/devices logged into the
/// same account).
fn connections_for_user(state: &AppState, username: &str) -> Vec<String> {
    state
        .connection_users
        .iter()
        .filter(|(_, u)| u.as_str() == username)
        .map(|(conn_id, _)| conn_id.clone())
        .collect()
}

/// Force-closes a connection, telling the client why first (shown as "kicked
/// by <by>"). Used both for "/kick" and to evict an account's previous
/// session when it logs in again elsewhere — only one active login per
/// account. The actual cleanup (removing from channels, broadcasting
/// UserLeft for opened channels, etc.) happens naturally afterwards via the
/// normal disconnect path once that connection's read loop ends.
fn kick_connection(state: &AppState, conn_id: &str, by: String) {
    send_to(conn_id, state, ServerMessage::Kicked { by });
    if let Some(tx) = state.connections.get(conn_id) {
        let _ = tx.send(Message::Close(Some(CloseFrame {
            code: 1000,
            reason: "kicked".into(),
        })));
    }
}

fn handle_kick_command(id: &str, admin_user: &str, args: &str, state: &mut AppState) {
    let target = args.trim();
    if target.is_empty() {
        send_to(
            id,
            &*state,
            ServerMessage::Error {
                error: "usage: /kick <username>".into(),
            },
        );
        return;
    }
    if target == admin_user {
        send_to(
            id,
            &*state,
            ServerMessage::Error {
                error: "you can't kick yourself".into(),
            },
        );
        return;
    }
    if !state.users.contains_key(target) {
        send_to(
            id,
            &*state,
            ServerMessage::Error {
                error: format!("unknown user: {}", target),
            },
        );
        return;
    }

    let admin_display_name = display_name_of(state, admin_user);
    let target_conns = connections_for_user(state, target);

    if target_conns.is_empty() {
        send_to(
            id,
            &*state,
            ServerMessage::Info {
                message: format!("{} isn't currently online.", target),
            },
        );
        return;
    }

    // Drop their session tokens too, same as a normal logout.
    state.sessions.retain(|_, v| v != target);

    for conn_id in &target_conns {
        kick_connection(state, conn_id, admin_display_name.clone());
    }

    send_to(
        id,
        &*state,
        ServerMessage::Info {
            message: format!("Kicked {}.", target),
        },
    );
}

fn handle_ping_command(
    id: &str,
    admin_user: &str,
    channel: &str,
    args: &str,
    state: &mut AppState,
) {
    let mut ping_parts = args.splitn(2, char::is_whitespace);
    let target = ping_parts.next().unwrap_or("").trim();
    let ping_text = ping_parts.next().unwrap_or("").trim();

    if target.is_empty() {
        send_to(
            id,
            &*state,
            ServerMessage::Error {
                error: "usage: /ping <username> [message]".into(),
            },
        );
        return;
    }
    if !state.users.contains_key(target) {
        send_to(
            id,
            &*state,
            ServerMessage::Error {
                error: format!("unknown user: {}", target),
            },
        );
        return;
    }

    let admin_display_name = display_name_of(state, admin_user);
    let target_conns = connections_for_user(state, target);

    if target_conns.is_empty() {
        send_to(
            id,
            &*state,
            ServerMessage::Info {
                message: format!("{} isn't currently online.", target),
            },
        );
        return;
    }

    let text = if ping_text.is_empty() {
        format!("{} pinged you.", admin_display_name)
    } else {
        ping_text.to_string()
    };

    for conn_id in &target_conns {
        send_to(
            conn_id,
            &*state,
            ServerMessage::Ping {
                channel: channel.to_string(),
                from_user: admin_user.to_string(),
                from_display_name: admin_display_name.clone(),
                text: text.clone(),
            },
        );
    }

    send_to(
        id,
        &*state,
        ServerMessage::Info {
            message: format!("Pinged {}.", target),
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn content_type_guessing_handles_unknown_files() {
        assert_eq!(content_type_for_path(Path::new("photo.png")), "image/png");
        assert_eq!(content_type_for_path(Path::new("movie.mp4")), "video/mp4");
        assert_eq!(
            content_type_for_path(Path::new("archive")),
            "application/octet-stream"
        );
    }
}

async fn send_error(id: &str, state: &Arc<Mutex<AppState>>, message: String) {
    let state = state.lock().unwrap();
    send_to(id, &state, ServerMessage::Error { error: message });
}

fn broadcast(state: &AppState, channel: &str, message: &ServerMessage) {
    if let Some(users) = state.channels.get(channel) {
        let payload = serde_json::to_string(message).unwrap();
        for (conn_id, tx) in &state.connections {
            if let Some(user) = state.connection_users.get(conn_id) {
                if users.contains(user) {
                    let _ = tx.send(Message::Text(payload.clone()));
                }
            }
        }
    }
}

/// Sends to every currently-connected connection, logged in or not.
/// Used for Presence, since anyone with the DM tab open should see it.
fn broadcast_all(state: &AppState, message: &ServerMessage) {
    let payload = serde_json::to_string(message).unwrap();
    for tx in state.connections.values() {
        let _ = tx.send(Message::Text(payload.clone()));
    }
}
