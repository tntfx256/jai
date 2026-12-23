// The page half of chat-session.test.mjs. It is loaded before the renderer, in a page with the renderer's own content security policy, and
// does two things:
//
//  1. It is `window.jai`: a small engine for the renderer, with a few chats that are long enough to scroll, one with agents, and
//     `pathStatus`, which records which chat each file path was asked about for. Every answer is a structuredClone, as crossing IPC makes it.
//  2. It is `window.__session`: what the fixture (chat-session-main.cjs) calls to drive the page as a person would (a click on a chat in the
//     sidebar, a scroll) and to read what is on the page. Layout is real: the window is never shown, but it lays out and runs frames.
//
// A "settled" reading is taken after a few animation frames and a short wait: the transcript's ResizeObserver, its content-visibility
// sizes and its scroll logic all act a frame or two after a change.
(() => {
  "use strict";
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const frame = () => new Promise((done) => requestAnimationFrame(() => done()));
  // Pages that are not on show are kept mounted, hidden (KeptPanes): what a person meets is the first match no ancestor hides.
  const hidden = (el) => el.closest('[style*="display: none"], [hidden]');
  const q = (selector) =>
    [...document.querySelectorAll(selector)].find((el) => !hidden(el)) ?? null;
  const qa = (selector) => [...document.querySelectorAll(selector)].filter((el) => !hidden(el));
  const errors = [];
  const missing = new Set();
  addEventListener("error", (event) => errors.push(String(event.message)));
  addEventListener("unhandledrejection", (event) => errors.push("rejection: " + event.reason));

  // ---- The chats --------------------------------------------------------------------------------------------------------------------
  const now = "2026-01-01T00:00:00.000Z";
  const summaryOf = (id, extra = {}) => ({
    id,
    title: `Chat ${id}`,
    draft: "",
    status: "idle",
    role: "chat",
    parentChatId: null,
    workState: null,
    preferredRoute: "automatic",
    preferredEffort: null,
    folderId: null,
    workspacePath: null,
    position: 0,
    createdAt: now,
    updatedAt: now,
    lastUsedAt: now,
    outcome: null,
    resultSummary: null,
    decision: null,
    inbox: { items: [], remaining: 0, waiting: null },
    ...extra,
  });
  const rows = {
    // The chat that opens first, whose agents are listed in its inspector.
    p: summaryOf("p"),
    a: summaryOf("a"),
    b: summaryOf("b"),
    c: summaryOf("c"),
    d: summaryOf("d"),
    // Long enough to be drawn in a window: 500 messages (the plan's measure) and 100, which has fewer than a step left to show.
    e: summaryOf("e"),
    f: summaryOf("f"),
    g: summaryOf("g"),
    // The window's chats: a long one for arrivals, and a short one that grows past a window.
    h: summaryOf("h"),
    i: summaryOf("i"),
  };
  // The agents of p, done: one with a file link, and one with as many messages as its pane draws a window of. An agent is not one of
  // the window's chats.
  const agentOf = (id, title) => ({
    id,
    title,
    role: "agent",
    parentChatId: "p",
    status: "idle",
    workState: "ready",
    outcome: "completed",
    summary: null,
    brief: `brief of ${id}`,
    createdAt: now,
    updatedAt: now,
    toolCalls: 0,
  });
  const agents = [agentOf("t", "Agent t"), agentOf("t2", "Long agent")];
  const message = (id, role, content) => ({
    id,
    role,
    content,
    status: "complete",
    route: null,
    routeReason: null,
    error: null,
    attachments: [],
  });
  /** Messages of different lengths, so that what is estimated for the ones not drawn yet is not what they come to. */
  function longConversation(id, count) {
    const messages = [];
    for (let i = 0; i < count; i++) {
      const lines = 1 + ((i * 7) % 9);
      const text = Array.from(
        { length: lines },
        (_, line) =>
          `Message ${i + 1} of ${id}, paragraph ${line + 1}: ${"words ".repeat(14 + ((i + line) % 5) * 6)}`,
      ).join("\n\n");
      messages.push(message(`${id}-${i}`, i % 2 ? "assistant" : "user", text));
    }
    return messages;
  }
  const full = (id, messages) => ({
    ...summaryOf(id),
    ...rows[id],
    messages,
    queuedMessages: [],
    draftAttachments: [],
    brief: `brief of ${id}`,
  });
  const chats = new Map([
    [
      "p",
      full("p", [
        ...longConversation("p", 3),
        message("p-link", "assistant", "See `docs/notes.md` for the plan."),
      ]),
    ],
    [
      "t",
      full("t", [
        message("t-1", "user", "Start."),
        message("t-link", "assistant", "Wrote `docs/notes.md`."),
      ]),
    ],
    ["a", full("a", longConversation("a", 60))],
    ["b", full("b", longConversation("b", 60))],
    ["c", full("c", longConversation("c", 60))],
    ["d", full("d", longConversation("d", 6))],
    ["e", full("e", longConversation("e", 500))],
    ["f", full("f", longConversation("f", 100))],
    ["g", full("g", longConversation("g", 100))],
    ["t2", full("t2", longConversation("t2", 200))],
    ["h", full("h", longConversation("h", 200))],
    ["i", full("i", longConversation("i", 20))],
  ]);
  const order = ["p", "a", "b", "c", "d", "e", "f", "g", "h", "i"];
  const calls = { getChat: [], pathStatus: [] };
  const clone = (value) => structuredClone(value);
  const listeners = new Set();
  /** The engine tells the window what changed, as it does over IPC: a copy. */
  const emit = (event) => {
    for (const listener of listeners) listener(clone(event));
  };

  const jai = {
    // The appearance bootstrap reads the profile synchronously, before mounting the renderer.
    themeRead: () => ({
      store: { activeId: null, themes: [] },
      recovered: false,
      revision: "missing",
    }),
    listChatSummaries: async () => clone(order.map((id) => rows[id])),
    getChat: async (id) => {
      calls.getChat.push(id);
      if (!chats.has(id)) throw new Error("Chat not found");
      return clone(chats.get(id));
    },
    layout: async () => ({ folders: [], items: { "": [...order] } }),
    getSettings: async () => ({
      automaticQuick: null,
      automaticReasoning: null,
      learnFromWork: false,
      useLessons: false,
    }),
    routes: async () => [
      { id: "r1", provider: "codex", model: "gpt-6", supportsTools: true, contextWindow: 64_000 },
    ],
    routeCooldowns: async () => [],
    listAgents: async (id) => (id === "p" ? clone(agents) : []),
    toolActivity: async () => [],
    markChatUsed: async () => new Date().toISOString(),
    saveDraft: async () => {},
    chatRepo: async () => null,
    chatWorkspace: async () => ({ folder: null, own: false, from: null, missing: false }),
    onUndo: () => () => {},
    onChange: (callback) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    browser: undefined,
    // The Attach screen bridge exists only in the app.
    screen: undefined,
    /** Which chat each path was asked about for: the open one, for a path in its transcript and in its agent's work. */
    pathStatus: async (chatId, paths) => {
      calls.pathStatus.push({ chatId, paths: [...paths] });
      return Object.fromEntries(
        paths.map((path) => [path, { path: `/work/${path}`, kind: "file" }]),
      );
    },
    linkBrowsers: async () => [],
  };
  window.jai = new Proxy(jai, {
    get(target, name) {
      if (typeof name !== "string") return undefined;
      if (name in target) return target[name];
      missing.add(name);
      return async () => undefined;
    },
  });

  // ---- The page ---------------------------------------------------------------------------------------------------------------------
  /** Resolves when `condition()` holds, checked now and after every change to the page; rejects after `timeoutMs`. */
  const waitFor = (condition, what, timeoutMs = 15_000) =>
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
  const settle = async () => {
    for (let i = 0; i < 4; i++) await frame();
    await sleep(200);
    for (let i = 0; i < 2; i++) await frame();
  };
  const viewport = () => q('.ws-session [data-slot="message-scroller-viewport"]');
  const items = () => qa('.ws-session [data-slot="message-scroller-item"]');
  const reading = () => {
    const v = viewport();
    return v
      ? {
          scrollTop: Math.round(v.scrollTop * 100) / 100,
          scrollHeight: v.scrollHeight,
          clientHeight: v.clientHeight,
          // How far the transcript is from its end: 0 at the end.
          fromEnd: Math.round((v.scrollHeight - v.scrollTop - v.clientHeight) * 100) / 100,
          items: items().length,
          focused: document.activeElement === v,
        }
      : null;
  };
  const agentRow = (title) => q(`[aria-label="Open the work of ${CSS.escape(title)}"]`);
  const shownChat = () => q("[data-chat].selected")?.dataset.chat;
  const titleText = () => q(".ws-title")?.textContent;

  /** Chooses a chat in the sidebar as a click does, and waits until its transcript is drawn. */
  async function choose(id) {
    const row = q(`[data-chat="${CSS.escape(id)}"]`);
    if (!row) throw new Error("no sidebar row for " + id);
    row.click();
    const last = chats.get(id).messages.at(-1).id;
    await waitFor(
      () => shownChat() === id && q(`.ws-session [data-message-id="${CSS.escape(last)}"]`),
      `the last message of ${id}`,
    );
    await settle();
    if (shownChat() !== id) throw new Error("did not land on " + id);
    return reading();
  }
  const scrollTo = async (top) => {
    viewport().scrollTop = top;
    await settle();
    return reading();
  };

  window.__session = {
    /** The first chat is shown and read: where is its transcript? */
    async boot() {
      const last = chats.get("p").messages.at(-1).id;
      await waitFor(
        () => q(`.ws-session [data-message-id="${CSS.escape(last)}"]`),
        "the last message of p",
      );
      await settle();
      return { shown: shownChat(), title: titleText(), reading: reading() };
    },
    /**
     * The scroll scenario. Chat a is opened for the first time, scrolled to the middle, left for b and come back to; then a chat
     * that was never opened (c) is opened; then a is scrolled to its end, left and come back to.
     */
    async scroll() {
      const out = {};
      out.firstOpen = await choose("a");
      const middle = Math.round((out.firstOpen.scrollHeight - out.firstOpen.clientHeight) / 2);
      out.scrolledTo = await scrollTo(middle);
      // The page of a chat is kept, so it is this node that comes back and not one made again.
      viewport().dataset.keptFor = "a";
      out.other = await choose("b");
      out.back = await choose("a");
      out.sameViewport = viewport().dataset.keptFor === "a";
      out.sessions = document.querySelectorAll(".ws-session").length;
      out.newChat = await choose("c");
      // A chat left at its end opens at its end, and one scrolled somewhere else opens there.
      await choose("a");
      await scrollTo(1e9);
      await choose("d");
      out.endAgain = await choose("a");
      // Reading a chat again does not ask the engine for it again.
      out.getChatCalls = [...calls.getChat];
      return out;
    },
    /**
     * A path in the open chat's transcript, then the same path in an agent's work open beside it.
     */
    async links() {
      await waitFor(() => q(".ws-session .ws-file-link"), "a file link in the chat");
      const collapsed = '.ws-completed-toggle[aria-expanded="false"]';
      await waitFor(() => q(collapsed), "the collapsed Completed list");
      q(collapsed).click();
      await waitFor(() => agentRow("Agent t"), "the agent in the Completed list");
      agentRow("Agent t").click();
      await waitFor(() => q(".ws-agent-live .ws-file-link"), "a file link in the agent's work");
      await settle();
      return {
        mainLink: q(".ws-session .ws-file-link")?.getAttribute("title") ?? null,
        agentLink: q(".ws-agent-live .ws-file-link")?.getAttribute("title") ?? null,
        pathStatus: calls.pathStatus,
        title: titleText(),
      };
    },
    /**
     * The window of a long transcript (TranscriptWindow.tsx). Chat e has 500 messages and opens with its latest 80 and a control for the
     * 420 others. What is read after each step is what a person sees: how many messages are drawn, where the control is and what the
     * first message on screen is, in pixels from the top of the transcript, and where focus is.
     */
    async transcriptWindow() {
      const out = {};
      const control = () => q(".ws-session .tw-earlier-button");
      const count = () => q(".ws-session .tw-earlier-count")?.textContent ?? null;
      const announced = () => viewport().querySelector('[role="status"]')?.textContent ?? null;
      const offsetOf = (element) =>
        element
          ? Math.round(
              (element.getBoundingClientRect().top - viewport().getBoundingClientRect().top) * 100,
            ) / 100
          : null;
      const messageOffset = (id) =>
        offsetOf(q(`.ws-session [data-message-id="${CSS.escape(id)}"]`));
      /** The first message that is on screen, at least in part: the one the person is reading. */
      const firstOnScreen = () => {
        const box = viewport().getBoundingClientRect();
        for (const item of items()) {
          const rect = item.getBoundingClientRect();
          if (rect.bottom > box.top && rect.top < box.bottom)
            return { id: item.dataset.messageId, offset: offsetOf(item) };
        }
        return null;
      };
      const state = () => ({
        items: items().length,
        firstId: items()[0]?.dataset.messageId ?? null,
        count: count(),
        control: control() !== null,
        controlOffset: offsetOf(control()),
        controlFocused: control() !== null && document.activeElement === control(),
        viewportFocused: document.activeElement === viewport(),
        focusedTag: document.activeElement?.tagName ?? null,
        announced: announced(),
        // Whether the log is read out as messages are added to it: off (aria-live="off") only while earlier messages are drawn above.
        logLive:
          viewport()
            .querySelector('[data-slot="message-scroller-content"]')
            ?.getAttribute("aria-live") ?? null,
        scrollTop: Math.round(viewport().scrollTop * 100) / 100,
      });
      /** A wheel turn, which is what makes the scroll after it the person's, and then the scroll. */
      const personScrollTo = async (top) => {
        const target = viewport();
        target.dispatchEvent(
          new WheelEvent("wheel", {
            deltaY: top < target.scrollTop ? -120 : 120,
            bubbles: true,
            cancelable: true,
          }),
        );
        target.scrollTop = top;
      };

      out.open = { ...(await choose("e")), ...state() };

      // A scroll the page makes (as focusing a control does) is not the person's: it loads nothing, from the end to the top.
      await scrollTo(0);
      out.pageScroll = state();

      // A click at the top: the control stays where it is, keeps focus, and exactly one step of messages opens under it.
      const button = control();
      button.focus();
      out.beforeClick = state();
      // The design's rule: the control takes aria-busy only if opening 60 messages takes longer than 150 ms, which a spinner would need.
      // Each click on it opens 60, so each is timed: a stall of the machine is in one of them, a slow design in all. A slowness of the first, cold opening only is printed, not failed.
      out.openMs = [];
      const timedClick = async (target) => {
        const clicked = performance.now();
        target.click();
        await frame();
        out.openMs.push(Math.round(performance.now() - clicked));
      };
      await timedClick(button);
      out.duringClick = state();
      await settle();
      out.click = { ...state(), sameButton: control() === button };
      // The viewport is still at the top, which is where scrolling loads more: it must not load by itself, nor for a person's scroll
      // inside the zone it never left.
      await sleep(400);
      out.afterWaiting = state();
      await personScrollTo(30);
      await settle();
      await personScrollTo(0);
      await settle();
      out.insideZone = state();

      // The count survives a switch away and back: 140 messages are drawn again, and the control counts what is left.
      await choose("a");
      out.away = await choose("e");
      out.back = { ...out.away, ...state() };

      // A click where the control is a little above the top of the transcript's box: the same.
      await scrollTo(12);
      out.beforeSecondClick = state();
      await timedClick(control());
      await settle();
      out.secondClick = state();

      // A click with the control half out of the transcript's box, where the browser could take a message as the anchor and carry the
      // control down by the messages that open above it.
      const half = control().getBoundingClientRect().height / 2;
      await scrollTo(Math.round(viewport().scrollTop + offsetOf(control()) + half));
      out.beforeThirdClick = state();
      await timedClick(control());
      await settle();
      out.thirdClick = state();

      // Scrolling toward the top, one step after another until nothing is left: the first message on screen stays where it is, whether
      // the transcript is scrolled a little (the browser anchors it) or at the very top (the scroller does), and whether more or none
      // are left. Focus is in the composer, and stays there.
      const composer = q(".ws-session textarea");
      composer.focus();
      out.scrolls = [];
      for (let step = 0; control() !== null && step < 12; step++) {
        await scrollTo(Math.round(viewport().clientHeight * 3));
        // The last step is at the very top; the others alternate between a little below it and the very top.
        const left = Number(count().match(/\d+/)[0]);
        const top = left <= 60 || step % 2 === 1 ? 0 : Math.round(viewport().clientHeight * 0.6);
        await personScrollTo(top);
        // Read before the scroll's own event is handled, in the same task: the position the person was at.
        const before = firstOnScreen();
        const itemsBefore = items().length;
        await settle();
        out.scrolls.push({
          top,
          readingId: before.id,
          offsetBefore: before.offset,
          offsetAfter: messageOffset(before.id),
          itemsBefore,
          ...state(),
        });
      }
      out.composerFocused = document.activeElement === composer;

      // The last step at the other place: 20 messages left, scrolled a little below the top. The control goes in the same commit.
      out.openG = { ...(await choose("g")), ...state() };
      await personScrollTo(Math.round(viewport().clientHeight * 0.6));
      const reading = firstOnScreen();
      await settle();
      out.lastScroll = {
        readingId: reading.id,
        offsetBefore: reading.offset,
        offsetAfter: messageOffset(reading.id),
        ...state(),
      };

      // A chat with fewer than a step left (f: 100 messages, 20 not shown): one click shows them all, the control goes, and focus, which
      // was on it, goes to the transcript, where the person is told.
      out.openF = { ...(await choose("f")), ...state() };
      await scrollTo(0);
      const small = control();
      small.focus();
      small.click();
      await settle();
      out.lastClick = { ...state(), firstOffset: messageOffset("f-0") };
      await choose("a");
      await choose("f");
      out.fAgain = state();
      return out;
    },
    /**
     * The window a transcript draws (TranscriptWindow.tsx) does not grow with what arrives while a chat stays open. What is read after each
     * step is what a person sees, taken after the page has settled (a frame after a change is too early for a transcript that finds its
     * own end and its sizes over a few frames).
     */
    async windowBound() {
      /** A turn of the wheel and then the scroll it makes, which is what a person scrolling does. */
      const wheelTo = async (top) => {
        const target = viewport();
        target.dispatchEvent(
          new WheelEvent("wheel", {
            deltaY: top < target.scrollTop ? -120 : 120,
            bubbles: true,
            cancelable: true,
          }),
        );
        target.scrollTop = top;
        await settle();
      };
      /**
       * Messages that reach the window while it is open (or while its chat is not), one at a time. They are replies: a message the person
       * sends takes the transcript to its end, wherever they were reading.
       */
      const arrive = async (id, count) => {
        const chat = chats.get(id);
        for (let k = 0; k < count; k++) {
          const n = chat.messages.length;
          chat.messages.push(
            message(`${id}-${n}`, "assistant", `Arrival ${n} of ${id}: ${"words ".repeat(20)}`),
          );
          emit({ chatId: id, type: "completed", chat });
          await frame();
        }
        await settle();
      };

      // The window of a chat that stays open does not grow with what arrives (h has 200 messages: 80 are drawn).
      const state = () => ({
        items: all().length,
        firstId: all()[0]?.dataset.messageId ?? null,
        lastId: all().at(-1)?.dataset.messageId ?? null,
        count: q(".ws-session .tw-earlier-count")?.textContent ?? null,
        fromEnd: reading().fromEnd,
        scrollTop: reading().scrollTop,
      });
      const offsetOfMessage = (id) => {
        const element = q(`.ws-session [data-message-id="${CSS.escape(id)}"]`);
        return element
          ? Math.round(
              (element.getBoundingClientRect().top - viewport().getBoundingClientRect().top) * 100,
            ) / 100
          : null;
      };
      const readingNow = () => {
        const box = viewport().getBoundingClientRect();
        for (const item of all()) {
          const rect = item.getBoundingClientRect();
          if (rect.bottom > box.top && rect.top < box.bottom) return item.dataset.messageId;
        }
        return null;
      };
      const all = () => [...items()];
      const win = {};
      await choose("h");
      win.open = state();
      await arrive("h", 30);
      win.arrivedAtEnd = state();
      // Reading three screens up: what arrives is drawn below, and what is being read stays where it is.
      await wheelTo(viewport().scrollTop - 3 * viewport().clientHeight);
      win.readingId = readingNow();
      win.readingOffset = offsetOfMessage(win.readingId);
      win.up = state();
      await arrive("h", 10);
      win.arrivedWhileReading = { ...state(), readingOffset: offsetOfMessage(win.readingId) };
      // Back at the end, the window is cut back to its size.
      await wheelTo(1e9);
      win.backAtEnd = state();
      // A step the person asked for is part of the size.
      await scrollTo(0);
      q(".ws-session .tw-earlier-button").click();
      await settle();
      win.expanded = state();
      await wheelTo(1e9);
      await arrive("h", 20);
      win.expandedThenArrived = state();
      // Left for another chat and opened again after more messages arrived: it remembers the step, not the arrivals.
      await choose("i");
      await arrive("h", 50);
      win.reopened = await choose("h").then(state);
      // A chat that was short when it was opened has a window too, from the message that takes it past 80 (i has 20).
      await choose("i");
      win.shortOpen = state();
      await arrive("i", 70);
      win.shortGrew = state();
      return win;
    },
    /** A long agent's work in the inspector: its pane draws a window too, and opens at its newest step; scrolled to its start, the control is there and a click works. */
    async agentWindow() {
      q('[aria-label="Back to agents"]')?.click();
      await waitFor(() => agentRow("Long agent"), "the long agent in the inspector");
      agentRow("Long agent").click();
      await waitFor(
        () => q('.ws-agent-live [data-message-id="t2-199"]'),
        "the last message of the agent",
      );
      await settle();
      const pane = (selector) => q(".ws-agent-live " + selector);
      const box = () => pane('[data-slot="message-scroller-viewport"]');
      const agent = () => ({
        items: qa('.ws-agent-live [data-slot="message-scroller-item"]').length,
        firstId: pane('[data-slot="message-scroller-item"]')?.dataset.messageId ?? null,
        count: pane(".tw-earlier-count")?.textContent ?? null,
        scrollTop: Math.round(box().scrollTop),
        controlOffset: pane(".tw-earlier-button")
          ? Math.round(
              (pane(".tw-earlier-button").getBoundingClientRect().top -
                box().getBoundingClientRect().top) *
                100,
            ) / 100
          : null,
        controlFocused: document.activeElement === pane(".tw-earlier-button"),
      });
      const out = { open: agent() };
      box().scrollTop = 0;
      await settle();
      out.top = agent();
      pane(".tw-earlier-button").focus();
      pane(".tw-earlier-button").click();
      await settle();
      out.click = agent();
      return out;
    },
    problems: () => ({ errors, missingApi: [...missing] }),
  };
})();
