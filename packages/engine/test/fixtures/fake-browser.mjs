// A fake browser driver for the engine's browser tool tests: a few in-memory pages, one tab per chat, and the result format the
// C0 spike locked (numbered element list, refs inline, a delta after a same-page action, refs never reused). It does what a real
// driver must do with page text: pass names through quoteBrowserText and text through escapeBrowserText.
import { BROWSER_PAGE_CHARS } from "@jai/plugin-api/browser";
import { escapeBrowserText, quoteBrowserText } from "@jai/plugin-api/browser-text";

/**
 * pages: { [url]: { title, items: [{ text } | { role, name, to?, value?, password? }] } }.
 * An item with `text` is page text; one with `role` is an element that gets a ref. `to` is the address a click goes to.
 */
export function createFakeBrowser({ pages = {}, onCall = () => {} } = {}) {
  const log = [];
  const contexts = [];
  const tabs = new Map();
  const tab = (chatId) => {
    if (!tabs.has(chatId)) tabs.set(chatId, { url: null, history: [], refs: new Map(), next: 1 });
    return tabs.get(chatId);
  };
  const render = (state) => {
    const page = pages[state.url];
    state.refs.clear();
    const lines = page.items.map((item) => {
      if (item.text !== undefined) return escapeBrowserText(item.text);
      const n = state.next++;
      state.refs.set(n, item);
      const value =
        item.value !== undefined && !item.password
          ? ` value=${quoteBrowserText(item.value, 80)}`
          : "";
      return `[${n} ${item.role} ${quoteBrowserText(item.name)}${value}]`;
    });
    return lines.join("\n");
  };
  const arrive = (state, url, outcome) => {
    state.url = url;
    const body = render(state);
    const parts = [];
    for (let at = 0; at < body.length; at += BROWSER_PAGE_CHARS)
      parts.push(body.slice(at, at + BROWSER_PAGE_CHARS));
    state.parts = parts.length ? parts : [""];
    return page(state, 0, outcome);
  };
  const page = (state, index, outcome) => ({
    outcome,
    url: state.url,
    title: pages[state.url].title,
    status: `loaded · ${state.refs.size} elements · ${state.parts.length > 1 ? `page ${index + 1} of ${state.parts.length} (read cursor=${index + 2})` : "full"}`,
    body: state.parts[index],
  });
  const gone = (state, n) => ({
    isError: true,
    outcome: `element ${n} is gone; the page changed`,
    url: state.url,
    title: pages[state.url]?.title,
    body: state.url ? state.parts[0] : "",
  });
  const browserFor = ({ chatId, role, signal }) => {
    contexts.push({ chatId, role, signal });
    const state = tab(chatId);
    const record = (method, request) => {
      log.push({ method, request, chatId });
      onCall(method, request, { chatId, role, signal });
    };
    return {
      open(request) {
        record("open", request);
        if (!pages[request.url])
          return { isError: true, outcome: `could not load ${quoteBrowserText(request.url, 200)}` };
        if (state.url) state.history.push(state.url);
        return arrive(state, request.url, "opened");
      },
      read(request) {
        record("read", request);
        if (!state.url) return { isError: true, outcome: "no page is open" };
        if (request.query) {
          const hits = [...state.refs].filter(([, item]) =>
            item.name.toLowerCase().includes(request.query.toLowerCase()),
          );
          return {
            ...page(state, 0, `${hits.length} matches`),
            body: hits
              .map(([n, item]) => `[${n} ${item.role} ${quoteBrowserText(item.name)}]`)
              .join("\n"),
          };
        }
        const index = request.cursor ? Number(request.cursor) - 1 : 0;
        if (!(index >= 0 && index < state.parts.length))
          return { isError: true, outcome: "invalid cursor" };
        return page(state, index, `read part ${index + 1}`);
      },
      click(request) {
        record("click", request);
        const item = state.refs.get(request.n);
        if (!item) return gone(state, request.n);
        if (item.to) {
          state.history.push(state.url);
          return arrive(
            state,
            item.to,
            `clicked [${request.n} ${item.role} ${quoteBrowserText(item.name)}] · new page`,
          );
        }
        return {
          outcome: `clicked [${request.n} ${item.role} ${quoteBrowserText(item.name)}] · same page`,
          url: state.url,
          title: pages[state.url].title,
          status: "loaded",
          body: `~ [${request.n} ${item.role} ${quoteBrowserText(item.name)}]`,
        };
      },
      type(request) {
        record("type", request);
        const item = state.refs.get(request.n);
        if (!item) return gone(state, request.n);
        if (item.password)
          return {
            isError: true,
            outcome: `refused: [${request.n}] is a password field`,
            url: state.url,
          };
        item.value = request.text;
        return {
          outcome: `typed into [${request.n}]`,
          url: state.url,
          status: "loaded",
          body: `~ [${request.n} ${item.role} ${quoteBrowserText(item.name)} value=${quoteBrowserText(item.value, 80)}]`,
        };
      },
      fill(request) {
        record("fill", request);
        for (const field of request.fields) {
          const item = state.refs.get(field.n);
          if (!item) return gone(state, field.n);
          item.value = field.text;
        }
        return {
          outcome: `filled ${request.fields.length} fields`,
          url: state.url,
          status: "loaded",
          body: "",
        };
      },
      upload(request) {
        record("upload", request);
        return {
          outcome: `put files in [${request.n}]`,
          url: state.url ?? "about:blank",
          status: "loaded",
          body: "",
        };
      },
      press(request) {
        record("press", request);
        return { outcome: `pressed ${request.key}`, url: state.url, status: "loaded", body: "" };
      },
      back() {
        record("back", {});
        const url = state.history.pop();
        if (!url) return { isError: true, outcome: "there is no earlier page", url: state.url };
        return arrive(state, url, "went back");
      },
    };
  };
  return { browser: browserFor, log, contexts, tabs };
}
