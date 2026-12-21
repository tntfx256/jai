/** Private wire shapes for the installed tool boundary. Core still owns its public tool contracts. */
import type { RuntimeValue } from "./runtime.ts";
import type { ImagePart, ToolResult } from "./contracts.ts";
import type { ToolCallContext, ToolFamily } from "./tools.ts";
import type { BrowserResult } from "./browser.ts";
import { BROWSER_KEYS, BROWSER_SCROLL_KEYS, browserSize } from "./browser.ts";
import {
  array,
  bool,
  choice,
  integer,
  object,
  optional,
  text,
  wireObject,
  type WireObject,
} from "./slot-wire.ts";

type Input = RuntimeValue | undefined;
export const TOOL_NAMES = [
  "web_search",
  "web_fetch",
  "read_file",
  "edit_file",
  "search_files",
  "view_image",
  "browser",
  "browser_screenshot",
  "bash",
] as const;
export type NativeToolName = (typeof TOOL_NAMES)[number];
export const NATIVE_TOOL_FAMILIES: Readonly<Record<ToolFamily, readonly NativeToolName[]>> = {
  web: ["web_search", "web_fetch"],
  files: ["read_file", "edit_file", "search_files"],
  images: ["view_image"],
  browser: ["browser", "browser_screenshot"],
  bash: ["bash"],
};
export const toolName = (value: Input) => choice(value, TOOL_NAMES);
const string = (value: Input, max: number, empty = false) => {
  const result = text(value, max);
  if (result.includes("\0") || (!empty && !result.trim())) throw new Error("Invalid tool string");
  return result;
};
const filename = (value: Input) => string(value, 4096);
const tab = (value: Input) => {
  const parsed = text(value, 10);
  if (!/^t\d{1,9}$/.test(parsed)) throw new Error("Invalid browser tab");
  return parsed;
};
const ref = (value: Input) => integer(value, 1);
const smallText = (value: Input) => string(value, 4000, true);
const jobId = (value: Input) => {
  const parsed = text(value, 128);
  if (!/^[a-zA-Z0-9._-]{1,128}$/.test(parsed)) throw new Error("Invalid job ID");
  return parsed;
};

function browserInput(value: Input): WireObject {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid browser arguments");
  const action = choice(value.action, [
    "open",
    "read",
    "click",
    "type",
    "fill",
    "upload",
    "press",
    "back",
    "tabs",
    "resize",
  ] as const);
  const fields = {
    open: ["url"],
    read: [],
    click: ["n"],
    type: ["n", "text"],
    fill: ["fields"],
    upload: ["n", "files"],
    press: ["key"],
    back: [],
    tabs: [],
    resize: ["size"],
  }[action];
  const extras = {
    open: ["tab"],
    read: ["tab", "cursor", "query"],
    click: ["tab"],
    type: ["tab", "submit"],
    fill: ["tab", "submit"],
    upload: ["tab"],
    press: ["tab", "n"],
    back: ["tab"],
    tabs: [],
    resize: ["tab"],
  }[action];
  const raw = object(value, ["action", ...fields], extras);
  const result: WireObject = { action };
  if (raw.tab !== undefined) result.tab = tab(raw.tab);
  switch (action) {
    case "open": {
      const url = new URL(string(raw.url, 8192).trim());
      if (!["http:", "https:"].includes(url.protocol) || url.href.length > 8192)
        throw new Error("Invalid browser URL");
      result.url = url.href;
      break;
    }
    case "read":
      if (raw.cursor !== undefined && raw.query !== undefined)
        throw new Error("Conflicting browser read arguments");
      if (raw.cursor !== undefined) result.cursor = string(raw.cursor, 512);
      if (raw.query !== undefined) result.query = string(raw.query, 512);
      break;
    case "click":
      result.n = ref(raw.n);
      break;
    case "type":
      result.n = ref(raw.n);
      result.text = smallText(raw.text);
      break;
    case "fill": {
      const fields = array(
        raw.fields,
        (item) => {
          const field = object(item, ["n", "text"]);
          return { n: ref(field.n), text: smallText(field.text) };
        },
        20,
      );
      if (!fields.length || new Set(fields.map((field) => field.n)).size !== fields.length)
        throw new Error("Invalid browser fill fields");
      result.fields = fields;
      break;
    }
    case "upload": {
      result.n = ref(raw.n);
      const files = array(raw.files, filename, 20);
      if (!files.length) throw new Error("Empty upload");
      result.files = files;
      break;
    }
    case "press": {
      const key = choice(raw.key, BROWSER_KEYS);
      result.key = key;
      if (raw.n !== undefined) {
        if (!(BROWSER_SCROLL_KEYS as readonly string[]).includes(key))
          throw new Error("Invalid browser key target");
        result.n = ref(raw.n);
      }
      break;
    }
    case "resize":
      if (!browserSize(raw.size)) throw new Error("Invalid browser size");
      result.size = string(raw.size, 64);
      break;
  }
  if (raw.submit !== undefined) result.submit = bool(raw.submit);
  return result;
}

