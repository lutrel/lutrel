//! The host side of the protocol: who may connect, the framing and the answers.
//! Message format: docs/architecture/native-messaging.md.

use std::fmt;
use std::io::{self, Read, Write};

use serde_json::{json, Map, Value};

use super::extension_ids::FIREFOX_EXTENSION_ID;

/// Both ways. Chrome caps host-to-browser messages at 1 MB; requests are tiny, so anything larger is refused
/// before it is read.
pub const MAX_MESSAGE: usize = 1024 * 1024;

pub const PROTOCOL_VERSION: u32 = 2;

/// Requests the host passes on to the running app (`channel`); it answers `ping` itself.
pub const APP_REQUESTS: [&str; 3] = ["pair_request", "pair_confirm", "unlock"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Caller {
    Chrome(String),
    Firefox(String),
}

impl Caller {
    /// Passed on to the app as a label for the pairing sheet and the settings list, never as a credential.
    pub fn browser(&self) -> &'static str {
        match self {
            Self::Chrome(_) => "chrome",
            Self::Firefox(_) => "firefox",
        }
    }
}

/// Chrome passes the caller's origin `chrome-extension://<id>/` first (plus `--parent-window` on Windows),
/// Firefox the path of the host manifest and the extension's id.
pub fn caller(args: &[String]) -> Option<Caller> {
    let first = args.first()?;
    if let Some(origin) = first.strip_prefix("chrome-extension://") {
        return origin
            .strip_suffix('/')
            .filter(|id| !id.is_empty() && !id.contains('/'))
            .map(|id| Caller::Chrome(id.to_owned()));
    }
    match args {
        [_manifest, id] => Some(Caller::Firefox(id.clone())),
        _ => None,
    }
}

/// The browsers only launch the host for the extensions its manifest lists; this checks again, since the
/// manifest is a file in the user's home that anything running as the user can rewrite.
pub fn allowed(caller: &Caller, chrome_ids: &[String]) -> bool {
    match caller {
        Caller::Chrome(id) => chrome_ids.iter().any(|allowed| allowed == id),
        Caller::Firefox(id) => id == FIREFOX_EXTENSION_ID,
    }
}

#[derive(Debug)]
pub enum HostError {
    Refused(String),
    TooLarge(usize),
    Io(io::Error),
}

impl fmt::Display for HostError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Refused(why) => write!(f, "refused: {why}"),
            Self::TooLarge(len) => write!(f, "message of {len} bytes is over {MAX_MESSAGE}"),
            Self::Io(e) => write!(f, "{e}"),
        }
    }
}

impl From<io::Error> for HostError {
    fn from(e: io::Error) -> Self {
        Self::Io(e)
    }
}

/// One message: a 32-bit length in native byte order, then that many bytes of UTF-8 JSON. `None` when the
/// browser closed the port between two messages.
pub fn read_message(input: &mut impl Read) -> Result<Option<Vec<u8>>, HostError> {
    let mut len = [0; 4];
    let mut filled = 0;
    while filled < len.len() {
        match input.read(&mut len[filled..]) {
            Ok(0) if filled == 0 => return Ok(None),
            Ok(0) => return Err(io::Error::from(io::ErrorKind::UnexpectedEof).into()),
            Ok(n) => filled += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e.into()),
        }
    }
    let len = u32::from_ne_bytes(len) as usize;
    if len > MAX_MESSAGE {
        return Err(HostError::TooLarge(len));
    }
    let mut body = vec![0; len];
    input.read_exact(&mut body)?;
    Ok(Some(body))
}

pub fn write_message(output: &mut impl Write, message: &Value) -> Result<(), HostError> {
    let body = serde_json::to_vec(message).map_err(io::Error::from)?;
    if body.len() > MAX_MESSAGE {
        return Err(HostError::TooLarge(body.len()));
    }
    output.write_all(&(body.len() as u32).to_ne_bytes())?;
    output.write_all(&body)?;
    output.flush()?;
    Ok(())
}

