// The screens' state: one chat store over the bridge (the same store the Mac's window uses, @jai/chat-state), the host's changes fed
// into it, and what the Chats tab reads besides the store: the layout, each chat's last words, and whether a model can be used. It is
// held above the tabs (App.tsx), so a tab or a page that comes and goes does not read it all again.
import * as React from "react";
import { createChatHooks } from "@jai/chat-state/hooks";
import { createChatStore, type ChatEvent } from "@jai/chat-state/store";
import type { PhoneBridge, PhoneChange } from "../host/bridge.ts";
import type { PhoneClient } from "./client.ts";

export function createPhoneState(client: PhoneClient) {
  const { bridge } = client;
  const chatStore = createChatStore({
    listChatSummaries: () => bridge.listChatSummaries() as never,
    getChat: (id) => bridge.getChat(id) as never,
    createChat: () => bridge.createChat(undefined) as never,
    setPreferredRoute: (id, route) => bridge.setPreferredRoute(id, route) as never,
    setPreferredEffort: (id, effort) => bridge.setPreferredEffort(id, effort) as never,
  });
  return { client, bridge, chatStore, ...createChatHooks(chatStore) };
}
export type PhoneState = ReturnType<typeof createPhoneState>;

export const PhoneContext = React.createContext<PhoneState | null>(null);
export function usePhone(): PhoneState {
  const state = React.useContext(PhoneContext);
  if (!state) throw new Error("The phone's state is not provided.");
  return state;
}

type Layout = Awaited<ReturnType<PhoneBridge["layout"]>>;
export type PhoneData =
  | { phase: "loading" }
  | { phase: "failed"; message: string }
  | { phase: "ready"; layout: Layout; previews: ReadonlyMap<string, string> };

/**
 * Whether a model can be used: `ready` (an account is connected, or a route is listed), `none` (nothing is signed in and no key is saved),
 * `unknown` (a provider could not be asked in time, so the screens do not claim there is none), `checking` (not answered yet).
 */
export type ModelState = "checking" | "ready" | "none" | "unknown";

export type PhoneView = {
  data: PhoneData;
  model: ModelState;
  recovering: boolean;
  /** The Chats tab's search text, kept when the tab is left. */
  search: string;
  setSearch(value: string): void;
  /** Reads the layout and the previews again now (a chat came back with Undo). */
  refresh(): void;
  /** Asks again whether a model can be used: a key saved or removed and a sign-in emit nothing the page hears. */
  recheckModel(): void;
};

/** How long changes are gathered before the layout and the previews are read again (the first one starts the wait, so a stream that never pauses still refreshes). */
export const REFRESH_MS = 250;
/** How long the providers are given to say whether a model can be used. */
export const MODEL_TIMEOUT_MS = 4000;

/** Whether a model can be used: connected accounts first (they do not need the network), then the routes, then what could not be read. */
export async function modelReady(
  bridge: PhoneBridge,
  timeoutMs: number = MODEL_TIMEOUT_MS,
): Promise<Exclude<ModelState, "checking">> {
  const answer = <T>(call: Promise<T>) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<{ ok: false }>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false }), timeoutMs);
    });
    return Promise.race([
      call.then(
        (value) => ({ ok: true as const, value }),
        () => ({ ok: false as const }),
      ),
      late,
    ]).finally(() => clearTimeout(timer));
  };
  const [statuses, routes] = await Promise.all([
    answer(bridge.providerStatus()),
    answer(bridge.routes()),
  ]);
  if (statuses.ok && statuses.value.some((row) => row.status === "connected")) return "ready";
  if (routes.ok && (routes.value as unknown[]).length > 0) return "ready";
  if (!statuses.ok || !routes.ok) return "unknown";
  return statuses.value.some((row) => row.status === "unavailable") ? "unknown" : "none";
}

/**
 * Loads the chats into the store and keeps what the list shows besides them current. The store takes every chat event, whichever tab is
 * showing; the layout and the previews are read again after a burst of them (an older read never overwrites a newer one), the models
 * after an account's change. The list does not wait for the models.
 */
export function usePhoneView(state: PhoneState): PhoneView {
  const { bridge, client, chatStore } = state;
  const [data, setData] = React.useState<PhoneData>({ phase: "loading" });
  const [model, setModel] = React.useState<ModelState>("checking");
  const [isRecovering, setRecovering] = React.useState(false);
  const [search, setSearch] = React.useState("");
  const rereadRef = React.useRef<() => void>(() => {});
  const recheckRef = React.useRef<() => void>(() => {});
  React.useEffect(() => {
    let alive = true;
    let sequence = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const readList = async () => {
      const mine = ++sequence;
      const [layout, previews] = await Promise.all([bridge.layout(), bridge.chatPreviews()]);
      if (alive && mine === sequence)
        setData({
          phase: "ready",
          layout,
          previews: new Map(previews.map((p) => [p.id, p.preview])),
        });
    };
    rereadRef.current = () =>
      void readList().catch((error) =>
        console.warn("The chat list could not be read again", error),
      );
    const readModel = () => void modelReady(bridge).then((next) => alive && setModel(next));
    recheckRef.current = readModel;
    const refresh = () => {
      if (timer) return;
      timer = setTimeout(() => {
        timer = undefined;
        readList().catch((error) => console.warn("The chat list could not be read again", error));
      }, REFRESH_MS);
    };
    const off = client.onChange((change: PhoneChange) => {
      if (change.kind === "chat") {
        chatStore.applyEvent(change.event as unknown as ChatEvent);
        refresh();
      } else if (change.kind === "accounts") readModel();
    });
    let recovering = false;
    const recover = async () => {
      if (!alive || recovering) return;
      recovering = true;
      sequence++;
      clearTimeout(timer);
      timer = undefined;
      try {
        if (client.recover) {
          await client.recover(chatStore.loadedIds(), (snapshot) => {
            if (!alive) return;
            chatStore.reconcileSnapshot(snapshot);
            setData({
              phase: "ready",
              layout: snapshot.layout,
              previews: new Map(snapshot.previews.map((p) => [p.id, p.preview])),
            });
          });
        } else {
          // The in-memory renderer test bridge does not negotiate a connection.
          if ((await bridge.listChatSummaries()).length > 0) await chatStore.boot();
          await readList();
        }
        readModel();
      } catch (error) {
        if (alive) setData({ phase: "failed", message: String((error as Error).message ?? error) });
      } finally {
        recovering = false;
        if (alive) setRecovering(false);
      }
    };
    const offRecovery = client.onRecovery?.(() => {
      if (alive) setRecovering(true);
      void recover();
    });
    void recover();
    return () => {
      alive = false;
      clearTimeout(timer);
      off();
      offRecovery?.();
    };
  }, [bridge, client, chatStore]);
  const refresh = React.useCallback(() => rereadRef.current(), []);
  const recheckModel = React.useCallback(() => recheckRef.current(), []);
  return { data, model, recovering: isRecovering, search, setSearch, refresh, recheckModel };
}

export const PhoneViewContext = React.createContext<PhoneView | null>(null);
export function useView(): PhoneView {
  const view = React.useContext(PhoneViewContext);
  if (!view) throw new Error("The phone's view state is not provided.");
  return view;
}