function bashInput(value: Input): WireObject {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid Bash arguments");
  if (value.action === undefined)
    return { command: string(object(value, ["command"]).command, 8192) };
  const action = choice(value.action, [
    "start",
    "list",
    "status",
    "tail",
    "stop",
    "kill",
    "wait",
  ] as const);
  if (action === "start")
    return { action, command: string(object(value, ["action", "command"]).command, 8192) };
  if (action === "list") {
    object(value, ["action"]);
    return { action };
  }
  const raw = object(value, ["action", "jobId"], action === "tail" ? ["cursor"] : []);
  return wireObject({ action, jobId: jobId(raw.jobId), cursor: optional(raw.cursor, integer) });
}

export function toolInput(name: NativeToolName, value: Input): WireObject {
  switch (name) {
    case "web_search": {
      const raw = object(value, ["query"], ["includeDomains", "excludeDomains", "timeRange"]);
      const query = string(raw.query, 3000);
      if ([...query].length > 1500) throw new Error("Search query exceeds limit");
      return wireObject({
        query,
        includeDomains: optional(raw.includeDomains, (v) =>
          array(v, (item) => string(item, 4096), 300),
        ),
        excludeDomains: optional(raw.excludeDomains, (v) =>
          array(v, (item) => string(item, 4096), 150),
        ),
        timeRange: optional(raw.timeRange, (v) =>
          choice(v, ["day", "week", "month", "year"] as const),
        ),
      });
    }
    case "web_fetch": {
      const raw = object(value, ["url"], ["cursor"]);
      return wireObject({
        url: string(raw.url, 8192),
        cursor: optional(raw.cursor, (v) => string(v, 8192)),
      });
    }
    case "read_file": {
      const raw = object(value, ["path"], ["offset", "limit"]);
      return wireObject({
        path: filename(raw.path),
        offset: optional(raw.offset, (v) => integer(v, 1)),
        limit: optional(raw.limit, (v) => integer(v, 1, 2000)),
      });
    }
    case "edit_file": {
      const raw = object(value, ["path", "old_text", "new_text"], ["replace_all"]);
      const oldText = string(raw.old_text, 100000, true);
      const newText = string(raw.new_text, 200000, true);
      if (oldText === newText) throw new Error("Unchanged file edit");
      return wireObject({
        path: filename(raw.path),
        old_text: oldText,
        new_text: newText,
        replace_all: optional(raw.replace_all, bool),
      });
    }
    case "search_files": {
      const raw = object(value, ["pattern"], ["path", "glob"]);
      return wireObject({
        pattern: string(raw.pattern, 1000),
        path: optional(raw.path, filename),
        glob: optional(raw.glob, (v) => string(v, 100)),
      });
    }
    case "view_image":
      return { path: filename(object(value, ["path"]).path) };
    case "browser":
      return browserInput(value);
    case "browser_screenshot": {
      const raw = object(value, [], ["tab", "full"]);
      return wireObject({ tab: optional(raw.tab, tab), full: optional(raw.full, bool) });
    }
    case "bash":
      return bashInput(value);
  }
}

