import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { downloadArtifact } from "../src/download.ts";
import { digest } from "../src/json.ts";

test("configured loopback Marketplace download verifies bytes and never reaches real domain", async () => {
  const body = Buffer.from("fixture artifact");
  const server = createServer((req, res) => {
    if (req.url === "/redirect") res.writeHead(302, { Location: "https://jai.tntfx.io/" }).end();
    else res.end(body);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = new URL("http://127.0.0.1:" + server.address().port);
  let calls = 0;
  const fetcher = (url, options) => {
    calls++;
    assert.equal(url.origin, origin.origin);
    return fetch(url, options);
  };
  try {
    assert.deepEqual(
      await downloadArtifact(
        origin,
        new URL("/artifact", origin),
        body.length,
        digest(body),
        fetcher,
      ),
      body,
    );
    await assert.rejects(
      downloadArtifact(origin, new URL("https://jai.tntfx.io"), body.length, digest(body), fetcher),
    );
    assert.equal(calls, 1);
    await assert.rejects(
      downloadArtifact(origin, new URL("/redirect", origin), body.length, digest(body), fetcher),
    );
    await assert.rejects(
      downloadArtifact(
        origin,
        new URL("/artifact", origin),
        body.length - 1,
        digest(body),
        fetcher,
      ),
    );
    await assert.rejects(
      downloadArtifact(origin, new URL("/artifact", origin), body.length, "a".repeat(64), fetcher),
    );
  } finally {
    server.close();
    await once(server, "close");
  }
});
