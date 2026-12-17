//! Shared state: a Moka cache of rooms, plus the broadcast bus that feeds SSE.
//!
//! Rooms are `Arc<RwLock<Room>>` rather than plain `Room` on purpose. Moka
//! replaces a value wholesale on insert, so storing `Room` directly would mean
//! clone-mutate-reinsert on every keystroke pause — a full copy of the text on
//! each edit. The `Arc` lets an edit take a short write lock and copy nothing.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use moka::Expiry;
use moka::notification::RemovalCause;
use moka::sync::Cache;
use parking_lot::RwLock;
use serde::Serialize;
use tokio::sync::broadcast;

use crate::config::Config;
use crate::util::now_ms;

pub type SharedRoom = Arc<RwLock<Room>>;

/// One stored file. `stored` is the on-disk blob and never leaves the server.
#[derive(Clone, Serialize)]
pub struct FileMeta {
    pub id: String,
    pub name: String,
    pub size: u64,
    #[serde(rename = "type")]
    pub mime: String,
    #[serde(skip)]
    pub stored: PathBuf,
}

pub struct Room {
    pub text: String,
    pub updated: u128,
    pub files: Vec<FileMeta>,
    /// Secret held by the device that created the room. Every write must present
    /// it; reads are open to anyone who can reach the server. One writer means
    /// the room never needs merge resolution.
    pub owner: Option<String>,
    /// How long this room may sit idle before it is dropped. Owned by the room
    /// rather than the cache, so each one can be set independently.
    pub ttl: Duration,
}

impl Room {
    fn new(ttl: Duration) -> Self {
        Self {
            text: String::new(),
            updated: 0,
            files: Vec::new(),
            owner: None,
            ttl,
        }
    }
}

/// Per-room expiry. Every hook reports the room's own TTL, and because the hooks
/// fire on read as well as write, the effect is time-to-idle: a room in use is
/// never collected.
struct RoomExpiry;

impl Expiry<String, SharedRoom> for RoomExpiry {
    fn expire_after_create(
        &self,
        _key: &String,
        room: &SharedRoom,
        _at: Instant,
    ) -> Option<Duration> {
        Some(room.read().ttl)
    }

    fn expire_after_read(
        &self,
        _key: &String,
        room: &SharedRoom,
        _at: Instant,
        _remaining: Option<Duration>,
        _modified: Instant,
    ) -> Option<Duration> {
        Some(room.read().ttl)
    }

    fn expire_after_update(
        &self,
        _key: &String,
        room: &SharedRoom,
        _at: Instant,
        _remaining: Option<Duration>,
    ) -> Option<Duration> {
        Some(room.read().ttl)
    }
}

/// Outcome of checking a write request's credentials.
pub enum Access {
    /// The write may proceed. `issued` carries a freshly minted owner token when
    /// this request is the one that claimed the room.
    Granted { issued: Option<String> },
    /// Someone else owns this room; the caller may read but not write.
    Denied,
}

/// What every client receives: the full room, plus the id of the client whose
/// write caused it, so a browser can ignore the echo of its own edit.
///
/// The owner token is never included — only whether one exists.
#[derive(Serialize)]
pub struct Snapshot {
    pub text: String,
    pub updated: u128,
    pub files: Vec<FileMeta>,
    /// Idle lifetime in minutes, so the UI can show and edit it.
    pub ttl_minutes: u64,
    /// Per-upload cap in bytes, so a client can refuse before sending.
    pub max_file: usize,
    /// True once a device has claimed the room, which puts everyone else in
    /// read-only mode.
    pub claimed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client: Option<String>,
}

pub struct AppState {
    rooms: Cache<String, SharedRoom>,
    /// (room, serialized snapshot). One bus for every room; each SSE stream
    /// filters for its own name. Lagging subscribers drop frames, which is
    /// harmless — each frame is a full snapshot, so the next one is authoritative.
    tx: broadcast::Sender<(String, String)>,
    pub cfg: Config,
}