interface WireExecution {
  chatId: string;
  ownerChatId?: string;
  role: "chat" | "agent";
  turnId: string;
  toolCallId: string;
  workspaceRoot: string;
  workspaceFolder?: string;
  resultChars?: number;
}
function execution(value: Input): WireExecution {
  const raw = object(
    value,
    ["chatId", "role", "turnId", "toolCallId", "workspaceRoot"],
    ["ownerChatId", "workspaceFolder", "resultChars"],
  );
  return {
    chatId: string(raw.chatId, 128),
    ownerChatId: optional(raw.ownerChatId, (v) => string(v, 128)),
    role: choice(raw.role, ["chat", "agent"] as const),
    turnId: string(raw.turnId, 128),
    toolCallId: string(raw.toolCallId, 128),
    workspaceRoot: filename(raw.workspaceRoot),
    workspaceFolder: optional(raw.workspaceFolder, filename),
    resultChars: optional(raw.resultChars, (v) => integer(v, 1, 1000000)),
  };
}
export function encodeExecution(value: ToolCallContext, workspaceRoot: string): WireObject {
  return wireObject({
    chatId: value.chatId,
    ownerChatId: value.ownerChatId,
    role: value.role,
    turnId: value.turnId,
    toolCallId: value.toolCallId,
    workspaceRoot,
    workspaceFolder: value.workspaceFolder,
    resultChars: value.resultChars,
  });
}
export function toolExecuteArgs(value: Input) {
  const raw = object(value, ["session", "name", "input", "execution"]);
  const name = toolName(raw.name);
  return {
    session: string(raw.session, 128),
    name,
    input: toolInput(name, raw.input),
    execution: execution(raw.execution),
  };
}
export function contextFor(execution: WireExecution, signal: AbortSignal): ToolCallContext {
  return {
    chatId: execution.chatId,
    ownerChatId: execution.ownerChatId,
    role: execution.role,
    turnId: execution.turnId,
    toolCallId: execution.toolCallId,
    workspaceFolder: execution.workspaceFolder,
    resultChars: execution.resultChars,
    signal,
  };
}
export function imagePart(value: Input): ImagePart {
  const raw = object(
    value,
    ["type", "mimeType", "data"],
    ["attachmentId", "filename", "byteSize", "width", "height", "estimatedTokens"],
  );
  if (raw.type !== "image") throw new Error("Invalid tool image");
  const data = text(raw.data, 1_400_000);
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data) || data.length % 4 !== 0)
    throw new Error("Invalid image encoding");
  return {
    type: "image",
    mimeType: choice(raw.mimeType, ["image/png", "image/jpeg"] as const),
    data,
    ...(raw.attachmentId !== undefined ? { attachmentId: text(raw.attachmentId) } : {}),
    ...(raw.filename !== undefined ? { filename: text(raw.filename) } : {}),
    ...(raw.byteSize !== undefined ? { byteSize: integer(raw.byteSize, 0, 1024 * 1024) } : {}),
    ...(raw.width !== undefined ? { width: integer(raw.width, 1, 8192) } : {}),
    ...(raw.height !== undefined ? { height: integer(raw.height, 1, 8192) } : {}),
    ...(raw.estimatedTokens !== undefined ? { estimatedTokens: integer(raw.estimatedTokens) } : {}),
  };
}
export function encodeImage(value: ImagePart): WireObject {
  return wireObject({
    type: value.type,
    mimeType: value.mimeType,
    data: value.data,
    filename: value.filename,
    attachmentId: value.attachmentId,
    byteSize: value.byteSize,
    width: value.width,
    height: value.height,
    estimatedTokens: value.estimatedTokens,
  });
}
export function toolResult(value: Input): ToolResult {
  const raw = object(value, ["content"], ["isError", "record", "spill", "images"]);
  return {
    content: text(raw.content, 1024 * 1024),
    ...(raw.isError !== undefined ? { isError: bool(raw.isError) } : {}),
    ...(raw.record !== undefined ? { record: text(raw.record, 8192) } : {}),
    ...(raw.images !== undefined ? { images: array(raw.images, imagePart, 16) } : {}),
    ...(raw.spill !== undefined
      ? {
          spill: (() => {
            const spill = object(raw.spill, ["path", "bytes", "lines"], ["capped"]);
            return {
              path: filename(spill.path),
              bytes: integer(spill.bytes),
              lines: integer(spill.lines),
              ...(spill.capped !== undefined ? { capped: bool(spill.capped) } : {}),
            };
          })(),
        }
      : {}),
  };
}
export function encodeToolResult(value: ToolResult): WireObject {
  if (value.proposalCard) throw new Error("Tool family cannot emit organizer proposal cards");
  return wireObject({
    content: value.content,
    isError: value.isError,
    record: value.record,
    spill:
      value.spill &&
      wireObject({
        path: value.spill.path,
        bytes: value.spill.bytes,
        lines: value.spill.lines,
        capped: value.spill.capped,
      }),
    images: value.images?.map(encodeImage),
  });
}

