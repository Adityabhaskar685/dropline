//! File upload, download and removal.

use actix_files::NamedFile;
use actix_web::http::header::{ContentDisposition, DispositionParam, DispositionType};
use actix_web::{HttpRequest, HttpResponse, Responder, delete, get, post, web};
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::json;
use tokio::io::AsyncWriteExt;

use crate::routes::auth;
use crate::state::{AppState, FileMeta};
use crate::util::{percent_decode, safe_filename};

fn header(req: &HttpRequest, key: &str) -> Option<String> {
    req.headers()
        .get(key)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
}

/// Raw body upload, filename carried in `X-Filename`. Deliberately not
/// multipart: the browser can `fetch(body: file)` directly, and the bytes go
/// to disk a chunk at a time, so a 200 MB file never lands in memory.
#[post("/api/upload/{room}")]
async fn upload(
    room: web::Path<String>,
    req: HttpRequest,
    mut payload: web::Payload,
    state: web::Data<AppState>,
) -> actix_web::Result<HttpResponse> {
    let name = room.into_inner();
    let issued = match auth::authorize(&state, &req, &name) {
        Ok(issued) => issued,
        Err(refusal) => return Ok(*refusal),
    };

    let id = uuid::Uuid::new_v4().simple().to_string();
    let stored = state.cfg.data_dir.join(&id);

    let mut out = tokio::fs::File::create(&stored).await?;
    let mut size: usize = 0;

    while let Some(chunk) = payload.next().await {
        let chunk = chunk?;
        size += chunk.len();

        if size > state.cfg.max_file {
            drop(out);
            let _ = tokio::fs::remove_file(&stored).await;
            return Ok(HttpResponse::PayloadTooLarge().json(json!({ "error": "too large" })));
        }
        out.write_all(&chunk).await?;
    }
    out.flush().await?;

    let filename = header(&req, "x-filename")
        .map(|raw| safe_filename(&percent_decode(&raw)))
        .unwrap_or_else(|| "file".to_owned());

    let meta = FileMeta {
        id: id.clone(),
        name: filename,
        size: size as u64,
        mime: header(&req, "content-type").unwrap_or_else(|| "application/octet-stream".to_owned()),
        stored,
    };

    state.commit(&name, None, move |room| room.files.push(meta));
    Ok(HttpResponse::Ok().json(json!({ "ok": true, "id": id, "token": issued })))
}

/// `?inline` renders in the browser instead of downloading, so a shared link to
/// an image or PDF previews rather than landing in the Downloads folder.
#[derive(Deserialize)]
struct Disposition {
    inline: Option<String>,
}

#[get("/api/file/{room}/{id}")]
async fn download(
    path: web::Path<(String, String)>,
    query: web::Query<Disposition>,
    req: HttpRequest,
    state: web::Data<AppState>,
) -> actix_web::Result<HttpResponse> {
    let (name, id) = path.into_inner();

    let found = state
        .peek(&name)
        .and_then(|room| room.read().files.iter().find(|file| file.id == id).cloned());

    let Some(file) = found else {
        return Ok(HttpResponse::NotFound().json(json!({ "error": "gone" })));
    };

    let disposition = if query.inline.is_some() {
        DispositionType::Inline
    } else {
        DispositionType::Attachment
    };

    let served = NamedFile::open_async(&file.stored)
        .await?
        .set_content_type(file.mime.parse().unwrap_or(mime::APPLICATION_OCTET_STREAM))
        .set_content_disposition(ContentDisposition {
            disposition,
            parameters: vec![DispositionParam::Filename(file.name.clone())],
        });

    Ok(served.into_response(&req))
}

#[delete("/api/file/{room}/{id}")]
async fn delete(
    path: web::Path<(String, String)>,
    req: HttpRequest,
    state: web::Data<AppState>,
) -> impl Responder {
    let (name, id) = path.into_inner();
    if let Err(refusal) = auth::authorize(&state, &req, &name) {
        return *refusal;
    }

    let mut removed = None;

    state.commit(&name, None, |room| {
        if let Some(index) = room.files.iter().position(|file| file.id == id) {
            removed = Some(room.files.remove(index));
        }
    });

    if let Some(file) = removed {
        let _ = tokio::fs::remove_file(&file.stored).await;
    }
    HttpResponse::Ok().json(json!({ "ok": true }))
}
