// The slice of `node:http` that `oauth-loopback.ts` uses (a server on 127.0.0.1 that catches the sign-in redirect), over the phone's
// native listener: the page cannot listen, so the native side does and hands each request over.
import { phoneNative } from "./native.ts";

type Handler = (request: { method: string; url: string }, response: Response) => void;
interface Response {
  writeHead(code: number, headers?: Record<string, string>): void;
  end(body?: string): void;
}

const servers = new Map<string, Handler>();
let wired = false;
function wire() {
  if (wired) return;
  wired = true;
  phoneNative().on("loopback", ({ server, request, method, url }) => {
    const handler = servers.get(server);
    if (!handler) return;
    let status = 200;
    let headers: Record<string, string> = {};
    handler(
      { method, url },
      {
        writeHead: (code, given = {}) => {
          status = code;
          headers = given;
        },
        end: (body = "") => {
          void phoneNative().call("respond", {
            request,
            status,
            type: headers["content-type"] || "text/plain",
            body,
          });
        },
      },
    );
  });
}

export function createServer(handler: Handler) {
  let id: string | undefined;
  let port = 0;
  const events = new Map<string, (...args: any[]) => void>();
  const server = {
    on: (name: string, fn: (...args: any[]) => void) => (events.set(name, fn), server),
    once: (name: string, fn: (...args: any[]) => void) => (events.set(name, fn), server),
    listen(_port: number, _host: string, ready: () => void) {
      wire();
      phoneNative()
        .call("listen")
        .then(
          (made) => {
            id = made.server;
            port = made.port;
            servers.set(id!, handler);
            ready();
          },
          (error) => events.get("error")?.(error),
        );
      return server;
    },
    address: () => ({ address: "127.0.0.1", family: "IPv4", port }),
    close() {
      if (!id) return;
      servers.delete(id);
      void phoneNative().call("stopListening", { server: id });
    },
    closeAllConnections() {},
  };
  return server;
}
export default { createServer };
