// A sign-in service on this Mac. "registers" is like ChatGPT's: it gives each sign-in a client ID of its own in the answer, adds fields
// that change, and first gives a pass that is not enough, so a second consent is needed. "plain" is ordinary OAuth with PKCE.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer } from "node:http";

const id = () => randomBytes(12).toString("hex");
export async function signInService(t) {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const codes = new Map();
  const renewals = new Set();
  const revoked = [];
  const seen = { authorize: [], pages: [] };
  const service = { person: "ada", refuse: false, answer: null, codes, renewals, revoked, seen };
  const body = async (req) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    return JSON.parse(text);
  };
  const server = createServer(async (req, res) => {
    const reply = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    try {
      if (req.url === "/key")
        return reply(200, { key: publicKey.export({ format: "pem", type: "spki" }) });
      const input = await body(req);
      if (req.url === "/token") {
        const code = codes.get(input.code);
        codes.delete(input.code);
        const challenge = createHash("sha256").update(input.verifier).digest("base64url");
        if (!code || code.challenge !== challenge || code.redirect !== input.redirect)
          return reply(400, {});
        if (code.client !== input.client) return reply(401, {});
        const renewal = `renewal-${id()}`;
        renewals.add(renewal);
        const claims = Buffer.from(
          JSON.stringify({
            sub: `id-${code.person}`,
            email: `${code.person}@fixture.example`,
            aud: input.client,
          }),
        ).toString("base64url");
        const signature = sign(null, Buffer.from(claims), privateKey).toString("base64url");
        return reply(200, {
          // Longer than one key may be.
          pass: `pass-${"x".repeat(20_000)}`,
          renewal,
          scopes: code.enough ? ["identity", "use"] : ["identity"],
          identity: `${claims}.${signature}`,
        });
      }
      if (req.url === "/renew") {
        if (service.refuse || !renewals.delete(input.renewal)) return reply(400, {});
        const renewal = `renewal-${id()}`;
        renewals.add(renewal);
        return reply(200, { pass: `pass-${id()}`, renewal });
      }
      if (req.url === "/revoke") {
        renewals.delete(input.renewal);
        revoked.push(input.renewal);
        return reply(200, {});
      }
      reply(404, {});
    } catch {
      reply(500, {});
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  service.server = `http://127.0.0.1:${server.address().port}`;
  service.site = "https://login.fixture.example";
  /** What the browser does: the person agrees on the service's page, which sends the browser back to this Mac. */
  service.browser = async (address) => {
    const url = new URL(address);
    const query = url.searchParams;
    seen.authorize.push(url);
    const back = new URL(query.get("redirect_uri"));
    back.searchParams.set("state", query.get("state"));
    if (service.answer) service.answer(back.searchParams);
    else {
      const registers = query.get("client_id") !== "fixed-client";
      const client =
        query.get("client_id") === "new-client" ? `client-${id()}` : query.get("client_id");
      const code = id();
      codes.set(code, {
        client,
        person: service.person,
        challenge: query.get("code_challenge"),
        redirect: query.get("redirect_uri"),
        enough: !registers || query.get("prompt") === "consent",
      });
      back.searchParams.set("code", code);
      if (registers) {
        back.searchParams.set("client_id", client);
        back.searchParams.set(`extra_${id()}`, id());
      }
    }
    seen.back = back;
    seen.pages.push(await (await fetch(back)).text());
  };
  return service;
}
