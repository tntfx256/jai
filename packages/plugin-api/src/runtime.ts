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
  /** Long operations declare a bounded deadline; the parent independently sets its own. */
  timeoutMs?: number;
  mutates?: boolean;
  run(args: RuntimeValue, context: RuntimeContext): RuntimeValue | Promise<RuntimeValue>;
}
export interface PluginRuntime {
  version: 1;
  methods: Readonly<Record<string, RuntimeMethod>>;
  /** The parent determines authorization and its own deadline. A caller may request a longer bounded wait for a host operation. */
  hostMethods: readonly (string | { name: string; timeoutMs: number })[];
}
/** Export this from the plugin entry. The host independently checks its manifest, methods and grants. */
export function definePlugin(runtime: PluginRuntime): () => PluginRuntime {
  return () => runtime;
}
