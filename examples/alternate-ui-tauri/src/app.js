import { parseTheme, resolveTheme, THEME_MAX_BYTES } from "@tntfx/jai-theme";
import { createTranscriptRenderer } from "./transcript.js";

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;
const element = (id) => document.getElementById(id);
const status = (text) => {
  element("status").textContent = text;
};
const errorText = (error) => error?.message ?? String(error);
const state = {
  hello: null,
  sequence: null,
  checkpoint: null,
  id: null,
  chat: null,
  read: null,
  disconnected: false,
  ready: false,
  initialChanges: [],
  initialBytes: 0,
  listDirty: false,
  transition: null,
};
let renderPending = false;
let listVersion = 0;
let activeTheme = null;
let pendingTheme = null;
const pendingMutations = new Set();
const renderTranscript = createTranscriptRenderer(element("messages"));

function button(label, handler) {
  const node = document.createElement("button");
  node.type = "button";
  node.textContent = label;
  node.addEventListener("click", handler);
  return node;
}

function scheduleRender() {
  if (renderPending) return;
  renderPending = true;
  // Core changes must be visible after a background WebView reload as well as in
  // a focused window. Coalesce render work without waiting for a display frame.
  queueMicrotask(() => {
    renderPending = false;
    render();
  });
}

const supports = (method) =>
  state.ready && !state.disconnected && state.hello?.capabilities.includes(method);

function pauseSession(transportLost) {
  state.disconnected = true;
  state.ready = false;
  state.read = null;
  state.initialChanges = [];
  state.initialBytes = 0;
  listVersion++;
  for (const reject of pendingMutations) {
    reject(new Error("OUTCOME_UNKNOWN: Check saved state before trying again."));
  }
  pendingMutations.clear();
  element("connection").textContent = transportLost
    ? "Disconnected. Restart this application to reconnect."
    : "Change stream interrupted. Reload UI to read saved state.";
  status("Check saved state before trying again.");
  scheduleRender();
}

function disconnected() {
  pauseSession(true);
}

function streamGap() {
  if (state.disconnected) return;
  // Only the host owns Core's lifetime. A lost WebView stream requires a new checkpoint.
  pauseSession(false);
}

// A user action gets one nonce. The host rejects an IPC replay (including WebView reload).
async function mutate(command, args = {}) {
  if (!state.ready || state.disconnected)
    throw new Error("RESYNC_REQUIRED: Reload UI and read saved state first.");
  const operationId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  let rejectPending;
  const interrupted = new Promise((_, reject) => {
    rejectPending = reject;
    pendingMutations.add(reject);
  });
  try {
    return await Promise.race([invoke(command, { ...args, operationId }), interrupted]);
  } catch (error) {
    if (["OUTCOME_UNKNOWN", "RESYNC_REQUIRED"].includes(error?.code)) streamGap();
    throw error;
  } finally {
    pendingMutations.delete(rejectPending);
  }
}

// WebKit navigation can discard a read callback while leaving the host alive.
// Only these authoritative reads may be attempted again; no mutation uses this helper.
class ReadDeadline extends Error {}
async function readCore(command, args) {
  if (!["core_list_chats", "core_get_chat", "core_routes"].includes(command)) {
    throw new Error("Unsupported read.");
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    let timer;
    try {
      return await Promise.race([
        invoke(command, args),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new ReadDeadline("Core read interrupted. Refresh to try again.")),
            3000,
          );
        }),
      ]);
    } catch (error) {
      if (state.disconnected || !(error instanceof ReadDeadline) || attempt === 1) throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}

async function loadList(readSelected = true) {
  const version = ++listVersion;
  const chats = await readCore("core_list_chats");
  if (state.disconnected || version !== listVersion) return chats;
  if ((!state.id || !chats.some((chat) => chat.id === state.id)) && chats.length) {
    const previous = localStorage.getItem("jai-example-chat");
    const chosen = chats.find((chat) => chat.id === previous)?.id ?? chats[0].id;
    if (!readSelected) {
      state.id = chosen;
      localStorage.setItem("jai-example-chat", chosen);
    }
  }
  const nav = element("chats");
  nav.replaceChildren();
  for (const chat of chats) {
    const item = button(chat.title, () => void selectChat(chat.id));
    item.dataset.chatId = chat.id;
    if (chat.id === state.id) item.setAttribute("aria-current", "true");
    nav.append(item);
  }
  if (readSelected && (!state.id || !chats.some((chat) => chat.id === state.id)) && chats.length) {
    const previous = localStorage.getItem("jai-example-chat");
    await selectChat(chats.find((chat) => chat.id === previous)?.id ?? chats[0].id, false);
  } else if (!chats.length) {
    state.id = null;
    state.chat = null;
    state.read = null;
    state.transition = null;
    scheduleRender();
  }
  return chats;
}

