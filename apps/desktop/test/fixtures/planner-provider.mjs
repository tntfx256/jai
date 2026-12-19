// A pretend Google and Microsoft, behind the real request wrapper, for the Planner's writes: it keeps events and todos, moves an item's
// version on every change and answers 412 to a write under an old one. Every request that left is kept in `requests`.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlanner } from "@jai/accounts/planner";
import { createPlannerCache } from "@jai/accounts/planner-cache";
import { guardedFetch } from "@jai/accounts/provider-request";

export const zone = "Europe/Istanbul";
export const G = "nick@gmail.test";
export const M = "nick@outlook.test";

const views = [
  {
    id: `google:${G}`,
    provider: "google",
    address: G,
    state: "connected",
    blocks: { calendar: true, tasks: true, mail: true },
  },
  {
    id: "microsoft:abc",
    provider: "microsoft",
    address: M,
    state: "connected",
    blocks: { calendar: true, tasks: true, mail: true },
  },
];

export const gEvent = (id, extra = {}) => ({
  id,
  status: "confirmed",
  summary: id,
  start: { dateTime: "2026-12-11T06:00:00Z" },
  end: { dateTime: "2026-12-11T07:00:00Z" },
  organizer: { self: true },
  eventType: "default",
  ...extra,
});
export const mEvent = (id, extra = {}) => ({
  id,
  subject: id,
  start: { dateTime: "2026-12-11T09:00:00.0000000", timeZone: "Europe/Istanbul" },
  end: { dateTime: "2026-12-11T10:00:00.0000000", timeZone: "Europe/Istanbul" },
  isOrganizer: true,
  location: { displayName: "" },
  body: { contentType: "text", content: "" },
  ...extra,
});

