// The self-test: every native call the phone has, run on the device against a stand-in server on the Mac
// (scripts/selftest-server.mjs). Launch the app with `-selftest 1` (iPhone) or `--es selftest 1` (Android) for a first run, and with 2
// for a second launch that expects what the first one kept. It reads no account, sends nothing, and uses names of its own.
import { createServer } from "node:http";
import { createEngine, createPhoneTools } from "../entry.ts";
import { phoneContext } from "../host/context.ts";
import {
  configureMedia,
  convertGifToPng,
  fitImage,
  sniffMagicMime,
  TOOL_IMAGE_LIMITS,
} from "@jai/plugin-api/media";
import { createCanvasConvert } from "../native/canvas-convert.ts";
import { createNativeFetch } from "../native/fetch.ts";
import { createSubtleVerifier } from "../host/subtle-verify.ts";
import { setNative, type PhoneNative } from "../node/native.ts";
import {
  acquireSqliteProfile,
  DatabaseSync,
  initSqlite,
  removeSqliteDatabase,
  sqliteFiles,
  wipeSqliteFiles,
} from "../node/sqlite.ts";
import { schemaVersion } from "@jai/engine/schema";
import { createBridgeClient } from "../host/relay.ts";
import type { OfficialChatSnapshot } from "@jai/chat-state/ordered-session";

