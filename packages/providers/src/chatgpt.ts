import { createHash } from "node:crypto";
import type { ChatMessage } from "@jai/plugin-api/contracts";
import { formatTextFilePart, sanitizeFilename } from "@jai/plugin-api/media";
import { labelled, trustOf, untrustedExchange } from "@jai/plugin-api/request";
import {
  ALL_IMAGE_FORMATS,
  assertExplicitRouteMediaSupport,
  createMediaMeter,
  hasInvalidMessageParts,
  imageDataUrl,
  measureWirePayload,
  prepareMultimodalMessages,
  resolveMaxRequestBytes,
  wirePlaceholderDelta,
} from "./multimodal.ts";
import type { GifToPngConverter } from "./multimodal.ts";
import {
  OutputLimitError,
  CHECKPOINT_PROMPT,
  cutShort,
  formatMaskedToolResult,
  invalidCall,
  maxToolArgumentBytes,
  maxToolFragments,
  limitMetadata,
  pause,
  runRounds,
  sseEvents,
  streamTimeout,
  transient,
  transientStatus,
  validateTools,
} from "./native-tools.ts";
import type {
  CodedError,
  Fetch,
  ImagePart,
  JsonSchema,
  MaskOptions,
  ModelSession,
  RetryOptions,
  RoundCall,
  Route,
  RunRequest,
  RunResult,
  SpillMeta,
  Usage,
} from "./native-tools.ts";
import type { ChatGPTAccountSummary, ChatGPTAccounts } from "./chatgpt-accounts.ts";

export interface ChatGPTOptions {
  accounts?: Pick<ChatGPTAccounts, "list" | "accessToken">;
  fetch?: Fetch;
  now?: () => number;
  /** How a request that failed for a transient reason is sent again. */
  retry?: RetryOptions;
  /** How long an account's model catalogue is reused. */
  catalogCacheMs?: number;
  /** How the wait before a request is sent again after a 401 is made; it ends with the signal. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  /** Override max serialized JSON wire payload bytes (default 32 MiB). */
  maxRequestBytes?: number;
  /** Injectable GIF -> PNG converter for routes omitting image/gif. */
  convertGifToPng?: GifToPngConverter;
}

/** A model a ChatGPT plan offers, for one account. */
export interface CodexRoute extends Route {
  provider: "codex";
  displayName: string;
  account: string;
  identity: string;
  efforts: string[];
  defaultEffort: string | undefined;
  contextWindow: number | undefined;
}

/** One model of the ChatGPT catalog, as far as JAI reads it. */
interface CatalogEntry {
  slug?: string;
  display_name?: string;
  /** The vendor's one line on what the model is for. */
  description?: string;
  visibility?: string;
  supported_reasoning_levels?: (string | { effort?: string })[];
  default_reasoning_level?: string;
  context_window?: number;
  input_modalities?: unknown;
  modalities?: unknown;
  capabilities?: unknown;
}

interface ServiceError {
  code?: string;
  details?: { error_code?: string };
  resets_at?: string;
}

/** What the service returns, or streams, when a request fails. */
interface ErrorBody {
  response?: { error?: ServiceError };
  error?: ServiceError;
  code?: string;
  resets_at?: string;
}

interface FunctionCallItem {
  type: "function_call";
  name: string;
  arguments: string;
  call_id: string;
  namespace?: string;
}

type ResponsesInputContent =
  | { type: "input_text"; text: string }
  | { type: "input_image"; image_url: string }
  | { type: "input_file"; filename: string; file_data: string };

/** The calls an earlier reply made, each with its result, as the items a live turn would hold; as text for a request without tools. */
function earlierCalls(m: ChatMessage, useTools: boolean): ResponsesItem[] {
  if (!m.exchange?.length) return [];
  if (!useTools) return [{ role: "user", content: untrustedExchange(m) }];
  return m.exchange.flatMap((call) => [
    {
      type: "function_call",
      name: call.name,
      arguments: call.arguments,
      call_id: call.id,
      namespace: "jai",
    },
    {
      type: "function_call_output",
      call_id: call.id,
      output: JSON.stringify({ content: call.result, isError: call.isError }),
    },
  ]);
}

/** An item of the Responses API input: a message, or an output item or tool result replayed. */
interface ResponsesItem {
  type?: string;
  role?: string;
  content?: string | ResponsesInputContent[];
  call_id?: string;
  /** Text, or the text and the pictures of a tool result that has some. */
  output?: string | ResponsesInputContent[];
  [key: string]: unknown;
}

