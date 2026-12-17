//! HTTP surface. Every route is registered from `configure`.

mod auth;
mod clipboard;
mod files;
mod spa;

use actix_web::web;

pub fn configure(cfg: &mut web::ServiceConfig) {
    cfg.service(clipboard::events)
        .service(clipboard::get_room)
        .service(clipboard::set_room)
        .service(clipboard::set_ttl)
        .service(files::upload)
        .service(files::download)
        .service(files::delete);
}

pub use spa::index;
