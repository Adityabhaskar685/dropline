//! Write authorization. Reads are open to anyone who can reach the server;
//! every write must present the room's owner token.

use actix_web::{HttpRequest, HttpResponse};

use crate::state::{Access, AppState};

pub const TOKEN_HEADER: &str = "x-dropline-token";

pub fn presented(req: &HttpRequest) -> Option<String> {
    req.headers()
        .get(TOKEN_HEADER)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
}

/// Response for a write attempted by a device that does not own the room.
pub fn denied() -> HttpResponse {
    HttpResponse::Forbidden().json(serde_json::json!({
        "error": "read_only",
        "message": "This room belongs to another device. You can view it, but not change it.",
    }))
}

/// Check a write, returning the token to hand back when this request claimed
/// the room, or `Err` with the refusal to return as-is. The response is boxed
/// because it dwarfs the success value.
pub fn authorize(
    state: &AppState,
    req: &HttpRequest,
    room: &str,
) -> Result<Option<String>, Box<HttpResponse>> {
    match state.authorize(room, presented(req).as_deref()) {
        Access::Granted { issued } => Ok(issued),
        Access::Denied => Err(Box::new(denied())),
    }
}