/// A request's fields and its `id`, or the error answer for a request that can't be read.
pub fn parse(request: &[u8]) -> Result<(Map<String, Value>, Option<Value>), Value> {
    let Ok(Value::Object(request)) = serde_json::from_slice::<Value>(request) else {
        return Err(error("bad_request", None));
    };
    let id = match request.get("id") {
        None => None,
        Some(id @ (Value::String(_) | Value::Number(_))) => Some(id.clone()),
        Some(_) => return Err(error("bad_request", None)),
    };
    Ok((request, id))
}

/// What the extension hears when no app answers: an app that is not running has no open vault.
fn app_unavailable(kind: &str) -> Value {
    let kind = if kind == "unlock" { "unlock" } else { "pair" };
    json!({ "type": kind, "status": "locked" })
}

/// The answer to one request. A request the host can't read gets an error answer and the port stays open.
/// `relay` passes a request to the running app; `None` when no app answers.
pub fn respond(
    request: &[u8],
    caller: &Caller,
    relay: &mut impl FnMut(&Value) -> Option<Value>,
) -> Value {
    let (mut fields, id) = match parse(request) {
        Ok(parsed) => parsed,
        Err(answer) => return answer,
    };
    match fields.get("type").and_then(Value::as_str) {
        Some("ping") => with_id(json!({ "type": "pong", "protocol": PROTOCOL_VERSION }), id),
        Some(kind) if APP_REQUESTS.contains(&kind) => {
            let unavailable = app_unavailable(kind);
            fields.insert("browser".into(), caller.browser().into());
            match relay(&Value::Object(fields)) {
                Some(answer @ Value::Object(_)) => with_id(answer, id),
                _ => with_id(unavailable, id),
            }
        }
        Some(_) => error("unknown_type", id),
        None => error("bad_request", id),
    }
}

pub fn error(code: &str, id: Option<Value>) -> Value {
    with_id(json!({ "type": "error", "error": code }), id)
}

/// The request's `id`, set by the host over whatever the app put there.
pub fn with_id(mut response: Value, id: Option<Value>) -> Value {
    if let (Some(id), Some(fields)) = (id, response.as_object_mut()) {
        fields.insert("id".into(), id);
    }
    response
}

