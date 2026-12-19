mod rpc;

use rpc::{failure, Reply, Rpc};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    io,
    sync::{Arc, Mutex},
};
use tauri::{
    utils::config::WebviewUrl, webview::NewWindowResponse, Manager, State, WebviewWindow,
    WebviewWindowBuilder,
};

struct Host {
    rpc: Arc<Rpc>,
    writes: WriteIds,
}

/// WebKit may replay an in-flight Tauri invocation when its document reloads. A
/// nonce belongs to a single user action and the trusted local host lifetime.
/// Never evict a nonce: an old replay could otherwise become a new mutation.
const MAX_WRITE_IDS: usize = 65_536;
#[derive(Default)]
struct WriteIds(Mutex<HashSet<String>>);

impl WriteIds {
    fn reserve(&self, id: String) -> Result<(), Value> {
        if id.len() != 32 || !id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return Err(failure("INVALID_ARGUMENT", "An action ID is required."));
        }
        let mut seen = self.0.lock().unwrap();
        if seen.contains(&id) {
            return Err(failure(
                "OUTCOME_UNKNOWN",
                "This action was already submitted. Refresh before trying again.",
            ));
        }
        if seen.len() >= MAX_WRITE_IDS {
            return Err(failure("BUSY", "Action limit reached. Quit and reopen this example before submitting a new action."));
        }
        seen.insert(id);
        Ok(())
    }
}

fn trusted_url(url: &tauri::Url) -> bool {
    url.scheme() == "tauri"
        && url.host_str() == Some("localhost")
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(url.path(), "/" | "/index.html")
        && url.query().is_none()
}

fn trusted(window: &WebviewWindow) -> Result<(), Value> {
    if window.label() != "main" || !window.url().is_ok_and(|url| trusted_url(&url)) {
        return Err(failure(
            "PERMISSION_DENIED",
            "Untrusted application window.",
        ));
    }
    Ok(())
}

async fn call(
    window: WebviewWindow,
    host: State<'_, Host>,
    method: &'static str,
    args: Vec<Value>,
    control: bool,
) -> Reply {
    trusted(&window)?;
    let rpc = host.rpc.clone();
    tauri::async_runtime::spawn_blocking(move || rpc.request(method, args, control))
        .await
        .map_err(|_| {
            failure(
                "OUTCOME_UNKNOWN",
                "Core request was interrupted. Refresh before trying again.",
            )
        })?
}

async fn mutate(
    window: WebviewWindow,
    host: State<'_, Host>,
    operation_id: String,
    method: &'static str,
    args: Vec<Value>,
    control: bool,
) -> Reply {
    trusted(&window)?;
    host.writes.reserve(operation_id)?;
    call(window, host, method, args, control).await
}

#[tauri::command]
fn core_hello(window: WebviewWindow, host: State<'_, Host>) -> Reply {
    trusted(&window)?;
    host.rpc.checkpoint()
}

#[tauri::command]
async fn core_list_chats(window: WebviewWindow, host: State<'_, Host>) -> Reply {
    call(window, host, "listChatSummaries", vec![], true).await
}

#[tauri::command]
async fn core_create_chat(
    window: WebviewWindow,
    host: State<'_, Host>,
    operation_id: String,
) -> Reply {
    mutate(window, host, operation_id, "createChat", vec![], false).await
}

#[tauri::command]
async fn core_get_chat(window: WebviewWindow, host: State<'_, Host>, chat_id: String) -> Reply {
    trusted(&window)?;
    let rpc = host.rpc.clone();
    tauri::async_runtime::spawn_blocking(move || read_chat(&rpc, &chat_id))
        .await
        .map_err(|_| failure("RESYNC_REQUIRED", "Chat read was interrupted."))?
}

/// Fetch full chat state, paging only when the stdio response cannot fit one frame.
fn read_chat(rpc: &Rpc, chat_id: &str) -> Reply {
    let initial = rpc.request("getChat", vec![json!(chat_id)], true)?;
    if initial["paged"] != true {
        return Ok(initial);
    }
    let malformed = || failure("RESYNC_REQUIRED", "Chat changed. Refresh it to continue.");
    let mut cursor = Value::Null;
    let mut header_json = String::new();
    let mut messages: Vec<Value> = Vec::new();
    let mut metadata_json = String::new();
    let mut revision = None;
    let mut offset = 0usize;
    loop {
        let page = rpc.request(
            "core.getChatPage",
            vec![json!(chat_id), cursor.clone()],
            true,
        )?;
        let current_revision = page["revision"].as_str().ok_or_else(malformed)?;
        if revision
            .as_deref()
            .is_some_and(|previous| previous != current_revision)
        {
            return Err(malformed());
        }
        revision = Some(current_revision.to_owned());
        if let Some(value) = page.get("headerFragment") {
            header_json.push_str(value.as_str().ok_or_else(malformed)?);
        }
        if let Some(value) = page.get("metadataFragment") {
            metadata_json.push_str(value.as_str().ok_or_else(malformed)?);
        }
        for entry in page["entries"].as_array().ok_or_else(malformed)? {
            let start = entry["offset"].as_u64().ok_or_else(malformed)? as usize;
            let text = entry["text"].as_str().ok_or_else(malformed)?;
            if start == 0 {
                let mut message: Value = serde_json::from_str(&metadata_json).map_err(|_| malformed())?;
                metadata_json.clear();
                if message["id"] != entry["messageId"] { return Err(malformed()); }
                message["content"] = json!(text);
                messages.push(message);
                offset = text.encode_utf16().count();
            } else {
                let previous = messages.last_mut().ok_or_else(malformed)?;
                if start != offset || previous["id"] != entry["messageId"] {
                    return Err(malformed());
                }
                let mut content = previous["content"]
                    .as_str()
                    .ok_or_else(malformed)?
                    .to_owned();
                content.push_str(text);
                previous["content"] = json!(content);
                offset += text.encode_utf16().count();
            }
        }
        let next = page.get("next").ok_or_else(malformed)?.clone();
        if next.is_null() {
            break;
        }
        if next == cursor {
            return Err(malformed());
        }
        cursor = next;
    }
    let mut chat: Value = serde_json::from_str(&header_json).map_err(|_| malformed())?;
    chat["messages"] = json!(messages);
    Ok(chat)
}

