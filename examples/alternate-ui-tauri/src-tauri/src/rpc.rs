use serde_json::{json, Value};
use std::{
    collections::HashMap,
    env,
    io::{self, BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::{self, Sender, SyncSender, TrySendError},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

pub type Reply = Result<Value, Value>;
const MAX_FRAME: usize = 8 * 1024 * 1024;
const MAX_REQUEST: usize = 128 * 1024;
const MAX_PENDING: usize = 64;
const CONTROL_RESERVE: usize = 8;
const GRACE: Duration = Duration::from_secs(8);
const NODE_VERSION: &str = "v26.15.1";

pub fn failure(code: &str, message: &str) -> Value {
    json!({ "code": code, "message": message })
}

fn unknown() -> Value {
    failure(
        "OUTCOME_UNKNOWN",
        "Core disconnected. Refresh the chat before trying again.",
    )
}

fn resync() -> Value {
    failure("RESYNC_REQUIRED", "Core disconnected. Restart the app and read saved state.")
}

fn is_read(method: &str) -> bool {
    matches!(method, "core.hello" | "core.getChatPage" | "core.getValuePage" | "listChatSummaries" | "getChat" | "routes")
}

struct Pending {
    response: Sender<Reply>,
    read: bool,
    hello: bool,
}

fn interrupted(read: bool) -> Value {
    if read { resync() } else { unknown() }
}

/// The reader owns the sequence; frontend reloads obtain its cursor with hello.
#[derive(Default)]
struct StreamFence {
    hello: Option<Value>,
    sequence: u64,
}

impl StreamFence {
    fn establish(&mut self, hello: &Value) -> bool {
        if self.hello.is_some()
            || hello["version"]["major"].as_u64() != Some(1)
            || hello["version"]["minor"].as_u64() != Some(0)
            || !hello["instanceId"].as_str().is_some_and(|id| !id.is_empty())
            || !hello["capabilities"].as_array().is_some_and(|items| items.iter().all(Value::is_string))
        {
            return false;
        }
        self.hello = Some(hello.clone());
        true
    }

    fn advance(&mut self, notification: &Value) -> bool {
        let Some(hello) = &self.hello else { return false; };
        let Some(expected) = self.sequence.checked_add(1) else { return false; };
        if notification["instanceId"] != hello["instanceId"]
            || notification["sequence"].as_u64() != Some(expected)
            || !notification["event"].is_object()
        {
            return false;
        }
        self.sequence = expected;
        true
    }

    fn checkpoint(&self) -> Option<Value> {
        let mut hello = self.hello.clone()?;
        hello["sequence"] = json!(self.sequence);
        Some(hello)
    }
}

fn absolute_env(name: &str) -> io::Result<PathBuf> {
    let path = env::var_os(name).map(PathBuf::from).ok_or_else(|| {
        io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("Set {name} to an absolute path"),
        )
    })?;
    if !path.is_absolute() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            format!("{name} must be absolute"),
        ));
    }
    Ok(path)
}

/// The launcher and profile are selected by the trusted operator before the UI exists.
/// The frontend cannot change these paths, send raw frames, or spawn other programs.
pub struct Rpc {
    child: Mutex<Option<Child>>,
    sender: Mutex<Option<SyncSender<Vec<u8>>>>,
    pending: Mutex<HashMap<u64, Pending>>,
    fence: Mutex<StreamFence>,
    next_id: AtomicU64,
    closed: AtomicBool,
}