/** The body of a Responses API request; the tool loop appends to `input`. */
interface ResponsesBody {
  model: string;
  input: ResponsesItem[];
  store: boolean;
  stream: boolean;
  include: string[];
  prompt_cache_key?: string;
  reasoning?: { effort: string };
  tools?: {
    type: string;
    name: string;
    description: string;
    tools: {
      type: string;
      name: string;
      description: string;
      parameters: JsonSchema;
      strict: boolean;
    }[];
  }[];
  tool_choice?: string;
}

const base = "https://api.openai.com/v1";
// After a 401 that no renewed token follows (OpenAI does not allow a renewal yet), the request waits this long and is sent once more.
const RESEND_AFTER_401_MS = 1000;
const levels = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const nonempty = (x: unknown): x is string => typeof x === "string" && x.length > 0;
const identity = (account: { id: string; subject: string }) =>
  createHash("sha256")
    .update(JSON.stringify([account.id, account.subject]))
    .digest("hex");

/** Exported for the eval relay (evals/harbor/model-relay.mjs), which judges a product's failed request by these same rules. */
export function failure(
  status: number | undefined,
  headers: Headers | undefined,
  now: () => number,
  body: ErrorBody | null | undefined,
  source: "http" | "stream" = "http",
  actualStatus = status,
): CodedError {
  const error = body?.response?.error ?? body?.error;
  const code = error?.code ?? error?.details?.error_code ?? body?.code;
  const providerCode = [
    "rate_limit_exceeded",
    "subscription_sharing_usage_limit_exceeded",
  ].includes(code!)
    ? code
    : undefined;
  const metadata = limitMetadata(actualStatus!, source, headers, now, providerCode);
  if (code === "subscription_sharing_usage_limit_exceeded") {
    const current = now() / 1000;
    const reported = error?.resets_at ?? body?.resets_at;
    const resetAt = /^\d+(?:\.\d+)?$/.test(reported ?? "")
      ? Number(reported)
      : Date.parse(reported!) / 1000;
    const resetSeconds = Math.max(
      ...[metadata.retryAt ?? NaN, resetAt].filter(
        (value) => value > current && value < current + 366 * 86_400,
      ),
    );
    return Object.assign(new Error("ChatGPT usage limit reached"), {
      code: "QUOTA_EXHAUSTED",
      ...metadata,
      ...(Number.isFinite(resetSeconds) ? { resetSeconds } : {}),
    });
  }
  if (status === 401)
    return Object.assign(new Error("ChatGPT sign-in expired. Reconnect in Settings."), {
      code: "KEY_REJECTED",
    });
  // The code, when the service sent one, is in the message: a failed reply keeps only the message, and it must say what failed.
  const failed = new Error(
    `ChatGPT request failed (${status || (code ? `stream error: ${code}` : "stream error")})`,
  );
  if (status === 429 || code === "rate_limit_exceeded")
    return transient(Object.assign(failed, { code: "RATE_LIMITED", ...metadata }));
  if (status === 403) return Object.assign(failed, { code: "ACCESS_DENIED" });
  // A server error or an overloaded service is worth sending the same request again for, and so is a stream that failed with neither a status
  // nor a code: nothing says the request was wrong, and a dropped connection reads exactly like that. Any other coded failure is never assumed
  // transient. server_is_overloaded is the stream's own code for an overloaded service (chat 54855336, 10 December 2026).
  return transientStatus(status) ||
    code === "server_error" ||
    code === "server_is_overloaded" ||
    (source === "stream" && !status && !code)
    ? transient(failed)
    : failed;
}

