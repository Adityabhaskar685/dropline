# Dropline

A shared clipboard for every device on your wifi. Paste a link on your laptop, it is on
your phone. Drop a file in, anyone on the network can grab it. Nothing is uploaded to
anyone else's servers — one machine on your network holds everything, and it expires on
a schedule you choose.

Text and files sync live over server-sent events, so a second device updates about a
third of a second after you stop typing.

One device owns a room and everyone else views it — see [Who can
edit](#who-can-edit).

<p>
  <img src="docs/laptop.png" alt="Dropline on a laptop: the shared text on the left, files and the expiry setting on the right" width="72%">
  <img src="docs/phone.png" alt="The same room open view-only on a phone, in the dark theme" width="23%">
</p>

The laptop owns this room, so it can edit. The phone has the same room open and can copy
the text and download the files.

---

## Quick start

You need a [Rust toolchain](https://rustup.rs), version 1.85 or newer (the crate uses
the 2024 edition).

    cd server
    cargo run --release

Dropline prints the addresses it is reachable at:

    Dropline. Open on any device on this wifi:

        http://192.168.1.23:4040

Open one on any device on the network, give each device the same **room** name, and they
share a clipboard. The first device to write to the room owns it; the others can read
but not change it. The room name is the whole address — `http://192.168.1.23:4040/notes`
opens the `notes` room directly.

---

## Build

Development build, with backtraces and fast compiles:

    cd server
    cargo run

Optimized binary — this is what you deploy:

    cd server
    cargo build --release
    ./target/release/dropline

The result is one executable of about 5 MB at `server/target/release/dropline`. The host
needs no Rust toolchain or language runtime, but the binary does need the `public/`
directory. Dropline looks for `public/` in the working directory and otherwise uses the
one a level up. Uploads go in a `data/` directory beside it, created on startup.

### Checks

    cd server
    cargo clippy --all-targets -- -D warnings -D clippy::unwrap_used -D clippy::expect_used
    cargo fmt --check

The codebase contains no `unwrap` or `expect`. `parking_lot::RwLock` is used rather than
`std`'s because it cannot be poisoned, so taking a lock needs no fallible unwrap.

### Cross-compiling for a Raspberry Pi or home server

For a 64-bit ARM host. Besides the Rust target you need a matching C linker; on Debian
or Ubuntu that is `gcc-aarch64-linux-gnu`:

    sudo apt install gcc-aarch64-linux-gnu
    rustup target add aarch64-unknown-linux-gnu
    cd server
    CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc \
      cargo build --release --target aarch64-unknown-linux-gnu

Copy the binary and the `public/` directory together, from the repository root:

    ssh pi@homeserver mkdir -p dropline
    scp server/target/aarch64-unknown-linux-gnu/release/dropline pi@homeserver:~/dropline/
    scp -r public pi@homeserver:~/dropline/

Then run it from that directory: `cd ~/dropline && ./dropline`.

---

## Deployment

The deployment files live in [`deploy/`](deploy/).

### As a service

Build the release binary first, then from the repository root:

    sudo mkdir -p /opt/dropline
    sudo cp server/target/release/dropline /opt/dropline/
    sudo cp -r public /opt/dropline/
    sudo ln -s /var/lib/dropline /opt/dropline/data
    sudo cp deploy/dropline.service /etc/systemd/system/
    sudo systemctl daemon-reload
    sudo systemctl enable --now dropline

    systemctl status dropline
    journalctl -u dropline -f

The `data` symlink is required. The service runs as an unprivileged user that cannot
write to `/opt/dropline`; systemd gives it `/var/lib/dropline` instead, and without the
link Dropline exits at startup.

Settings live in the unit file as `Environment=` lines. The unit's sandbox also stops
Dropline from listing network interfaces, so the log does not show the LAN addresses;
use `hostname -I` to find them.

### As a container

    docker build -f deploy/Dockerfile -t dropline .
    docker run -d --name dropline -p 4040:4040 -v dropline-data:/app/data dropline

The volume holds uploaded files while their rooms are alive. It does not preserve rooms
across a restart; see [Restarts](#restarts). The addresses printed in the container's log
are the container's own, so use the host's address instead.

### Restarts

Rooms live in memory. Restarting Dropline drops every room: its text, its files and its
owner. On startup it deletes the uploads a previous run left in `data/`, so do not point
two running copies at the same directory.

### Firewall

    sudo ufw allow from 192.168.1.0/24 to any port 4040 proto tcp

Restrict the rule to your own subnet. Do not forward this port through your router —
Dropline has no user accounts or encryption and is meant to stay on the local network.

---

## Configuration

Every setting is an environment variable.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `4040` | Listen port |
| `TTL_MINUTES` | `10` | Idle lifetime for a newly created room |
| `MIN_TTL_MINUTES` | `5` | Floor a client may choose |
| `MAX_TTL_MINUTES` | `10080` | Ceiling a client may choose (7 days) |
| `MAX_FILE_MB` | `200` | Per-upload cap |
| `MAX_ROOMS` | `512` | Live room ceiling, so stray room names cannot exhaust memory. Past it, rooms are evicted along with their files |
| `RUST_LOG` | `info` | Log level |

Clipboard text is limited to about 2 MB per room; this is not configurable. Use a file
for anything larger.

Each room also carries its own expiry, chosen from the **Clears after** control in the
UI and held inside the `MIN_TTL_MINUTES`/`MAX_TTL_MINUTES` bounds. It is idle time, not
total time: the clock resets whenever anyone reads or writes the room, and an open
browser tab counts as use. Expired rooms and their files are collected every 30 seconds.

---

## Who can edit

The device that creates a room owns it. Everyone who opens the link can read the room —
text, file list, downloads — but cannot change it. There is exactly one writer, so there
is nothing to merge and no conflict to resolve.

Ownership works like this:

1. The first write to a room claims it, whether that is text, an upload or an expiry
   change. The server mints an owner token and returns it in
   the response; the browser keeps it in `localStorage` under `dropline.token.<room>`.
2. Every later write must present that token in the `X-Dropline-Token` header. Reads
   never need one.
3. A write without the token, or with the wrong one, is refused with `403` and the room
   is unchanged. The UI drops into view-only mode when that happens.

The token is never included in a snapshot, so it cannot leak to viewers through the
event stream.

A viewer's window keeps everything it can legitimately use — the text, the copy button,
file downloads and file links — and loses the controls it cannot: the text box becomes
read-only, and paste, clear, upload, delete and the expiry control all disappear. A
**View only** label sits beside the clipboard heading.

Two consequences worth knowing:

- **Ownership lives in one browser's `localStorage`.** Clearing site data, or opening the
  room in a private window, means that device is no longer the owner. The room cannot be
  reclaimed while it exists — use a different room name, or wait for it to expire.
- **An unclaimed room belongs to whoever writes first.** If you share a link before
  putting anything in the room, the person you sent it to can claim it. Put your content
  in first, then share.

---

## Sharing files and folders

**Choose files** takes any type, including `.zip`, `.tar` and `.tar.gz`, and stores it
unchanged. **Choose folder** packs the folder into a single uncompressed `.zip` in your
browser and uploads that, so other devices get one download with the structure intact.
Files and folders can also be dropped anywhere on the page.

`MAX_FILE_MB` applies to each file, and to a folder as a whole. Empty folders are not
included. Some phone browsers cannot pick folders; share an archive from those instead.

Uploading broadcasts a new snapshot, so the file appears on every device in the room
immediately. The link button beside each file copies a direct URL:

    http://192.168.1.23:4040/api/file/notes/9f2c0a1b…

Anyone on the network can open it. Images and PDFs carry `?inline` so a shared link
previews in the browser; everything else downloads.

---

## Layout

    public/            served as-is, no build step
      index.html
      app.css
      app.js
      zip.js           packs a folder into a zip in the browser
    docs/              README screenshots
    server/src/
      main.rs          bootstrap, banner, server wiring
      config.rs        environment configuration
      state.rs         room cache, per-room expiry, broadcast bus
      util.rs          timestamps, filename sanitizing
      routes/
        mod.rs         route registration
        auth.rs        owner-token checks for writes
        clipboard.rs   text read/write, TTL, SSE stream
        files.rs       upload, download, delete
        spa.rs         deep-link fallback
    deploy/
      dropline.service systemd unit
      Dockerfile       container image
    data/              uploaded files, created at runtime

---

## API

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/room/{room}` | Current snapshot |
| `POST` | `/api/room/{room}` | `{text, client}` — **owner only** |
| `POST` | `/api/room/{room}/ttl` | `{minutes, client}` — **owner only** |
| `GET` | `/api/events/{room}` | SSE stream of snapshots |
| `POST` | `/api/upload/{room}` | Raw bytes, filename in `X-Filename` — **owner only** |
| `GET` | `/api/file/{room}/{id}` | Download, or preview with `?inline` |
| `DELETE` | `/api/file/{room}/{id}` | Remove — **owner only** |

Owner-only routes take the room's token in the `X-Dropline-Token` header and answer
`403` without it. The first write to an unclaimed room needs no token and returns the
newly minted one as `token` in its JSON response.

---

## Design notes

**Rooms are `Arc<RwLock<Room>>` inside a Moka cache.** Moka replaces a value wholesale on
insert, so storing `Room` directly would mean clone-mutate-reinsert on every edit — a
full copy of the text per keystroke pause. The `Arc` lets an edit take a short write lock
and copy nothing.

**Expiry is per room, through Moka's `Expiry` trait** rather than a cache-wide
`time_to_idle`, which is what makes a user-chosen lifetime possible. Every hook reports
the room's own TTL and the hooks fire on read as well as write, so the effect is
time-to-idle. The SSE heartbeat touches the room every 25 seconds, so a room someone is
watching is never collected out from under them. An `eviction_listener` deletes the blobs
from disk when a room does expire. Moka evicts only while the cache is being used, so a
background sweep runs every 30 seconds to make that happen on a quiet server too.

**Uploads stream to disk** a chunk at a time via `tokio::fs`, so a 200 MB file never
lands in memory and never blocks a worker thread. An upload that fails or is abandoned
deletes its partial file.

**One broadcast bus serves every room**; each SSE stream filters for its own name. A
lagging subscriber drops frames, which is harmless — every frame is a full snapshot, so
the next one is authoritative. The event stream opts out of the compression middleware,
since gzip buffers frames and a live stream must not be buffered.

**Three theme states, not two.** Auto follows the operating system through
`prefers-color-scheme`; Light and Dark stamp `data-theme` on the root element and win
over it in both directions. The choice is applied by a small inline script in `<head>`,
before first paint, so the page never flashes the other theme.

**No webfonts in the UI.** Dropline is expected to run on networks with no internet
access, where a font link fails silently and the page falls back mid-design. Type is
the system sans, with a monospace face for the clipboard body only.

**One writer, many readers — deliberately.** Letting every device edit would make this a
collaborative editor, which means conflict resolution: concurrent edits, offline
divergence, a CRDT or operational transform and the edge cases that come with them. A
single source of truth removes that entire class of problem, and it fits what the tool is
for: put something on one device, read it on the others.

---

## Security

The room name is the only key for reading. Anyone on the same network who knows or
guesses the name can read the room; only the owning device can change it. Traffic is plain HTTP, so anyone able to watch the
network can also read the contents and the owner token. On a home network that is usually
fine. On shared or public wifi, do not use Dropline for anything sensitive: a long random
room name stops guessing, not eavesdropping.

Uploaded filenames are stripped of path separators before use, and blobs
are stored under generated UUIDs rather than user-supplied names.

---

## License

[MIT](LICENSE)
