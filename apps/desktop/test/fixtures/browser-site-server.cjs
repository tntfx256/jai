// The local test site for the browser driver: the pages in browser-site/, served by two listeners on 127.0.0.1 so a page can have
// a same-site frame (the sibling port) and a cross-site one (localhost, a different host). Shared by the capture script and the
// Electron tests. A page may use {{self}}, {{cross}} and {{sibling}}: the origin it was served from, the same server under the
// name `localhost` (another site than 127.0.0.1), and the other port. {{cross2}} and {{cross3}} are the same server under two more
// names (`other.localhost`, and `bücher.localhost` for a host written in Unicode), each its own site again.
//
//   /slow?ms=N     answers a small JSON document after N ms
//   /hang          never answers (until the server closes)
//   /redirect?to=U answers 302 to U (any address, so a test can send a page somewhere it must not go)
//   /silence.wav   two seconds of digital silence: an <audio autoplay> that plays without making a sound
//   /log?text=T    answers 204 and keeps what a page said to its own server: `site.logs` ({ host, text }), so a test can say which
//                  origin it came from (a page in a frame of another site cannot be read by the one around it)
//
// `site.requests` lists every request either listener received, in order ({ method, path }), so a test can say what was never sent.
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "browser-site");

async function startSite() {
  const sockets = new Set();
  const origins = { a: "", b: "" };
  const requests = [];
  const logs = [];
  const handler = (self) => (req, res) => {
    const url = new URL(req.url, "http://x");
    requests.push({ method: req.method, path: url.pathname });
    if (url.pathname === "/slow") {
      setTimeout(
        () => {
          res.setHeader("content-type", "application/json");
          res.end('{"items":["alpha","beta","gamma"]}');
        },
        Number(url.searchParams.get("ms") ?? 1200),
      );
      return;
    }
    if (url.pathname === "/hang") return;
    if (url.pathname === "/log") {
      logs.push({ host: String(req.headers.host), text: url.searchParams.get("text") ?? "" });
      res.statusCode = 204;
      return res.end();
    }
    if (url.pathname === "/redirect") {
      res.statusCode = 302;
      res.setHeader("location", url.searchParams.get("to") ?? "/");
      return res.end();
    }
    if (url.pathname === "/silence.wav") {
      const samples = 8000 * 2;
      const wav = Buffer.alloc(44 + samples * 2);
      wav.write("RIFF", 0);
      wav.writeUInt32LE(36 + samples * 2, 4);
      wav.write("WAVEfmt ", 8);
      wav.writeUInt32LE(16, 16);
      wav.writeUInt16LE(1, 20);
      wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(8000, 24);
      wav.writeUInt32LE(16000, 28);
      wav.writeUInt16LE(2, 32);
      wav.writeUInt16LE(16, 34);
      wav.write("data", 36);
      wav.writeUInt32LE(samples * 2, 40);
      res.setHeader("content-type", "audio/wav");
      return res.end(wav);
    }
    const file = path.join(root, path.basename(url.pathname === "/" ? "index.html" : url.pathname));
    if (!file.startsWith(root) || !fs.existsSync(file)) {
      res.statusCode = 404;
      return res.end("not found");
    }
    const port = new URL(origins.a).port;
    const html = fs
      .readFileSync(file, "utf8")
      .replaceAll("{{self}}", origins[self])
      .replaceAll("{{cross}}", `http://localhost:${port}`)
      .replaceAll("{{cross2}}", `http://other.localhost:${port}`)
      .replaceAll("{{cross3}}", `http://bücher.localhost:${port}`)
      .replaceAll("{{sibling}}", self === "a" ? origins.b : origins.a);
    res.setHeader("content-type", file.endsWith(".js") ? "text/javascript" : "text/html");
    res.end(html);
  };
  const listen = (self) =>
    new Promise((resolve) => {
      const server = http.createServer(handler(self));
      server.on("connection", (socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
      });
      server.listen(0, "127.0.0.1", () => {
        origins[self] = `http://127.0.0.1:${server.address().port}`;
        resolve(server);
      });
    });
  const servers = [await listen("a"), await listen("b")];
  return {
    origin: origins.a,
    sibling: origins.b,
    cross: `http://localhost:${new URL(origins.a).port}`,
    requests,
    logs,
    /** Every page of the site, by file name. */
    pages: () => fs.readdirSync(root).filter((name) => name.endsWith(".html")),
    close() {
      // A hung request keeps a socket open; end them so the server can stop.
      for (const socket of sockets) socket.destroy();
      for (const server of servers) server.close();
    },
  };
}

module.exports = { startSite };
