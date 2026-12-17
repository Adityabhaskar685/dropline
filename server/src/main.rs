//! Dropline — a shared clipboard for every device on your wifi.

mod config;
mod routes;
mod state;
mod util;

use actix_web::{App, HttpServer, middleware, web};

use crate::config::Config;
use crate::state::AppState;

fn banner(cfg: &Config) {
    println!("\n  Dropline. Open on any device on this wifi:\n");

    for iface in if_addrs::get_if_addrs().unwrap_or_default() {
        if !iface.is_loopback() && iface.addr.ip().is_ipv4() {
            println!("      http://{}:{}", iface.addr.ip(), cfg.port);
        }
    }

    println!("\n  (this machine: http://localhost:{})", cfg.port);
    println!(
        "  rooms expire after {} min idle · max upload {} MB · max rooms {}\n",
        cfg.default_ttl.as_secs() / 60,
        cfg.max_file / 1_048_576,
        cfg.max_rooms,
    );
}

#[actix_web::main]
async fn main() -> std::io::Result<()> {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();

    let cfg = Config::from_env();
    std::fs::create_dir_all(&cfg.data_dir)?;

    let port = cfg.port;
    let public_dir = cfg.public_dir.clone();
    let max_file = cfg.max_file;
    banner(&cfg);

    let state = web::Data::new(AppState::new(cfg));

    HttpServer::new(move || {
        App::new()
            .app_data(state.clone())
            .app_data(web::PayloadConfig::new(max_file))
            .wrap(middleware::Compress::default())
            .configure(routes::configure)
            .service(actix_files::Files::new("/", &public_dir).index_file("index.html"))
            .default_service(web::route().to(routes::index))
    })
    .bind(("0.0.0.0", port))?
    .run()
    .await
}
