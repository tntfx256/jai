/** The installed-plugin process contract. Values crossing the host boundary are bounded JSON. */
export type RuntimeValue =
  | null
  | boolean
  | number
  | string
  | RuntimeValue[]
  | { [key: string]: RuntimeValue };
export interface RuntimeContext {
  signal: AbortSignal;
  /** Events are delivered in order. Await this before sending the next event. */
  emit(event: RuntimeValue): Promise<void>;
  /** Only the host's declared and granted capability methods for this invocation are available. */
  host: {
    call(method: string, args: RuntimeValue): Promise<RuntimeValue>;
  };
}
export interface RuntimeMethod {
  args(value: RuntimeValue): boolean;
  result(value: RuntimeValue): boolean;
  event?(value: RuntimeValue): boolean;
  run(args: RuntimeValue, context: RuntimeContext): RuntimeValue | Promise<RuntimeValue>;
}
export interface PluginRuntime {
  version: 1;
  methods: Readonly<Record<string, RuntimeMethod>>;
  /** Names only. The parent determines which declared requests are valid and authorized. */
  hostMethods: readonly string[];
}
/** Export this from the plugin entry. The host independently checks its manifest, methods and grants. */
export function definePlugin(runtime: PluginRuntime): () => PluginRuntime {
  return () => runtime;
}