function render() {
  const chat = state.chat;
  element("title").textContent = chat?.title ?? "Choose a chat";
  renderTranscript(chat?.messages ?? []);
  const reply = chat?.messages.at(-1);
  element("stop").disabled = !(
    supports("stopReply") &&
    reply?.role === "assistant" &&
    reply.status === "streaming"
  );
  element("create").disabled = !supports("createChat");
  element("provider-form").querySelector('button[type="submit"]').disabled =
    !supports("saveProviderKey");
  element("remove-key").disabled = !supports("removeProviderKey");
  element("message").disabled = !(chat && supports("send"));
  element("send").disabled = element("message").disabled;
  const decision = element("decision");
  decision.hidden = !chat?.decision;
  decision.replaceChildren();
  if (chat?.decision) {
    const { id, question, options } = chat.decision;
    const prompt = document.createElement("p");
    prompt.textContent = question;
    decision.append(prompt);
    options.forEach((option, index) => {
      const choose = button(option, async () => {
        if (!supports("answerDecision")) return;
        try {
          choose.disabled = true;
          await mutate("core_answer", { decisionId: id, option: index });
          await refresh();
        } catch (error) {
          status(errorText(error));
        }
      });
      choose.disabled = !supports("answerDecision");
      decision.append(choose);
    });
  }
  const queued = chat?.queuedMessages ?? [];
  const count = state.transition?.queuedCount ?? queued.length;
  element("queued").hidden = count === 0;
  element("queued").textContent =
    count !== queued.length
      ? `${count} queued · Refreshing…`
      : count
        ? `${count} queued: ${queued.map((item) => item.content).join(" · ")}`
        : "";
}

// A delta includes its existing UTF-16 offset. Ignore overlap already covered by the
// authoritative read, but refresh if the message or text does not match the stream.
function mergeDelta(event) {
  const message = state.chat?.messages.find((item) => item.id === event.messageId);
  if (
    !message ||
    !Number.isSafeInteger(event.offset) ||
    event.offset < 0 ||
    event.offset > message.content.length
  )
    return false;
  const overlap = Math.min(message.content.length - event.offset, event.delta.length);
  if (message.content.slice(event.offset, event.offset + overlap) !== event.delta.slice(0, overlap))
    return false;
  message.content += event.delta.slice(overlap);
  return true;
}

function applyTransition(transition) {
  if (!state.chat || !transition) return;
  state.transition = transition;
  if (transition.draftCleared) state.chat.draft = "";
  state.chat.status = transition.chatStatus;
  if (transition.reply) {
    const reply = state.chat.messages.find((message) => message.id === transition.reply.id);
    if (reply) reply.status = transition.reply.status;
  }
  if (state.chat.decision?.id !== transition.decisionId) state.chat.decision = null;
}

async function refresh() {
  if (!state.id || state.disconnected) return;
  if (state.read?.id === state.id) return state.read.task;
  const id = state.id;
  const read = { id, changes: [], bytes: 0, dirty: false, transition: null, task: null };
  state.read = read;
  read.task = (async () => {
    try {
      const next = await readCore("core_get_chat", { chatId: id });
      if (state.read !== read || state.id !== id) return;
      state.chat = next;
      state.transition = null;
      applyTransition(read.transition);
      for (const event of read.changes) {
        if (!mergeDelta(event)) read.dirty = true;
      }
      scheduleRender();
      return !read.dirty;
    } catch (error) {
      if (!state.disconnected && state.id === id) {
        state.chat = null;
        state.transition = null;
        scheduleRender();
        status(errorText(error));
      }
      return false;
    } finally {
      if (state.read === read) {
        state.read = null;
        if (read.dirty && state.id === id && state.ready) setTimeout(() => void refresh(), 0);
      }
    }
  })();
  return read.task;
}

async function selectChat(id, refreshList = true) {
  if (state.disconnected) return;
  state.id = id;
  for (const item of element("chats").children) {
    if (item.dataset.chatId === id) item.setAttribute("aria-current", "true");
    else item.removeAttribute("aria-current");
  }
  state.chat = null;
  state.read = null;
  state.transition = null;
  localStorage.setItem("jai-example-chat", id);
  scheduleRender();
  try {
    await Promise.all([refresh(), ...(refreshList ? [loadList()] : [])]);
  } catch (error) {
    status(errorText(error));
  }
}