impl AppState {
    pub fn new(cfg: Config) -> Self {
        let (tx, _) = broadcast::channel(64);

        let rooms = Cache::builder()
            .max_capacity(cfg.max_rooms)
            .expire_after(RoomExpiry)
            .eviction_listener(|name: Arc<String>, room: SharedRoom, cause| {
                if cause == RemovalCause::Replaced {
                    return;
                }
                for file in &room.read().files {
                    let _ = std::fs::remove_file(&file.stored);
                }
                log::info!("room {name} expired ({cause:?})");
            })
            .build();

        Self { rooms, tx, cfg }
    }

    /// Fetch a room, creating it if this is the first write to that name.
    pub fn room(&self, name: &str) -> SharedRoom {
        let default_ttl = self.cfg.default_ttl;
        self.rooms
            .get_with_by_ref(name, || Arc::new(RwLock::new(Room::new(default_ttl))))
    }

    /// Read a room without creating one, and reset its idle clock.
    pub fn peek(&self, name: &str) -> Option<SharedRoom> {
        self.rooms.get(name)
    }

    /// Collect expired rooms now. Moka only evicts while the cache is in use, so
    /// on a quiet server nothing else would delete their files.
    pub fn sweep(&self) {
        self.rooms.run_pending_tasks();
    }

    /// Reset a room's idle clock. Called on the SSE heartbeat so a room with a
    /// connected-but-silent viewer stays alive.
    pub fn touch(&self, name: &str) {
        let _ = self.rooms.get(name);
    }

    pub fn snapshot(&self, name: &str, client: Option<String>) -> Snapshot {
        let Some(room) = self.peek(name) else {
            return Snapshot {
                text: String::new(),
                updated: 0,
                files: Vec::new(),
                ttl_minutes: self.cfg.default_ttl.as_secs() / 60,
                max_file: self.cfg.max_file,
                claimed: false,
                client,
            };
        };
        let room = room.read();
        Snapshot {
            text: room.text.clone(),
            updated: room.updated,
            files: room.files.clone(),
            ttl_minutes: room.ttl.as_secs() / 60,
            max_file: self.cfg.max_file,
            claimed: room.owner.is_some(),
            client,
        }
    }

    pub fn subscribe(&self) -> broadcast::Receiver<(String, String)> {
        self.tx.subscribe()
    }

    /// Serialize once, fan out to every live stream. A send error only means
    /// nobody is listening, which is not a failure.
    pub fn publish(&self, name: &str, client: Option<String>) {
        match serde_json::to_string(&self.snapshot(name, client)) {
            Ok(payload) => {
                let _ = self.tx.send((name.to_owned(), payload));
            }
            Err(err) => log::error!("failed to serialize snapshot for {name}: {err}"),
        }
    }

    /// Check a write request against the room's owner.
    ///
    /// An unclaimed room is claimed by this request, which mints a token the
    /// caller must keep — it is the only proof of ownership and the server never
    /// reveals it again. A presented token is not adopted: claiming always issues
    /// a fresh secret, so a stale token cannot be used to seize a room.
    pub fn authorize(&self, name: &str, presented: Option<&str>) -> Access {
        let room = self.room(name);
        let mut room = room.write();

        match room.owner.as_deref() {
            Some(owner) if Some(owner) == presented => Access::Granted { issued: None },
            Some(_) => Access::Denied,
            None => {
                let token = uuid::Uuid::new_v4().simple().to_string();
                room.owner = Some(token.clone());
                Access::Granted {
                    issued: Some(token),
                }
            }
        }
    }

    /// Mark a room changed and notify everyone watching it.
    pub fn commit(&self, name: &str, client: Option<String>, edit: impl FnOnce(&mut Room)) {
        {
            let room = self.room(name);
            let mut room = room.write();
            edit(&mut room);
            room.updated = now_ms();
        }
        self.publish(name, client);
    }
}
