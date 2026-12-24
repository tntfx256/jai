import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { BrowserApi, BrowserResult } from "@jai/plugin-api/browser";
import { browserSize } from "@jai/plugin-api/browser";
import { browserHistoryRecord } from "@jai/plugin-api/browser-text";
import type { ImagePart, ToolResult } from "@jai/plugin-api/contracts";
import type {
  ToolCallContext,
  ToolImplementation,
  ToolCapabilityAccess,
  ToolCapabilityContext,
  ToolOperation,
  ToolScope,
  ToolSearchEvidence,
  ToolReadEvidence,
} from "@jai/plugin-api/tools";
import { sniffMagicMime, toolImage } from "@jai/plugin-api/media";
import { inspectToolImage } from "@jai/plugin-api/native-image";
import { publicUrl } from "@jai/plugin-api/public-web-url";
import { resolve } from "@jai/plugin-api/workspace";
import {
  checked,
  integer,
  optional,
  text,
  bool,
  array,
  object,
  wireObject,
  type WireObject,
} from "@jai/plugin-api/slot-wire";
import {
  browserPaths,
  browserResult,
  encodeBrowserResult,
  encodeImage,
  encodeNativeImage,
  encodeToolResult,
  imagePart,
  nativeBrowserArgs,
  nativeImageResult,
  pictureArgs,
  sessionArgs,
  toolInput,
  toolResult,
  NATIVE_TOOL_FAMILIES,
  webKeyResult,
  webRequestArgs,
  webResponse,
  type NativeToolName,
} from "@jai/plugin-api/tool-wire";
import type { Authority, InstalledBinding, Service, ServiceInvocation } from "./supervisor.ts";
import { PluginRpcError, type Value } from "./wire.ts";

const SCOPE_GRANT = "tool-invocation:";
const MAX_CALLS = 128;
const WEB_LIMIT = 1024 * 1024;
const PICTURE_LIMIT = 32 * 1024 * 1024;

export type PathOperation = "read" | "write" | "search" | "image" | "upload" | "upload-attachment";
export interface PathRequest {
  requested: string;
  canonical: string;
  operation: PathOperation;
  execution: ToolCallContext;
}
export interface NativeToolHost {
  workspaceRoot: string;
  /** Host's current, authoritative path grant. Required even for a relative path. */
  allowPath(request: PathRequest): boolean | Promise<boolean>;
  /** The plugin's Tavily key, which JAI adds to each request itself. */
  tavilyKey?(): string | undefined | Promise<string | undefined>;
  fetch?: typeof fetch;
  /** Exact user-approved discovery scope; the trusted revision changes on every access/key change or restoration. */
  webDiscoveryAccess?(
    operation: ToolOperation,
    scope: Readonly<ToolScope>,
    context: ToolCapabilityContext,
  ): { revision: string } | null | Promise<{ revision: string } | null>;
  /** Trusted native shell runner owns child lifecycle and the actual host approval at spawn. */
  shell?: ToolImplementation;
  /** Host-owned media conversion, using the same configured media service as Core. */
  picture?(data: Uint8Array, name: string, signal: AbortSignal): Promise<ImagePart>;
}
interface Scope {
  binding: Pick<InstalledBinding, "id" | "principal" | "sha256">;
  authority: Authority;
  controller: AbortController;
  input: WireObject;
  runtimeInput: WireObject;
  execution: ToolCallContext;
  name: NativeToolName;
  handle: string | null;
  calls: number;
  browserCalled: boolean;
  browserReply?: BrowserResult;
  imageCalled: boolean;
  issuedImages: Set<string>;
  imageWireBytes: number;
  uploads?: string[];
  pictures: Map<string, { data: string; name: string }>;
  pictureBytes: number;
  pathGrant?: { requested: string; canonical: string; operation: PathOperation };
  keyRevision?: string;
  webCalled: boolean;
  webSucceeded: boolean;
  shellCalled: boolean;
  discovery?: DiscoveryInvocation;
  webItems: Set<string>;
}

