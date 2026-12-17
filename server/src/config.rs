//! Runtime configuration, all overridable by environment variable.

use std::path::{Path, PathBuf};
use std::time::Duration;

#[derive(Clone)]
pub struct Config {
    pub port: u16,
    /// Default idle lifetime for a new room. Each room may then set its own.
    pub default_ttl: Duration,
    /// Bounds a client may choose between, in minutes.
    pub ttl_range: (u64, u64),
    pub max_file: usize,
    /// Upper bound on live rooms, so unbounded room names cannot exhaust memory.
    pub max_rooms: u64,
    pub public_dir: PathBuf,
    pub data_dir: PathBuf,
}

fn env_num<T: std::str::FromStr>(key: &str, default: T) -> T {
    std::env::var(key)
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(default)
}

impl Config {
    pub fn from_env() -> Self {
        // Run from the repo root or from rust/ — find the assets either way.
        let root = if Path::new("public").is_dir() {
            PathBuf::from(".")
        } else {
            PathBuf::from("..")
        };

        Self {
            port: env_num("PORT", 4040),
            default_ttl: Duration::from_secs(env_num::<u64>("TTL_MINUTES", 180) * 60),
            ttl_range: (
                env_num("MIN_TTL_MINUTES", 5),
                env_num("MAX_TTL_MINUTES", 10_080),
            ),
            max_file: env_num::<usize>("MAX_FILE_MB", 200) * 1024 * 1024,
            max_rooms: env_num("MAX_ROOMS", 512),
            public_dir: root.join("public"),
            data_dir: root.join("data"),
        }
    }

    pub fn index_html(&self) -> PathBuf {
        self.public_dir.join("index.html")
    }

    /// Hold a client-chosen lifetime inside the configured bounds.
    pub fn clamp_ttl(&self, minutes: u64) -> Duration {
        let (min, max) = self.ttl_range;
        Duration::from_secs(minutes.clamp(min, max) * 60)
    }
}
