// The browser half of a sign-in (ChatGPT, and the desktop app's Google and Microsoft): a one-time server on a loopback address, the
// provider's consent page opened in the browser, and the redirect's query checked against the state before the caller reads it. PKCE
// (S256) is used by all. Nothing here sees a token: what the query is turned into is the caller's. All time is real, so a test gives
// `timeoutMs`.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export const random = () => randomBytes(32).toString("base64url");
export const abortError = () => new DOMException("The operation was aborted", "AbortError");
export const checkAbort = (signal?: AbortSignal) => {
  if (signal?.aborted) throw abortError();
};
/** Stops waiting for an asynchronous operation even if its implementation does not honor the supplied signal. */
export function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(abortError());
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}
const equal = (a: string, b: string) => {
  const x = Buffer.from(a),
    y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export const SIGN_IN_TIMEOUT = 300_000;

export type LoopbackRedirect<T> = {
  /** The host the redirect address names. The server listens on 127.0.0.1. */
  redirectHost: "127.0.0.1" | "localhost";
  /** The redirect address's path: "" or "/" for the root. */
  path: string;
  /** A request without a `state` is not the provider's answer: it is turned away and the wait goes on. Otherwise it fails the sign-in. */
  ignoreWithoutState?: boolean;
  authorizeUrl(parts: { redirect: string; state: string; challenge: string }): string;
  /** Turns the redirect's query, its state already checked, into what the sign-in returns. A thrown error is the sign-in's failure. */
  complete(
    parts: { query: URLSearchParams; verifier: string; redirect: string },
    signal?: AbortSignal,
  ): Promise<T>;
  /** The sentences for a state that doesn't match and for no answer in time. */
  mismatch: string;
  timedOut: string;
  /** The words the browser page shows. */
  donePage(result: T): string;
  failedPage: string;
  openExternal?: (url: string) => unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
};

/** A listener that waits for the browser. Whoever opens it closes it, whatever happens. */
export type OpenLoopback<T> = {
  redirect: string;
  state: string;
  verifier: string;
  challenge: string;
  /** Over when the listener is: it closed, its time ran out or it was cancelled. */
  signal: AbortSignal;
  /** Runs `open`, which opens the browser, and waits for its answer. Fails at once when the listener is over. */
  visit(open: () => unknown): Promise<T>;
  close(): void;
};

/** Listens on a loopback address for one answer, for at most five minutes from now. */
export async function openLoopback<T>(
  options: Omit<LoopbackRedirect<T>, "authorizeUrl" | "openExternal">,
): Promise<OpenLoopback<T>> {
  const { redirectHost, path, signal } = options;
  checkAbort(signal);
  const controller = new AbortController();
  const completionSignal = controller.signal;
  const state = random(),
    verifier = random(),
    challenge = createHash("sha256").update(verifier).digest("base64url");
  let server!: Server,
    timer!: ReturnType<typeof setTimeout>,
    onAbort!: () => void,
    handled = false;
  const redirect = () => `http://${redirectHost}:${(server.address() as AddressInfo).port}${path}`;
  // The opener and the local listener may be asynchronous. The end must stop the wait even while either is pending, and always closes
  // the listener: whoever opened it may not be waiting.
  let end!: (error: Error) => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    end = (error) => {
      controller.abort();
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      server.close();
      server.closeAllConnections?.();
      reject(error);
    };
  });
  cancelled.catch(() => {});
  const result = new Promise<T>((resolve, reject) => {
    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (
        req.method !== "GET" ||
        url.pathname !== (path || "/") ||
        (options.ignoreWithoutState && !url.searchParams.has("state"))
      ) {
        res.writeHead(404);
        res.end();
        return;
      }
      if (handled) {
        res.writeHead(409);
        res.end();
        return;
      }
      handled = true;
      try {
        checkAbort(completionSignal);
        if (!equal(url.searchParams.get("state") ?? "", state)) throw new Error(options.mismatch);
        const done = await options.complete(
          { query: url.searchParams, verifier, redirect: redirect() },
          completionSignal,
        );
        checkAbort(completionSignal);
        res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
        res.end(options.donePage(done));
        resolve(done);
      } catch (error) {
        if (!completionSignal.aborted) {
          res.writeHead(400, { "content-type": "text/plain", "cache-control": "no-store" });
          res.end(options.failedPage);
        }
        reject(error);
      }
    });
    server.on("error", reject);
    onAbort = () => end(abortError());
    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(
      () => end(new Error(options.timedOut)),
      options.timeoutMs ?? SIGN_IN_TIMEOUT,
    );
  });
  result.catch(() => {});
  const close = () => end(abortError());
  try {
    const listening = new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        // On the phone the native listener may arrive after cancellation.
        if (completionSignal.aborted) server.close();
        resolve();
      });
    });
    await Promise.race([listening, cancelled]);
    checkAbort(completionSignal);
    return {
      redirect: redirect(),
      state,
      verifier,
      challenge,
      signal: completionSignal,
      async visit(open) {
        if (completionSignal.aborted) return await cancelled;
        await Promise.race([Promise.resolve(open()), cancelled]);
        return await Promise.race([result, cancelled]);
      },
      close,
    };
  } catch (error) {
    close();
    throw error;
  }
}

/** Opens the consent page in the browser and waits for its answer on a loopback address, for at most five minutes. */
export async function loopbackRedirect<T>(options: LoopbackRedirect<T>): Promise<T> {
  const { openExternal, authorizeUrl } = options;
  checkAbort(options.signal);
  if (typeof openExternal !== "function") throw new Error("Opening the browser is unavailable.");
  const loopback = await openLoopback(options);
  try {
    const { redirect, state, challenge } = loopback;
    return await loopback.visit(() => openExternal(authorizeUrl({ redirect, state, challenge })));
  } finally {
    loopback.close();
  }
}
