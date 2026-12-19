// A `fetch` over the phone's native HTTP (URLSession, HttpURLConnection): the web view's own `fetch` meets cross-origin rules, and
// the providers' and the web tools' requests to other sites are not bound by them here. The body arrives as a stream, chunk by chunk.
import type { HttpEvent, FetchStart } from "@jai/mobile-native";
import type { PhoneNative } from "../node/native.ts";

export interface NativeFetchInit {
  method?: string;
  headers?: HeadersInit;
  /** A string or form fields: what the providers send. */
  body?: string | URLSearchParams | null;
  signal?: AbortSignal | null;
  redirect?: "follow" | "manual" | "error";
}

export function createNativeFetch(native: PhoneNative) {
  const streams = new Map<string, (event: HttpEvent) => void>();
  native.on("http", (event: HttpEvent) => streams.get(event.id)?.(event));

  return function nativeFetch(
    input: string | URL,
    { method = "GET", headers, body, signal, redirect = "follow" }: NativeFetchInit = {},
  ): Promise<Response> {
    // As `fetch` does, a request that cannot be made rejects; it does not throw.
    if (signal?.aborted) return Promise.reject(signal.reason);
    let text: string | undefined;
    if (body != null) {
      if (typeof body === "string") text = body;
      else if (body instanceof URLSearchParams) text = body.toString();
      else
        return Promise.reject(new TypeError("nativeFetch takes a string or URLSearchParams body"));
    }
    const id = crypto.randomUUID();
    return new Promise<Response>((resolve, reject) => {
      let controller!: ReadableStreamDefaultController<Uint8Array>;
      let done = false;
      const finish = () => {
        done = true;
        streams.delete(id);
        signal?.removeEventListener("abort", abort);
      };
      const failed = (error: unknown) => {
        if (done) return;
        finish();
        reject(error);
        try {
          controller.error(error);
        } catch {
          // The stream was never started or is closed already.
        }
      };
      const abort = () => {
        void native.call("fetchCancel", { id });
        failed(signal!.reason);
      };
      const stream = new ReadableStream<Uint8Array>({
        start: (c) => void (controller = c),
        cancel: () => {
          finish();
          void native.call("fetchCancel", { id });
        },
      });
      signal?.addEventListener("abort", abort, { once: true });
      streams.set(id, (event) => {
        try {
          handle(event);
        } catch (error) {
          // A response the page cannot make (a header with a character `Headers` refuses) fails the fetch, and stops the native side.
          void native.call("fetchCancel", { id });
          failed(error);
        }
      });
      const handle = (event: HttpEvent) => {
        if (event.kind === "response") {
          if (redirect === "error" && event.status >= 300 && event.status < 400) {
            void native.call("fetchCancel", { id });
            return failed(new TypeError("Unexpected redirect"));
          }
          const empty = [101, 204, 205, 304].includes(event.status);
          resolve(
            new Response(empty ? null : stream, { status: event.status, headers: event.headers }),
          );
        } else if (event.kind === "chunk") {
          controller.enqueue(Uint8Array.from(atob(event.data), (c) => c.charCodeAt(0)));
        } else if (event.kind === "end") {
          finish();
          controller.close();
        } else failed(new TypeError(event.message));
      };
      const start: FetchStart = {
        id,
        url: String(input),
        method,
        headers: Object.fromEntries(new Headers(headers)),
        strict: redirect !== "follow",
        ...(text !== undefined ? { body: text } : {}),
      };
      native.call("fetchStart", start as unknown as Record<string, unknown>).catch(failed);
    });
  };
}
