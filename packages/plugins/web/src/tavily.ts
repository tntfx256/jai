/** Reads the Tavily API key from Settings. It may be sync or async, and can return anything; the callers check the value. */
export type TavilyKeyReader = () => unknown;
type TavilyOperation = "search" | "extract";

const MAX_BYTES = 1024 * 1024;
const endpoints: Record<TavilyOperation, string> = {
  search: "https://api.tavily.com/search",
  extract: "https://api.tavily.com/extract",
};

function deadline(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(30_000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const abortError = () =>
    Error(signal?.aborted ? "Tavily request cancelled." : "Tavily request timed out.");
  // Race key access, the request, and body reads against the same deadline.
  const wait = <T>(action: () => T | PromiseLike<T>) =>
    new Promise<T>((resolve, reject) => {
      if (combined.aborted) return reject(abortError());
      const abort = () => {
        combined.removeEventListener("abort", abort);
        reject(abortError());
      };
      combined.addEventListener("abort", abort, { once: true });
      Promise.resolve()
        .then(() => {
          if (combined.aborted) throw abortError();
          return action();
        })
        .then(
          (value) => {
            combined.removeEventListener("abort", abort);
            resolve(value);
          },
          (error) => {
            combined.removeEventListener("abort", abort);
            reject(error);
          },
        );
    });
  return { combined, abortError, wait };
}

async function readKey(
  getTavilyKey: TavilyKeyReader,
  { combined, abortError, wait }: ReturnType<typeof deadline>,
): Promise<string> {
  let key;
  try {
    key = await wait(getTavilyKey);
  } catch {
    if (combined.aborted) throw abortError();
    throw Error("Unable to read the Tavily key from Settings.");
  }
  if (!key || typeof key !== "string") throw Error("Configure a Tavily key in Settings → Plugins.");
  return key;
}

export async function tavilyKey(
  getTavilyKey: TavilyKeyReader,
  signal?: AbortSignal,
): Promise<string> {
  return readKey(getTavilyKey, deadline(signal));
}

/** Calls Tavily and returns its JSON with the key redacted. The JSON is untrusted, so callers validate what they read from it. */
export async function tavilyRequest(
  operation: TavilyOperation,
  payload: Record<string, unknown>,
  getTavilyKey: TavilyKeyReader,
  signal?: AbortSignal,
  onKey?: (key: string) => void,
  /** Read at each call when not given, so a test or a host that replaces the global one is followed. */
  request: typeof globalThis.fetch = globalThis.fetch,
): Promise<any> {
  const context = deadline(signal);
  const { combined, abortError, wait } = context;
  const key = await readKey(getTavilyKey, context);
  onKey?.(key);
  let response;
  try {
    response = await wait(() =>
      request(endpoints[operation], {
        method: "POST",
        redirect: "error",
        signal: combined,
        headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
        body: JSON.stringify(payload),
      }),
    );
  } catch {
    if (combined.aborted) throw abortError();
    throw Error("Unable to reach Tavily.");
  }
  if (!response.ok) {
    response.body?.cancel().catch(() => {});
    if (response.status === 401 || response.status === 403)
      throw Error("Tavily rejected the API key.");
    if (response.status === 429) throw Error("Tavily rate limit exceeded.");
    throw Error("Tavily request failed.");
  }
  if (!response.body) throw Error("Tavily returned an invalid response.");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await wait(() => reader.read());
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) throw Error("Tavily response exceeds size limit.");
      chunks.push(value);
    }
  } catch {
    if (combined.aborted) throw abortError();
    if (size > MAX_BYTES) throw Error("Tavily response exceeds size limit.");
    throw Error("Tavily returned an invalid response.");
  } finally {
    reader.cancel().catch(() => {});
  }
  try {
    const clean = (value: unknown): unknown =>
      typeof value === "string"
        ? value.split(key).join("[redacted]")
        : Array.isArray(value)
          ? value.map(clean)
          : value && typeof value === "object"
            ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, clean(item)]))
            : value;
    return clean(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    throw Error("Tavily returned an invalid response.");
  }
}