impl Rpc {
    pub fn launch(app: AppHandle) -> io::Result<Arc<Self>> {
        let launcher = absolute_env("JAI_CORE_LAUNCHER")?;
        let node = absolute_env("JAI_NODE")?;
        let profile = absolute_env("JAI_CORE_PROFILE")?;
        if !launcher.is_file() || !node.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                "The configured Node or Core executable does not exist",
            ));
        }
        let version = Command::new(&node).arg("--version").output()?;
        if !version.status.success()
            || String::from_utf8_lossy(&version.stdout).trim() != NODE_VERSION
        {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                format!("Install Node {NODE_VERSION} and set JAI_NODE"),
            ));
        }
        let node_dir = node
            .parent()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "Invalid Node directory"))?;
        let search_path = env::join_paths(
            std::iter::once(node_dir.to_path_buf()).chain(
                env::var_os("PATH")
                    .map(|path| env::split_paths(&path).collect::<Vec<_>>())
                    .unwrap_or_default(),
            ),
        )
        .map_err(io::Error::other)?;
        let mut child = Command::new(launcher)
            .arg("--profile")
            .arg(profile)
            .env("PATH", search_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()?;
        let input = child.stdin.take().expect("piped stdin");
        let output = child.stdout.take().expect("piped stdout");
        let (sender, receiver) = mpsc::sync_channel::<Vec<u8>>(MAX_PENDING);
        let rpc = Arc::new(Self {
            child: Mutex::new(Some(child)),
            sender: Mutex::new(Some(sender)),
            pending: Mutex::new(HashMap::new()),
            fence: Mutex::new(StreamFence::default()),
            next_id: AtomicU64::new(1),
            closed: AtomicBool::new(false),
        });

        let writer = rpc.clone();
        thread::spawn(move || {
            let mut input = input;
            for frame in receiver {
                if writer.closed.load(Ordering::Acquire) {
                    break;
                }
                if input.write_all(&frame).and_then(|_| input.flush()).is_err() {
                    writer.disconnect();
                    break;
                }
            }
            // Closing the only stdin handle requests Core shutdown.
        });
        let reader = rpc.clone();
        thread::spawn(move || {
            let mut output = BufReader::new(output);
            loop {
                let frame = match read_frame(&mut output) {
                    Ok(Some(frame)) => frame,
                    _ => break,
                };
                let message: Value = match serde_json::from_slice(&frame) {
                    Ok(value) => value,
                    Err(_) => break,
                };
                if message["jsonrpc"] != "2.0" {
                    break;
                }
                if message["method"] == "core.change" {
                    let notification = &message["params"];
                    if !reader.fence.lock().unwrap().advance(notification) {
                        break;
                    }
                    // Forward only contiguous, negotiated notifications.
                    let _ = app.emit_to("main", "core-change", notification.clone());
                } else if let Some(id) = message["id"].as_u64() {
                    // Validate the envelope before releasing a pending responder.
                    let result = if let Some(error) = message.get("error") {
                        Err(failure(
                            error["data"]["code"].as_str().unwrap_or("CORE_ERROR"),
                            error["message"].as_str().unwrap_or("Core request failed."),
                        ))
                    } else if let Some(result) = message.get("result") {
                        Ok(result.clone())
                    } else {
                        break;
                    };
                    let pending = reader.pending.lock().unwrap().remove(&id);
                    if let Some(pending) = pending {
                        if pending.hello {
                            if let Ok(hello) = &result {
                                if !reader.fence.lock().unwrap().establish(hello) {
                                    let _ = pending.response.send(Err(failure("VERSION_UNSUPPORTED", "Unsupported Core protocol.")));
                                    break;
                                }
                            }
                        }
                        let _ = pending.response.send(result);
                    } else {
                        break;
                    }
                } else {
                    break;
                }
            }
            reader.disconnect();
            let _ = app.emit_to("main", "core-disconnected", ());
            reader.reap_child();
        });
        Ok(rpc)
    }

    pub fn request(&self, method: &str, arguments: Vec<Value>, control: bool) -> Reply {
        let result = self.request_raw(method, arguments, control)?;
        if result["pagedValue"] != true { return Ok(result); }
        let name = result["method"].as_str().ok_or_else(|| failure("RESYNC_REQUIRED", "Invalid paged value."))?;
        for attempt in 0..4 {
            let mut cursor = Value::Null;
            let mut text = String::new();
            loop {
                let page = match self.request_raw("core.getValuePage", vec![json!(name), cursor.clone()], true) {
                    Ok(page) => page,
                    Err(error) if error["code"] == "RESYNC_REQUIRED" && attempt < 3 => break,
                    Err(error) => return Err(error),
                };
                text.push_str(page["fragment"].as_str().ok_or_else(|| failure("RESYNC_REQUIRED", "Invalid value page."))?);
                let next = page.get("next").ok_or_else(|| failure("RESYNC_REQUIRED", "Invalid value page."))?.clone();
                if next.is_null() {
                    return serde_json::from_str(&text).map_err(|_| failure("RESYNC_REQUIRED", "Invalid paged value."));
                }
                if next == cursor { return Err(failure("RESYNC_REQUIRED", "Invalid value cursor.")); }
                cursor = next;
            }
        }
        Err(failure("RESYNC_REQUIRED", "Value changed. Refresh it to continue."))
    }

    fn request_raw(&self, method: &str, arguments: Vec<Value>, control: bool) -> Reply {
        if self.closed.load(Ordering::Acquire) {
            return Err(resync());
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        let mut frame = serde_json::to_vec(&json!({
            "jsonrpc": "2.0", "id": id, "method": method, "params": arguments,
        }))
        .expect("JSON value serialization");
        frame.push(b'\n');
        if frame.len() > MAX_REQUEST {
            return Err(failure(
                "PAYLOAD_TOO_LARGE",
                "Example request is too large.",
            ));
        }
        let (response, receiver) = mpsc::channel();
        {
            let mut pending = self.pending.lock().unwrap();
            let limit = if control {
                MAX_PENDING
            } else {
                MAX_PENDING - CONTROL_RESERVE
            };
            if pending.len() >= limit {
                return Err(failure(
                    "BUSY",
                    "Too many pending requests. Wait for Core or stop a reply.",
                ));
            }
            if self.closed.load(Ordering::Acquire) {
                return Err(resync());
            }
            pending.insert(id, Pending { response, read: is_read(method), hello: method == "core.hello" });
        }
        // The writer runs separately, so a blocked child cannot hold the UI thread or prevent shutdown.
        let dispatched = self
            .sender
            .lock()
            .unwrap()
            .as_ref()
            .map(|sender| sender.try_send(frame));
        match dispatched {
            Some(Ok(())) => {}
            Some(Err(TrySendError::Full(_))) => {
                self.pending.lock().unwrap().remove(&id);
                return Err(failure("BUSY", "Core request queue is full."));
            }
            _ => {
                self.pending.lock().unwrap().remove(&id);
                return Err(interrupted(is_read(method)));
            }
        }
        // Long-lived sends deliberately have no RPC deadline. Explicit stop remains available.
        if method == "core.hello" {
            receiver
                .recv_timeout(Duration::from_secs(20))
                .unwrap_or_else(|_| Err(resync()))
        } else {
            receiver.recv().unwrap_or_else(|_| Err(interrupted(is_read(method))))
        }
    }

    fn disconnect(&self) {
        self.closed.store(true, Ordering::Release);
        self.sender.lock().unwrap().take();
        let mut pending = self.pending.lock().unwrap();
        for (_, pending) in pending.drain() {
            let _ = pending.response.send(Err(interrupted(pending.read)));
        }
    }

    pub fn checkpoint(&self) -> Reply {
        if self.closed.load(Ordering::Acquire) { return Err(resync()); }
        self.fence.lock().unwrap().checkpoint().ok_or_else(resync)
    }

    fn reap_child(&self) {
        let mut child_guard = self.child.lock().unwrap();
        let mut child = match child_guard.take() {
            Some(child) => child,
            None => return,
        };
        let deadline = Instant::now() + GRACE;
        loop {
            match child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(50)),
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return;
                }
            }
        }
    }

    pub fn close(&self) {
        self.disconnect();
        self.reap_child();
    }
}

