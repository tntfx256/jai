// The screens' modules (src/ui) bundled the way the page's bundle is (esbuild, React left external) and loaded in node, so a test can
// render them into a DOM (apps/desktop/test/fixtures/dom.mjs) over a fake bridge.
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { build as esbuild } from "esbuild";

export const mobileRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
export async function load(...files) {
  const compiled = await esbuild({
    stdin: {
      contents: files.map((file) => `export * from "./${file}"`).join("\n"),
      resolveDir: join(mobileRoot, "src", "ui"),
      loader: "ts",
    },
    bundle: true,
    write: false,
    format: "cjs",
    platform: "node",
    external: ["react", "react/*", "react-dom", "react-dom/*", "lucide-react"],
    jsx: "automatic",
    tsconfig: join(mobileRoot, "tsconfig.ui.json"),
  });
  const req = createRequire(join(mobileRoot, "package.json"));
  const mod = { exports: {} };
  new Function("require", "module", "exports", compiled.outputFiles[0].text)(req, mod, mod.exports);
  return mod.exports;
}

/** The bridge client the page makes, with the calls the Chats tab and New chat make answered from `data`. */
export function fakeClient(data = {}) {
  const calls = [];
  const listeners = new Set();
  const record =
    (name, answer) =>
    async (...args) => {
      calls.push([name, ...args]);
      return typeof answer === "function" ? answer(...args) : answer;
    };
  const client = {
    calls,
    bridge: {
      listChatSummaries: record("listChatSummaries", () => data.summaries ?? []),
      getChat: record("getChat", (id) => {
        if (data.getChatFails) throw new Error("The chat could not be read.");
        return data.chats?.[id] ?? { ...summary(id, "A chat"), messages: [] };
      }),
      createChat: record("createChat", () => ({ ...summary("made", ""), messages: [] })),
      markChatUsed: record("markChatUsed"),
      saveDraft: record("saveDraft"),
      send: record("send"),
      stopReply: record("stopReply", () => true),
      answerDecision: record("answerDecision"),
      toolActivity: record("toolActivity", () => data.tools ?? []),
      renameChat: record("renameChat", (id, title) => ({ ...summary(id, title), messages: [] })),
      scheduleChatDelete: record("scheduleChatDelete", (id) => ({
        id,
        undoUntil: new Date(Date.now() + 10_000).toISOString(),
      })),
      undoChatDelete: record(
        "undoChatDelete",
        (id) => data.chats?.[id] ?? { ...summary(id, "Back"), messages: [] },
      ),
      layout: record("layout", () => data.layout ?? { folders: [], items: { "": [] } }),
      chatPreviews: record("chatPreviews", () => data.previews ?? []),
      routes: record("routes", () => {
        if (data.routesFail) throw new Error("no routes");
        if (data.routesHang) return new Promise(() => {});
        return data.routes ?? [];
      }),
      providerStatus: record("providerStatus", () => data.providers ?? []),
      toolPlugins: record("toolPlugins", () => data.toolPlugins ?? []),
      getSettings: record("getSettings", () => ({ ...data.settings })),
      setSetting: record("setSetting", (key, value) => {
        data.settings = { ...data.settings, [key]: value };
        return { ...data.settings };
      }),
      accounts: {
        list: record("accounts.list", () => {
          if (data.accountsFail) throw new Error("The accounts could not be read.");
          return (
            data.accounts ?? {
              accounts: [],
              clients: { google: null, microsoft: null },
              defaults: { google: null, microsoft: null, provider: null, successor: {} },
              legacy: null,
            }
          );
        }),
        connect: record("accounts.connect"),
        disconnect: record("accounts.disconnect"),
        setDefault: record("accounts.setDefault"),
        setDefaultProvider: record("accounts.setDefaultProvider"),
      },
      signInProvider: record("signInProvider"),
      cancelSignIn: record("cancelSignIn"),
      signOutProviderAccount: record("signOutProviderAccount"),
      saveProviderKey: record("saveProviderKey"),
      removeProviderKey: record("removeProviderKey"),
      saveToolSecret: record("saveToolSecret"),
      removeToolSecret: record("removeToolSecret"),
      eraseAll: record("eraseAll"),
      addAttachmentBytes: record("addAttachmentBytes"),
      removeAttachment: record("removeAttachment"),
      previewAttachment: record("previewAttachment", () => ({ mimeType: "image/jpeg" })),
      setPreferredRoute: record("setPreferredRoute"),
      setPreferredEffort: record("setPreferredEffort"),
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit: (change) => listeners.forEach((listener) => listener(change)),
  };
  // A test may replace what a call does (a send that stays pending, a call that fails) and still have it recorded.
  for (const [name, answer] of Object.entries(data.overrides ?? {})) {
    const nested = name.startsWith("accounts.");
    (nested ? client.bridge.accounts : client.bridge)[nested ? name.slice(9) : name] = async (
      ...args
    ) => {
      calls.push([name, ...args]);
      return answer(...args);
    };
  }
  return client;
}

/** A message as the engine stores it. */
export const message = (id, role, content, extra = {}) => ({
  id,
  role,
  content,
  status: "complete",
  route: null,
  routeReason: null,
  error: null,
  ...extra,
});

/** A chat with its transcript, as `getChat` returns it. */
export const chat = (id, title, messages, extra = {}) => ({
  ...summary(id, title),
  decision: null,
  queuedMessages: [],
  messages,
  ...extra,
});

/** A chat summary as the engine lists it, with what the screens read. */
export const summary = (id, title, extra = {}) => ({
  id,
  title,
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
  createdAt: "2026-12-16T09:00:00.000Z",
  updatedAt: "2026-12-16T09:38:00.000Z",
  lastUsedAt: "2026-12-16T09:38:00.000Z",
  outcome: null,
  resultSummary: null,
  decision: null,
  inbox: { items: [], remaining: 0, waiting: null },
  ...extra,
});
