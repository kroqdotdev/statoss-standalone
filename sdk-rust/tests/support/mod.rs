//! A small HTTP server that stands in for ingest, and a reader for the envelopes it is sent.
//!
//! No dependencies: std's TcpListener, one thread to accept and one for each
//! connection, HTTP/1.1 with Content-Length bodies, which is what the Sentry
//! crate's transports send.

#![allow(dead_code)]

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::Value;

/// The SDK keeps its state in the process, so the tests that start it take turns.
pub fn serial() -> MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Clone, Debug)]
pub struct Request {
    pub method: String,
    pub path: String,
    /// Header names in lower case.
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}

impl Request {
    pub fn envelope(&self) -> Envelope {
        parse_envelope(&self.body)
    }
}

#[derive(Clone, Debug)]
pub enum Mode {
    /// Answers 200 with `{}`.
    Ok,
    /// Answers with this status and these headers.
    Reply(u16, Vec<(String, String)>),
    /// Reads the request and never answers: ingest that hangs.
    Silent,
}

pub struct Server {
    port: u16,
    requests: Arc<Mutex<Vec<Request>>>,
    mode: Arc<Mutex<Mode>>,
    stop: Arc<AtomicBool>,
    accept: Option<JoinHandle<()>>,
}

impl Server {
    pub fn start() -> Server {
        let listener = TcpListener::bind("127.0.0.1:0").expect("a port to listen on");
        listener.set_nonblocking(true).unwrap();
        let port = listener.local_addr().unwrap().port();
        let requests = Arc::new(Mutex::new(Vec::new()));
        let mode = Arc::new(Mutex::new(Mode::Ok));
        let stop = Arc::new(AtomicBool::new(false));
        let accept = {
            let (requests, mode, stop) = (requests.clone(), mode.clone(), stop.clone());
            thread::spawn(move || {
                let mut connections = Vec::new();
                while !stop.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            let (requests, mode, stop) =
                                (requests.clone(), mode.clone(), stop.clone());
                            connections.push(thread::spawn(move || {
                                serve(stream, &requests, &mode, &stop)
                            }));
                        }
                        Err(_) => thread::sleep(Duration::from_millis(2)),
                    }
                }
                for connection in connections {
                    let _ = connection.join();
                }
            })
        };
        Server {
            port,
            requests,
            mode,
            stop,
            accept: Some(accept),
        }
    }

    /// The app's DSN for this server: app number 42, key `abc123`.
    pub fn dsn(&self) -> String {
        format!("http://abc123@127.0.0.1:{}/42", self.port)
    }

    pub fn set_mode(&self, mode: Mode) {
        *self.mode.lock().unwrap() = mode;
    }

    pub fn requests(&self) -> Vec<Request> {
        self.requests.lock().unwrap().clone()
    }

    /// Every item of the given type, in the order they arrived.
    pub fn items(&self, kind: &str) -> Vec<Item> {
        self.requests()
            .iter()
            .flat_map(|r| r.envelope().items)
            .filter(|i| i.header["type"] == kind)
            .collect()
    }

    /// Waits until at least `count` items of the type have arrived, for up to five seconds.
    pub fn wait_for_items(&self, kind: &str, count: usize) -> bool {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if self.items(kind).len() >= count {
                return true;
            }
            thread::sleep(Duration::from_millis(5));
        }
        false
    }

    /// Waits until `done` is true of the requests so far, for up to five seconds.
    pub fn wait_for(&self, done: impl Fn(&[Request]) -> bool) -> bool {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if done(&self.requests.lock().unwrap()) {
                return true;
            }
            thread::sleep(Duration::from_millis(5));
        }
        false
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(accept) = self.accept.take() {
            let _ = accept.join();
        }
    }
}

