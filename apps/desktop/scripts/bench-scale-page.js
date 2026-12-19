// The page half of `pnpm --filter @jai/desktop bench:scale` (bench-scale.mjs). It is loaded before the renderer, in a page with the
// renderer's own content security policy, and does two things:
//
//  1. It is `window.jai`: the engine as the renderer sees it, served from the data the engine half dumped (window.__benchSeed, written by
//     bench-scale.mjs). Every answer and every event is a structuredClone, which is what crossing IPC does to them, and nothing is shared
//     with the stub's own state. The main process is one thread: the list and getChat answer one at a time, each after what the engine
//     half measured for it (the median of 25 calls, for a chat of that many messages) plus IPC_ALLOWANCE_MS, so 202 getChat calls at boot
//     take 202 times as long as one. Nothing else the main process does is modelled (delta coalescing, the engine's writes). A method the
//     stub does not have answers undefined and is listed in the result, so a renderer that starts calling something new is noticed.
//  2. It is `window.__bench`: what the fixture (test/fixtures/bench-scale-main.cjs) calls to run each measurement. Each call returns JSON.
//
// Clocks: every time is performance.now() in this page. "A frame" is two requestAnimationFrame callbacks after the change: the first runs
// before the frame that shows it, the second after that frame was laid out and painted. A number taken in frames therefore cannot be
// smaller than about one frame (the result says how long one is). Layout is forced (a getBoundingClientRect call) before it is read.
(() => {
  "use strict";
  const seed = window.__benchSeed;
  const query = new URLSearchParams(location.search);
  // BrowserHost mounts only when the inspector shows the Browser: a chat with no agents opens its inspector from this setting, on the
  // Agents tab, and `tick` then selects the Browser.
  if (query.get("browser") === "1") {
    try {
      localStorage.setItem("jai-inspector-open-browser", "true");
    } catch {
      /* storage is optional */
    }
  }

  const chats = new Map(Object.entries(seed.chats)); // live copies: a reply that streams here is what getChat answers next
  const listeners = new Set();
  const missing = new Set();
  const errors = [];
  const calls = {};
  const browserCalls = { viewport: 0, lastRect: null };
  const count = (name) => (calls[name] = (calls[name] ?? 0) + 1);
  const clone = (value) => structuredClone(value);
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

  // The main process, one request at a time. What one IPC round trip costs beyond the engine's own time (the message in and out, the
  // copy in the main process): a stated allowance, not a measurement, set in bench-scale.mjs.
  const IPC_ALLOWANCE_MS = seed.ipcAllowanceMs;
  const engineMs = seed.engineMs;
  /** The engine's measured time for getChat of a chat of `n` messages: between the seeded sizes it is interpolated, outside them in proportion. */
  const getChatMs = (n) => {
    const points = engineMs.getChat;
    for (let i = 0; i < points.length - 1; i++) {
      const [n0, ms0] = points[i];
      const [n1, ms1] = points[i + 1];
      if (n <= n1) return n <= n0 ? (ms0 * n) / n0 : ms0 + ((ms1 - ms0) * (n - n0)) / (n1 - n0);
    }
    const [last, ms] = points.at(-1);
    return (ms * n) / last;
  };
  let mainFreeAt = 0;
  /** Answers after `ms` of the main process's time, which it spends on one request at a time. `answer` is read when the time is up. */
  const mainProcess = (ms, answer) =>
    new Promise((resolve, reject) => {
      const startAt = Math.max(performance.now(), mainFreeAt);
      mainFreeAt = startAt + ms + IPC_ALLOWANCE_MS;
      setTimeout(
        () => {
          try {
            resolve(answer());
          } catch (error) {
            reject(error);
          }
        },
        Math.max(0, mainFreeAt - performance.now()),
      );
    });

  addEventListener("error", (event) => errors.push(String(event.message)));
  addEventListener("unhandledrejection", (event) => errors.push("rejection: " + event.reason));

  // ---- window.jai ------------------------------------------------------------------------------------------------------------------
  const emit = (event) => {
    for (const listener of listeners) listener(clone(event));
  };
  const jai = {
    // The real renderer reads the profile's appearance before its first paint.
    themeRead: () => ({
      store: { activeId: null, themes: [] },
      recovered: false,
      revision: "missing",
    }),
    listChats: () => mainProcess(engineMs.listChats, () => clone(seed.list)),
    // The engine's summaries if it has them (plan step 1); until then, every chat without its transcript, which is what a summary is.
    listChatSummaries: () =>
      mainProcess(engineMs.listChatSummaries ?? engineMs.listChats, () =>
        clone(
          seed.summaries ??
            seed.list.map((row) => {
              const {
                messages: _messages,
                queuedMessages: _queued,
                draftAttachments: _attachments,
                ...summary
              } = chats.get(row.id);
              return summary;
            }),
        ),
      ),
    getChat: (id) => {
      const chat = chats.get(id);
      if (!chat) return Promise.reject(new Error("Chat not found"));
      return mainProcess(getChatMs(chat.messages.length), () => clone(chats.get(id)));
    },
    markChatUsed: async (id) => {
      const chat = chats.get(id);
      const at = new Date().toISOString();
      if (chat) chat.lastUsedAt = at;
      return at;
    },
    createChat: async () => {
      throw new Error("the benchmark never creates a chat");
    },
    layout: async () => ({ folders: [], items: {} }),
    getSettings: async () => ({
      automaticQuick: null,
      automaticReasoning: null,
      learnFromWork: false,
      useLessons: false,
    }),
    routes: async () => [],
    routeCooldowns: async () => [],
    listAgents: async () => [],
    toolActivity: async () => [],
    saveDraft: async () => {},
    chatRepo: async () => null,
    onUndo: () => () => {},
    onChange: (callback) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    browser: {
      state: async (chatId) =>
        query.get("browser") === "1"
          ? {
              chatId,
              owner: "user",
              url: "https://example.com/",
              title: "Example",
              loading: false,
              canGoBack: false,
              canGoForward: false,
              security: "secure",
              page: "page",
              scheme: "https",
            }
          : null,
      viewport: (payload) => {
        browserCalls.viewport++;
        if (payload.rect) browserCalls.lastRect = payload.rect;
      },
      still: async () => null,
      close: async () => {},
      nav: async () => {},
      open: async () => ({ ok: true }),
      go: async () => ({ ok: true }),
      menu: async () => null,
      onEvent: () => () => {},
      onCommand: () => () => {},
      onKey: () => () => {},
    },
  };
  window.jai = new Proxy(jai, {
    get(target, name) {
      if (typeof name !== "string") return undefined;
      if (name in target) {
        const value = target[name];
        if (typeof value !== "function") return value;
        return (...args) => (count(name), value(...args));
      }
      missing.add(name);
      return async () => undefined;
    },
  });

  // ---- Waiting ---------------------------------------------------------------------------------------------------------------------
  const frame = () => new Promise((done) => requestAnimationFrame(() => done(performance.now())));
  /** The time of the frame that shows a change made now: see the clocks above. */
  const shownAt = async () => {
    await frame();
    return frame();
  };
  const settle = async () => {
    await shownAt();
    await sleep(40);
  };
  const channel = new MessageChannel();
  /** Resolves in a later task, after everything already queued has run (React's scheduler runs on a channel like this one). */
  const nextTask = () =>
    new Promise((done) => {
      channel.port1.onmessage = () => done();
      channel.port2.postMessage(0);
    });
  /**
   * Resolves once React has rendered what a state update made in this task. One hop is not enough: the hop is queued before React queues
   * its own render, so the next event would join the same render. This is how far apart the engine's events arrive in the app.
   */
  const afterRender = async () => {
    await nextTask();
    await nextTask();
  };
  /** Resolves when `condition()` holds, checked now and after every change to the page; rejects after `timeoutMs`. */
  const waitFor = (condition, what, timeoutMs = 20_000) =>
    new Promise((resolve, reject) => {
      if (condition()) return resolve();
      const observer = new MutationObserver(() => {
        if (!condition()) return;
        observer.disconnect();
        clearTimeout(timer);
        resolve();
      });
      const timer = setTimeout(() => {
        observer.disconnect();
        reject(new Error("timed out waiting for " + what));
      }, timeoutMs);
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    });

  /** The same for something that changes without changing the page (a counter): checked every 20 ms. */
  const pollFor = async (condition, what, timeoutMs = 10_000) => {
    const end = performance.now() + timeoutMs;
    while (!condition()) {
      if (performance.now() > end) throw new Error("timed out waiting for " + what);
      await sleep(20);
    }
  };

  // ---- The page ---------------------------------------------------------------------------------------------------------------------
  const items = () => document.querySelectorAll('[data-slot="message-scroller-item"]');
  const viewport = () => document.querySelector('[data-slot="message-scroller-viewport"]');
  const tagOf = (message) => message.content.slice(0, message.content.indexOf(":"));
  const lastTag = (chatId) => tagOf(chats.get(chatId).messages.at(-1));
  const lastItemText = () => items()[items().length - 1]?.textContent ?? "";
  const stats = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const at = (p) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)];
    const round = (n) => Math.round(n * 100) / 100;
    return sorted.length
      ? {
          n: sorted.length,
          median: round(at(0.5)),
          p95: round(at(0.95)),
          max: round(sorted.at(-1)),
          mean: round(sorted.reduce((a, b) => a + b, 0) / sorted.length),
        }
      : { n: 0 };
  };
  /** How often the shell, the sidebar and the sidebar's rows were drawn so far (the renderer's benchmark hooks count them). */
  const drawnSoFar = () => {
    const renders = window.__jaiBench?.renders ?? {};
    return {
      JaiApp: renders.JaiApp ?? 0,
      ChatSidebar: renders.ChatSidebar ?? 0,
      ChatRow: renders.ChatRow ?? 0,
    };
  };
  const drawnSince = (before) => {
    const now = drawnSoFar();
    return Object.fromEntries(Object.keys(now).map((name) => [name, now[name] - before[name]]));
  };
  /** The median per switch of each count of drawnSince(). */
  const drawnStats = (list) =>
    Object.fromEntries(
      ["JaiApp", "ChatSidebar", "ChatRow"].map((name) => [
        name,
        stats(list.map((entry) => entry[name])).median,
      ]),
    );
  const resetCounters = () => {
    window.__jaiBench = { renders: {}, times: {}, open: {} };
  };

  // The renderer starts right after this script, so this is where its own work begins.
  const bundleStart = performance.now();
  const booted = (async () => {
    await waitFor(
      () => items().length > 0 && items()[0].getBoundingClientRect().height > 0,
      "the first transcript item",
    );
    const domAt = performance.now();
    const paintedAt = await shownAt();
    return { domAt, paintedAt };
  })();

  // The chats the page has shown. The first is shown at boot.
  const visited = new Set([seed.ids.first]);
  /** Selects a chat in the sidebar as a click does, and times until its last message is on the page and the frame after it. */
  async function switchTo(chatId) {
    visited.add(chatId);
    const row = document.querySelector(`[data-chat="${CSS.escape(chatId)}"]`);
    if (!row) throw new Error("no sidebar row for chat " + chatId);
    const expected = lastTag(chatId);
    const started = performance.now();
    row.click();
    await waitFor(() => lastItemText().includes(expected), `${expected} in the transcript`);
    const domAt = performance.now();
    viewport().getBoundingClientRect();
    const layoutAt = performance.now();
    const paintedAt = await shownAt();
    return {
      domMs: domAt - started,
      layoutMs: layoutAt - started,
      frameMs: paintedAt - started,
      items: items().length,
    };
  }

  /** A reply begins: the engine's `started` event, which carries the chat with the empty streaming message. */
  function startReply(chatId) {
    const chat = chats.get(chatId);
    const n = chat.messages.length;
    chat.messages.push(
      {
        id: `bench-user-${chatId}-${n}`,
        role: "user",
        sender: "user",
        content: "bench: go",
        status: "complete",
        route: null,
        routeReason: null,
        error: null,
        attachments: [],
      },
      {
        id: `bench-reply-${chatId}-${n}`,
        role: "assistant",
        content: "",
        status: "streaming",
        route: null,
        routeReason: null,
        error: null,
        attachments: [],
      },
    );
    chat.status = "running";
    chat.draft = "";
    emit({ chatId, type: "started", chat });
    return chat.messages.at(-1).id;
  }
  /** A `delta` event: the new text and where it starts. What getChat answers next already holds it. */
  function sendDelta(chatId, messageId, text) {
    const message = chats.get(chatId).messages.find((m) => m.id === messageId);
    const offset = message.content.length;
    message.content += text;
    emit({ chatId, type: "delta", messageId, delta: text, offset });
  }
  function finishReply(chatId, messageId) {
    const chat = chats.get(chatId);
    chat.messages.find((m) => m.id === messageId).status = "complete";
    chat.status = "idle";
    emit({ chatId, type: "completed", chat });
  }
  const slices = (text, size) =>
    Array.from({ length: Math.ceil(text.length / size) }, (_, i) =>
      text.slice(i * size, (i + 1) * size),
    );
  const replyChunks = (size, n) => slices(seed.reply.text, size).slice(0, n);
  const shown = () => document.querySelector("[data-chat].selected")?.dataset.chat;

  // How many getChat calls the renderer made to boot, set by boot(): if that is fewer than there are chats, the chats it did not ask
  // for are not loaded until they are shown, and (e) must see a getChat call for every switch to one of them.
  let bootGetChatCalls = null;
  window.__bench = {
    /** (d): the first transcript item, and the frame after it. */
    async boot() {
      const { domAt, paintedAt } = await booted;
      const rows = document.querySelectorAll("[data-chat]").length;
      if (rows !== seed.list.length)
        throw new Error(`the sidebar shows ${rows} chats, the seed has ${seed.list.length}`);
      if (shown() !== seed.ids.first) throw new Error("the first chat is not the one shown");
      const expected = chats.get(seed.ids.first).messages.length;
      await waitFor(() => items().length === expected, `${expected} transcript items`);
      bootGetChatCalls = calls.getChat ?? 0;
      return {
        fromBundleStartMs: paintedAt - bundleStart,
        domFromBundleStartMs: domAt - bundleStart,
        fromNavigationMs: paintedAt,
        rows,
        items: items().length,
        calls: { ...calls },
      };
    },
    /** How long a frame is here, from the animation frames of half a second. */
    async frameRate() {
      let frames = 0;
      const started = performance.now();
      while (performance.now() - started < 500) {
        await frame();
        frames++;
      }
      return {
        hz: Math.round((frames / (performance.now() - started)) * 1000),
        frameMs: round1(500 / frames),
      };
    },
    /**
     * (e): a cold switch to each of `targets`, the first of which is not counted, each after a switch to `neutral`. Every target is a chat
     * the page has not shown before, so none is cached or kept warm by anything the app does with the chats it has shown. And none is in
     * the app's state before it is asked for, once the app stops loading every chat at boot: then each switch must make a getChat call, and
     * the run fails if one does not, so a switch that was warm cannot be taken for a cold one. Today boot loads every chat (202 getChat
     * calls for 202 chats), the check is off, and the result says so.
     */
    async switches({ targets, neutral }) {
      if (new Set(targets).size !== targets.length) throw new Error("a target is listed twice");
      const frameMs = [],
        layoutMs = [];
      const drawnPerSwitch = [];
      let itemCount = 0;
      const getChatCalls = [];
      for (const [i, target] of targets.entries()) {
        if (visited.has(target))
          throw new Error(target + " was shown before: the switch would not be cold");
        await switchTo(neutral);
        await settle();
        const before = calls.getChat ?? 0;
        const countedBefore = drawnSoFar();
        const result = await switchTo(target);
        if (shown() !== target) throw new Error("the switch did not land on " + target);
        // What the switch drew is counted once the page has settled: a body that runs after the frame still belongs to it.
        await settle();
        if (i > 0) {
          frameMs.push(result.frameMs);
          layoutMs.push(result.layoutMs);
          getChatCalls.push((calls.getChat ?? 0) - before);
          drawnPerSwitch.push(drawnSince(countedBefore));
        }
        itemCount = result.items;
      }
      const lazy = bootGetChatCalls < seed.list.length;
      const fewest = Math.min(...getChatCalls);
      if (lazy && fewest < 1)
        throw new Error(
          `(e) a switch to a chat that boot did not load (boot made ${bootGetChatCalls} getChat calls for ${seed.list.length} chats) made no getChat call: it was not cold`,
        );
      return {
        frame: stats(frameMs),
        layout: stats(layoutMs),
        // Bodies of the shell, the sidebar and its rows run per switch (median).
        drawn: drawnStats(drawnPerSwitch),
        items: itemCount,
        // getChat calls the app made to show one chat it had not shown: none today, where every chat is loaded at boot.
        getChatCallsPerSwitch: stats(getChatCalls).median,
        fewestGetChatCallsPerSwitch: fewest,
        coldCheck: lazy
          ? `on: every switch made at least one getChat call (fewest ${fewest})`
          : `off: boot made ${bootGetChatCalls} getChat calls for ${seed.list.length} chats, so every chat is loaded before it is shown`,
        sidebarRows: document.querySelectorAll("[data-chat]").length,
      };
    },
    /** (f): replies stream in `chatIds`, one delta per task in turn. Component bodies are counted between the first delta and the last. */
    async stream({ chatIds, deltas, bytes }) {
      await settle();
      const replies = chatIds.map((id) => startReply(id));
      await settle();
      const chunks = replyChunks(bytes, deltas);
      resetCounters();
      let events = 0;
      for (const chunk of chunks)
        for (const [i, id] of chatIds.entries()) {
          sendDelta(id, replies[i], chunk);
          events++;
          await afterRender();
        }
      await shownAt();
      const renders = { ...window.__jaiBench.renders };
      chatIds.forEach((id, i) => finishReply(id, replies[i]));
      await settle();
      return { renders, events, chats: chatIds.length };
    },
    /**
     * (g): one 30 KB Markdown reply in the shown chat, chunk by chunk. A chunk is timed from its event until anything in the streaming
     * message's rendered content has changed, with layout then forced. A chunk that changes nothing there is counted in `unchanged`, and
     * the run fails if there is one, so no chunk is left out of the numbers without it being said.
     */
    async markdown({ chatId, chunkBytes, chunks: limit }) {
      await settle();
      const reply = startReply(chatId);
      await settle();
      const pieces = replyChunks(chunkBytes, limit ?? Infinity);
      const content = document.querySelector('[data-slot="message-scroller-content"]');
      const changed = (element) =>
        new Promise((done) => {
          const observer = new MutationObserver(() => {
            observer.disconnect();
            clearTimeout(timer);
            done(true);
          });
          const timer = setTimeout(() => {
            observer.disconnect();
            done(false);
          }, 2_000);
          observer.observe(element, {
            childList: true,
            subtree: true,
            characterData: true,
            attributes: true,
          });
        });
      const samples = [];
      let unchanged = 0;
      for (const piece of pieces) {
        const streaming = items()[items().length - 1];
        const seen = changed(streaming);
        const started = performance.now();
        sendDelta(chatId, reply, piece);
        if (!(await seen)) {
          unchanged++;
          continue;
        }
        content.getBoundingClientRect();
        samples.push(performance.now() - started);
        await afterRender();
      }
      finishReply(chatId, reply);
      await settle();
      return {
        chunks: pieces.length,
        bytes: pieces.reduce((n, p) => n + p.length, 0),
        perChunkMs: stats(samples),
        totalMs: Math.round(samples.reduce((a, b) => a + b, 0)),
        unchanged,
      };
    },
    /** (h): the time BrowserHost's tick takes each frame, for `ms`, optionally while a reply streams in the shown chat. */
    async tick({ ms, streaming, chatId }) {
      document.querySelector('[role="tablist"] #pane-tab-browser')?.click();
      await pollFor(
        () => (window.__jaiBench?.times["BrowserHost.tick"]?.length ?? 0) > 3,
        "BrowserHost to tick",
      );
      await settle();
      let reply;
      if (streaming) {
        reply = startReply(chatId);
        await settle();
      }
      resetCounters();
      const started = performance.now();
      const chunks = replyChunks(120, 2000);
      for (let i = 0; performance.now() - started < ms; i++) {
        if (streaming) sendDelta(chatId, reply, chunks[i % chunks.length]);
        const next = started + (i + 1) * 16;
        const wait = next - performance.now();
        await (wait > 1 ? sleep(wait) : afterRender());
      }
      await shownAt();
      const samples = window.__jaiBench.times["BrowserHost.tick"] ?? [];
      const rect = browserCalls.lastRect;
      if (streaming) finishReply(chatId, reply);
      if (!rect || !(rect.width > 0 && rect.height > 0))
        throw new Error("the browser slot never reported a box: " + JSON.stringify(rect));
      return {
        frames: stats(samples),
        slot: rect,
        viewportCalls: browserCalls.viewport,
        renders: { ...window.__jaiBench.renders },
      };
    },
    /** What went wrong anywhere, for the result: errors in the page, and the methods of window.jai the stub does not have. */
    problems() {
      return { errors, missingApi: [...missing] };
    },
    ids: seed.ids,
  };
  function round1(n) {
    return Math.round(n * 10) / 10;
  }
})();