const SERVER = "http://127.0.0.1:47814";
const GIF = Uint8Array.from(atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"), (c) =>
  c.charCodeAt(0),
);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function selfTest(mode: string, native: PhoneNative, log: (text: string) => void) {
  // A second actual Worker tries the same disposable pool while the first holds its OPFS access handles.
  if (mode === "profile-contender") {
    try {
      await initSqlite({ opfs: true, pool: "jai-selftest" });
      log("CONTENDER unexpectedly acquired the pool");
    } catch {
      log("CONTENDER refused");
    }
    return;
  }
  let failures = 0;
  const check = (ok: boolean, text: string) => {
    if (!ok) failures++;
    log(`${ok ? "PASS" : "FAIL"} ${text}`);
  };
  const step = async (name: string, run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      check(false, `${name}: ${(error as Error).message}`);
    }
  };
  const second = mode === "2";
  const nativeFetch = createNativeFetch(native);
  setNative(native);

  // A first run starts from nothing, so a second launch shows what the first one kept.
  if (!second)
    for (const name of ["selftest:a", "selftest:persist"])
      await native.call("secretDelete", { name });

  await step("sqlite", async () => {
    const started = await initSqlite({ opfs: true, pool: "jai-selftest" });
    if (!second) {
      const had = sqliteFiles().length;
      log(
        `NOTE reset: ${had} files, wipe says ${await wipeSqliteFiles()}, now ${sqliteFiles().length}`,
      );
    }
    log(`NOTE SQLite ${started.version}`);
    const db = new DatabaseSync("/selftest.sqlite");
    db.exec("CREATE TABLE IF NOT EXISTS launches(at INTEGER)");
    db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS notes USING fts5(text)");
    const before = (db.prepare("SELECT count(*) AS n FROM launches").get() as { n: number }).n;
    db.prepare("INSERT INTO launches VALUES(?)").run(Date.now());
    db.prepare("INSERT INTO notes(text) VALUES(?)").run("the ferry leaves at ten");
    const found = (
      db.prepare("SELECT count(*) AS n FROM notes WHERE notes MATCH ?").get("ferry") as {
        n: number;
      }
    ).n;
    check(found >= 1, "SQLite on the origin-private file system: a table, a full-text search");
    check(
      second ? before >= 1 : before === 0,
      `SQLite file ${second ? "survived the restart" : "is new"} (rows from earlier launches: ${before})`,
    );
    db.close();
  });

  await step("profile ownership", async () => {
    const name = "/selftest-future.sqlite";
    await removeSqliteDatabase(name);
    const future = new DatabaseSync(name);
    future.exec(
      "CREATE TABLE evidence(value TEXT); INSERT INTO evidence VALUES('unchanged'); PRAGMA user_version=999999",
    );
    future.close();
    let rejected = false;
    try {
      acquireSqliteProfile(name, schemaVersion)();
    } catch {
      rejected = true;
    }
    check(rejected, "newer schema refused before opening the phone host");
    const read = new DatabaseSync(name, { readOnly: true });
    const row = read.prepare("SELECT value FROM evidence").get() as { value: string };
    const version = read.prepare("PRAGMA user_version").get() as { user_version: number };
    let readOnly = false;
    try {
      read.exec("INSERT INTO evidence VALUES('changed')");
    } catch {
      readOnly = true;
    }
    read.close();
    check(
      readOnly && row.value === "unchanged" && version.user_version === 999999,
      "preflight leaves the OPFS database unchanged and opens read-only",
    );
    await removeSqliteDatabase(name);
    const release = acquireSqliteProfile(name, schemaVersion);
    let locked = false;
    try {
      acquireSqliteProfile(name, schemaVersion)();
    } catch {
      locked = true;
    }
    release();
    check(locked, "a second host in one Worker cannot own the profile");
    const contender = new Worker(self.location.href, { type: "module" });
    try {
      const answer = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("contender timed out")), 10000);
        contender.onmessage = ({ data }) => {
          if (data.type !== "log" || !String(data.text).startsWith("CONTENDER ")) return;
          clearTimeout(timer);
          resolve(String(data.text));
        };
        contender.onerror = () => {
          clearTimeout(timer);
          reject(new Error("contender failed"));
        };
        contender.postMessage({ type: "boot", selftest: "profile-contender" });
      });
      check(answer === "CONTENDER refused", "a second Worker cannot acquire the OPFS pool");
    } finally {
      contender.terminate();
    }
  });

  await step("actual Worker relay recovery", async () => {
    const bounded = async <T>(task: Promise<T>, label: string): Promise<T> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          task,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`${label} timed out`)), 15000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    };
    const start = async () => {
      const worker = new Worker(self.location.href, { type: "module" });
      let client = createBridgeClient((message) => worker.postMessage(message));
      const ready = new Promise<void>((resolve, reject) => {
        worker.onmessage = ({ data }) => {
          if (data.type === "ready") resolve();
          else if (data.type === "failed") reject(new Error(data.message));
          else client.receive(data);
        };
        worker.onerror = () => reject(new Error("Worker failed"));
      });
      worker.postMessage({ type: "boot", selftest: "relay-fixture" });
      try {
        await bounded(ready, "fixture Worker startup");
      } catch (error) {
        worker.terminate();
        throw error;
      }
      return {
        worker,
        get client() {
          return client;
        },
        attach() {
          client = createBridgeClient((message) => worker.postMessage(message));
          return client;
        },
      };
    };
    const first = await start();
    let second: Awaited<ReturnType<typeof start>> | undefined;
    try {
      const initial: { state: OfficialChatSnapshot | null } = { state: null };
      await bounded(
        first.client.recover([], (snapshot) => {
          initial.state = snapshot;
        }),
        "initial snapshot",
      );
      check(
        initial.state !== null,
        "actual Worker negotiates and supplies a fenced initial snapshot",
      );
      const chat = await first.client.bridge.createChat("Worker recovery fixture");
      let sawDelta = false;
      const delta = new Promise<void>((resolve) =>
        first.client.onChange((change) => {
          if (
            change.kind === "chat" &&
            change.event.type === "delta" &&
            change.event.chatId === chat.id
          ) {
            sawDelta = true;
            resolve();
          }
        }),
      );
      const pending = first.client.bridge
        .send(chat.id, "slow worker recovery", "scripted:model")
        .then(
          () => null,
          (error) => error as { code?: string },
        );
      await bounded(delta, "streamed delta");
      first.client.lost();
      const detachError = await bounded(pending, "detached send rejection");
      const attached = first.attach();
      const afterDetach: { state: OfficialChatSnapshot | null } = { state: null };
      await bounded(
        attached.recover([chat.id], (snapshot) => {
          afterDetach.state = snapshot;
        }),
        "reattached snapshot",
      );
      const stillRunning = afterDetach.state?.chats.find((entry) => entry.id === chat.id);
      check(
        sawDelta &&
          detachError?.code === "OUTCOME_UNKNOWN" &&
          Boolean(stillRunning?.messages.some((message) => message.status === "streaming")),
        "detaching leaves the actual Worker running and rejects pending send as OUTCOME_UNKNOWN",
      );
      const lostChat = await attached.bridge.createChat("Worker loss fixture");
      const nextDelta = new Promise<void>((resolve) =>
        attached.onChange((change) => {
          if (
            change.kind === "chat" &&
            change.event.type === "delta" &&
            change.event.chatId === lostChat.id
          )
            resolve();
        }),
      );
      const lostPending = attached.bridge
        .send(lostChat.id, "slow worker loss", "scripted:model")
        .then(
          () => null,
          (error) => error as { code?: string },
        );
      await bounded(nextDelta, "Worker-loss streamed delta");
      first.worker.terminate();
      attached.lost();
      const lossError = await bounded(lostPending, "lost Worker send rejection");
      check(
        lossError?.code === "OUTCOME_UNKNOWN",
        "actual Worker loss rejects pending send as OUTCOME_UNKNOWN",
      );
      // Termination releases the OPFS pool asynchronously in WebKit.
      await sleep(500);
      second = await start();
      const afterLoss: { state: OfficialChatSnapshot | null } = { state: null };
      await bounded(
        second.client.recover([lostChat.id], (snapshot) => {
          afterLoss.state = snapshot;
        }),
        "restored snapshot",
      );
      const restored = afterLoss.state?.chats.find((entry) => entry.id === lostChat.id);
      check(
        Boolean(restored?.messages.some((message) => message.status === "interrupted")) &&
          restored?.messages.filter(
            (message) => message.role === "user" && message.content === "slow worker loss",
          ).length === 1,
        "new Worker snapshots one admitted user message and the interrupted reply without retry",
      );
    } finally {
      first.client.lost();
      first.worker.terminate();
      second?.client.lost();
      second?.worker.terminate();
    }
  });

  await step("engine", async () => {
    const route = { id: "selftest", provider: "test", account: "a", model: "model" };
    const tools = createPhoneTools({ fetch: nativeFetch as unknown as typeof globalThis.fetch });
    const names = tools.snapshot().map((binding: any) => binding.definition.name);
    check(
      ["web_search", "web_fetch", "calendar_read", "ask_user"].every((name) =>
        names.includes(name),
      ) && !["bash", "read_file", "browser", "skill_read"].some((name) => names.includes(name)),
      `the phone's tools: ${names.length}, with the web and calendar tools and without the shell, files and browser`,
    );
    const transport = {
      async run(request: any) {
        if (request.purpose) return "{}";
        return `echo: ${request.messages.findLast((m: any) => m.role === "user")?.content ?? ""}`;
      },
    };
    const engine = createEngine({
      dbPath: "/selftest-engine.sqlite",
      routes: [route],
      toolRegistry: tools,
      knowledgeRoot: null,
      spillRoot: null,
      attachmentRoot: null,
      logsRoot: null,
      transport,
      ...phoneContext(transport),
    } as any);
    const before = engine.listChatSummaries().length;
    const chat = engine.createChat(undefined);
    await engine.send(chat.id, "hello phone", route.id);
    await engine.whenIdle();
    const messages = engine.getChat(chat.id).messages;
    check(
      messages.some((m: any) => m.role === "assistant" && m.content === "echo: hello phone"),
      "the engine ran a scripted turn and stored it",
    );
    check(
      second ? before >= 1 : before === 0,
      `the engine's database ${second ? "survived the restart" : "is new"} (chats from earlier launches: ${before})`,
    );
    engine.close();
  });

  await step("fetch", async () => {
    const ping = await nativeFetch(`${SERVER}/ping`);
    check((await ping.json()).ok === true, "a native GET reaches the server");
    const form = await (
      await nativeFetch(`${SERVER}/echo`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ a: "1 2", b: "&" }),
      })
    ).json();
    check(
      form.body === "a=1+2&b=%26" && form.type === "application/x-www-form-urlencoded",
      "a form POST arrives as sent",
    );
    check(
      await nativeFetch(`${SERVER}/redir`, { redirect: "error" }).then(
        () => false,
        () => true,
      ),
      "redirect: 'error' refuses a redirect",
    );
    check(
      (await (await nativeFetch(`${SERVER}/redir`)).json()).ok === true,
      "a redirect is followed by default",
    );

    // A reply as the providers' are: server-sent events, a small piece every 300 ms. Plain text is run too, and only reported.
    for (const type of ["sse", "text"]) {
      const arrivals: number[] = [];
      const response = await nativeFetch(`${SERVER}/stream?n=5&gap=300&type=${type}`);
      const text: string[] = [];
      const began = Date.now();
      for await (const chunk of response.body as any) {
        arrivals.push(Date.now() - began);
        text.push(new TextDecoder().decode(chunk));
      }
      const span = arrivals.at(-1)! - arrivals[0]!;
      const streamed = arrivals.length >= 3 && span > 800;
      const whole = text.join("").match(/chunk \d/g)?.length === 5;
      if (type === "sse") {
        check(whole, "the streamed body is whole");
        check(
          streamed,
          `server-sent events arrive as they are sent: ${arrivals.length} reads over ${span} ms, not at once`,
        );
      } else log(`NOTE plain text: ${arrivals.length} reads over ${span} ms`);
    }

    const before = await (await nativeFetch(`${SERVER}/stats`)).json();
    const controller = new AbortController();
    const slow = await nativeFetch(`${SERVER}/stream?n=50&gap=200&type=sse`, {
      signal: controller.signal,
    });
    const reader = slow.body!.getReader();
    await reader.read();
    controller.abort(new Error("stop"));
    check(
      await reader.read().then(
        () => false,
        (error) => /stop/.test(String(error)),
      ),
      "an aborted fetch rejects its reader",
    );
    await sleep(800);
    const after = await (await nativeFetch(`${SERVER}/stats`)).json();
    check(
      after.aborted > before.aborted,
      "the abort reached the server (the connection was closed)",
    );

    const blocked = await fetch(`${SERVER}/ping`).then(
      () => "reached",
      () => "blocked",
    );
    log(`NOTE the web view's own fetch to the same address: ${blocked}`);
  });

  await step("secrets", async () => {
    const get = async (name: string) =>
      (await native.call("secretGet", { name })).value as string | undefined;
    if (second) {
      check((await get("selftest:persist")) === "kept", "a secret survived the restart");
      await native.call("secretDelete", { name: "selftest:persist" });
      check((await get("selftest:persist")) === undefined, "and is erased by delete");
      return;
    }
    check((await get("selftest:a")) === undefined, "a secret that was never set reads as nothing");
    await native.call("secretSet", { name: "selftest:a", value: "v1" });
    check((await get("selftest:a")) === "v1", "a secret is stored and read back");
    await native.call("secretSet", { name: "selftest:a", value: "v2 é 你" });
    check(
      (await get("selftest:a")) === "v2 é 你",
      "it is overwritten, and text outside ASCII is kept",
    );
    await native.call("secretDelete", { name: "selftest:a" });
    check((await get("selftest:a")) === undefined, "a deleted secret reads as nothing");
    await native.call("secretSet", { name: "selftest:persist", value: "kept" });
  });

  await step("loopback", async () => {
    const seen: string[] = [];
    const server = createServer((request: any, response: any) => {
      seen.push(request.url);
      response.writeHead(200, { "content-type": "text/html" });
      response.end("<p>back in the app</p>");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const answer = await (await nativeFetch(`http://127.0.0.1:${port}/?code=1`)).text();
    check(
      answer === "<p>back in the app</p>" && seen[0] === "/?code=1",
      `a listener on 127.0.0.1:${port} hands a request over and answers it`,
    );
    server.close();
    await sleep(200);
    check(
      await nativeFetch(`http://127.0.0.1:${port}/`).then(
        () => false,
        () => true,
      ),
      "a closed listener refuses connections",
    );
  });

  await step("browser", async () => {
    const got = new Promise<string>((resolve) => {
      const server = createServer((request: any, response: any) => {
        response.writeHead(200, { "content-type": "text/html" });
        response.end("<p style='font:20px sans-serif'>Signed in. You can go back to JAI.</p>");
        resolve(request.url);
        setTimeout(() => server.close(), 500);
      });
      server.listen(0, "127.0.0.1", () => {
        void native.call("openBrowser", {
          url: `${SERVER}/signin?port=${(server.address() as { port: number }).port}`,
        });
      });
    });
    const url = await Promise.race([got, sleep(30000).then(() => "")]);
    check(
      url.includes("code=selftest") && url.includes("state=abc"),
      "the sign-in browser opened and its redirect reached the app's listener",
    );
    await native.call("closeBrowser");
  });

  await step("canvas", async () => {
    configureMedia({ convert: createCanvasConvert() });
    const canvas = new OffscreenCanvas(3000, 2000);
    const context = canvas.getContext("2d")!;
    // Many small rectangles of random colours: a dense picture, which a PNG at 2048 px does not fit in 1 MB.
    for (let i = 0; i < 40000; i++) {
      context.fillStyle = `rgb(${(Math.random() * 256) | 0},${(Math.random() * 256) | 0},${(Math.random() * 256) | 0})`;
      context.fillRect(
        Math.random() * 3000,
        Math.random() * 2000,
        4 + Math.random() * 40,
        4 + Math.random() * 40,
      );
    }
    const source = new Uint8Array(
      await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer(),
    );
    check(
      source.byteLength > TOOL_IMAGE_LIMITS.maxBytes,
      `a ${source.byteLength}-byte PNG of 3000 x 2000 is too large to send`,
    );
    const fitted = await fitImage(source);
    check(
      fitted.bytes.byteLength <= TOOL_IMAGE_LIMITS.maxBytes &&
        Math.max(fitted.width, fitted.height) <= 2048,
      `fitImage made it ${fitted.width} x ${fitted.height}, ${fitted.mimeType}, ${fitted.bytes.byteLength} bytes (the limits: ${TOOL_IMAGE_LIMITS.maxBytes} bytes, 2048 px)`,
    );
    check(
      sniffMagicMime(Buffer.from(fitted.bytes)) === fitted.mimeType,
      "and what it made is that kind of picture",
    );
    check(
      sniffMagicMime(Buffer.from(await convertGifToPng(GIF))) === "image/png",
      "a GIF is converted to a PNG",
    );
    // A JPEG as the source, both ways.
    const convert = createCanvasConvert();
    const jpeg = await convert({
      bytes: source,
      mimeType: "image/png",
      to: "image/jpeg",
      quality: 82,
      maxEdge: 1024,
    });
    check(
      !!jpeg && sniffMagicMime(Buffer.from(jpeg)) === "image/jpeg",
      "a PNG is made a JPEG of at most 1024 px",
    );
    const back = jpeg && (await convert({ bytes: jpeg, mimeType: "image/jpeg", to: "image/png" }));
    check(
      !!back && sniffMagicMime(Buffer.from(back)) === "image/png",
      "and that JPEG is made a PNG again",
    );
    configureMedia({});
  });

  await step("subtle", async () => {
    // For P5 (the ChatGPT token check): whether this web view verifies the signatures a sign-in token carries.
    const data = new TextEncoder().encode("header.payload");
    const ec = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);
    const signature = await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      ec.privateKey,
      data,
    );
    log(
      `NOTE crypto.subtle ES256 verify: ${await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, ec.publicKey, signature, data)}`,
    );
    const rsa = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const rsaSignature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", rsa.privateKey, data);
    log(
      `NOTE crypto.subtle RS256 verify: ${await crypto.subtle.verify("RSASSA-PKCS1-v1_5", rsa.publicKey, rsaSignature, data)}`,
    );
  });

  await step("identity verifier", async () => {
    // P5: the verifier the phone ships (src/host/subtle-verify.ts) on keys shaped as a JWKS publishes them (kty, kid, alg, use), good and
    // tampered, for both algorithms ChatGPT's sign-in token can carry. No account is read.
    const verify = createSubtleVerifier();
    const data = new TextEncoder().encode("header.payload");
    const jwks = async (key: CryptoKey, alg: "RS256" | "ES256") =>
      ({
        ...(await crypto.subtle.exportKey("jwk", key)),
        kid: "selftest",
        alg,
        use: "sig",
      }) as never;
    const ec = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ]);
    const rsa = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const cases = [
      ["ES256", ec, { name: "ECDSA", hash: "SHA-256" }],
      ["RS256", rsa, { name: "RSASSA-PKCS1-v1_5" }],
    ] as const;
    for (const [alg, pair, algorithm] of cases) {
      const signature = new Uint8Array(await crypto.subtle.sign(algorithm, pair.privateKey, data));
      const key = await jwks(pair.publicKey, alg);
      const bad = signature.slice();
      bad[3] ^= 1;
      check(
        await verify({ alg, key, data, signature }),
        `${alg}: the shipped verifier accepts a good signature`,
      );
      check(
        !(await verify({ alg, key, data, signature: bad })),
        `${alg}: and refuses a tampered one`,
      );
      check(
        !(await verify({ alg, key, data: new TextEncoder().encode("header.other"), signature })),
        `${alg}: and refuses other text`,
      );
    }
  });

  log(`SELFTEST DONE mode=${mode} failures=${failures}`);
}
