# Redphone

## Custom minimal chat

Redphone is meant to be a simplistic and private implementation of a chat app.
It's structure is discord-like, but simpler. Because I like Discord, but it's not private. Also I really only needed a quick-and-dirty chat iface.
Redphone deployed as AJL Clan custom chat. it runs on linux. i haven't tested it in other OSes, but there's no reason why it shouldn't work.
The srever and CLI client is written in Rust, while the web iface is a regular JS/HTML/CSS page. (Rust 2024, deps: anyhow, argon2, axum, clap, futures, mime_guess, rand, serde, serde_json, tokio, tokio-tungstenite, tokio-util, toml, hyper, uuid, url)

## Features

### Static config

The configuration the server uses is static and stored in local files.
The users (with their name, display name, (bool) admin status, and password hash) are stored in users.toml
The user's propfile pictures are stored in ./userspfs/\*.{png,jpg,jpeg,webp} as <username>.<extension>
The channels (with their name, spot (vertically), and whether they are persistent (bool)) are stored in config.toml.

### Privacy

While authentication is basic (username + passwd), Redphone is designed with privacy in mind.
The intended way of deployment is for the host to put it behind a reverse proxy that will handle encryption. (In our case, caddy)
App-side encryption, and maybe more advanced auth are planned features, but for the future.

### Simplicity and performance

Rust was chosen to write this app in because of performance as well as ease-of-development.
The entire server implementation (aside from the web side) is ~1500 LOC. I expect the size of it to grow as I implement features as wanted,
but it shall remain a bare-bones, simple implemenation of "just a chat app"

## Instructions

Example config:

```toml
[[channel]]
name = "persistent-announcements"
spot = 1
persistent = true

[[channel]]
name = "general"
spot = 2

[[channel]]
name = "programs"
spot = 3

[[channel]]
name = "files"
spot = 4

[[channel]]
name = "stuff"
spot = 5
```

Example users:

```toml
[[users]]
name = "alice" # login name
password_hash = "$argon2id$v=19$m=19456,t=2,p=1$7/+zZyl7K+uIxiw+Z09C0Q$AmLX0E+fZadI1dT5SUHCNsMUv/dg8w8v6kKjQTRtXi4"
display_name= "Alice" # Display name (can have spaces and so on)
admin = true # or false
```

- Requires you to specify a directory to read config from and save data to.-
- Will listen on port 9000, you should put it behind a reverse proxy
  run the server:

```sh
cargo run -- server --dir=/var/lib/redphone
```

and then have a reverse proxy in front of it.
