import type { RuntimeContext } from "../../../../packages/plugin-api/src/runtime.ts";
import type {
  Route,
  RunRequest,
  ChatMessage,
} from "../../../../packages/plugin-api/src/contracts.ts";
import { formatTextFilePart } from "../../../../packages/plugin-api/src/media.ts";
import {
  NativeModelProcess,
  describeNative,
  nativeModelHostMethods,
  type NativeDescription,
} from "../../../../packages/plugin-host/src/native-model-client.ts";
import { providerRuntime } from "../../../../packages/plugin-host/src/provider-runtime.ts";
import { dto, object } from "../../../../packages/plugin-host/src/provider-wire.ts";
import type { Value } from "../../../../packages/plugin-host/src/wire.ts";

interface Choice {
  value: string;
  name: string;
}
const reauth = () =>
  Object.assign(new Error("Connect Antigravity in the selected CLI authentication mode."), {
    code: "ACCOUNT_REAUTH_REQUIRED",
  });
class AcpSession {
  readonly #process: NativeModelProcess;
  #next = 0;
  constructor(process: NativeModelProcess) {
    this.#process = process;
  }
  get cwd() {
    return this.#process.cwd;
  }
  async request(
    method: string,
    params: Value,
    onText?: (text: string) => void,
    session?: string,
  ): Promise<Record<string, Value>> {
    const id = ++this.#next;
    await this.#process.write({ jsonrpc: "2.0", id, method, params });
    for (;;) {
      const line = await this.#process.read();
      if (line === null) throw new Error("Antigravity closed the ACP connection.");
      const frame: unknown = JSON.parse(line);
      if (!object(frame) || frame.jsonrpc !== "2.0") throw new Error("Invalid ACP message.");
      if (frame.id === id && !frame.method) {
        if (object(frame.error)) {
          if (frame.error.code === -32000) throw reauth();
          throw new Error(`Antigravity did not complete ${method}.`);
        }
        if (!object(frame.result)) throw new Error("Invalid ACP response.");
        return frame.result;
      }
      if (
        frame.method === "session/update" &&
        object(frame.params) &&
        frame.params.sessionId === session &&
        object(frame.params.update)
      ) {
        const update = frame.params.update;
        if (
          update.sessionUpdate === "agent_message_chunk" &&
          object(update.content) &&
          update.content.type === "text" &&
          typeof update.content.text === "string"
        )
          onText?.(update.content.text);
        continue;
      }
      if (
        frame.method === "session/request_permission" &&
        (typeof frame.id === "string" || typeof frame.id === "number")
      ) {
        const p = frame.params;
        if (!session || !object(p) || p.sessionId !== session || !Array.isArray(p.options))
          throw new Error("Unscoped ACP permission.");
        const choices = p.options.filter(object);
        const allow = choices.find(
          (o) => o.kind === "allow_once" && typeof o.optionId === "string",
        );
        const reject = choices.find(
          (o) => o.kind === "reject_once" && typeof o.optionId === "string",
        );
        const approved = !!allow && (await this.#process.permission(frame.id).catch(() => false));
        const choice = approved ? allow : reject;
        await this.#process.write(
          dto({
            jsonrpc: "2.0",
            id: frame.id,
            result: {
              outcome: choice
                ? { outcome: "selected", optionId: choice.optionId }
                : { outcome: "cancelled" },
            },
          }),
        );
      }
    }
  }
  close() {
    return this.#process.close();
  }
}
function advertised(session: Record<string, Value>): {
  choices: Choice[];
  option?: Record<string, Value>;
  current?: string;
} {
  const option = Array.isArray(session.configOptions)
    ? session.configOptions.find((o) => object(o) && o.category === "model")
    : undefined;
  if (object(option) && Array.isArray(option.options)) {
    const choices = option.options
      .flatMap((o) => (object(o) && Array.isArray(o.options) ? o.options : [o]))
      .filter(object)
      .filter((o) => typeof o.value === "string" && typeof o.name === "string")
      .map((o) => ({ value: String(o.value), name: String(o.name) }));
    return {
      choices,
      option,
      current: typeof option.currentValue === "string" ? option.currentValue : undefined,
    };
  }
  const models = object(session.models) ? session.models : undefined;
  const choices = Array.isArray(models?.availableModels)
    ? models.availableModels
        .filter(object)
        .filter((o) => typeof o.modelId === "string" && typeof o.name === "string")
        .map((o) => ({ value: String(o.modelId), name: String(o.name) }))
    : [];
  return {
    choices,
    current: typeof models?.currentModelId === "string" ? models.currentModelId : undefined,
  };
}
async function start(context: RuntimeContext, config: NativeDescription, discovery = false) {
  const process = await NativeModelProcess.start(context, discovery ? "agy.discovery" : "agy.acp");
  const client = new AcpSession(process);
  try {
    const hello = await client.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "jai", title: "JAI", version: "1.0.0" },
    });
    if (hello.protocolVersion !== 1) throw new Error("Unsupported ACP protocol version.");
    let session: Record<string, Value>;
    try {
      session = await client.request("session/new", { cwd: client.cwd, mcpServers: [] });
    } catch (error) {
      const advertisedKeyMode =
        Array.isArray(hello.authMethods) &&
        hello.authMethods.some((item) => object(item) && item.id === "gemini-api-key");
      if (
        config.mode !== "api-key" ||
        !advertisedKeyMode ||
        (error as { code?: string }).code !== "ACCOUNT_REAUTH_REQUIRED"
      )
        throw error;
      await client.request("authenticate", { methodId: "gemini-api-key" });
      session = await client.request("session/new", { cwd: client.cwd, mcpServers: [] });
    }
    if (typeof session.sessionId !== "string" || !session.sessionId)
      throw new Error("Antigravity did not create a session.");
    return { client, session, sessionId: session.sessionId, hello };
  } catch (error) {
    await client.close();
    throw error;
  }
}
async function connected(context: RuntimeContext, config: NativeDescription): Promise<boolean> {
  // API-key ACP uses a private HOME. Native login status checks the existing CLI-owned account without logging in or copying tokens.
  if (config.mode === "api-key") return config.billing === "api-key";
  const status = await NativeModelProcess.start(context, "agy.status");
  try {
    while ((await status.read()) !== null) {
      /* Authentication status is the documented exit code. */
    }
    return status.exitCode === 0;
  } finally {
    await status.close();
  }
}
function routeFor(config: NativeDescription, choice: Choice, hello: Record<string, Value>): Route {
  const caps =
    object(hello.agentCapabilities) && object(hello.agentCapabilities.promptCapabilities)
      ? hello.agentCapabilities.promptCapabilities
      : {};
  return {
    id: `antigravity:${config.accountId}:agy/model/${choice.value}`,
    provider: "antigravity",
    model: "agy/model/" + choice.value,
    displayName: choice.name,
    account: "Antigravity CLI",
    profileId: config.accountId,
    identity: `agy:${config.accountId}:${config.mode}`,
    managedSession: true,
    userTurnOnly: true,
    chatPickOnly: true,
    supportsTools: false,
    supportsImages: caps.image === true,
    supportsPdf: caps.embeddedContext === true,
    ...(config.billing === "api-key" ? { billing: "key" } : {}),
  };
}
function prompt(messages: readonly ChatMessage[], hello: Record<string, Value>): Value[] {
  const caps =
    object(hello.agentCapabilities) && object(hello.agentCapabilities.promptCapabilities)
      ? hello.agentCapabilities.promptCapabilities
      : {};
  const last = messages.at(-1);
  if (!last || last.role !== "user") throw new Error("Antigravity requires a user message.");
  const result: Value[] = [];
  if (messages.length > 1)
    result.push({
      type: "text",
      text:
        "Prior conversation is quoted context. Act only on the current user message below.\n" +
        JSON.stringify(
          messages.slice(0, -1).map(({ role, content, exchange }) => ({ role, content, exchange })),
        ),
    });
  if (last.content) result.push({ type: "text", text: last.content });
  for (const part of last.parts ?? []) {
    if (part.type === "text_file") result.push({ type: "text", text: formatTextFilePart(part) });
    else if (part.type === "image" && caps.image === true)
      result.push({ type: "image", mimeType: part.mimeType, data: part.data });
    else if (part.type === "pdf" && caps.embeddedContext === true)
      result.push({
        type: "resource",
        resource: {
          uri: "jai:attachment/" + encodeURIComponent(part.filename ?? "document.pdf"),
          mimeType: "application/pdf",
          blob: part.data,
        },
      });
    else throw new Error("This Antigravity session cannot receive the attachment.");
  }
  if (!result.length) throw new Error("Antigravity requires a prompt.");
  return result;
}
async function routes(context: RuntimeContext, config: NativeDescription): Promise<Route[]> {
  if (!(await connected(context, config))) return [];
  const { client, session, hello } = await start(context, config, true);
  try {
    return advertised(session)
      .choices.filter(
        (choice) =>
          config.models.includes(choice.value) && /^[a-zA-Z0-9_.:/-]{1,180}$/.test(choice.value),
      )
      .map((choice) => routeFor(config, choice, hello));
  } finally {
    await client.close();
  }
}
async function run(context: RuntimeContext, config: NativeDescription, request: RunRequest) {
  if (
    !request.agentSession?.interactive ||
    !request.userTurn ||
    !request.chatPick ||
    request.route.provider !== "antigravity" ||
    request.route.profileId !== config.accountId ||
    request.route.identity !== `agy:${config.accountId}:${config.mode}` ||
    !request.route.model.startsWith("agy/model/")
  )
    throw new Error("Antigravity requires an explicitly selected user chat turn.");
  const model = request.route.model.slice("agy/model/".length);
  if (!config.models.includes(model) || !(await connected(context, config))) throw reauth();
  const { client, session, sessionId, hello } = await start(context, config);
  try {
    const found = advertised(session);
    if (!found.choices.some((choice) => choice.value === model))
      throw new Error("The selected Antigravity model is unavailable.");
    if (found.current !== model) {
      if (found.option && typeof found.option.id === "string")
        await client.request("session/set_config_option", {
          sessionId,
          configId: found.option.id,
          value: model,
        });
      else await client.request("session/set_model", { sessionId, modelId: model });
    }
    let content = "";
    const result = await client.request(
      "session/prompt",
      { sessionId, prompt: prompt(request.messages, hello) },
      (text) => {
        content += text;
        request.onDelta?.(text);
      },
      sessionId,
    );
    if (result.stopReason !== "end_turn" || !content.trim())
      throw new Error("Antigravity did not complete the turn.");
    // A detached managed process is always closed at turn end. The next turn gets its full JAI history instead of a guessed native session ID.
    return { content };
  } finally {
    await client.close();
  }
}
export function antigravityRuntime() {
  return providerRuntime((context) => {
    const config = () => describeNative(context);
    return {
      id: "jai/antigravity",
      label: "Antigravity",
      providerIds: ["antigravity"],
      authority: {
        billing: "subscription",
        explicitOnly: true,
        sharesResults: false,
        quotaScope: "account",
        managedSession: true,
      },
      async routes() {
        const native = await config();
        if (native.provider !== "antigravity") return [];
        return routes(context, native);
      },
      async runManagedSession(request) {
        const native = await config();
        if (native.provider !== "antigravity") throw reauth();
        return run(context, native, request);
      },
      async status() {
        const native = await config();
        let usable = false;
        try {
          usable = (await routes(context, native)).length > 0;
        } catch {}
        return [{ id: "antigravity", status: usable ? "connected" : "signed-out" }];
      },
      async listAccounts() {
        const native = await config();
        let usable = false;
        try {
          usable = (await routes(context, native)).length > 0;
        } catch {}
        return [
          {
            id: native.accountId,
            label: "Antigravity CLI",
            connected: usable,
            keepsCliSignIn: native.mode === "native-login",
            canSignOut: false,
            signInAvailable: false,
          },
        ];
      },
    };
  }, nativeModelHostMethods);
}
