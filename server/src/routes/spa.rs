//! Fallback handler: any unmatched path serves the app shell, so a direct link
//! like http://host:4040/my-room opens straight into that room.

use actix_files::NamedFile;
use actix_web::web;

use crate::state::AppState;

pub async fn index(state: web::Data<AppState>) -> actix_web::Result<NamedFile> {
    Ok(NamedFile::open_async(state.cfg.index_html()).await?)
}