fn serve(
    mut stream: TcpStream,
    requests: &Mutex<Vec<Request>>,
    mode: &Mutex<Mode>,
    stop: &AtomicBool,
) {
    stream
        .set_read_timeout(Some(Duration::from_millis(20)))
        .unwrap();
    let mut buffer: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 16 * 1024];
    loop {
        if let Some(end) = find(&buffer, b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&buffer[..end]).into_owned();
            let mut lines = head.split("\r\n");
            let mut start = lines.next().unwrap().split(' ');
            let (method, path) = (
                start.next().unwrap().to_owned(),
                start.next().unwrap().to_owned(),
            );
            let headers: HashMap<String, String> = lines
                .filter_map(|l| l.split_once(':'))
                .map(|(k, v)| (k.trim().to_lowercase(), v.trim().to_owned()))
                .collect();
            assert!(
                !headers
                    .get("transfer-encoding")
                    .is_some_and(|v| v.contains("chunked")),
                "the test server reads Content-Length bodies only"
            );
            let length: usize = headers
                .get("content-length")
                .and_then(|v| v.parse().ok())
                .unwrap_or(0);
            if buffer.len() >= end + 4 + length {
                let body = buffer[end + 4..end + 4 + length].to_vec();
                buffer.drain(..end + 4 + length);
                requests.lock().unwrap().push(Request {
                    method,
                    path,
                    headers,
                    body,
                });
                let current = mode.lock().unwrap().clone();
                match current {
                    Mode::Ok => respond(&mut stream, 200, &[]),
                    Mode::Reply(status, extra) => respond(&mut stream, status, &extra),
                    Mode::Silent => {
                        while !stop.load(Ordering::SeqCst) {
                            thread::sleep(Duration::from_millis(10));
                        }
                        return;
                    }
                }
                continue;
            }
        }
        match stream.read(&mut chunk) {
            Ok(0) => return,
            Ok(n) => buffer.extend_from_slice(&chunk[..n]),
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::TimedOut
                ) =>
            {
                if stop.load(Ordering::SeqCst) {
                    return;
                }
            }
            Err(_) => return,
        }
    }
}

fn respond(stream: &mut TcpStream, status: u16, extra: &[(String, String)]) {
    let mut head = format!("HTTP/1.1 {status} Reply\r\nContent-Length: 2\r\n");
    for (name, value) in extra {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n{}");
    let _ = stream.write_all(head.as_bytes());
}

fn find(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack.windows(needle.len()).position(|w| w == needle)
}

#[derive(Clone, Debug)]
pub struct Envelope {
    pub header: Value,
    pub items: Vec<Item>,
}

#[derive(Clone, Debug)]
pub struct Item {
    pub header: Value,
    pub payload: Value,
}

/// An envelope as Sentry's format writes it: a header line, then items, each a
/// header line and a payload of `length` bytes when the header says so, else a line.
pub fn parse_envelope(body: &[u8]) -> Envelope {
    let mut rest = body;
    let header = json_line(&mut rest).expect("an envelope header");
    let mut items = Vec::new();
    while let Some(item_header) = json_line(&mut rest) {
        let payload: &[u8] = match item_header.get("length").and_then(Value::as_u64) {
            Some(length) => {
                let (payload, tail) = rest.split_at(length as usize);
                rest = tail.strip_prefix(b"\n").unwrap_or(tail);
                payload
            }
            None => {
                let end = rest.iter().position(|b| *b == b'\n').unwrap_or(rest.len());
                let (payload, tail) = rest.split_at(end);
                rest = tail.strip_prefix(b"\n").unwrap_or(tail);
                payload
            }
        };
        items.push(Item {
            header: item_header,
            payload: serde_json::from_slice(payload).expect("a JSON payload"),
        });
    }
    Envelope { header, items }
}

fn json_line(rest: &mut &[u8]) -> Option<Value> {
    while rest.first() == Some(&b'\n') {
        *rest = &rest[1..];
    }
    if rest.is_empty() {
        return None;
    }
    let end = rest.iter().position(|b| *b == b'\n').unwrap_or(rest.len());
    let (line, tail) = rest.split_at(end);
    *rest = tail.strip_prefix(b"\n").unwrap_or(tail);
    Some(serde_json::from_slice(line).expect("a JSON line"))
}