/// Serves one browser connection: checks the caller before reading anything, then answers each request
/// until the browser closes the port. A framing error ends it, since the stream can't be resynchronized.
pub fn run(
    args: &[String],
    chrome_ids: &[String],
    mut input: impl Read,
    mut output: impl Write,
    mut relay: impl FnMut(&Value) -> Option<Value>,
) -> Result<(), HostError> {
    let caller = caller(args).ok_or_else(|| {
        HostError::Refused(format!("no extension origin in the arguments {args:?}"))
    })?;
    if !allowed(&caller, chrome_ids) {
        return Err(HostError::Refused(format!("{caller:?} may not connect")));
    }
    while let Some(request) = read_message(&mut input)? {
        write_message(&mut output, &respond(&request, &caller, &mut relay))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    const CHROME_ID: &str = "abcdefghijklmnopabcdefghijklmnop";

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|arg| (*arg).to_owned()).collect()
    }

    fn chrome_ids() -> Vec<String> {
        vec![CHROME_ID.to_owned()]
    }

    fn frame(body: &[u8]) -> Vec<u8> {
        [&(body.len() as u32).to_ne_bytes()[..], body].concat()
    }

    fn frames(bodies: &[&str]) -> Vec<u8> {
        bodies
            .iter()
            .flat_map(|body| frame(body.as_bytes()))
            .collect()
    }

    fn read_all(mut output: &[u8]) -> Vec<Value> {
        let mut messages = Vec::new();
        while let Some(body) = read_message(&mut output).unwrap() {
            messages.push(serde_json::from_slice(&body).unwrap());
        }
        messages
    }

    fn serve(args: &[String], input: Vec<u8>) -> (Result<(), HostError>, Vec<u8>) {
        serve_with(args, input, |_| None)
    }

    fn serve_with(
        args: &[String],
        input: Vec<u8>,
        relay: impl FnMut(&Value) -> Option<Value>,
    ) -> (Result<(), HostError>, Vec<u8>) {
        let mut output = Vec::new();
        let result = run(args, &chrome_ids(), Cursor::new(input), &mut output, relay);
        (result, output)
    }

    #[test]
    fn reads_the_caller_from_chrome_and_firefox_arguments() {
        let chrome = format!("chrome-extension://{CHROME_ID}/");
        assert_eq!(
            caller(&args(&[&chrome])),
            Some(Caller::Chrome(CHROME_ID.into()))
        );
        assert_eq!(
            caller(&args(&[&chrome, "--parent-window=0"])),
            Some(Caller::Chrome(CHROME_ID.into()))
        );
        assert_eq!(
            caller(&args(&["/path/com.lutrel.pass.json", "lutrel@lutrel.com"])),
            Some(Caller::Firefox("lutrel@lutrel.com".into()))
        );
        assert_eq!(caller(&[]), None);
        assert_eq!(caller(&args(&["lutrel@lutrel.com"])), None);
        assert_eq!(
            caller(&args(&[&format!("chrome-extension://{CHROME_ID}")])),
            None
        );
        assert_eq!(
            caller(&args(&[&format!("chrome-extension://{CHROME_ID}/x/")])),
            None
        );
        assert_eq!(caller(&args(&["chrome-extension:///"])), None);
    }

    #[test]
    fn only_the_configured_extensions_may_connect() {
        assert!(allowed(&Caller::Chrome(CHROME_ID.into()), &chrome_ids()));
        assert!(!allowed(
            &Caller::Chrome("pppppppppppppppppppppppppppppppp".into()),
            &chrome_ids()
        ));
        assert!(!allowed(&Caller::Chrome(CHROME_ID.into()), &[]));
        assert!(allowed(&Caller::Firefox("lutrel@lutrel.com".into()), &[]));
        assert!(!allowed(
            &Caller::Firefox("other@example.com".into()),
            &chrome_ids()
        ));
    }

    #[test]
    fn answers_a_ping_from_an_allowed_extension() {
        let chrome = format!("chrome-extension://{CHROME_ID}/");
        for caller in [
            args(&[&chrome]),
            args(&["/manifest.json", "lutrel@lutrel.com"]),
        ] {
            let (result, output) = serve(&caller, frames(&[r#"{"type":"ping","id":7}"#]));
            result.unwrap();
            assert_eq!(
                read_all(&output),
                [json!({ "type": "pong", "protocol": 2, "id": 7 })]
            );
        }
    }

    #[test]
    fn refuses_another_extension_before_reading_anything() {
        let other = args(&["chrome-extension://pppppppppppppppppppppppppppppppp/"]);
        for caller in [
            other,
            args(&["/manifest.json", "other@example.com"]),
            args(&[]),
        ] {
            let (result, output) = serve(&caller, frames(&[r#"{"type":"ping"}"#]));
            assert!(matches!(result, Err(HostError::Refused(_))), "{caller:?}");
            assert!(output.is_empty());
        }
    }

    #[test]
    fn answers_every_request_in_order_until_the_port_closes() {
        let firefox = args(&["/manifest.json", "lutrel@lutrel.com"]);
        let input = frames(&[
            r#"{"type":"ping","id":"a"}"#,
            r#"{"type":"unlock","id":"b"}"#,
            r#"{"type":"open","id":"b2"}"#,
            r#"{"id":"c"}"#,
            "not json",
            "[]",
            r#"{"type":"ping","id":{"nested":true}}"#,
            r#"{"type":"ping"}"#,
        ]);
        let (result, output) = serve(&firefox, input);
        result.unwrap();
        assert_eq!(
            read_all(&output),
            [
                json!({ "type": "pong", "protocol": 2, "id": "a" }),
                json!({ "type": "unlock", "status": "locked", "id": "b" }),
                json!({ "type": "error", "error": "unknown_type", "id": "b2" }),
                json!({ "type": "error", "error": "bad_request", "id": "c" }),
                json!({ "type": "error", "error": "bad_request" }),
                json!({ "type": "error", "error": "bad_request" }),
                json!({ "type": "error", "error": "bad_request" }),
                json!({ "type": "pong", "protocol": 2 }),
            ]
        );
    }

    #[test]
    fn passes_app_requests_on_with_the_browser_and_keeps_the_request_id() {
        let chrome = format!("chrome-extension://{CHROME_ID}/");
        let mut seen = Vec::new();
        let (result, output) = serve_with(
            &args(&[&chrome]),
            frames(&[
                r#"{"type":"unlock","id":3,"key":"k"}"#,
                r#"{"type":"pair_request","id":4}"#,
                r#"{"type":"ping","id":5}"#,
            ]),
            |request| {
                seen.push(request.clone());
                Some(json!({ "type": "unlock", "status": "not_paired", "id": "forged" }))
            },
        );
        result.unwrap();
        assert_eq!(
            seen,
            [
                json!({ "type": "unlock", "id": 3, "key": "k", "browser": "chrome" }),
                json!({ "type": "pair_request", "id": 4, "browser": "chrome" }),
            ]
        );
        assert_eq!(
            read_all(&output),
            [
                json!({ "type": "unlock", "status": "not_paired", "id": 3 }),
                json!({ "type": "unlock", "status": "not_paired", "id": 4 }),
                json!({ "type": "pong", "protocol": 2, "id": 5 }),
            ]
        );
    }

    #[test]
    fn without_an_app_answer_the_extension_hears_locked() {
        let firefox = args(&["/manifest.json", "lutrel@lutrel.com"]);
        let (result, output) = serve_with(
            &firefox,
            frames(&[
                r#"{"type":"unlock","id":1}"#,
                r#"{"type":"pair_confirm","id":2}"#,
            ]),
            |_| Some(json!("not an object")),
        );
        result.unwrap();
        assert_eq!(
            read_all(&output),
            [
                json!({ "type": "unlock", "status": "locked", "id": 1 }),
                json!({ "type": "pair", "status": "locked", "id": 2 }),
            ]
        );
    }

    #[test]
    fn frames_carry_a_native_endian_length() {
        let mut output = Vec::new();
        write_message(&mut output, &json!({ "type": "pong" })).unwrap();
        let body = br#"{"type":"pong"}"#;
        assert_eq!(output[..4], (body.len() as u32).to_ne_bytes());
        assert_eq!(&output[4..], body);
    }

    #[test]
    fn a_closed_port_between_messages_ends_cleanly() {
        assert!(read_message(&mut &[][..]).unwrap().is_none());
        assert_eq!(
            read_message(&mut &frame(b"{}")[..]).unwrap().unwrap(),
            b"{}"
        );
    }

    #[test]
    fn refuses_truncated_frames() {
        let mut half_length = &[1u8, 0][..];
        assert!(matches!(
            read_message(&mut half_length),
            Err(HostError::Io(_))
        ));
        let mut short_body = &frame(br#"{"type":"ping"}"#)[..10];
        assert!(matches!(
            read_message(&mut short_body),
            Err(HostError::Io(_))
        ));
    }

    #[test]
    fn refuses_a_message_over_the_limit_without_reading_it() {
        let at_limit = frame(&vec![b' '; MAX_MESSAGE]);
        assert_eq!(
            read_message(&mut &at_limit[..]).unwrap().unwrap().len(),
            MAX_MESSAGE
        );
        let over = ((MAX_MESSAGE + 1) as u32).to_ne_bytes();
        assert!(matches!(
            read_message(&mut &over[..]),
            Err(HostError::TooLarge(_))
        ));
        let mut output = Vec::new();
        let large = Value::String("x".repeat(MAX_MESSAGE));
        assert!(matches!(
            write_message(&mut output, &large),
            Err(HostError::TooLarge(_))
        ));
        assert!(output.is_empty());
    }

    #[test]
    fn a_framing_error_ends_the_connection_after_the_answers_so_far() {
        let firefox = args(&["/manifest.json", "lutrel@lutrel.com"]);
        let mut input = frames(&[r#"{"type":"ping"}"#]);
        input.extend_from_slice(&((MAX_MESSAGE + 1) as u32).to_ne_bytes());
        input.extend_from_slice(&frames(&[r#"{"type":"ping"}"#]));
        let (result, output) = serve(&firefox, input);
        assert!(matches!(result, Err(HostError::TooLarge(_))));
        assert_eq!(
            read_all(&output),
            [json!({ "type": "pong", "protocol": 2 })]
        );
    }
}