export interface DiscoveryInvocation {
  operation: ToolOperation;
  scope: Readonly<ToolScope>;
  revision: string;
  limit?: number;
}

function publicItem(item: string): boolean {
  try {
    return item.length > 0 && item.length <= 4096 && publicUrl(item) === item;
  } catch {
    return false;
  }
}

export function servicesFor(name: NativeToolName): readonly string[] {
  switch (name) {
    case "web_search":
    case "web_fetch":
      return ["native.webKey", "native.webRequest"];
    case "browser":
      return ["native.browser", "native.browserPaths"];
    case "browser_screenshot":
      return ["native.browser", "native.browserPicture"];
    case "view_image":
      return ["native.image"];
    case "bash":
      return ["native.shell"];
    case "read_file":
    case "edit_file":
    case "search_files":
      return ["native.fileAuthorize"];
    default:
      return [];
  }
}

function sameBinding(first: Scope["binding"], second: Scope["binding"]): boolean {
  return (
    first.id === second.id && first.principal === second.principal && first.sha256 === second.sha256
  );
}
function sameValue(left: Value, right: Value): boolean {
  if (left === right) return true;
  if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
  if (Array.isArray(left) || Array.isArray(right))
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item, index) => sameValue(item, right[index]))
    );
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && sameValue(left[key], right[key]))
  );
}
function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep))
  );
}