#[tauri::command]
async fn core_send(
    window: WebviewWindow,
    host: State<'_, Host>,
    operation_id: String,
    chat_id: String,
    text: String,
) -> Reply {
    if text.trim().is_empty() || text.len() > 64 * 1024 {
        return Err(failure(
            "INVALID_ARGUMENT",
            "Enter a message of at most 64 KiB.",
        ));
    }
    mutate(
        window,
        host,
        operation_id,
        "send",
        vec![json!(chat_id), json!(text)],
        false,
    )
    .await
}

#[tauri::command]
async fn core_stop(
    window: WebviewWindow,
    host: State<'_, Host>,
    operation_id: String,
    chat_id: String,
    reply_id: String,
) -> Reply {
    mutate(
        window,
        host,
        operation_id,
        "stopReply",
        vec![json!(chat_id), json!(reply_id)],
        true,
    )
    .await
}

#[tauri::command]
async fn core_answer(
    window: WebviewWindow,
    host: State<'_, Host>,
    operation_id: String,
    decision_id: String,
    option: u32,
) -> Reply {
    mutate(
        window,
        host,
        operation_id,
        "answerDecision",
        vec![json!(decision_id), json!(option)],
        true,
    )
    .await
}

#[tauri::command]
async fn core_routes(window: WebviewWindow, host: State<'_, Host>) -> Reply {
    call(window, host, "routes", vec![], true).await
}

#[tauri::command]
async fn core_save_key(
    window: WebviewWindow,
    host: State<'_, Host>,
    operation_id: String,
    provider: String,
    key: String,
) -> Reply {
    if !matches!(provider.as_str(), "openrouter" | "orcarouter")
        || key.is_empty()
        || key.len() > 4096
    {
        return Err(failure(
            "INVALID_ARGUMENT",
            "Enter a key for an available provider.",
        ));
    }
    mutate(
        window,
        host,
        operation_id,
        "saveProviderKey",
        vec![json!(provider), json!(key)],
        false,
    )
    .await
}

#[tauri::command]
async fn core_remove_key(
    window: WebviewWindow,
    host: State<'_, Host>,
    operation_id: String,
    provider: String,
) -> Reply {
    if !matches!(provider.as_str(), "openrouter" | "orcarouter") {
        return Err(failure("INVALID_ARGUMENT", "Unknown provider."));
    }
    mutate(
        window,
        host,
        operation_id,
        "removeProviderKey",
        vec![json!(provider)],
        false,
    )
    .await
}

fn main() {
    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            core_hello, core_list_chats, core_create_chat, core_get_chat, core_send,
            core_stop, core_answer, core_routes, core_save_key, core_remove_key,
        ])
        .setup(|app| {
            let rpc = Rpc::launch(app.handle().clone())?;
            match rpc.request("core.hello", vec![json!({"major": 1, "minor": 0})], true) {
                Ok(_) if rpc.checkpoint().is_ok() => {},
                _ => {
                    rpc.close();
                    return Err(io::Error::other("Core handshake failed. Verify the configured launcher and independent profile.").into());
                }
            };
            app.manage(Host { rpc: rpc.clone(), writes: WriteIds::default() });
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("JAI Core independent UI")
                .inner_size(960.0, 680.0)
                .on_navigation(trusted_url)
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .build();
            if let Err(error) = window {
                rpc.close();
                return Err(error.into());
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Failed to start the independent UI");
    app.run(|app, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            if let Some(host) = app.try_state::<Host>() {
                host.rpc.close();
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn write_ids_reject_replay_without_eviction() {
        let ledger = WriteIds::default();
        assert_eq!(
            ledger.reserve("invalid".into()).unwrap_err()["code"],
            "INVALID_ARGUMENT"
        );
        let first = format!("{:032x}", 0);
        ledger.reserve(first.clone()).unwrap();
        assert_eq!(
            ledger.reserve(first.clone()).unwrap_err()["code"],
            "OUTCOME_UNKNOWN"
        );
        for index in 1..MAX_WRITE_IDS {
            ledger.reserve(format!("{:032x}", index)).unwrap();
        }
        assert_eq!(
            ledger.reserve(first).unwrap_err()["code"],
            "OUTCOME_UNKNOWN"
        );
        assert_eq!(
            ledger
                .reserve(format!("{:032x}", MAX_WRITE_IDS))
                .unwrap_err()["code"],
            "BUSY"
        );
    }

    #[test]
    fn only_the_local_document_can_navigate() {
        for url in ["tauri://localhost/", "tauri://localhost/index.html"] {
            assert!(trusted_url(&url.parse().unwrap()));
        }
        for url in [
            "https://example.com/",
            "tauri://evil/index.html",
            "tauri://localhost/other.html",
            "tauri://localhost/index.html?x=1",
            "http://localhost/",
        ] {
            assert!(!trusted_url(&url.parse().unwrap()));
        }
    }
}