async function failureBody(response: Response): Promise<ErrorBody | null> {
  if (!response.body) return null;
  try {
    let text = "";
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      if (text.length > 65_536) return null;
    }
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function parseCatalogModalities(entry: CatalogEntry): {
  supportsImages: boolean;
  supportsPdf: boolean;
} {
  const cap =
    entry.capabilities &&
    typeof entry.capabilities === "object" &&
    !Array.isArray(entry.capabilities)
      ? (entry.capabilities as Record<string, unknown>)
      : undefined;
  const mod =
    entry.modalities && typeof entry.modalities === "object" && !Array.isArray(entry.modalities)
      ? (entry.modalities as Record<string, unknown>)
      : undefined;
  const list = Array.isArray(entry.input_modalities)
    ? entry.input_modalities
    : Array.isArray(mod?.input)
      ? mod.input
      : Array.isArray(entry.modalities)
        ? entry.modalities
        : Array.isArray(cap?.input_modalities)
          ? cap.input_modalities
          : Array.isArray(cap?.modalities)
            ? cap.modalities
            : Array.isArray(entry.capabilities)
              ? entry.capabilities
              : undefined;
  if (list) {
    const normalized = list.map((v) => String(v).toLowerCase());
    return {
      supportsImages: normalized.includes("image") || normalized.includes("images"),
      supportsPdf:
        normalized.includes("file") ||
        normalized.includes("pdf") ||
        normalized.includes("document"),
    };
  }
  if (
    cap &&
    ["images", "vision", "supportsImages", "pdf", "file", "supportsPdf"].some(
      (k) => typeof cap[k] === "boolean",
    )
  ) {
    return {
      supportsImages:
        typeof cap.supportsImages === "boolean"
          ? cap.supportsImages
          : typeof cap.images === "boolean"
            ? cap.images
            : typeof cap.vision === "boolean"
              ? cap.vision
              : false,
      supportsPdf:
        typeof cap.supportsPdf === "boolean"
          ? cap.supportsPdf
          : typeof cap.pdf === "boolean"
            ? cap.pdf
            : typeof cap.file === "boolean"
              ? cap.file
              : false,
    };
  }
  return { supportsImages: false, supportsPdf: false };
}

export function createChatGPT({
  accounts,
  fetch = globalThis.fetch,
  now = Date.now,
  retry,
  sleep = pause,
  catalogCacheMs = 30_000,
  maxRequestBytes,
  convertGifToPng,
}: ChatGPTOptions = {}) {
  if (!accounts) throw new Error("ChatGPT accounts are required.");
  const maxBytes = resolveMaxRequestBytes(maxRequestBytes);
  // Turned off for this adapter if the endpoint rejects prompt_cache_key.
  let promptCacheKey = true;
  async function available(): Promise<ChatGPTAccountSummary[]> {
    return (await accounts!.list()).filter(
      (a) =>
        a.connected && nonempty(a.id) && nonempty(a.subject) && Number.isSafeInteger(a.revision),
    );
  }
  const sameConnection = (
    a: Pick<ChatGPTAccountSummary, "id" | "subject" | "revision">,
    b: Pick<ChatGPTAccountSummary, "id" | "subject" | "revision">,
  ) => a.id === b.id && a.subject === b.subject && a.revision === b.revision;
  // An account's catalogue is reused for a short time by the turns that run on it: without this every turn, and every
  // summary, began with one more request for it. A new sign-in changes the revision, which is part of the key. Route
  // discovery always reads it again (`fresh`), so the transport's own refresh and invalidation reach the service.
  const catalogs = new Map<string, { until: number; routes: Promise<CodexRoute[]> }>();
  function catalog(
    account: ChatGPTAccountSummary,
    {
      signal,
      fresh = false,
      scoped = false,
    }: { signal?: AbortSignal; fresh?: boolean; scoped?: boolean } = {},
  ): Promise<CodexRoute[]> {
    const key = JSON.stringify([account.id, account.subject, account.revision]),
      cached = catalogs.get(key);
    let routes = !fresh && cached && cached.until > now() ? cached.routes : undefined;
    if (signal && !routes && (fresh || scoped)) {
      // A scoped read belongs to its caller. Only cache a successful result, without replacing a newer shared read.
      return readCatalog(account, signal).then((found) => {
        signal.throwIfAborted();
        if (catalogs.get(key) === cached)
          catalogs.set(key, { until: now() + catalogCacheMs, routes: Promise.resolve(found) });
        return found;
      });
    }
    if (!routes) {
      // The read is shared, so it belongs to no caller: it has its own deadline, and each caller stops waiting on its own signal.
      const read = (routes = readCatalog(account));
      catalogs.set(key, { until: now() + catalogCacheMs, routes: read });
      read.catch(() => {
        if (catalogs.get(key)?.routes === read) catalogs.delete(key);
      });
    }
    if (!signal) return routes;
    const shared = routes;
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason);
      const onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
      shared.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
    });
  }
  async function readCatalog(
    account: ChatGPTAccountSummary,
    signal?: AbortSignal,
  ): Promise<CodexRoute[]> {
    const timeout = AbortSignal.timeout(20_000);
    const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
    deadline.throwIfAborted();
    // `rejected` is the token the last read was refused with: the accounts renew it when OpenAI allows it, and it is read once more.
    const get = async (rejected?: string) => {
      const token = await accounts!.accessToken(
        account.id,
        { subject: account.subject, revision: account.revision },
        deadline,
        rejected === undefined ? undefined : { rejected },
      );
      if (token === rejected) await sleep(RESEND_AFTER_401_MS, deadline);
      if (!(await available()).some((a) => sameConnection(a, account)))
        throw new Error("Selected ChatGPT account changed.");
      deadline.throwIfAborted();
      const response = await fetch(`${base}/models`, {
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        redirect: "error",
        signal: deadline,
      });
      return { token, response };
    };
    const first = await get();
    let response = first.response;
    if (response.status === 401) {
      await response.body?.cancel().catch(() => {});
      response = (await get(first.token)).response;
    }
    if (!response.ok)
      throw failure(response.status, response.headers, now, await failureBody(response));
    const data = (await response.json()) as { models?: CatalogEntry[] } | null;
    if (!Array.isArray(data?.models)) throw new Error("ChatGPT returned an invalid model catalog.");
    return data.models
      .filter((m) => m?.visibility === "list" && nonempty(m.slug) && nonempty(m.display_name))
      .map((m): CodexRoute => {
        const supported = Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels
          : [];
        const efforts = [
          ...new Set(
            supported
              .map((e) => (typeof e === "string" ? e : e?.effort))
              .filter((e): e is string => levels.includes(e!)),
          ),
        ];
        const accountIdentity = identity(account);
        const { supportsImages, supportsPdf } = parseCatalogModalities(m);
        return {
          id: `codex:plan:${accountIdentity}:${m.slug}`,
          provider: "codex",
          model: m.slug!,
          displayName: m.display_name!,
          ...(nonempty(m.description) ? { description: String(m.description).slice(0, 300) } : {}),
          account: account.label || account.email || "ChatGPT",
          identity: accountIdentity,
          profileId: account.id,
          efforts,
          defaultEffort: efforts.includes(m.default_reasoning_level!)
            ? m.default_reasoning_level
            : undefined,
          contextWindow:
            Number.isSafeInteger(m.context_window) && m.context_window! > 0
              ? m.context_window
              : undefined,
          supportsImages,
          supportsPdf,
          ...(supportsImages ? { supportedImageFormats: [...ALL_IMAGE_FORMATS] } : {}),
        };
      });
  }
  // One account at a time: OpenAI's terms do not let an app rotate accounts past their limits (docs/chatgpt-account-plan.md). A list
  // with no account marked in use (a pinned eval's) offers its first one that can run.
  async function chosen(): Promise<ChatGPTAccountSummary[]> {
    const used = (await accounts!.list()).find((a) => a.inUse);
    const usable = await available();
    return used ? usable.filter((a) => a.id === used.id) : usable.slice(0, 1);
  }
  async function routes({ signal }: { signal?: AbortSignal } = {}): Promise<CodexRoute[]> {
    signal?.throwIfAborted();
    const found = await chosen();
    signal?.throwIfAborted();
    const results = await Promise.allSettled(found.map((a) => catalog(a, { fresh: true, signal })));
    signal?.throwIfAborted();
    const current = await available();
    const routes = results.flatMap((r, i) =>
      r.status === "fulfilled" && current.some((a) => sameConnection(a, found[i])) ? r.value : [],
    );
    if (!routes.length && results.length && results.every((r) => r.status === "rejected"))
      throw results[0].reason;
    return routes;
  }
  async function open({
    route,
    messages,
    signal,
    systemChannel = false,
    cacheKey,
    tools,
    cancelProviderDiscovery,
  }: RunRequest): Promise<ModelSession> {
    signal?.throwIfAborted();
    const lastTurn = Array.isArray(messages)
      ? messages.findLast((m) => m?.role !== "system")
      : undefined;
    if (
      !Array.isArray(messages) ||
      !messages.length ||
      messages.some(
        (m) => !["system", "user", "assistant"].includes(m?.role) || typeof m.content !== "string",
      ) ||
      hasInvalidMessageParts(messages) ||
      lastTurn?.role !== "user" ||
      (!lastTurn.content.trim() && !lastTurn.parts?.length)
    )
      throw new Error("Invalid ChatGPT message sequence.");
    assertExplicitRouteMediaSupport(route, messages);
    const account = (await available()).find((a) => identity(a) === route?.identity);
    if (!account) throw new Error("Selected ChatGPT account is unavailable or changed.");
    const checkConnection = async () => {
      if (!(await available()).some((a) => sameConnection(a, account)))
        throw new Error("Selected ChatGPT account changed.");
    };
    const model = (await catalog(account, { signal, scoped: cancelProviderDiscovery })).find(
      (m) => m.id === route.id && m.model === route.model,
    );
    if (!model) throw new Error("Selected ChatGPT model is unavailable.");
    const effort = route.effort ?? model.defaultEffort;
    if (effort && !model.efforts.includes(effort))
      throw new Error("Selected ChatGPT effort is unavailable for this model.");
    const effectiveRoute: Route = {
      ...model,
      ...route,
      supportsImages: route.supportsImages ?? model.supportsImages,
      supportedImageFormats: route.supportedImageFormats ?? model.supportedImageFormats,
      supportsPdf: route.supportsPdf ?? model.supportsPdf,
    };
    const prepared = await prepareMultimodalMessages(effectiveRoute, messages, { convertGifToPng });
    const useTools = validateTools(tools);
    let wireDelta = 0;
    const input: ResponsesItem[] = prepared.messages.flatMap((m): ResponsesItem[] => {
      if (m.role !== "user" || !m.parts?.length) {
        const trust = trustOf(m, systemChannel, "strict");
        // An Instructions choice's files that the tool it follows sends as a user message (Codex, Claude Code, Gemini CLI): trusted, unprefixed.
        if (trust === "userFile") return [{ role: "user", content: m.content }];
        return [
          ...earlierCalls(m, useTools),
          trust === "untrusted"
            ? { role: "user", content: labelled(m.content) }
            : { role: trust === "instruction" ? "developer" : m.role, content: m.content },
        ];
      }
      const items: ResponsesInputContent[] = [];
      if (m.content.trim() !== "") {
        items.push({ type: "input_text", text: m.content });
      }
      for (const part of m.parts) {
        if (part.type === "text_file") {
          items.push({ type: "input_text", text: formatTextFilePart(part) });
        } else if (part.type === "image") {
          const imageUrl = `data:${part.mimeType};base64,${part.data}`;
          items.push({ type: "input_image", image_url: imageUrl });
          wireDelta += wirePlaceholderDelta(imageUrl, "[image]");
        } else if (part.type === "pdf") {
          const fileData = `data:application/pdf;base64,${part.data}`;
          items.push({
            type: "input_file",
            filename: sanitizeFilename(part.filename || "document.pdf"),
            file_data: fileData,
          });
          wireDelta += wirePlaceholderDelta(fileData, "[pdf]");
        }
      }
      return [{ role: "user", content: items }];
    });
    const cacheHint =
      promptCacheKey && typeof cacheKey === "string" && cacheKey.length > 0 && cacheKey.length <= 64
        ? cacheKey
        : undefined;
    // Without a `session-id` header, consecutive rounds of one turn mostly miss the endpoint's prompt cache even with
    // prompt_cache_key (0% in two short real runs, 19% over a 67-request Harbor task); with it they hit. It is the chat's key, so it holds across rounds, retries and turns,
    // and it stays when the endpoint refuses prompt_cache_key.
    const sessionHeader: Record<string, string> =
      typeof cacheKey === "string" && /^[\x21-\x7e]{1,64}$/.test(cacheKey)
        ? { "session-id": cacheKey }
        : {};
    const body: ResponsesBody = {
      model: model.model,
      input,
      store: false,
      stream: true,
      include: ["reasoning.encrypted_content"],
      ...(cacheHint ? { prompt_cache_key: cacheHint } : {}),
      ...(effort ? { reasoning: { effort } } : {}),
      ...(useTools
        ? {
            tools: [
              {
                type: "namespace",
                name: "jai",
                description: "JAI tools, executed locally.",
                tools: tools!.definitions.map((d) => ({
                  type: "function",
                  name: d.name,
                  description: d.description,
                  parameters: d.inputSchema,
                  strict: false,
                })),
              },
            ],
            tool_choice: "auto",
          }
        : {}),
    };
    let pendingOpaque: ResponsesItem[] = [];
    // Whether the extra send that a 401 earns has been used: it belongs to the request, so it holds across the transient
    // retries of the same request, and any successful answer renews it for the next one.
    let extraSendUsed = false;
    const seen = new Set<string>();
    const maskedCalls = new Set<string>();
    const resultBatches: {
      itemIndex: number;
      callId: string;
      name: string;
      isError: boolean;
      content: string;
      spill?: SpillMeta;
      retain?: true;
      images?: readonly ImagePart[];
    }[][] = [];
    const serviceError = (
      status: number | undefined,
      headers: Headers,
      body: ErrorBody | null | undefined,
      source: "http" | "stream" = "http",
      actualStatus = status,
    ) => failure(status, headers, now, body, source, actualStatus);
    const wireSize = JSON.stringify(body).length;
    const initialSize = prepared.hasBinaryMedia
      ? wireSize - wireDelta + prepared.mediaTokenChars
      : wireSize;
    const meter = createMediaMeter(route, { wireDelta, tokenChars: prepared.mediaTokenChars });
    /** What masking makes of one earlier result: its text as it would be sent, and the pictures it would lose. */
    const maskedResult = (entry: (typeof resultBatches)[number][number]) => {
      const item = body.input[entry.itemIndex];
      if (!item || item.type !== "function_call_output" || !item.output) return;
      const first = typeof item.output === "string" ? undefined : item.output[0];
      const text =
        typeof item.output === "string"
          ? item.output
          : first?.type === "input_text"
            ? first.text
            : undefined;
      if (text === undefined) return;
      const stub = formatMaskedToolResult({
        name: entry.name,
        callId: entry.callId,
        content: entry.content,
        isError: entry.isError,
        spill: entry.spill,
      });
      const next = JSON.stringify({ content: stub, isError: entry.isError });
      const freed = Math.max(0, text.length - next.length);
      return { item, text: freed ? next : text, freed, images: entry.images ?? [] };
    };
    return {
      size: initialSize,
      contextWindow: route.contextWindow ?? model.contextWindow,
      media: meter.media,
      async send({ final, onText, onRequest, trace }) {
        signal?.throwIfAborted();
        if (final) body.tool_choice = "none";
        // The stream may run as long as it keeps producing: the deadline is for the first answer and for silence, never for the whole reply.
        const watch = streamTimeout(signal);
        try {
          // The token the service just refused with a 401, for the one request that follows it.
          let rejected: string | undefined;
          const post = async () => {
            await checkConnection();
            const refused = rejected;
            rejected = undefined;
            const token = await accounts!.accessToken(
              account.id,
              { subject: account.subject, revision: account.revision },
              signal,
              refused === undefined ? undefined : { rejected: refused },
            );
            // The same token back: OpenAI does not allow a renewal yet, so the request waits a moment before it is sent again.
            if (token === refused) await sleep(RESEND_AFTER_401_MS, signal);
            await checkConnection();
            signal?.throwIfAborted();
            if (!promptCacheKey) delete body.prompt_cache_key;
            const payload = JSON.stringify(body);
            const { semanticChars, wireBytes } = measureWirePayload(
              payload,
              maxBytes,
              meter.wireDelta > 0,
              meter.wireDelta,
              meter.tokenChars,
            );
            onRequest?.(semanticChars, wireBytes);
            // The body as sent; the token goes in a header, which is never logged.
            trace?.({ dir: "out", kind: "request", url: `${base}/responses`, body });
            const response = await fetch(`${base}/responses`, {
              method: "POST",
              redirect: "error",
              signal: watch.signal,
              headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json",
                Accept: "text/event-stream",
                ...sessionHeader,
              },
              body: payload,
            });
            return { response, token };
          };
          // A request the service refuses with 401 is sent once more: another turn may have renewed the token meanwhile, or it
          // is renewed now. One extra send per request, counted across its transient retries, so a second 401 fails as it always
          // did. A 401 inside the stream is never retried.
          const exchange = async () => {
            let sent = await post(),
              problem = sent.response.ok ? null : await failureBody(sent.response);
            if (sent.response.status === 401 && !extraSendUsed) {
              extraSendUsed = true;
              rejected = sent.token;
              sent = await post();
              problem = sent.response.ok ? null : await failureBody(sent.response);
            }
            if (sent.response.ok) extraSendUsed = false;
            return { response: sent.response, problem };
          };
          let { response, problem } = await exchange();
          // Each compatibility retry removes only the rejected optional input, once.
          while (response.status === 400) {
            if (body.prompt_cache_key && /prompt_cache_key/i.test(JSON.stringify(problem ?? ""))) {
              delete body.prompt_cache_key;
              promptCacheKey = false;
            } else if (pendingOpaque.length) {
              body.input = body.input.filter((item) => !pendingOpaque.includes(item));
              pendingOpaque = [];
            } else break;
            ({ response, problem } = await exchange());
          }
          if (!response.ok) {
            trace?.({ dir: "in", kind: "status", status: response.status, problem });
            const error = serviceError(response.status, response.headers, problem);
            throw final && response.status === 400
              ? new Error("ChatGPT could not complete the tool calls.")
              : error;
          }
          let completed = false,
            roundText = "",
            bytes = 0,
            usage: Usage | undefined;
          const items: ResponsesItem[] = [],
            calls: FunctionCallItem[] = [];
          try {
            for await (const raw of sseEvents(response.body, {
              onChunk: watch.touch,
              maxEventBytes: maxToolArgumentBytes * 2,
              tooLarge: "ChatGPT stream event is too large.",
              missing: "ChatGPT returned no stream",
            })) {
              if (raw === "[DONE]") continue;
              watch.progress();
              let event;
              try {
                event = JSON.parse(raw);
              } catch {
                throw new Error("ChatGPT sent an unreadable stream.");
              }
              // Every event but the deltas: each ".done" event carries its whole text, and response.completed the whole output.
              if (trace && !String(event?.type).endsWith(".delta"))
                trace({ dir: "in", kind: "event", event });
              if (event.type === "response.failed" || event.type === "error")
                throw serviceError(
                  event.status,
                  response.headers,
                  event,
                  "stream",
                  response.status,
                );
              if (event.type === "response.incomplete") {
                const reported = event.response?.usage;
                if (Number.isFinite(reported?.input_tokens))
                  usage = {
                    inputTokens: reported.input_tokens,
                    outputTokens: Number.isFinite(reported.output_tokens)
                      ? reported.output_tokens
                      : undefined,
                    ...(Number.isFinite(reported.input_tokens_details?.cached_tokens)
                      ? { cachedTokens: reported.input_tokens_details.cached_tokens }
                      : {}),
                  };
                if (event.response?.incomplete_details?.reason === "max_output_tokens") {
                  pendingOpaque = [];
                  const opaque = items
                    .filter(
                      (item) =>
                        item.type === "reasoning" &&
                        typeof item.id === "string" &&
                        item.id.trim().length > 0 &&
                        (item.status === undefined || item.status === "completed") &&
                        typeof item.encrypted_content === "string" &&
                        item.encrypted_content.length > 0,
                    )
                    .map((item) => ({
                      type: "reasoning",
                      id: item.id,
                      encrypted_content: item.encrypted_content,
                      summary: [],
                      ...(item.status === "completed" ? { status: item.status } : {}),
                    }));
                  const text = roundText.trim() ? [{ role: "assistant", content: roundText }] : [];
                  const staged = [...opaque, ...text];
                  const chars = JSON.stringify(staged).length;
                  const continuation =
                    staged.length && chars <= maxToolArgumentBytes
                      ? {
                          chars,
                          includesText: text.length > 0,
                          commit: () => {
                            body.input.push(...staged);
                            pendingOpaque = opaque;
                          },
                        }
                      : undefined;
                  throw new OutputLimitError(
                    "ChatGPT reached the reply length limit.",
                    usage,
                    continuation,
                  );
                }
                throw new Error("ChatGPT returned an incomplete response.");
              }
              if (event.type === "response.output_text.delta" && typeof event.delta === "string") {
                roundText += event.delta;
                onText(event.delta);
              }
              if (event.type === "response.output_item.done") {
                const item = event.item;
                if (!item || typeof item !== "object")
                  throw new Error("ChatGPT sent an invalid output item.");
                bytes += Buffer.byteLength(JSON.stringify(item));
                if (items.length >= maxToolFragments || bytes > maxToolArgumentBytes)
                  throw new Error("ChatGPT continuation is too large.");
                if (item?.type === "function_call") calls.push(item);
                if (item?.type === "reasoning") items.push({ ...item, summary: [] });
                else if (item?.type === "function_call") items.push({ ...item, namespace: "jai" });
                else if (item?.type === "message") items.push(item);
              }
              if (event.type === "response.completed") {
                if (completed) throw new Error("ChatGPT sent duplicate completion.");
                completed = true;
                const reported = event.response?.usage;
                if (Number.isFinite(reported?.input_tokens))
                  usage = {
                    inputTokens: reported.input_tokens,
                    outputTokens: Number.isFinite(reported.output_tokens)
                      ? reported.output_tokens
                      : undefined,
                    ...(Number.isFinite(reported.input_tokens_details?.cached_tokens)
                      ? { cachedTokens: reported.input_tokens_details.cached_tokens }
                      : {}),
                  };
              }
            }
          } catch (error) {
            // The round failed mid-stream: what it showed so far goes to the log, since the deltas are not written one by one.
            trace?.({
              dir: "in",
              kind: "partial",
              text: roundText,
              error: String((error as Error)?.message ?? error),
            });
            throw error;
          }
          signal?.throwIfAborted();
          // The body ended before response.completed: the stream was cut, which the same request may survive.
          if (!completed)
            trace?.({ dir: "in", kind: "partial", text: roundText, error: "cut short" });
          if (!completed) throw cutShort("ChatGPT ended without a complete response.");
          pendingOpaque = [];
          await checkConnection();
          if (!calls.length) {
            if (!roundText.trim())
              throw Object.assign(new Error("ChatGPT ended without a complete reply."), {
                code: "STALLED",
                emptyReply: true,
              });
            return { calls: [], chars: 0, usage };
          }
          if (!useTools || final) throw new Error("ChatGPT could not complete the tool calls.");
          const parsed: RoundCall[] = calls.map((call) => {
            // A call the protocol cannot carry ends the reply. A call the model got wrong is answered with an error it can correct.
            if (
              !nonempty(call.call_id) ||
              call.call_id.length > 256 ||
              seen.has(call.call_id) ||
              (call.namespace && call.namespace !== "jai") ||
              !nonempty(call.name)
            )
              throw new Error("Invalid or duplicate ChatGPT tool call.");
            let args,
              parsed = true;
            try {
              args = JSON.parse(call.arguments);
            } catch {
              args = null;
              parsed = false;
            }
            const invalid = invalidCall(tools, call.name, args, parsed);
            seen.add(call.call_id);
            return {
              id: call.call_id,
              name: call.name,
              arguments: args,
              ...(invalid ? { invalid } : {}),
            };
          });
          body.input.push(...items);
          return { calls: parsed, chars: JSON.stringify(items).length, usage };
        } finally {
          watch.done();
        }
      },
      beforeCall: checkConnection,
      results(results, { checkpoint }) {
        const batch: {
          itemIndex: number;
          callId: string;
          name: string;
          isError: boolean;
          content: string;
          spill?: SpillMeta;
          retain?: true;
          images?: readonly ImagePart[];
        }[] = [];
        for (const r of results) {
          const itemIndex = body.input.length;
          const output = JSON.stringify({ content: r.content, isError: r.isError });
          const pictures = (r.images ?? []).map((image) => {
            const url = imageDataUrl(image);
            meter.add(image, url);
            return { type: "input_image" as const, image_url: url };
          });
          body.input.push({
            type: "function_call_output",
            call_id: r.call.id,
            output: pictures.length ? [{ type: "input_text", text: output }, ...pictures] : output,
          });
          batch.push({
            itemIndex,
            callId: r.call.id,
            name: r.call.name,
            isError: r.isError,
            content: r.content,
            ...(r.spill ? { spill: r.spill } : {}),
            ...(r.retain ? { retain: true as const } : {}),
            ...(r.images?.length ? { images: r.images } : {}),
          });
        }
        resultBatches.push(batch);
        if (checkpoint) body.input.push({ role: "user", content: CHECKPOINT_PROMPT });
      },
      steer(messages) {
        const items: ResponsesItem[] = messages
          .filter((m) => typeof m === "string" && m.trim().length > 0)
          .map((content) => ({ role: "user", content }));
        if (!items.length) return 0;
        body.input.push(...items);
        return JSON.stringify(items).length;
      },
      maskableChars(keepPreviousRounds, options?: MaskOptions) {
        const cutoff = resultBatches.length - Math.max(0, keepPreviousRounds);
        if (cutoff <= 0) return 0;
        let reclaimable = 0;
        for (let i = 0; i < cutoff; i++) {
          for (const entry of resultBatches[i]) {
            if (options?.keepRetained && entry.retain) continue;
            if (maskedCalls.has(entry.callId)) continue;
            const masked = maskedResult(entry);
            if (!masked) continue;
            reclaimable += masked.freed;
            for (const image of masked.images) reclaimable += meter.media.tokens(image) * 4;
          }
        }
        return reclaimable;
      },
      maskObservations(keepPreviousRounds, options?: MaskOptions) {
        const cutoff = resultBatches.length - Math.max(0, keepPreviousRounds);
        if (cutoff <= 0) return 0;
        let reclaimed = 0;
        for (let i = 0; i < cutoff; i++) {
          for (const entry of resultBatches[i]) {
            if (options?.keepRetained && entry.retain) continue;
            if (maskedCalls.has(entry.callId)) continue;
            const masked = maskedResult(entry);
            if (!masked) continue;
            reclaimed += masked.freed;
            // The pictures go also when the stub is no shorter than the text, which then stays.
            masked.item.output = masked.text;
            for (const image of masked.images) meter.remove(image, imageDataUrl(image));
            maskedCalls.add(entry.callId);
          }
        }
        return reclaimed;
      },
    };
  }
  const run = async (request: RunRequest): Promise<RunResult> =>
    runRounds(await open(request), { ...request, retry });
  return { routes, open, retry, run, listAccounts: () => accounts.list() };
}
