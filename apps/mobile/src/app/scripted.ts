// A scripted launch (a debug build with `selftest` = "scripted"): the screens over a provider that answers from a list, a database of its
// own, a keychain in memory and a `fetch` that reaches nothing, with a few chats already in it. It lets a simulator, an emulator or a person
// open, read, send and stop with nothing real behind it. It never touches the app's own database or keychain entries.
import type { ProviderEntry } from "@jai/providers";
import type { PhoneHostParts } from "../host/host.ts";
import type { PhoneBridge } from "../host/bridge.ts";
import type { SecretStore } from "../host/secrets.ts";

/** The value of the launch flag that asks for this. */
export const SCRIPTED = "scripted";
/** The same with no chats yet and a database of its own: the first chat ever, as a new install makes it. */
export const SCRIPTED_EMPTY = "scripted-empty";
export const isScripted = (flag: string | undefined) =>
  flag === SCRIPTED || flag === SCRIPTED_EMPTY;

const route = {
  id: "scripted:model",
  provider: "scripted",
  model: "model",
  displayName: "Scripted",
  identity: "scripted",
  contextWindow: 100_000,
  supportsImages: true,
};

/** The chats a scripted launch starts with: a title, what was asked, what the scripted provider answers. */
export const SEED = [
  {
    title: "Weekend in Istanbul",
    ask: "Plan two days for us, Saturday and Sunday. We land Friday evening.",
    reply:
      "Saturday is Sultanahmet: Hagia Sophia at opening, the Cistern after lunch. Sunday is Galata, and the ferry fits in the afternoon.",
  },
  {
    title: "Reading notes",
    ask: "Which chapters did I mark for Monday?",
    reply: "The three chapters you marked for Monday are 4, 7 and 11.",
  },
  {
    title: "A quick question",
    ask: "Does the ferry run every 20 minutes?",
    reply: "No, the ferry runs every 20 minutes.",
  },
];

/** What the scripted provider says to anything it was not scripted for. */
export const SCRIPTED_DEFAULT = "This is a scripted reply.";
/** What it says to an ask that holds `markdown`: a list, code and a link. */
export const SCRIPTED_MARKDOWN =
  "Here is a plan:\n\n- Pack **light**\n- Book the ferry\n- Check [the timetable](https://example.com/ferry)\n\n```\nferry --day saturday\n```";
/** The question it asks for an ask that holds `question`, and what it says once the person has answered. */
export const SCRIPTED_QUESTION = {
  question: "Which day should I book the ferry?",
  options: ["Saturday morning", "Sunday afternoon", "Show me both"],
  /** One-based, as `ask_user` takes it. */
  recommended: 1,
};