function onChange(notification) {
  if (state.disconnected) return;
  if (!state.hello) {
    // The host checkpoint covers earlier events. Bound the events between subscription and hello.
    state.initialBytes += JSON.stringify(notification).length * 2;
    if (state.initialChanges.length >= 1024 || state.initialBytes > 8 * 1024 * 1024) streamGap();
    else state.initialChanges.push(notification);
    return;
  }
  if (
    notification.instanceId !== state.hello.instanceId ||
    !Number.isSafeInteger(notification.sequence) ||
    notification.sequence < 1 ||
    !notification.event ||
    typeof notification.event !== "object" ||
    Array.isArray(notification.event)
  ) {
    streamGap();
    return;
  }
  if (notification.sequence <= state.checkpoint) return; // covered by the host checkpoint
  if (notification.sequence !== state.sequence + 1) {
    streamGap();
    return;
  }
  state.sequence = notification.sequence;
  const event = notification.event;
  if (
    typeof event.type !== "string" ||
    (event.delta !== undefined && typeof event.delta !== "string")
  ) {
    streamGap();
    return;
  }
  if (!event.delta) {
    if (state.ready) void loadList().catch((error) => status(errorText(error)));
    else state.listDirty = true;
  }
  if (event.chatId !== state.id) {
    return;
  }
  if (event.delta) {
    if (state.read) {
      state.read.bytes += event.delta.length * 2;
      if (state.read.changes.length >= 1024 || state.read.bytes > 8 * 1024 * 1024)
        state.read.dirty = true;
      else state.read.changes.push(event);
    } else if (!mergeDelta(event)) {
      void refresh();
    } else {
      scheduleRender();
    }
  } else {
    // Keep bounded acknowledgements and terminal state visible while paging the full transcript.
    applyTransition(event.transition);
    if (state.read) state.read.transition = event.transition ?? null;
    if (event.transition) scheduleRender();
    // Structural changes need a fresh authoritative state. Do not restart a paged read on every delta.
    if (state.read) state.read.dirty = true;
    void refresh();
  }
}

async function createChat() {
  if (!supports("createChat")) return;
  try {
    const chat = await mutate("core_create_chat");
    await selectChat(chat.id);
  } catch (error) {
    status(errorText(error));
  }
}

element("create").addEventListener("click", createChat);
element("reload-ui").addEventListener("click", () => window.location.reload());
element("refresh").addEventListener("click", () => {
  void refresh();
});
element("composer").addEventListener("submit", async (event) => {
  event.preventDefault();
  const id = state.id;
  const field = element("message");
  const text = field.value.trim();
  if (!id || !text || !supports("send")) return;
  field.value = "";
  status("Sending…");
  try {
    await mutate("core_send", { chatId: id, text });
    status("Message recorded.");
  } catch (error) {
    status(errorText(error));
  } finally {
    if (state.id === id) await refresh();
  }
});
element("stop").addEventListener("click", async () => {
  const chat = state.chat;
  const reply = chat?.messages.at(-1);
  if (!reply || reply.status !== "streaming" || !supports("stopReply")) return;
  try {
    const stopped = await mutate("core_stop", { chatId: chat.id, replyId: reply.id });
    status(stopped ? "Stop requested." : "The reply already ended.");
    await refresh();
  } catch (error) {
    status(errorText(error));
  }
});
async function loadRoutes() {
  try {
    const routes = await readCore("core_routes");
    element("routes").textContent =
      routes.map((route) => route.displayName ?? route.model).join(", ") || "No routes available.";
  } catch (error) {
    element("routes").textContent = errorText(error);
  }
}
element("provider-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!supports("saveProviderKey")) return;
  const key = element("key");
  const value = key.value;
  key.value = "";
  try {
    await mutate("core_save_key", { provider: element("provider").value, key: value });
    status("Key saved.");
    await loadRoutes();
  } catch (error) {
    status(errorText(error));
  }
});
element("remove-key").addEventListener("click", async () => {
  if (!supports("removeProviderKey")) return;
  try {
    await mutate("core_remove_key", { provider: element("provider").value });
    status("Key removed.");
    await loadRoutes();
  } catch (error) {
    status(errorText(error));
  }
});