/// Read one LF-delimited frame without allocating beyond the negotiated cap.
fn read_frame(reader: &mut impl BufRead) -> io::Result<Option<Vec<u8>>> {
    let mut frame = Vec::new();
    loop {
        let input = reader.fill_buf()?;
        if input.is_empty() {
            return if frame.is_empty() {
                Ok(None)
            } else {
                Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "Partial Core frame",
                ))
            };
        }
        let end = input.iter().position(|byte| *byte == b'\n');
        let count = end.map_or(input.len(), |index| index + 1);
        if frame.len() + count > MAX_FRAME {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Oversized Core frame",
            ));
        }
        frame.extend_from_slice(&input[..count]);
        reader.consume(count);
        if end.is_some() {
            frame.pop();
            return Ok(Some(frame));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn hello_and_event_fence_reject_invalid_versions_and_stream_gaps() {
        let hello = json!({"version":{"major":1,"minor":0},"instanceId":"core-a","capabilities":["send"]});
        let mut fence = StreamFence::default();
        for minor in [Value::Null, json!(-1), json!(0.5), json!(1), json!("0")] {
            let mut invalid = hello.clone();
            invalid["version"]["minor"] = minor;
            assert!(!fence.establish(&invalid));
        }
        assert!(fence.establish(&hello));
        assert_eq!(fence.checkpoint().unwrap()["sequence"], 0);
        let notification = |instance: &str, sequence: u64| json!({"instanceId":instance,"sequence":sequence,"event":{}});
        assert!(fence.advance(&notification("core-a", 1)));
        assert_eq!(fence.checkpoint().unwrap()["sequence"], 1);
        assert!(!fence.advance(&notification("core-a", 3)));
        assert!(!fence.advance(&notification("core-b", 2)));
        assert!(!fence.advance(&notification("core-a", 1)));
    }

    #[test]
    fn disconnected_host_rejects_pending_mutations_and_reads_and_cannot_submit_again() {
        let (write_sender, write_receiver) = mpsc::channel();
        let (read_sender, read_receiver) = mpsc::channel();
        let (sender, _frames) = mpsc::sync_channel(MAX_PENDING);
        let rpc = Rpc {
            child: Mutex::new(None),
            sender: Mutex::new(Some(sender)),
            pending: Mutex::new(HashMap::from([
                (1, Pending { response: write_sender, read: false, hello: false }),
                (2, Pending { response: read_sender, read: true, hello: false }),
            ])),
            fence: Mutex::new(StreamFence::default()),
            next_id: AtomicU64::new(3),
            closed: AtomicBool::new(false),
        };
        rpc.disconnect();
        assert_eq!(write_receiver.recv().unwrap().unwrap_err()["code"], "OUTCOME_UNKNOWN");
        assert_eq!(read_receiver.recv().unwrap().unwrap_err()["code"], "RESYNC_REQUIRED");
        assert_eq!(rpc.request("send", vec![], false).unwrap_err()["code"], "RESYNC_REQUIRED");
        assert!(rpc.pending.lock().unwrap().is_empty());
        assert!(rpc.sender.lock().unwrap().is_none());
    }

    #[test]
    fn frames_reject_partial_and_oversized_input() {
        assert_eq!(
            read_frame(&mut Cursor::new(b"{}\n[]\n")).unwrap().unwrap(),
            b"{}"
        );
        assert!(read_frame(&mut Cursor::new(b"{}")).is_err());
        assert!(read_frame(&mut Cursor::new(vec![b'a'; MAX_FRAME + 1])).is_err());
    }
}