type ImagePart = { type: string; mimeType?: string; data?: string };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * A provider that answers each turn from a list of asks and replies (by what the user's last message says), and streams it whole. A few
 * words in an ask make it behave: `slow` streams a long reply over some seconds (and ends when it is stopped), `fail` fails with a
 * refusal that is not tried again, `question` asks a question through `ask_user`, `markdown` answers with a list, code and a link.
 */
export function scriptedProvider(script: readonly { ask: string; reply: string }[]): ProviderEntry {
  let asking = false;
  return {
    ids: ["scripted"],
    label: "Scripted",
    routes: async () => [route],
    run: async (request: {
      messages?: { role?: string; content?: unknown; parts?: readonly ImagePart[] }[];
      onDelta?: (text: string) => void;
      signal?: AbortSignal;
      tools?: { call(call: { id: string; name: string; arguments: unknown }): Promise<unknown> };
    }) => {
      // Pictures in the last message: the reply says how many arrived, what they are and how many bytes each has, so a device (and a test)
      // shows the bytes reached the provider. A message of pictures alone has no first line, so this comes first.
      const pictures = (request.messages?.findLast((m) => m.role === "user")?.parts ?? []).filter(
        (part) => part.type === "image",
      );
      if (pictures.length) {
        const text = `I received ${pictures.length} ${pictures.length === 1 ? "picture" : "pictures"}: ${pictures
          .map((p) => `${p.mimeType}, ${Math.floor(((p.data?.length ?? 0) * 3) / 4)} bytes`)
          .join("; ")}.`;
        request.onDelta?.(text);
        return text;
      }
      // Only the first line says what to do: the engine's own requests (a title, a summary) quote the chat in what they ask.
      const asked = String(
        request.messages?.findLast((m) => m.role === "user")?.content ?? "",
      ).split("\n")[0];
      if (asked.includes("slow")) {
        let said = "";
        for (let i = 0; i < 40; i++) {
          if (request.signal?.aborted) throw new DOMException("stopped", "AbortError");
          const piece = `Part ${i + 1} of a slow scripted reply. `;
          said += piece;
          request.onDelta?.(piece);
          await sleep(250);
        }
        return said;
      }
      if (asked.includes("fail"))
        throw Object.assign(new Error("The scripted provider refused on purpose."), {
          code: "KEY_REJECTED",
        });
      // An answer reaches the provider as "Answer to your question …: <the option>" (or the option typed as it is).
      const answered = SCRIPTED_QUESTION.options.find(
        (option) =>
          asked === option ||
          (asked.startsWith("Answer to your question") && asked.endsWith(`: ${option}`)),
      );
      if (answered) {
        const text = `Booked for ${answered}.`;
        request.onDelta?.(text);
        return text;
      }
      if (asked.includes("question") && request.tools) {
        // The engine calls the provider again with the question's receipt: the question is asked once, then the turn ends.
        if (!asking) {
          asking = true;
          await request.tools.call({ id: "q1", name: "ask_user", arguments: SCRIPTED_QUESTION });
        } else asking = false;
        return "I need one answer.";
      }
      const text = asked.includes("markdown")
        ? SCRIPTED_MARKDOWN
        : (script.find((line) => asked.includes(line.ask))?.reply ?? SCRIPTED_DEFAULT);
      request.onDelta?.(text);
      return text;
    },
  } as unknown as ProviderEntry;
}

const memorySecrets = (): SecretStore => {
  const map = new Map<string, string>();
  return {
    get: async (name) => map.get(name) ?? null,
    set: async (name, value) => void map.set(name, value),
    delete: async (name) => void map.delete(name),
  };
};

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const OPENAI = "https://auth.openai.com";

/**
 * The scripted network: OpenAI's sign-in discovery (so a sign-in starts), and the two routers, which answer by the key's own text: a key
 * with "refused" in it is a 401, one with "offline" cannot be reached, any other is good and lists one model. Nothing else is reached.
 */
export async function scriptedFetch(url: unknown, init: { headers?: Record<string, string> } = {}) {
  const address = String(url);
  if (address === `${OPENAI}/.well-known/openid-configuration`)
    return reply({
      issuer: OPENAI,
      authorization_endpoint: `${OPENAI}/authorize`,
      token_endpoint: `${OPENAI}/token`,
      jwks_uri: `${OPENAI}/jwks`,
    });
  const router = /^https:\/\/(openrouter\.ai|api\.orcarouter\.ai)\//.exec(address);
  if (router) {
    const key = String(init.headers?.Authorization ?? "");
    if (key.includes("offline")) throw new TypeError("fetch failed");
    if (key.includes("refused")) return reply({ error: { message: "Invalid key" } }, 401);
    if (address.endsWith("/key")) return reply({ data: { label: "scripted" } });
    return reply({ data: [{ id: "scripted/model:free", name: "Scripted free model" }] });
  }
  return new Response("A scripted launch reaches no network.", { status: 503 });
}

/** The device's parts with everything that is real taken out: its own database file, no keychain, no network. */
export function scriptedParts(parts: PhoneHostParts, flag: string = SCRIPTED): PhoneHostParts {
  return {
    ...parts,
    dbPath: flag === SCRIPTED_EMPTY ? "/jai-scripted-empty.sqlite" : "/jai-scripted.sqlite",
    secrets: memorySecrets(),
    fetch: scriptedFetch as unknown as typeof globalThis.fetch,
    // No real sheet: a sign-in starts, waits for a redirect that never comes, and Cancel ends it.
    openExternal: () => {},
    closeExternal: () => {},
    extraProviders: [scriptedProvider(SEED)],
    // Never the build's own clients: a scripted launch reaches nothing real, and these names mean nothing to any provider.
    googleClient: () => ({ clientId: "scripted-google-client", clientSecret: "scripted-secret" }),
    microsoftClient: () => ({ clientId: "scripted-microsoft-client" }),
  };
}

/** Puts the seed chats in an empty database by asking them through the bridge, one at a time. */
export async function seedScripted(
  bridge: PhoneBridge,
  idle: () => Promise<unknown>,
): Promise<void> {
  if ((await bridge.listChatSummaries()).length > 0) return;
  for (const chat of SEED) {
    const created = await bridge.createChat(chat.title);
    await bridge.send(created.id, chat.ask, route.id);
    await idle();
  }
}