function drawTheme() {
  const mode = element("theme-mode").value;
  const { colors } = resolveTheme(activeTheme, mode);
  const mapped = {
    page: colors.page,
    ground: colors.ground,
    card: colors.card,
    border: colors.border,
    text: colors.text,
    secondary: colors.secondaryText,
    accent: colors.accent,
    "on-accent": colors.onAccent,
  };
  for (const [role, color] of Object.entries(mapped))
    document.documentElement.style.setProperty(`--${role}`, color);
  document.documentElement.style.colorScheme = mode;
}
function describeTheme() {
  const reports = [resolveTheme(pendingTheme, "light"), resolveTheme(pendingTheme, "dark")];
  const warnings = reports.flatMap((report) => [...report.warnings, ...report.substitutions]);
  const preview = element("theme-preview");
  preview.replaceChildren();
  reports.forEach(({ colors }, index) => {
    const sample = document.createElement("p");
    sample.className = "theme-sample";
    sample.textContent = index === 0 ? "Light preview" : "Dark preview";
    sample.style.backgroundColor = colors.card;
    sample.style.color = colors.text;
    sample.style.borderColor = colors.accent;
    preview.append(sample);
  });
  element("theme-message").textContent =
    `${pendingTheme.name} · ${pendingTheme.publisher} · ${pendingTheme.license}\nLocal file · publisher not verified${warnings.length ? "\n" + warnings.map((warning) => warning.message).join("\n") : ""}`;
  element("apply-theme").textContent = reports.some((report) => report.warnings.length)
    ? "Apply anyway"
    : "Apply theme";
  element("apply-theme").hidden = false;
}
element("theme-file").addEventListener("change", async () => {
  const input = element("theme-file");
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  pendingTheme = null;
  element("theme-preview").replaceChildren();
  element("apply-theme").hidden = true;
  try {
    if (file.size > THEME_MAX_BYTES) throw new Error("Theme file exceeds the 64 KiB limit.");
    pendingTheme = parseTheme(await file.text());
    describeTheme();
  } catch (error) {
    element("theme-message").textContent = errorText(error);
  }
});
element("apply-theme").addEventListener("click", () => {
  if (!pendingTheme) return;
  activeTheme = pendingTheme;
  pendingTheme = null;
  element("apply-theme").hidden = true;
  drawTheme();
});
element("reset-theme").addEventListener("click", () => {
  activeTheme = null;
  pendingTheme = null;
  element("apply-theme").hidden = true;
  element("theme-preview").replaceChildren();
  element("theme-message").textContent = "Default restored.";
  drawTheme();
});
element("theme-mode").addEventListener("change", drawTheme);
drawTheme();
render();

// Subscribe before reading the initial chat. A local webview reload leaves Core running.
try {
  await listen("core-change", ({ payload }) => onChange(payload));
  await listen("core-disconnected", disconnected);
  const hello = await invoke("core_hello");
  if (
    hello?.version?.major !== 1 ||
    hello?.version?.minor !== 0 ||
    typeof hello.instanceId !== "string" ||
    !hello.instanceId ||
    !Array.isArray(hello.capabilities) ||
    !hello.capabilities.every((name) => typeof name === "string") ||
    !Number.isSafeInteger(hello.sequence) ||
    hello.sequence < 0
  ) {
    streamGap();
    throw new Error("VERSION_UNSUPPORTED: Unsupported Core protocol.");
  }
  if (state.disconnected) throw new Error("Core disconnected.");
  state.hello = hello;
  state.sequence = hello.sequence;
  state.checkpoint = hello.sequence;
  for (const notification of state.initialChanges) onChange(notification);
  state.initialChanges = [];
  state.initialBytes = 0;
  element("connection").textContent =
    `Connected · Core ${hello.version.major}.${hello.version.minor} · Reading saved state…`;
  element("limits").textContent =
    "Shell, browser and other native tools are unavailable in this independent host. Image and PDF attachments are not included in this example.";
  await loadRoutes();
  let fenced = false;
  for (let attempt = 0; attempt < 4 && !state.disconnected; attempt++) {
    state.listDirty = false;
    const chats = await loadList(false);
    const read = chats.length === 0 || (await refresh());
    if (read && !state.listDirty) {
      fenced = true;
      break;
    }
  }
  if (!fenced || state.disconnected)
    throw new Error(
      "RESYNC_REQUIRED: Could not read saved state. Follow the connection message to reconnect.",
    );
  state.ready = true;
  status("");
  element("connection").textContent =
    `Connected · Core ${hello.version.major}.${hello.version.minor}`;
  scheduleRender();
} catch (error) {
  // A checkpoint refusal from the host means the Core transport is already closed.
  if (!state.hello && error?.code === "RESYNC_REQUIRED") disconnected();
  else streamGap();
  status(errorText(error));
}
