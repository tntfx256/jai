// The stand-in server the self-test talks to (run it on the Mac: `pnpm --filter @jai/mobile selftest:server`). It has no CORS headers,
// so the web view's own fetch is refused where the native one is not. The iPhone simulator reaches it on 127.0.0.1; an Android emulator
// through `adb reverse tcp:47814 tcp:47814`.
import { createServer } from "node:http";

export const PORT = 47814;
const stats = { requests: 0, aborted: 0 };

export function start(port = PORT) {
  const server = createServer((request, response) => {
    stats.requests++;
    const url = new URL(request.url, `http://127.0.0.1:${port}`);
    if (url.pathname === "/ping") {
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify({ ok: true }));
    }
    if (url.pathname === "/stream") {
      // n chunks, one every `gap` ms: a reader that gets them apart is streaming, one that gets them together is not.
      const n = Number(url.searchParams.get("n") ?? 5);
      const gap = Number(url.searchParams.get("gap") ?? 300);
      // `type=sse` is what the providers' replies are (server-sent events); the default is plain text.
      const sse = url.searchParams.get("type") === "sse";
      response.writeHead(200, {
        "content-type": sse ? "text/event-stream" : "text/plain",
        "cache-control": "no-store",
      });
      let sent = 0;
      const timer = setInterval(() => {
        response.write(sse ? `data: chunk ${++sent}\n\n` : `chunk ${++sent}\n`);
        if (sent === n) {
          clearInterval(timer);
          response.end();
        }
      }, gap);
      response.on("close", () => {
        if (sent < n) stats.aborted++;
        clearInterval(timer);
      });
      return;
    }
    if (url.pathname === "/redir") {
      response.writeHead(302, { location: "/ping" });
      return response.end();
    }
    if (url.pathname === "/echo") {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            method: request.method,
            type: request.headers["content-type"],
            body: Buffer.concat(chunks).toString(),
          }),
        );
      });
      return;
    }
    if (url.pathname === "/stats") {
      response.writeHead(200, { "content-type": "application/json" });
      return response.end(JSON.stringify(stats));
    }
    // What a provider's sign-in page does at its end: send the browser to the app's loopback address with a code and a state.
    if (url.pathname === "/signin") {
      const target = `http://127.0.0.1:${url.searchParams.get("port")}/?code=selftest&state=abc`;
      response.writeHead(200, { "content-type": "text/html" });
      return response.end(
        `<!doctype html><meta name="viewport" content="width=device-width"><meta http-equiv="refresh" content="2;url=${target}"><p style="font:20px sans-serif">Self-test sign-in page. Returning to the app...</p>`,
      );
    }
    response.writeHead(404);
    response.end();
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await start();
  console.log(`self-test server on 127.0.0.1:${PORT}`);
}
