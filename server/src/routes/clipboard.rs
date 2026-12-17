//! Text read/write and the server-sent-events stream.

use std::time::Duration;

use actix_web::{HttpRequest, HttpResponse, Responder, get, post, web};
use futures_util::stream::{self, StreamExt};
use serde::Deserialize;
use serde_json::json;
use tokio_stream::wrappers::{BroadcastStream, IntervalStream};

use crate::routes::auth;
use crate::state::AppState;

/// Comment frames keep proxies and phone radios from closing an idle stream.
const HEARTBEAT: Duration = Duration::from_secs(25);

type Frame = Result<web::Bytes, actix_web::Error>;

fn frame(payload: &str) -> Frame {
    Ok(web::Bytes::from(format!("data: {payload}\n\n")))
}

#[get("/api/events/{room}")]
async fn events(room: web::Path<String>, state: web::Data<AppState>) -> impl Responder {
    let name = room.into_inner();

    // Send the current state immediately so a fresh tab is never blank.
    let initial = match serde_json::to_string(&state.snapshot(&name, None)) {
        Ok(payload) => payload,
        Err(err) => {
            log::error!("snapshot failed for {name}: {err}");
            return HttpResponse::InternalServerError().json(json!({ "error": "snapshot" }));
        }
    };
    let opening = stream::once(async move { frame(&initial) });

    let wanted = name.clone();
    let updates = BroadcastStream::new(state.subscribe()).filter_map(move |msg| {
        let wanted = wanted.clone();
        async move {
            match msg {
                Ok((room, payload)) if room == wanted => Some(frame(&payload)),
                // A lagged subscriber simply misses frames; the next one is whole.
                _ => None,
            }
        }
    });

    // The heartbeat doubles as the room's keep-alive: a room being watched but
    // not edited still counts as in use, so Moka will not evict it.
    let ticker = state.clone();
    let watched = name;
    let heartbeat = IntervalStream::new(tokio::time::interval(HEARTBEAT)).map(move |_| {
        ticker.touch(&watched);
        Ok(web::Bytes::from_static(b": ping\n\n"))
    });

    HttpResponse::Ok()
        .content_type("text/event-stream")
        .insert_header(("Cache-Control", "no-cache"))
        .insert_header(("X-Accel-Buffering", "no"))
        // Opt out of the Compress middleware: gzipping an event stream buffers
        // frames, which is exactly what a live stream must not do.
        .insert_header((actix_web::http::header::CONTENT_ENCODING, "identity"))
        .streaming(opening.chain(stream::select(updates, heartbeat)))
}

#[get("/api/room/{room}")]
async fn get_room(room: web::Path<String>, state: web::Data<AppState>) -> impl Responder {
    web::Json(state.snapshot(&room.into_inner(), None))
}

#[derive(Deserialize)]
struct TtlBody {
    minutes: u64,
    client: Option<String>,
}

/// Set how long this room may sit idle before it is discarded. The new value
/// takes effect on the room's next read, which the SSE heartbeat guarantees is
/// within seconds.
#[post("/api/room/{room}/ttl")]
async fn set_ttl(
    room: web::Path<String>,
    body: web::Json<TtlBody>,
    req: HttpRequest,
    state: web::Data<AppState>,
) -> impl Responder {
    let name = room.into_inner();
    let issued = match auth::authorize(&state, &req, &name) {
        Ok(issued) => issued,
        Err(refusal) => return *refusal,
    };

    let body = body.into_inner();
    let ttl = state.cfg.clamp_ttl(body.minutes);
    state.commit(&name, body.client, |room| room.ttl = ttl);

    HttpResponse::Ok().json(json!({
        "ok": true,
        "minutes": ttl.as_secs() / 60,
        "token": issued,
    }))
}

#[derive(Deserialize)]
struct TextBody {
    #[serde(default)]
    text: String,
    client: Option<String>,
}

#[post("/api/room/{room}")]
async fn set_room(
    room: web::Path<String>,
    body: web::Json<TextBody>,
    req: HttpRequest,
    state: web::Data<AppState>,
) -> impl Responder {
    let name = room.into_inner();
    let issued = match auth::authorize(&state, &req, &name) {
        Ok(issued) => issued,
        Err(refusal) => return *refusal,
    };

    let body = body.into_inner();
    state.commit(&name, body.client, |room| room.text = body.text);

    let updated = state.snapshot(&name, None).updated;
    HttpResponse::Ok().json(json!({ "ok": true, "updated": updated, "token": issued }))
}