export function sessionArgs(value: Input) {
  return { session: string(object(value, ["session"]).session, 128) };
}
export function nativeBrowserArgs(value: Input) {
  const raw = object(value, ["session", "action", "args"]);
  const action = choice(raw.action, [
    "open",
    "read",
    "click",
    "type",
    "fill",
    "upload",
    "press",
    "back",
    "resize",
    "screenshot",
    "tabs",
  ] as const);
  // The host independently derives these exact arguments from the already validated original tool call.
  const args = object(
    raw.args,
    [],
    [
      "url",
      "cursor",
      "query",
      "tab",
      "n",
      "text",
      "submit",
      "fields",
      "files",
      "key",
      "device",
      "landscape",
      "width",
      "height",
      "full",
    ],
  );
  return { session: string(raw.session, 128), action, args };
}
export function browserResult(value: Input): BrowserResult {
  const raw = object(
    value,
    [],
    ["outcome", "url", "title", "status", "body", "pictures", "tab", "isError"],
  );
  return {
    outcome: optional(raw.outcome, (v) => text(v, 8192)),
    url: optional(raw.url, (v) => text(v, 8192)),
    title: optional(raw.title, (v) => text(v, 8192)),
    status: optional(raw.status, (v) => text(v, 8192)),
    body: optional(raw.body, (v) => text(v, 128000)),
    pictures: optional(raw.pictures, (v) => array(v, (x) => text(x, 128), 16)),
    tab: optional(raw.tab, text),
    isError: optional(raw.isError, bool),
  };
}
export function encodeBrowserResult(value: BrowserResult, tokens?: string[]): WireObject {
  return wireObject({
    outcome: value.outcome,
    url: value.url,
    title: value.title,
    status: value.status,
    body: value.body,
    pictures: tokens,
    tab: value.tab,
    isError: value.isError,
  });
}
export function browserPaths(value: Input): { files: string[] } | { refused: string } {
  if (
    value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.hasOwn(value, "refused")
  )
    return { refused: text(object(value, ["refused"]).refused) };
  return { files: array(object(value, ["files"]).files, filename, 20) };
}
export function pictureArgs(value: Input) {
  const raw = object(value, ["session", "token"]);
  return { session: string(raw.session, 128), token: string(raw.token, 128) };
}
export function webKeyResult(value: Input) {
  const revision = object(value, ["revision"]).revision;
  return { revision: revision === null ? null : string(revision, 128) };
}
export function webRequestArgs(value: Input) {
  const raw = object(value, ["session", "operation", "payload"]);
  const operation = choice(raw.operation, ["search", "extract"] as const);
  const payload =
    operation === "search"
      ? object(
          raw.payload,
          ["query", "search_depth", "max_results"],
          ["include_domains", "exclude_domains", "time_range"],
        )
      : object(raw.payload, ["urls", "extract_depth", "format"]);
  return { session: string(raw.session, 128), operation, payload };
}
export function webResponse(value: Input) {
  const raw = object(value, ["status", "body"]);
  return { status: integer(raw.status, 200, 599), body: text(raw.body, 1024 * 1024) };
}