/** Resolve existing ancestors as well as the final path, including for a not-yet-created file. */
async function canonicalCandidate(file: string): Promise<string> {
  if (!path.isAbsolute(file) || path.normalize(file) !== file)
    throw new PluginRpcError("INVALID_ARGUMENT");
  const missing: string[] = [];
  let current = file;
  while (missing.length < 128) {
    try {
      return path.join(await realpath(current), ...missing.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path.dirname(current) === current)
        throw error;
      missing.push(path.basename(current));
      current = path.dirname(current);
    }
  }
  throw new PluginRpcError("INVALID_ARGUMENT");
}
function waitFor<T>(operation: () => T | Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new PluginRpcError("CANCELLED"));
    const abort = () => reject(new PluginRpcError("CANCELLED"));
    signal.addEventListener("abort", abort, { once: true });
    Promise.resolve()
      .then(() => {
        signal.throwIfAborted();
        return operation();
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

function pathOperation(name: NativeToolName): PathOperation | undefined {
  if (name === "read_file") return "read";
  if (name === "edit_file") return "write";
  if (name === "search_files") return "search";
  if (name === "view_image") return "image";
}

function expectedBrowser(scope: Scope): { action: string; args: WireObject } {
  if (scope.name === "browser_screenshot")
    return {
      action: "screenshot",
      args: wireObject({
        tab: scope.input.tab,
        full: scope.input.full === true ? true : undefined,
      }),
    };
  if (scope.name !== "browser") throw new PluginRpcError("PERMISSION_DENIED");
  const action = text(scope.input.action);
  const { action: _action, ...remaining } = scope.input;
  if (action === "upload") {
    if (!scope.uploads) throw new PluginRpcError("PERMISSION_DENIED");
    return {
      action,
      args: wireObject({ tab: scope.input.tab, n: scope.input.n, files: scope.uploads }),
    };
  }
  if (action === "resize")
    return {
      action,
      args: wireObject({ tab: scope.input.tab, ...browserSize(scope.input.size)! }),
    };
  return { action, args: remaining };
}

async function dispatchBrowser(
  browser: BrowserApi,
  action: string,
  args: WireObject,
): Promise<BrowserResult> {
  const tab = optional(args.tab, text);
  const target = tab === undefined ? {} : { tab };
  switch (action) {
    case "open":
      return browser.open({ ...target, url: text(args.url, 8192) });
    case "read":
      return browser.read({
        ...target,
        cursor: optional(args.cursor, text),
        query: optional(args.query, text),
      });
    case "click":
      return browser.click({ ...target, n: integer(args.n, 1) });
    case "type":
      return browser.type({
        ...target,
        n: integer(args.n, 1),
        text: text(args.text, 4000),
        submit: optional(args.submit, bool),
      });
    case "fill":
      return browser.fill({
        ...target,
        fields: array(
          args.fields,
          (value) => {
            const field = object(value, ["n", "text"]);
            return { n: integer(field.n, 1), text: text(field.text, 4000) };
          },
          20,
        ),
        submit: optional(args.submit, bool),
      });
    case "press":
      return browser.press({ ...target, key: text(args.key), n: optional(args.n, integer) });
    case "upload":
      return browser.upload({
        ...target,
        n: integer(args.n, 1),
        files: array(args.files, text, 20),
      });
    case "back":
      return browser.back(target);
    case "resize":
      return browser.resize({
        ...target,
        device: optional(args.device, text),
        landscape: optional(args.landscape, bool),
        width: optional(args.width, integer),
        height: optional(args.height, integer),
      });
    case "screenshot":
      return browser.screenshot({ ...target, full: optional(args.full, bool) });
    case "tabs":
      return browser.tabs();
    default:
      throw new PluginRpcError("PERMISSION_DENIED");
  }
}

/** All native calls are bound to an exact verified artifact, parsed user tool call and opaque invocation grant. */
export class NativeToolScopes {
  readonly #host: NativeToolHost;
  readonly #scopes = new Map<string, Scope>();
  readonly #keySalt = randomBytes(32);
  readonly #accessEpochs = new Map<string, { signature: string | null; revision: string }>();
  constructor(host: NativeToolHost) {
    this.#host = host;
  }

  get shell() {
    return this.#host.shell;
  }
  get workspaceRoot() {
    return this.#host.workspaceRoot;
  }

  async #accessRevision(
    binding: Scope["binding"],
    operation: ToolOperation,
    selected: Readonly<ToolScope>,
    context: ToolCapabilityContext,
  ): Promise<string | null> {
    const key = JSON.stringify([
      binding.id,
      binding.principal,
      binding.sha256,
      operation,
      selected.account,
      selected.workspace,
      context.chatId,
      context.ownerChatId ?? context.chatId,
      context.role,
      context.workspaceFolder,
    ]);
    const permission = await this.#host.webDiscoveryAccess?.(operation, selected, context);
    if (permission && (!permission.revision || permission.revision.length > 512))
      throw new PluginRpcError("INVALID_ARGUMENT");
    const credential = permission ? await this.#key() : null;
    const current = permission
      ? await this.#host.webDiscoveryAccess?.(operation, selected, context)
      : null;
    const signature =
      permission && current?.revision === permission.revision && credential
        ? JSON.stringify([permission.revision, credential.revision])
        : null;
    let observed = this.#accessEpochs.get(key);
    if (!observed || observed.signature !== signature) {
      observed = { signature, revision: randomUUID() };
      this.#accessEpochs.delete(key);
      this.#accessEpochs.set(key, observed);
      if (this.#accessEpochs.size > 1024)
        this.#accessEpochs.delete(this.#accessEpochs.keys().next().value!);
    }
    return signature === null ? null : observed.revision;
  }

  async webAccess(
    binding: Scope["binding"],
    operation: ToolOperation,
    scope: Readonly<ToolScope>,
    context: ToolCapabilityContext,
  ): Promise<ToolCapabilityAccess | null> {
    if (binding.id !== "jai/web") return null;
    const selected = Object.freeze({ ...scope });
    const revision = await this.#accessRevision(binding, operation, selected, context);
    if (!revision) return null;
    return {
      revision,
      checkAccess: async (items) => {
        const current = await this.#accessRevision(binding, operation, selected, context);
        return Object.fromEntries(
          items.map((item) => [item, current === revision && publicItem(item)]),
        );
      },
    };
  }

  async #checkDiscovery(scope: Scope) {
    if (
      scope.discovery &&
      (await this.#accessRevision(
        scope.binding,
        scope.discovery.operation,
        scope.discovery.scope,
        scope.execution,
      )) !== scope.discovery.revision
    )
      throw new PluginRpcError("PERMISSION_DENIED");
  }

  async open(
    binding: Scope["binding"],
    name: NativeToolName,
    value: Value,
    execution: ToolCallContext,
    allowedServices: ReadonlySet<string>,
    discovery?: DiscoveryInvocation,
  ) {
    const family = Object.entries(NATIVE_TOOL_FAMILIES).find(([, names]) =>
      names.includes(name),
    )?.[0];
    if (binding.id !== "jai/" + family) throw new PluginRpcError("PERMISSION_DENIED");
    const input = toolInput(name, value);
    execution.signal.throwIfAborted();
    const id = randomUUID();
    const permissions = new Set(
      servicesFor(name).filter((service) => allowedServices.has(service)),
    );
    permissions.add(SCOPE_GRANT + id);
    const authority: Authority = {
      chatId: execution.chatId,
      ownerChatId: execution.ownerChatId ?? execution.chatId,
      turnId: execution.turnId,
      permissions,
    };
    const scope: Scope = {
      binding: { ...binding },
      authority,
      controller: new AbortController(),
      input,
      runtimeInput: { ...input },
      execution,
      name,
      handle: null,
      calls: 0,
      browserCalled: false,
      imageCalled: false,
      issuedImages: new Set(),
      imageWireBytes: 0,
      pictures: new Map(),
      pictureBytes: 0,
      webCalled: false,
      webSucceeded: false,
      shellCalled: false,
      webItems: new Set(),
      discovery,
    };
    if (discovery) {
      if (
        (discovery.operation === "search" ? name !== "web_search" : name !== "web_fetch") ||
        !allowedServices.has(discovery.operation)
      )
        throw new PluginRpcError("PERMISSION_DENIED");
      if (discovery.operation === "read" && !publicItem(text(input.url)))
        throw new PluginRpcError("PERMISSION_DENIED");
      await this.#checkDiscovery(scope);
    }
    const operation = pathOperation(name);
    if (operation) {
      const requested = text(input.path ?? ".");
      const canonical = await this.#allowPath(scope, requested, operation);
      scope.pathGrant = { requested, canonical, operation };
      scope.runtimeInput.path = canonical;
    }
    this.#scopes.set(id, scope);
    return {
      id,
      authority,
      signal: AbortSignal.any([execution.signal, scope.controller.signal]),
      input: scope.runtimeInput,
      verifyResult: (result: ToolResult) => this.#verifyResult(scope, result),
      verifySearch: async (result: ToolSearchEvidence) => {
        await this.#checkDiscovery(scope);
        if (
          scope.discovery?.operation !== "search" ||
          !scope.webSucceeded ||
          result.hits.length > scope.discovery.limit! ||
          new Set(result.hits.map((hit) => hit.itemKey)).size !== result.hits.length ||
          result.hits.some(
            (hit) =>
              !scope.webItems.has(hit.itemKey) ||
              (hit.reader &&
                (hit.reader.name !== "web_fetch" || hit.reader.itemKey !== hit.itemKey)),
          )
        )
          throw new PluginRpcError("PERMISSION_DENIED");
      },
      verifyRead: async (result: ToolReadEvidence) => {
        await this.#checkDiscovery(scope);
        if (
          scope.discovery?.operation !== "read" ||
          !scope.webSucceeded ||
          result.itemKey !== input.url
        )
          throw new PluginRpcError("PERMISSION_DENIED");
      },
      close: () => {
        scope.controller.abort();
        scope.pictures.clear();
        this.#scopes.delete(id);
      },
    };
  }

  async #allowPath(
    scope: Scope,
    requested: string,
    operation: PathOperation,
    attachment = false,
  ): Promise<string> {
    scope.execution.signal.throwIfAborted();
    const named = attachment
      ? requested
      : await resolve(this.#host.workspaceRoot, requested, scope.execution);
    const canonical = await canonicalCandidate(named);
    if (
      !(await this.#host.allowPath({ requested, canonical, operation, execution: scope.execution }))
    )
      throw new PluginRpcError("PERMISSION_DENIED");
    scope.execution.signal.throwIfAborted();
    return canonical;
  }

  #get(id: string, binding: Scope["binding"], authority: Authority) {
    const scope = this.#scopes.get(id);
    if (
      !scope ||
      !sameBinding(scope.binding, binding) ||
      !authority.permissions.has(SCOPE_GRANT + id) ||
      scope.authority.chatId !== authority.chatId ||
      scope.authority.ownerChatId !== authority.ownerChatId ||
      scope.authority.turnId !== authority.turnId
    )
      throw new PluginRpcError("PERMISSION_DENIED");
    return scope;
  }

  #begin(
    id: string,
    service: string,
    binding: Scope["binding"],
    authority: Authority,
    invocation: ServiceInvocation,
  ) {
    invocation.check();
    const scope = this.#get(id, binding, authority);
    if (
      !servicesFor(scope.name).includes(service) ||
      !invocation.handle ||
      (scope.handle !== null && scope.handle !== invocation.handle) ||
      ++scope.calls > MAX_CALLS
    )
      throw new PluginRpcError("PERMISSION_DENIED");
    scope.handle = invocation.handle;
    return scope;
  }

  async #key() {
    const key = await this.#host.tavilyKey?.();
    if (!key || typeof key !== "string") return null;
    return { key, revision: createHmac("sha256", this.#keySalt).update(key).digest("hex") };
  }

  async #web(
    scope: Scope,
    request: ReturnType<typeof webRequestArgs>,
    invocation: ServiceInvocation,
  ) {
    if (scope.webCalled || !scope.keyRevision) throw new PluginRpcError("PERMISSION_DENIED");
    const expected: WireObject =
      scope.name === "web_search"
        ? wireObject({
            query: scope.input.query,
            search_depth: "basic",
            max_results: scope.discovery?.limit ?? 5,
            include_domains: scope.input.includeDomains,
            exclude_domains: scope.input.excludeDomains,
            time_range: scope.input.timeRange,
          })
        : {
            urls: [publicUrl(text(scope.input.url, 8192))],
            extract_depth: "basic",
            format: "markdown",
          };
    if (
      (scope.name === "web_search"
        ? request.operation !== "search"
        : request.operation !== "extract") ||
      (scope.name === "web_fetch" && scope.input.cursor !== undefined) ||
      !sameValue(expected, request.payload)
    )
      throw new PluginRpcError("PERMISSION_DENIED");
    scope.webCalled = true;
    await this.#checkDiscovery(scope);
    const credential = await this.#key();
    if (!credential || credential.revision !== scope.keyRevision)
      throw new PluginRpcError("PERMISSION_DENIED");
    const { key } = credential;
    await this.#checkDiscovery(scope);
    invocation.check();
    const signal = AbortSignal.any([
      invocation.signal,
      scope.execution.signal,
      AbortSignal.timeout(30_000),
    ]);
    const response = await waitFor(
      () =>
        (this.#host.fetch ?? globalThis.fetch)("https://api.tavily.com/" + request.operation, {
          method: "POST",
          redirect: "error",
          signal,
          headers: { "content-type": "application/json", authorization: "Bearer " + key },
          body: JSON.stringify(expected),
        }),
      signal,
    );
    if (response.redirected) throw new PluginRpcError("PERMISSION_DENIED");
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return { status: response.status, body: "" };
    }
    const reader = response.body?.getReader();
    if (!reader) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
    const chunks: Buffer[] = [];
    let size = 0;
    try {
      for (;;) {
        signal.throwIfAborted();
        const { done, value } = await waitFor(() => reader.read(), signal);
        if (done) break;
        size += value.length;
        if (size > WEB_LIMIT) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
        chunks.push(Buffer.from(value));
      }
    } finally {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    // Redact the actual credential from every JSON string before any response enters the plugin.
    const clean = (value: unknown): unknown =>
      typeof value === "string"
        ? value.split(key).join("[redacted]")
        : Array.isArray(value)
          ? value.map(clean)
          : value && typeof value === "object"
            ? Object.fromEntries(
                Object.entries(value).map(([k, v]) => [k.split(key).join("[redacted]"), clean(v)]),
              )
            : value;
    await this.#checkDiscovery(scope);
    const parsed = clean(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (
      scope.discovery?.operation === "search" &&
      parsed &&
      typeof parsed === "object" &&
      "results" in parsed &&
      Array.isArray(parsed.results)
    ) {
      for (const item of parsed.results) {
        if (item && typeof item.url === "string") {
          try {
            const url = publicUrl(item.url);
            if (publicItem(url)) scope.webItems.add(url);
          } catch {}
        }
      }
    }
    const body = JSON.stringify(parsed);
    if (Buffer.byteLength(body) > WEB_LIMIT) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
    // The request can be attempted without obtaining usable evidence. It qualifies only once the expected successful response arrived.
    scope.webSucceeded =
      !!parsed &&
      typeof parsed === "object" &&
      "results" in parsed &&
      Array.isArray(parsed.results) &&
      (request.operation === "search" || typeof parsed.results[0]?.raw_content === "string");
    return { status: response.status, body };
  }

  async #uploadPaths(
    scope: Scope,
    invocation: ServiceInvocation,
  ): Promise<{ files: string[] } | { refused: string }> {
    if (scope.name !== "browser" || scope.input.action !== "upload" || scope.uploads)
      throw new PluginRpcError("PERMISSION_DENIED");
    const files: string[] = [];
    for (const target of array(scope.input.files, text, 20)) {
      invocation.check();
      try {
        let candidate: string;
        if (target.startsWith("attachment:")) {
          const resolved = await scope.execution.browser?.attachmentFile?.(
            target.slice("attachment:".length).trim(),
          );
          if (!resolved || "refused" in resolved)
            return {
              refused: resolved?.refused ?? "files attached to the chat cannot be uploaded here",
            };
          candidate = await this.#allowPath(scope, resolved.file, "upload-attachment", true);
        } else candidate = await this.#allowPath(scope, target, "upload");
        if (!(await stat(candidate)).isFile())
          return { refused: "only regular files can be uploaded" };
        await access(candidate, constants.R_OK);
        files.push(candidate);
      } catch {
        return { refused: "the host refused or could not read an upload path" };
      }
    }
    scope.uploads = files;
    return { files };
  }

  async #browser(
    scope: Scope,
    request: ReturnType<typeof nativeBrowserArgs>,
    invocation: ServiceInvocation,
  ) {
    const browser = scope.execution.browser;
    if (!browser || scope.browserCalled) throw new PluginRpcError("PERMISSION_DENIED");
    const expected = expectedBrowser(scope);
    if (request.action !== expected.action || !sameValue(request.args, expected.args))
      throw new PluginRpcError("PERMISSION_DENIED");
    if (request.action === "upload") {
      // Re-resolve and recheck every approved file at dispatch, including attached-file authority.
      const old = scope.uploads!;
      scope.uploads = undefined;
      const result = await this.#uploadPaths(scope, invocation);
      if ("refused" in result || !sameValue(old, result.files))
        throw new PluginRpcError("PERMISSION_DENIED");
    }
    invocation.check();
    scope.browserCalled = true;
    const result = await dispatchBrowser(browser, expected.action, expected.args);
    invocation.check();
    if (!result || typeof result !== "object") throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
    scope.browserReply = result;
    const tokens: string[] = [];
    if (result.pictures?.length) {
      if (request.action !== "screenshot" || result.pictures.length > 16)
        throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
      for (const [index, data] of result.pictures.entries()) {
        scope.pictureBytes += data.length;
        if (scope.pictureBytes > PICTURE_LIMIT) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
        const token = randomUUID();
        scope.pictures.set(token, { data, name: "screenshot-" + (index + 1) + ".png" });
        tokens.push(token);
      }
    }
    return encodeBrowserResult(result, tokens.length ? tokens : undefined);
  }

  #imageHash(image: ImagePart): string {
    const data = Buffer.from(image.data, "base64");
    if (
      !data.length ||
      data.length > 1024 * 1024 ||
      data.toString("base64") !== image.data ||
      sniffMagicMime(data) !== image.mimeType ||
      (image.byteSize !== undefined && image.byteSize !== data.length)
    )
      throw new PluginRpcError("INVALID_ARGUMENT");
    return createHash("sha256")
      .update(JSON.stringify(encodeImage(image)))
      .digest("hex");
  }

  #issueImage(scope: Scope, image: ImagePart): ImagePart {
    scope.imageWireBytes += image.data.length;
    if (scope.imageWireBytes > 6 * 1024 * 1024) throw new PluginRpcError("CAPABILITY_UNAVAILABLE");
    scope.issuedImages.add(this.#imageHash(image));
    return image;
  }

  async #verifyResult(scope: Scope, result: ToolResult): Promise<void> {
    if (!result.isError && (scope.name === "web_search" || scope.name === "web_fetch")) {
      const key = await this.#key();
      if (
        !key ||
        key.revision !== scope.keyRevision ||
        (!scope.webSucceeded &&
          !(scope.name === "web_fetch" && scope.input.cursor !== undefined && !scope.webCalled))
      )
        throw new PluginRpcError("PERMISSION_DENIED");
    }
    if (
      result.images?.length &&
      (!["view_image", "browser_screenshot"].includes(scope.name) ||
        result.images.some((image) => !scope.issuedImages.has(this.#imageHash(image))))
    )
      throw new PluginRpcError("PERMISSION_DENIED");
    if (scope.name === "browser" || scope.name === "browser_screenshot") {
      if (!result.isError && !scope.browserReply) throw new PluginRpcError("PERMISSION_DENIED");
      const action =
        scope.name === "browser"
          ? text(scope.input.action)
          : scope.input.full === true
            ? "full"
            : "";
      const reply =
        result.isError && !scope.browserReply?.isError ? null : (scope.browserReply ?? null);
      result.record = browserHistoryRecord(action, scope.input, reply, scope.name);
    } else if (result.record !== undefined) {
      throw new PluginRpcError("PERMISSION_DENIED");
    }
    if (result.spill) {
      if (scope.name !== "bash") throw new PluginRpcError("PERMISSION_DENIED");
      const spillRoot = scope.execution.spillRoot ?? path.join(this.#host.workspaceRoot, ".spills");
      const root = await realpath(path.join(spillRoot, scope.execution.chatId));
      const file = await realpath(result.spill.path);
      if (!inside(root, file) || !(await lstat(file)).isFile() || file !== result.spill.path)
        throw new PluginRpcError("PERMISSION_DENIED");
    }
  }

  services(): ReadonlyMap<string, Service> {
    const create = (
      service: string,
      parse: (value: Value | undefined) => { session: string },
      checkResult: (value: Value) => boolean,
      run: (value: Value, scope: Scope, invocation: ServiceInvocation) => Promise<Value>,
      mutates = false,
    ): Service => ({
      args: checked(parse),
      result: checkResult,
      mutates,
      timeoutMs: service === "native.shell" ? 360_000 : 60_000,
      allowed: (binding, authority, value) => {
        try {
          return servicesFor(this.#get(parse(value).session, binding, authority).name).includes(
            service,
          );
        } catch {
          return false;
        }
      },
      run: async (value, invocation, authority, binding) => {
        const scope = this.#begin(parse(value).session, service, binding, authority, invocation);
        const result = await run(value, scope, invocation);
        invocation.check();
        return result;
      },
    });
    return new Map([
      [
        "native.webKey",
        create("native.webKey", sessionArgs, checked(webKeyResult), async (_value, scope) => {
          const credential = await this.#key();
          scope.keyRevision = credential?.revision;
          return { revision: credential?.revision ?? null };
        }),
      ],
      [
        "native.webRequest",
        create(
          "native.webRequest",
          webRequestArgs,
          checked(webResponse),
          async (value, scope, invocation) => this.#web(scope, webRequestArgs(value), invocation),
        ),
      ],
      [
        "native.browserPaths",
        create(
          "native.browserPaths",
          sessionArgs,
          checked(browserPaths),
          async (_value, scope, invocation) => this.#uploadPaths(scope, invocation),
        ),
      ],
      [
        "native.browser",
        create(
          "native.browser",
          nativeBrowserArgs,
          checked(browserResult),
          async (value, scope, invocation) =>
            this.#browser(scope, nativeBrowserArgs(value), invocation),
          true,
        ),
      ],
      [
        "native.browserPicture",
        create(
          "native.browserPicture",
          pictureArgs,
          checked(imagePart),
          async (value, scope, invocation) => {
            const { token } = pictureArgs(value);
            const picture = scope.pictures.get(token);
            if (!picture) throw new PluginRpcError("PERMISSION_DENIED");
            scope.pictures.delete(token);
            const data = Buffer.from(picture.data, "base64");
            const image = this.#host.picture
              ? await this.#host.picture(data, picture.name, invocation.signal)
              : (await toolImage(data, picture.name, invocation.signal)).image;
            return encodeImage(this.#issueImage(scope, image));
          },
        ),
      ],
      [
        "native.fileAuthorize",
        create(
          "native.fileAuthorize",
          sessionArgs,
          checked((value) => text(object(value, ["path"]).path)),
          async (_value, scope, invocation) => {
            const grant = scope.pathGrant;
            if (
              !grant ||
              (await this.#allowPath(scope, grant.requested, grant.operation)) !== grant.canonical
            )
              throw new PluginRpcError("PERMISSION_DENIED");
            invocation.check();
            return { path: grant.canonical };
          },
        ),
      ],
      [
        "native.image",
        create(
          "native.image",
          sessionArgs,
          checked(nativeImageResult),
          async (_value, scope, invocation) => {
            const grant = scope.pathGrant;
            if (
              !grant ||
              grant.operation !== "image" ||
              scope.imageCalled ||
              (await this.#allowPath(scope, grant.requested, grant.operation)) !== grant.canonical
            )
              throw new PluginRpcError("PERMISSION_DENIED");
            invocation.check();
            scope.imageCalled = true;
            const inspected = await inspectToolImage(grant.canonical, invocation.signal, true);
            if (inspected.status === "ok") this.#issueImage(scope, inspected.image);
            return encodeNativeImage(inspected);
          },
        ),
      ],
      [
        "native.shell",
        create(
          "native.shell",
          sessionArgs,
          checked(toolResult),
          async (_value, scope, invocation) => {
            if (scope.shellCalled || !this.#host.shell)
              throw new PluginRpcError("PERMISSION_DENIED");
            scope.shellCalled = true;
            invocation.check();
            const signal = AbortSignal.any([scope.execution.signal, invocation.signal]);
            // The native runner prepares the working folder and owns the actual approval and process group.
            return encodeToolResult(
              await this.#host.shell.execute(scope.input, { ...scope.execution, signal }),
            );
          },
          true,
        ),
      ],
    ]);
  }

  /** Lifecycle owner invokes this on uninstall/revoke/crash; native jobs cannot outlive their installed binding. */
  async retire(binding: Scope["binding"]) {
    for (const [id, scope] of this.#scopes) {
      if (sameBinding(scope.binding, binding)) {
        scope.controller.abort();
        scope.pictures.clear();
        this.#scopes.delete(id);
      }
    }
    if (binding.id === "jai/bash") await this.#host.shell?.shutdown?.();
  }
}
