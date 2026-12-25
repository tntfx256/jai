// A server on this Mac that acts like ChatGPT's sign-in and model list. A new sign-in gets a client ID of its own in the answer,
// the identity is signed, and the first pass lacks the plan until the person agrees a second time. Every token is made up.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer } from "node:http";

const PLAN = "chatgpt.tokens.use.direct";
const ISSUER = "https://auth.openai.com";
const id = () => randomBytes(8).toString("hex");

export async function chatGPTService(t) {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const other = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "key", use: "sig", alg: "RS256" };
  const codes = new Map();
  /** Renewal token → the sign-in it renews. Each works once. */
  const renewals = new Map();
  const service = {
    person: "ada",
    /** Seconds a new pass lasts. */
    lifetime: 3600,
    /** Seconds from now until OpenAI allows a forced renewal. */
    earliest: 3600,
    /** Never give the plan, whatever the person agrees to. */
    noPlan: false,
    /** Changes the signed identity before it is signed. */
    identity: null,
    /** Signs the identity with a key that is not the published one. */
    forge: false,
    refuse: false,
    /** Characters each pass is padded to. The default is longer than one key may be. */
    passLength: 20_000,
    /** Changes what discovery answers. */
    metadata: null,
    /** A path that answers with a redirect to itself elsewhere. */
    redirect: null,
    /** A path that never answers. */
    hang: null,
    /** Holds the browser at the consent page until the returned function is called. `asked` settles when it is there. */
    holdConsent() {
      const arrived = Promise.withResolvers();
      const gate = Promise.withResolvers();
      service.consentGate = { arrived: arrived.resolve, open: gate.promise };
      return {
        asked: arrived.promise,
        release() {
          service.consentGate = null;
          gate.resolve();
        },
      };
    },
    consentGate: null,
    /** Passes the model list turns away. */
    rejected: new Set(),
    renewed: 0,
    last: null,
    authorize: [],
    listed: [],
    /** Holds the next renewals until the returned function is called. `asked` settles when one has arrived. */
    hold() {
      const arrived = Promise.withResolvers();
      const gate = Promise.withResolvers();
      service.gate = { arrived: arrived.resolve, open: gate.promise };
      return {
        asked: arrived.promise,
        release() {
          service.gate = null;
          gate.resolve();
        },
      };
    },
    gate: null,
  };
  const issue = (grant, { nonce } = {}) => {
    const renewal = `renewal-${id()}`;
    renewals.set(renewal, grant);
    const claims = {
      iss: ISSUER,
      aud: grant.client,
      sub: `id-${grant.person}`,
      email: `${grant.person}@fixture.example`,
      exp: Math.floor(Date.now() / 1000) + 600,
      ...(nonce ? { nonce } : {}),
    };
    service.identity?.(claims);
    const signed = [{ alg: "RS256", kid: "key" }, claims]
      .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
      .join(".");
    service.last = {
      // Longer than one key may be.
      access_token: `pass-${id()}-${"x".repeat(service.passLength)}`,
      refresh_token: renewal,
      id_token: `${signed}.${sign("sha256", Buffer.from(signed), service.forge ? other.privateKey : privateKey).toString("base64url")}`,
      token_type: "Bearer",
      expires_in: service.lifetime,
      earliest_refresh_at: Math.floor(Date.now() / 1000) + service.earliest,
      scope: `openid profile email offline_access resource.invoke${grant.plan ? ` ${PLAN}` : ""}`,
    };
    return service.last;
  };
  const server = createServer({ maxHeaderSize: 65_536 }, async (req, res) => {
    const reply = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    try {
      let text = "";
      for await (const chunk of req) text += chunk;
      if (req.url === service.hang) return;
      if (req.url === service.redirect) {
        res.writeHead(307, { location: `/again${req.url}` });
        return res.end();
      }
      req.url = req.url.replace(/^\/again/, "");
      if (req.url === "/.well-known/openid-configuration") {
        const metadata = {
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/api/accounts/authorize`,
          token_endpoint: `${ISSUER}/oauth/token`,
          jwks_uri: `${ISSUER}/jwks`,
        };
        service.metadata?.(metadata);
        return reply(200, metadata);
      }
      if (req.url === "/jwks") return reply(200, { keys: [jwk] });
      if (req.url === "/v1/models") {
        const pass = req.headers.authorization?.slice("Bearer ".length);
        service.listed.push(pass);
        if (service.rejected.has(pass)) return reply(401, { error: { code: "expired" } });
        return reply(200, {
          models: [{ slug: "gpt-fixture", display_name: "Fixture", visibility: "list" }],
        });
      }
      const input = Object.fromEntries(new URLSearchParams(text));
      if (req.url !== "/oauth/token" || input.resource !== "https://api.openai.com/v1")
        return reply(404, {});
      if (input.grant_type === "authorization_code") {
        const code = codes.get(input.code);
        codes.delete(input.code);
        const challenge = createHash("sha256").update(input.code_verifier).digest("base64url");
        if (
          !code ||
          code.challenge !== challenge ||
          code.redirect !== input.redirect_uri ||
          code.grant.client !== input.client_id
        )
          return reply(400, { error: "invalid_grant" });
        return reply(200, issue(code.grant, { nonce: code.nonce }));
      }
      service.renewed++;
      service.gate?.arrived();
      await service.gate?.open;
      const grant = renewals.get(input.refresh_token);
      renewals.delete(input.refresh_token);
      if (service.refuse || !grant || grant.client !== input.client_id)
        return reply(400, { error: "invalid_grant" });
      return reply(200, issue(grant));
    } catch {
      reply(500, {});
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  service.origin = `http://127.0.0.1:${server.address().port}`;
  /** What the browser does when the person agrees: the consent page sends it back to this Mac. */
  service.browser = async (address) => {
    const url = new URL(address);
    const query = url.searchParams;
    service.authorize.push(url);
    service.consentGate?.arrived();
    await service.consentGate?.open;
    const fresh = query.get("client_id") === "dynamic_agent_client";
    const client = fresh ? `client-${id()}` : query.get("client_id");
    const code = id();
    codes.set(code, {
      grant: {
        client,
        person: service.person,
        plan: !service.noPlan && query.get("prompt") === "consent",
      },
      challenge: query.get("code_challenge"),
      redirect: query.get("redirect_uri"),
      nonce: query.get("nonce"),
    });
    const back = new URL(query.get("redirect_uri"));
    back.searchParams.set("state", query.get("state"));
    back.searchParams.set("code", code);
    if (fresh) back.searchParams.set("client_id", client);
    await (await fetch(back)).text();
  };
  return service;
}
