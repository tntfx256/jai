// A Skills plugin with accounts, as another author would write it: it has only what the public docs promise. The service it signs in to
// is fixtures/sign-in-service.mjs. `mode` in its settings says which of the two kinds of sign-in the service wants.
import { createPublicKey, verify } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const yes = () => true;
const FILE = "accounts.json";
const known = () => (existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : []);
const save = (accounts) => writeFileSync(FILE, JSON.stringify(accounts));
const settings = (host) => host.call("settings.get", null);
const post = async (server, path, body) => {
  const reply = await fetch(server + path, { method: "POST", body: JSON.stringify(body) });
  if (!reply.ok) throw new Error(`the service said ${reply.status}`);
  return reply.json();
};
/** A sign-in can be longer than one key may be, so it is kept in parts. */
async function keep(host, account, tokens) {
  const text = JSON.stringify(tokens);
  const parts = text.match(/[\s\S]{1,16000}/g);
  for (const [index, value] of parts.entries())
    await host.call("secrets.set", { account, key: `sign-in/${index}`, value });
  await host.call("secrets.set", { account, key: "sign-in", value: String(parts.length) });
}
async function kept(host, account) {
  const parts = Number(await host.call("secrets.get", { account, key: "sign-in" }));
  let text = "";
  for (let index = 0; index < parts; index++)
    text += await host.call("secrets.get", { account, key: `sign-in/${index}` });
  return text ? JSON.parse(text) : null;
}
async function identity(server, token, client) {
  const [body, signature] = token.split(".");
  const { key } = await (await fetch(server + "/key")).json();
  const good = verify(
    null,
    Buffer.from(body),
    createPublicKey(key),
    Buffer.from(signature, "base64url"),
  );
  const claims = JSON.parse(Buffer.from(body, "base64url").toString());
  if (!good || claims.aud !== client) throw new Error("the identity is not the service's");
  return claims;
}
async function consent(host, { site, mode }, client, more) {
  const { redirect, state, verifier, challenge } = await host.call(
    "signIn.begin",
    mode === "registers" ? { path: "/auth/callback" } : { host: "localhost" },
  );
  const query = new URLSearchParams({
    client_id: client,
    redirect_uri: redirect,
    response_type: "code",
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    ...more,
  });
  const answer = await host.call("signIn.finish", { url: `${site}/authorize?${query}` });
  if (answer.error) throw new Error(`declined: ${answer.error}`);
  return { answer, redirect, verifier };
}
async function signIn({ id }, { host }) {
  const options = await settings(host);
  if (options.misuse === "begins") {
    const begun = await Promise.all([1, 2, 3].map(() => host.call("signIn.begin", null)));
    writeFileSync("begun.json", JSON.stringify(begun.map(({ redirect }) => redirect)));
    return null;
  }
  if (options.misuse === "tabs") {
    const address = ({ redirect, state }) => ({
      url: `${options.site}/authorize?${new URLSearchParams({ redirect, state })}`,
    });
    const first = host.call("signIn.finish", address(await host.call("signIn.begin", null)));
    const second = host.call("signIn.finish", address(await host.call("signIn.begin", null)));
    const code = await second.catch((error) => error.code);
    writeFileSync("second.txt", code);
    await first;
    return null;
  }
  if (options.misuse === "http") options.site = options.site.replace("https:", "http:");
  const old = id && known().find((account) => account.id === id);
  let client = options.mode === "registers" ? (old?.client ?? "new-client") : "fixed-client";
  let first = await consent(host, options, client, {});
  let tokens;
  for (;;) {
    client = first.answer.client_id ?? client;
    tokens = await post(options.server, "/token", {
      code: first.answer.code,
      verifier: first.verifier,
      redirect: first.redirect,
      client,
    });
    if (tokens.scopes.includes("use")) break;
    first = await consent(host, options, client, { prompt: "consent" });
  }
  const { sub, email } = await identity(options.server, tokens.identity, client);
  if (id && sub !== id) throw new Error("another account came back");
  await keep(host, sub, tokens);
  const others = known().filter((account) => account.id !== sub);
  save([
    ...others.map((account) => ({ ...account, inUse: false })),
    { id: sub, label: email, inUse: true, client },
  ]);
  return null;
}
/** What a real plugin does before each request: renew the pass when it is old. */
async function renewed(host) {
  const { server } = await settings(host);
  const account = known().find((item) => item.inUse);
  if (!account) return "no account";
  const tokens = await kept(host, account.id);
  if (!tokens) return "no key";
  try {
    const next = await post(server, "/renew", { renewal: tokens.renewal });
    if (existsSync("slow.txt")) {
      writeFileSync("renewing.txt", "");
      while (existsSync("slow.txt")) await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await keep(host, account.id, { ...tokens, ...next });
    return `renewed ${account.label}`;
  } catch (error) {
    return `refused ${account.label}: ${error.message}`;
  }
}

export const activate = () => ({
  version: 1,
  hostMethods: "settings.get secrets.get secrets.set signIn.begin signIn.finish".split(" "),
  methods: {
    "account.list": {
      args: yes,
      result: yes,
      run: () => known().map(({ id, label, inUse }) => ({ id, label, inUse })),
    },
    "account.signIn": { args: yes, result: yes, run: signIn },
    "account.use": {
      args: yes,
      result: yes,
      run: ({ id }) => {
        save(known().map((account) => ({ ...account, inUse: account.id === id })));
        return null;
      },
    },
    "account.signOut": {
      args: yes,
      result: yes,
      run: async ({ id }, { host }) => {
        const { server, misuse } = await settings(host);
        if (misuse === "sign-out") throw new Error("my own mistake");
        const tokens = await kept(host, id);
        await post(server, "/revoke", { renewal: tokens.renewal });
        save(known().filter((account) => account.id !== id));
        return null;
      },
    },
    "skills.describe": {
      args: yes,
      result: yes,
      run: async (_args, { host }) => {
        if (existsSync("ask.txt")) {
          const ask = readFileSync("ask.txt", "utf8");
          const answer =
            ask === "renew"
              ? await renewed(host)
              : await host
                  .call(ask, ask === "signIn.begin" ? null : { url: "https://x.example" })
                  .then(
                    () => "allowed",
                    (error) => error.code,
                  );
          writeFileSync("answer.txt", answer);
        }
        return {};
      },
    },
    "skills.select": { args: yes, result: yes, run: () => [] },
  },
});