export type NativeImageResult =
  | { status: "ok"; image: ImagePart; width: number; height: number; shrunk: boolean }
  | { status: "missing" | "directory" | "special" }
  | { status: "open-error"; code: string }
  | { status: "too-large"; size: number }
  | { status: "unsupported"; pdf: boolean };

export function nativeImageResult(value: Input): NativeImageResult {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid image result");
  const status = choice(value.status, [
    "ok",
    "missing",
    "directory",
    "special",
    "open-error",
    "too-large",
    "unsupported",
  ] as const);
  switch (status) {
    case "ok": {
      const raw = object(value, ["status", "image", "width", "height", "shrunk"]);
      return {
        status,
        image: imagePart(raw.image),
        width: integer(raw.width, 1),
        height: integer(raw.height, 1),
        shrunk: bool(raw.shrunk),
      };
    }
    case "open-error":
      return { status, code: text(object(value, ["status", "code"]).code, 128) };
    case "too-large":
      return { status, size: integer(object(value, ["status", "size"]).size) };
    case "unsupported":
      return { status, pdf: bool(object(value, ["status", "pdf"]).pdf) };
    default:
      object(value, ["status"]);
      return { status };
  }
}
export function encodeNativeImage(value: NativeImageResult): WireObject {
  if (value.status === "ok")
    return {
      status: value.status,
      image: encodeImage(value.image),
      width: value.width,
      height: value.height,
      shrunk: value.shrunk,
    };
  if (value.status === "open-error") return { status: value.status, code: value.code };
  if (value.status === "too-large") return { status: value.status, size: value.size };
  if (value.status === "unsupported") return { status: value.status, pdf: value.pdf };
  return { status: value.status };
}

export function webSearchDiscoveryArgs(value: Input) {
  const raw = object(value, ["session", "name", "input", "execution", "limit"]);
  const args = toolExecuteArgs({
    session: raw.session,
    name: raw.name,
    input: raw.input,
    execution: raw.execution,
  });
  if (args.name !== "web_search" || Object.keys(args.input).length !== 1)
    throw new Error("Invalid discovery search arguments");
  return { ...args, limit: integer(raw.limit, 1, 10) };
}
export function webReadDiscoveryArgs(value: Input) {
  const args = toolExecuteArgs(value);
  if (args.name !== "web_fetch" || Object.keys(args.input).length !== 1)
    throw new Error("Invalid discovery read arguments");
  return args;
}
export function webSearchEvidence(value: Input) {
  const raw = object(value, ["hits", "hasMore"]);
  return {
    hasMore: bool(raw.hasMore),
    hits: array(
      raw.hits,
      (item) => {
        const hit = object(item, ["itemKey", "excerpt", "attribution"], ["reader"]);
        const reader =
          hit.reader === undefined ? undefined : object(hit.reader, ["name", "itemKey"]);
        return {
          itemKey: string(hit.itemKey, 4096),
          excerpt: text(hit.excerpt, 2048),
          attribution: text(hit.attribution, 4096),
          ...(reader
            ? {
                reader: {
                  name: choice(reader.name, ["web_fetch"] as const),
                  itemKey: string(reader.itemKey, 4096),
                },
              }
            : {}),
        };
      },
      10,
    ),
  };
}
export function webReadEvidence(value: Input) {
  const raw = object(value, ["itemKey", "text", "attribution", "truncated"]);
  return {
    itemKey: string(raw.itemKey, 4096),
    text: text(raw.text, 8192),
    attribution: text(raw.attribution, 4096),
    truncated: bool(raw.truncated),
  };
}