export function provider({
  google = {},
  microsoft = {},
  only,
  /** The one address whose account asks to be connected again. */
  out: signedOutAddress,
  timeZone = zone,
  told,
  sleep,
  defaults,
  /** No folder on disk: the phone host's tests run with no file system, and only use `fetch`. */
  memory = false,
} = {}) {
  let version = 1;
  const requests = [];
  const stamp = (item) => Object.assign(item, { v: ++version });
  const state = {
    calendars: google.calendars ?? [
      { id: G, summary: "Nick", accessRole: "owner", primary: true },
      { id: "holidays", summary: "Holidays", accessRole: "reader" },
    ],
    events: new Map((google.events ?? []).map((e) => [e.id, stamp(e)])),
    lists: google.lists ?? [{ id: "L1", title: "My Tasks" }],
    tasks: new Map((google.tasks ?? []).map((t) => [t.id, stamp(t)])),
    mCalendars: microsoft.calendars ?? [
      { id: "C1", name: "Calendar", canEdit: true, owner: { address: M }, isDefaultCalendar: true },
    ],
    mEvents: new Map((microsoft.events ?? []).map((e) => [e.id, stamp(e)])),
    mLists: microsoft.lists ?? [
      { id: "T1", displayName: "Tasks", isShared: false, wellknownListName: "defaultList" },
    ],
    mTasks: new Map((microsoft.tasks ?? []).map((t) => [t.id, stamp(t)])),
    /** Asked of every write: a status, a { status, body } or an error to throw for that one; nothing lets it through. */
    failWrite: null,
    /** How many tasks a page of a list holds; more are behind a next page. */
    pageSize: Infinity,
    /** The most writes that were out at once. */
    peak: 0,
    /** Set to fail the next write: a status, or an error to throw. */
    fail: null,
    /** Set to an error to throw it on the next read. */
    failGet: null,
    /** Every account asks to be connected again. */
    signedOut: false,
  };
  const reply = (status, body = {}) =>
    new Response(status === 204 ? null : JSON.stringify(body), { status });
  const gOut = (e) => ({ ...e, etag: `"g${e.v}"` });
  const mOut = (e) => ({ ...e, "@odata.etag": `W/"m${e.v}"` });
  const merge = (into, patch) => {
    for (const [key, value] of Object.entries(patch))
      if (value === null) delete into[key];
      else if (value && typeof value === "object" && into[key] && typeof into[key] === "object")
        merge(into[key], value);
      else into[key] = value;
  };
  let made = 0;
  function collection(store, out, { method, id, body, ifMatch }) {
    if (method === "GET" && !id) return reply(200, { items: [...store.values()].map(out) });
    if (method === "POST") {
      const item = stamp({ id: `new${++made}`, ...body });
      store.set(item.id, item);
      return reply(201, out(item));
    }
    const item = store.get(id);
    if (!item) return reply(404);
    if (method === "GET") return reply(200, out(item));
    const current = out(item).etag ?? out(item)["@odata.etag"];
    if (ifMatch !== current) return reply(412);
    if (method === "DELETE") {
      store.delete(id);
      return reply(204);
    }
    merge(item, body);
    stamp(item);
    return reply(200, out(item));
  }

  /** A page of a task list, open ones only where the query says so. */
  function page(store, out, url) {
    const q = url.searchParams;
    const open = q.get("showCompleted") === "false" || q.get("$filter") === "status ne 'completed'";
    const all = [...store.values()].filter((t) => !open || t.status !== "completed");
    const from = Number(q.get("pageToken") ?? q.get("$skip") ?? 0);
    const next = from + state.pageSize < all.length ? from + state.pageSize : 0;
    const items = all.slice(from, from + state.pageSize).map(out);
    if (url.hostname !== "graph.microsoft.com")
      return reply(200, { items, ...(next ? { nextPageToken: String(next) } : {}) });
    const link = new URL(url);
    link.searchParams.set("$skip", String(next));
    return reply(200, { value: items, ...(next ? { "@odata.nextLink": link.href } : {}) });
  }

  let out = 0;
  const fetch = async (address, init = {}) => {
    if ((init.method ?? "GET") === "GET") return answer(address, init);
    state.peak = Math.max(state.peak, ++out);
    try {
      // A turn of the event loop, so writes made side by side are out together.
      await new Promise((resolve) => setImmediate(resolve));
      return await answer(address, init);
    } finally {
      out--;
    }
  };
  const answer = async (address, init) => {
    const url = new URL(address);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    const ifMatch = new Headers(init.headers).get("if-match");
    requests.push({ method, url: address, path: url.pathname, query: url.search, body, ifMatch });
    if (method === "GET" && state.failGet) {
      const fail = state.failGet;
      state.failGet = null;
      throw fail;
    }
    if (method !== "GET" && state.fail) {
      const fail = state.fail;
      state.fail = null;
      if (fail instanceof Error) throw fail;
      return reply(fail);
    }
    if (method !== "GET" && state.failWrite) {
      const id = /\/tasks\/([^/]+)$/.exec(url.pathname)?.[1];
      const fail = state.failWrite({ method, body, id });
      if (fail instanceof Error) throw fail;
      if (fail) return typeof fail === "number" ? reply(fail) : reply(fail.status, fail.body);
    }
    const path = url.pathname.split("/").map(decodeURIComponent);
    const call = { method, body, ifMatch };
    if (url.hostname === "www.googleapis.com") {
      if (url.pathname.endsWith("/calendarList")) return reply(200, { items: state.calendars });
      // /calendar/v3/calendars/{c}/events[/{id}]
      const [calendar, , id] = path.slice(4);
      if (calendar !== G && method === "GET" && !id) return reply(200, { items: [] });
      return collection(state.events, gOut, { ...call, id });
    }
    if (url.hostname === "tasks.googleapis.com") {
      if (url.pathname.endsWith("/lists")) return reply(200, { items: state.lists });
      if (method === "GET" && !path[6]) return page(state.tasks, gOut, url);
      return collection(state.tasks, gOut, { ...call, id: path[6] });
    }
    if (url.pathname.endsWith("/me/calendars")) return reply(200, { value: state.mCalendars });
    if (url.pathname.endsWith("/calendarView"))
      return reply(200, { value: [...state.mEvents.values()].map(mOut) });
    let found = /^\/v1\.0\/me\/events\/([^/]+)\/(accept|tentativelyAccept|decline)$/.exec(
      url.pathname,
    );
    if (found) {
      const item = state.mEvents.get(found[1]);
      if (!item) return reply(404);
      if (ifMatch !== mOut(item)["@odata.etag"]) return reply(412);
      item.responseStatus = { response: found[2] };
      stamp(item);
      return reply(202);
    }
    found = /^\/v1\.0\/me\/calendars\/[^/]+\/events(?:\/([^/]+))?$/.exec(url.pathname);
    if (found) return collection(state.mEvents, mOut, { ...call, id: found[1] });
    if (url.pathname.endsWith("/me/todo/lists")) return reply(200, { value: state.mLists });
    found = /^\/v1\.0\/me\/todo\/lists\/[^/]+\/tasks(?:\/([^/]+))?$/.exec(url.pathname);
    if (found && method === "GET" && !found[1]) return page(state.mTasks, mOut, url);
    if (found)
      return collection(state.mTasks, mOut, {
        ...call,
        id: found[1] && decodeURIComponent(found[1]),
      });
    return reply(404);
  };

  const sender = (name) => {
    const api = guardedFetch(name, fetch);
    return async (who, method, url, { body, ifMatch, signal, zone: _zone } = {}) => {
      const response = await api(url, {
        method,
        headers: ifMatch ? { "if-match": ifMatch } : {},
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal,
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : {} };
    };
  };
  const g = sender("google");
  const m = sender("microsoft");
  const dir = memory ? "/planner" : mkdtempSync(join(tmpdir(), "planner-writes-"));
  let cacheText = null;
  const connected = only ? views.filter((v) => v.provider === only) : views;
  const changes = [];
  const seen = () =>
    connected.map((v) =>
      state.signedOut || v.address === signedOutAddress ? { ...v, state: "reconnect" } : v,
    );
  const planner = createPlanner({
    google: {
      list: async () => seen().filter((v) => v.provider === "google"),
      getUrl: (address, url, signal) => g(address, "GET", url, { signal }),
      send: g,
    },
    microsoft: {
      list: async () => seen().filter((v) => v.provider === "microsoft"),
      get: (id, url, signal) => m(id, "GET", url, { signal }),
      send: m,
    },
    cache: createPlannerCache({
      dir,
      ...(memory
        ? {
            persist: {
              read: () => cacheText,
              write: (text) => void (cacheText = text),
              remove: () => void (cacheText = null),
            },
          }
        : {}),
    }),
    now: () => Date.parse("2026-12-11T10:00:00Z"),
    zone: () => timeZone,
    changed: () => changes.push(1),
    told,
    ...(sleep ? { sleep } : {}),
    ...(defaults ? { defaults } : {}),
  });
  const signal = () => new AbortController().signal;
  return {
    planner,
    /** The pretend Google and Microsoft as a `fetch`: the phone host's tests send their accounts' requests through it. */
    fetch,
    state,
    requests,
    changes,
    writes: () => requests.filter((r) => r.method !== "GET"),
    /** Reads the days and every todo, and gives the keys by title. */
    async read() {
      const events = await planner.readEvents({ from: "2026-12-11", to: "2026-12-12", zone });
      const todos = await planner.readTodos({ done: true, fresh: true });
      return Object.fromEntries(
        [...events.events, ...todos.todos].map((item) => [item.title, item.key]),
      );
    },
    signal,
    done: () => (memory ? undefined : rmSync(dir, { recursive: true, force: true })),
  };
}
