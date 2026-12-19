import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  LocalRetriever,
  LocalEmbeddings,
  chunkText,
  CHUNK_CHARS,
  CHUNK_OVERLAP,
  splitFocus,
} from "../src/retrieval.ts";
import {
  ftsFocusQuery,
  ftsQuery,
  identifierParts,
  normalizeText,
  rrf,
} from "../../plugin-api/src/fts.ts";

function open() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE chats(id TEXT PRIMARY KEY)");
  for (const id of ["chat", "other"]) db.prepare("INSERT INTO chats(id) VALUES(?)").run(id);
  return db;
}
const msg = (id, role, content) => ({ id, role, content, status: "complete" });
// A vector for each text from keyword rules, in one call per batch.
const embedder = (rules = []) => {
  const calls = [];
  const vector = (text) => {
    const v = rules.map(([pattern]) => (pattern.test(text) ? 1 : 0));
    return v.some(Boolean) ? v : rules.map(() => 0).concat(1);
  };
  return {
    calls,
    embed() {
      throw new Error("embed must not be used when embedMany exists");
    },
    embedMany: (texts) => {
      calls.push(texts);
      return texts.map((text) => ({ backend: "test", vector: vector(text) }));
    },
  };
};
const none = embedder(); // every text gets the same vector, so vectors alone cannot tell turns apart
const recall = async (retriever, messages, focus, chat = "chat") =>
  (await retriever.retrieve({ chatId: chat, messages, focus })).messages.map((m) => m.content);

test("chunkText cuts long text into overlapping pieces that cover it, and leaves short text whole", () => {
  assert.deepEqual(chunkText(""), []);
  assert.deepEqual(chunkText("short"), ["short"]);
  const text = Array.from({ length: 900 }, (_, i) => `word${i}`).join(" ") + ".";
  const chunks = chunkText(text);
  assert.ok(chunks.length > 3);
  assert.ok(
    chunks.every(
      (c) => (c.length <= CHUNK_CHARS && c.length > CHUNK_CHARS / 2) || c === chunks.at(-1),
    ),
  );
  for (let i = 1; i < chunks.length; i++) {
    const tail = chunks[i - 1].slice(-CHUNK_OVERLAP / 2);
    assert.ok(
      chunks[i].includes(tail.trim().split(" ").at(-1)),
      "a piece starts inside the end of the one before",
    );
  }
  assert.ok(text.startsWith(chunks[0]) && text.endsWith(chunks.at(-1)));
  for (const word of ["word0", "word450", "word899"])
    assert.ok(chunks.some((c) => c.includes(word)));
  assert.equal(chunkText("x ".repeat(200_000)).length, 40);
  const emoji = "😀".repeat(2000);
  assert.ok(
    chunkText(emoji).every((c) => !/[\ud800-\udbff]$/.test(c) && !/^[\udc00-\udfff]/.test(c)),
  );
});

test("full-text helpers fold Turkish, Persian and identifiers in linear time", () => {
  assert.equal(normalizeText("İSTANBUL"), "istanbul");
  assert.equal(
    normalizeText("YAZILIM IĞDIR yazılım ığdır"),
    "yazilim igdir yazilim igdir".replace(/g/g, "ğ"),
  );
  assert.equal(normalizeText("YAZILIM"), normalizeText("yazılım"));
  assert.equal(normalizeText("برنامه\u200cی"), "برنامه ی");
  assert.equal(normalizeText("بايگانى"), normalizeText("بایگانی"));
  assert.equal(
    identifierParts("parseConfigFile HTTPServer snake_case utf8"),
    "parse Config File HTTP Server utf 8",
  );
  // Linear-time acronym split: 64k uppercase characters must finish quickly without quadratic backtracking.
  const t0 = Date.now();
  assert.equal(identifierParts("A".repeat(64_000)), "");
  assert.ok(Date.now() - t0 < 500);
  assert.equal(ftsQuery("!!! ... ??"), null);
  assert.equal(ftsQuery("Kitap ve the and for"), '"kitap"* OR "ve" OR "the" OR "and" OR "for"');
  assert.match(ftsQuery("parseConfig"), /"parseconfig"\* OR .*"parse"\* OR "config"\*/);
  assert.equal(ftsQuery("a b c d e f", 3), '"a" OR "b" OR "c"');
  // Prioritized focus query preserves short request terms ("fix", "redis", "bug", "api") even with 80 long assistant words.
  const assistantNoise = Array.from(
    { length: 80 },
    (_, i) => `supercalifragilisticexpialidocious${i}`,
  ).join(" ");
  const focusQ = ftsFocusQuery("fix the redis bug in the API", assistantNoise, () => 1, 16);
  for (const term of ['"fix"', '"redis"*', '"bug"', '"api"'])
    assert.ok(focusQ.includes(term), term);
  assert.ok(
    rrf([
      ["a", "b"],
      ["b", "c"],
    ]).get("b") >
      rrf([
        ["a", "b"],
        ["b", "c"],
      ]).get("a"),
  );
});

test("a fact in the tail of a long message is found by full-text search when vectors cannot tell the turns apart", async () => {
  const db = open(),
    retriever = new LocalRetriever(db, { embeddings: none, maxTurns: 1 });
  const filler = Array.from({ length: 450 }, (_, i) => `filler${i % 50}`).join(" ");
  const messages = [
    msg("a", "user", `${filler} finally the rotation script is vaultctl rotate --all`),
    msg("b", "assistant", "noted"),
    msg("c", "user", "what about the garden"),
    msg("d", "assistant", "flowers are fine"),
    msg("e", "user", "lunch plans"),
  ];
  assert.deepEqual(await recall(retriever, messages, "how do we rotate with vaultctl"), [
    messages[0].content,
    "noted",
  ]);
  assert.ok(
    db.prepare("SELECT count(*) AS n FROM retrieval_chunks WHERE message_id=?").get("a").n >= 3,
  );
});

test("vectors recall a turn that shares no word with the focus", async () => {
  const db = open(),
    retriever = new LocalRetriever(db, {
      embeddings: embedder([[/car|vehicle|automobile/i], [/garden/i]]),
      maxTurns: 1,
    });
  const messages = [
    msg("a", "user", "my automobile is slow"),
    msg("b", "user", "the garden is green"),
    msg("c", "user", "hello"),
  ];
  assert.deepEqual(await recall(retriever, messages, "car trouble"), ["my automobile is slow"]);
});

test("Reciprocal Rank Fusion prefers the turn both rankings like over two single-ranking winners", async () => {
  const embeddings = {
    embed() {
      throw new Error("unused");
    },
    embedMany: (texts) =>
      texts.map((text) => ({
        backend: "test",
        vector: text.startsWith("alpha beta")
          ? [1, 0, 0]
          : text === "alpha quux"
            ? [0.8, 0.6, 0]
            : text === "unrelated words"
              ? [1, 0, 0]
              : [0, 1, 0],
      })),
  };
  const retriever = new LocalRetriever(open(), { embeddings, maxTurns: 1 });
  const messages = [
    msg("a", "user", "alpha alpha beta beta zzz"),
    msg("b", "user", "alpha quux"),
    msg("c", "user", "unrelated words"),
    msg("d", "user", "tail"),
  ];
  // Full text ranks a, then b; vectors rank c, then b; b is in both lists. (The focus "alpha beta" has the vector [1,0,0].)
  assert.deepEqual(await recall(retriever, messages, "alpha beta"), ["alpha quux"]);
});

test("Turkish suffixes and the dotted capital I match", async () => {
  const retriever = new LocalRetriever(open(), { embeddings: none, maxTurns: 1 });
  const messages = [
    msg("a", "user", "Üretim dağıtımları sırasında veritabanı yedeklerini kontrol ediyoruz"),
    msg("b", "user", "İSTANBUL ofisi için bilet"),
    msg("c", "user", "selam"),
    msg("d", "user", "son"),
  ];
  assert.deepEqual(await recall(retriever, messages, "dağıtım yedek"), [messages[0].content]);
  assert.deepEqual(await recall(retriever, messages, "istanbul"), [messages[1].content]);
});

test("Persian words match across the zero-width non-joiner and the Arabic forms of yeh", async () => {
  const retriever = new LocalRetriever(open(), { embeddings: none, maxTurns: 1 });
  const messages = [
    msg("a", "user", "تنظیمات استقرار برنامه\u200cی سرور را بررسی کردیم"),
    msg("b", "user", "فایل بایگانی شده را پاک کن"),
    msg("c", "user", "سلام"),
    msg("d", "user", "پایان"),
  ];
  assert.deepEqual(await recall(retriever, messages, "استقرار"), [messages[0].content]);
  assert.deepEqual(await recall(retriever, messages, "برنامه"), [messages[0].content]);
  assert.deepEqual(await recall(retriever, messages, "بايگاني"), [messages[1].content]);
});

test("code identifiers match by whole name and by the words inside them", async () => {
  const retriever = new LocalRetriever(open(), { embeddings: none, maxTurns: 1 });
  const messages = [
    msg("a", "user", "call parseConfigFile(path) before start"),
    msg("b", "user", "set MAX_RETRY_COUNT to 5 in env"),
    msg("c", "user", "plain chat"),
    msg("d", "user", "end"),
  ];
  assert.deepEqual(await recall(retriever, messages, "parseConfigFile"), [messages[0].content]);
  assert.deepEqual(await recall(retriever, messages, "config file parsing"), [messages[0].content]);
  assert.deepEqual(await recall(retriever, messages, "retry count"), [messages[1].content]);
  assert.deepEqual(await recall(retriever, messages, "max_retry_count"), [messages[1].content]);
});

test("messages are embedded in batches, with the focus in the last batch, and never one call per message", async () => {
  const embeddings = embedder([[/never/]]),
    retriever = new LocalRetriever(open(), { embeddings });
  const messages = Array.from({ length: 40 }, (_, i) =>
    msg(`m${i}`, i % 2 ? "assistant" : "user", `message ${i}`),
  );
  await retriever.retrieve({ chatId: "chat", messages, focus: "the focus" });
  assert.equal(embeddings.calls.length, 2);
  assert.deepEqual(
    embeddings.calls.map((c) => c.length),
    [32, 9],
  );
  assert.equal(embeddings.calls[1].at(-1), "the focus");
  // Indexed messages are not embedded again; only the focus is.
  await retriever.retrieve({ chatId: "chat", messages, focus: "another focus" });
  assert.deepEqual(embeddings.calls.slice(2), [["another focus"]]);
  // A long message adds its pieces to the batch.
  const long = msg("long", "user", "lorem ipsum ".repeat(500));
  await retriever.index("chat", [...messages, long]);
  assert.equal(embeddings.calls.length, 4);
  assert.ok(
    embeddings.calls[3].length > 3 && embeddings.calls[3].every((t) => t.length <= CHUNK_CHARS),
  );
});

test("an embedder without embedMany still works, one text at a time", async () => {
  const seen = [],
    embeddings = {
      embed: (text) => {
        seen.push(text);
        return { backend: "test", vector: [/garden/.test(text) ? 1 : 0, 1] };
      },
    };
  const retriever = new LocalRetriever(open(), { embeddings, maxTurns: 1 });
  const messages = [msg("a", "user", "garden"), msg("b", "user", "zebra")];
  assert.deepEqual(await recall(retriever, messages, "garden"), ["garden"]);
  assert.deepEqual(seen, ["garden", "zebra", "garden"]);
});

test("other chats, tools, unfinished and excluded messages are neither indexed nor recalled", async () => {
  const db = open(),
    retriever = new LocalRetriever(db, { embeddings: none, maxTurns: 3 });
  await retriever.index("other", [msg("x", "user", "secretword elsewhere")]);
  const messages = [
    msg("a", "user", "secretword here"),
    { id: "t", role: "tool", content: "secretword tool", status: "complete" },
    { id: "s", role: "assistant", content: "secretword partial", status: "streaming" },
    msg("b", "user", "secretword excluded"),
    msg("c", "user", "now"),
  ];
  const result = await retriever.retrieve({
    chatId: "chat",
    messages,
    focus: "secretword",
    excludeIds: ["b"],
  });
  assert.ok(result.messages.some((m) => m.content === "secretword here"));
  assert.ok(!result.messages.some((m) => /elsewhere|tool|partial|excluded/.test(m.content)));
  for (const table of ["retrieval_chunks", "chunk_embeddings"])
    assert.equal(
      db.prepare(`SELECT count(*) AS n FROM ${table} WHERE message_id IN ('t','s')`).get().n,
      0,
    );
});

test("concurrent indexing does not duplicate pieces, and a deleted chat is not indexed or kept", async () => {
  const db = open(),
    retriever = new LocalRetriever(db, { embeddings: none });
  const messages = [msg("a", "user", "one"), msg("b", "assistant", "two")];
  await Promise.all([retriever.index("chat", messages), retriever.index("chat", messages)]);
  assert.equal(db.prepare("SELECT count(*) AS n FROM retrieval_chunks").get().n, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM chunk_embeddings").get().n, 2);
  db.prepare("DELETE FROM chats WHERE id='other'").run();
  await retriever.index("other", [msg("z", "user", "late")]);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM chunk_embeddings WHERE chat_id='other'").get().n,
    0,
  );
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM retrieval_chunks WHERE chat_id='other'").get().n,
    0,
  );
  db.prepare("DELETE FROM chats WHERE id='chat'").run();
  new LocalRetriever(db, { embeddings: none });
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM chunk_embeddings").get().n +
      db.prepare("SELECT count(*) AS n FROM retrieval_chunks").get().n,
    0,
  );
});

test("without FTS5 the retriever ranks by vectors alone", async () => {
  const retriever = new LocalRetriever(open(), { embeddings: embedder([[/garden/]]), maxTurns: 1 });
  retriever.fts = false;
  assert.deepEqual(
    await recall(retriever, [msg("a", "user", "garden talk"), msg("b", "user", "zebra")], "garden"),
    ["garden talk"],
  );
});

test("indexed recent turns beyond 200 chunks do not crowd out candidate turns, and context focus labels/filler do not drop trailing keywords", async () => {
  const db = open(),
    retriever = new LocalRetriever(db, { embeddings: none, maxTurns: 1 });
  const filler = Array.from({ length: 50 }, (_, i) => `filler${i}`).join(" ");
  const recentLong = Array.from({ length: 8 }, (_, i) =>
    msg(
      `r${i}`,
      i % 2 ? "assistant" : "user",
      Array.from({ length: 30 }, () => "vaultctl rotate ".repeat(60)).join("\n"),
    ),
  );
  const candidates = [
    msg("old-hit", "user", "use vaultctl rotate for secrets"),
    msg("old-miss", "user", "there format android"),
  ];
  await retriever.index("chat", [...candidates, ...recentLong]);
  assert.ok(
    db.prepare("SELECT count(*) AS n FROM retrieval_chunks WHERE chat_id=?").get("chat").n > 200,
  );
  const focus = `user (latest request): ${filler} vaultctl\nbrief: context\nevent (not from the user): rotate\nassistant: the and for`;
  assert.deepEqual(await recall(retriever, candidates, focus), ["use vaultctl rotate for secrets"]);
  // 3-char ASCII words ("the", "and", "for") do not wildcard-match "there", "android", "format".
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM retrieval_chunks WHERE retrieval_chunks MATCH ? AND message_id='old-miss'",
      )
      .get(ftsQuery("the and for")).n,
    0,
  );
});

test("LocalEmbeddings starts one helper for a whole batch and falls back to lexical vectors per text", async (t) => {
  const cacheDir = mkdtempSync(join(tmpdir(), "jai-emb-test-"));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  const runs = [];
  const run = (output) => async (command, args, input) => {
    runs.push({ command, input });
    return command === "/usr/bin/swiftc" ? { status: 0, output: "" } : { status: 0, output };
  };
  const embeddings = new LocalEmbeddings({
    run: run("[[1,2],null,[3]]"),
    platform: "darwin",
    cacheDir,
  });
  const result = await embeddings.embedMany(["a", "b", "c"]);
  assert.deepEqual(
    result.map((e) => e.backend),
    ["macos-natural-language", "lexical-fallback", "macos-natural-language"],
  );
  assert.deepEqual(result[0].vector, [1, 2]);
  const helper = runs.filter((r) => r.command !== "/usr/bin/swiftc");
  assert.equal(helper.length, 1);
  assert.deepEqual(JSON.parse(helper[0].input), ["a", "b", "c"]);
  // Each text sent to the helper is capped at 12,000 characters without splitting a surrogate pair.
  await embeddings.embedMany(["z".repeat(15_000)]);
  assert.equal(JSON.parse(runs.at(-1).input)[0].length, 12_000);
  await embeddings.embedMany(["a".repeat(11_999) + "😀"]);
  assert.equal(JSON.parse(runs.at(-1).input)[0].length, 11_999);
  // Language-tagged entries produce per-language macos-natural-language:<lang> backend tags.
  const tagged = new LocalEmbeddings({
    run: run('[{"language":"en","vector":[1,2]},null]'),
    platform: "darwin",
    cacheDir,
  });
  const langRes = await tagged.embedMany(["english", ""]);
  assert.deepEqual(
    langRes.map((e) => e.backend),
    ["macos-natural-language:en", "lexical-fallback"],
  );
  assert.equal(langRes[0].failed, undefined);
  assert.deepEqual(await embeddings.embedMany([]), []);
  // Garbage output, a short array and a failing helper mark items failed so the retriever can retry them later.
  for (const output of ["not json", "null", "[]"]) {
    const bad = new LocalEmbeddings({ run: run(output), platform: "darwin", cacheDir });
    const res = await bad.embedMany(["a", "b"]);
    assert.deepEqual(
      res.map((e) => e.backend),
      ["lexical-fallback", "lexical-fallback"],
    );
    assert.ok(res.every((e) => e.failed === true));
  }
  assert.equal(
    (
      await new LocalEmbeddings({
        run: async () => ({ status: 1, output: "" }),
        platform: "darwin",
        cacheDir,
      }).embed("x")
    ).backend,
    "lexical-fallback",
  );
});

test("oversized long turns return a bounded centered excerpt, never crowd out short matches, and fuse across messages of a turn", async () => {
  const db = open();
  const retriever = new LocalRetriever(db, { embeddings: none, maxTurns: 1, maxChars: 6000 });
  const pad = "lorem ipsum dolor sit amet ".repeat(300); // ~8,100 chars > maxChars
  const messages = [
    msg("u1", "user", "where is flux?"),
    msg("a1", "assistant", `${pad} zephyrQuantumFlux lives in config/flux.yaml end`),
    msg("u2", "user", "unrelated small talk"),
    msg("a2", "assistant", "sure"),
  ];
  const res = await recall(retriever, messages, "where is zephyrQuantumFlux configured?");
  assert.ok(res.some((c) => c.includes("zephyrQuantumFlux")));
  assert.ok(res.reduce((n, c) => n + c.length, 0) <= 6000);

  // Seven oversized matching turns (>150 matching chunks) must not displace a short matching turn at turn-level ranking.
  const db2 = open();
  const dispEmbed = embedder([[/shortExact/], [/omegaSignal/]]);
  const retriever2 = new LocalRetriever(db2, {
    embeddings: dispEmbed,
    maxTurns: 1,
    maxChars: 6000,
  });
  const bigTurnMsgs = [];
  for (let i = 0; i < 7; i++) {
    bigTurnMsgs.push(msg(`bu${i}`, "user", `big turn ${i}`));
    bigTurnMsgs.push(
      msg(
        `ba${i}`,
        "assistant",
        Array.from({ length: 25 }, (_, j) => `omegaSignal filler${j} `.repeat(40)).join("\n\n"),
      ),
    );
  }
  bigTurnMsgs.push(
    msg("su", "user", "omegaSignal shortExact hit"),
    msg("sa", "assistant", "short reply"),
  );
  const res2 = await recall(retriever2, bigTurnMsgs, "omegaSignal shortExact");
  assert.deepEqual(res2, ["omegaSignal shortExact hit", "short reply"]);

  // Multi-message turn RRF: turn A hits #1 in FTS on user message and #1 in vectors on assistant message (2/61)
  // vs turn B hitting #2 in both on a single message (2/62).
  const m3b = [
    msg("au2", "user", "alpha beta gamma"),
    msg("aa2", "assistant", "turnA assistant semantic"),
    msg("bu2", "user", "alpha shared"),
    msg("ba2", "assistant", "unrelated"),
  ];
  const multiEmbed2 = {
    embed() {
      throw new Error("unused");
    },
    embedMany: (texts) =>
      texts.map((text) => ({
        backend: "test",
        vector:
          text === "alpha beta gamma" || text === "turnA assistant semantic"
            ? [1, 0, 0]
            : text === "alpha shared"
              ? [0.8, 0.6, 0]
              : [0, 1, 0],
      })),
  };
  const r4 = new LocalRetriever(open(), { embeddings: multiEmbed2, maxTurns: 1 });
  assert.deepEqual(await recall(r4, m3b, "alpha beta gamma"), [
    "alpha beta gamma",
    "turnA assistant semantic",
  ]);
});

test("BM25 ranking is scoped to the single chat, request words beat assistant noise, and labels are stripped for vectors too", async () => {
  const db = open();
  const retriever = new LocalRetriever(db, { embeddings: none, maxTurns: 1 });
  const chatAMsgs = [
    msg("a1", "user", "bronze"),
    msg("a2", "assistant", "ok"),
    msg("a3", "user", "silver"),
    msg("a4", "assistant", "ok"),
  ];
  await retriever.index("chat", chatAMsgs);
  const before = await recall(retriever, chatAMsgs, "bronze silver", "chat");
  // Add many chunks mentioning "bronze" to another chat; chat A's ranking must not change.
  await retriever.index(
    "other",
    Array.from({ length: 12 }, (_, i) => msg(`o${i}`, "user", `bronze ${i}`)),
  );
  const after = await recall(retriever, chatAMsgs, "bronze silver", "chat");
  assert.deepEqual(after, before);

  // Short request words ("fix", "redis", "bug", "api") survive 80 distinct long assistant words in ContextManager focusText.
  const assistantLong = Array.from({ length: 80 }, (_, i) => `longidentifiername${i}word`).join(
    " ",
  );
  const focusText = `user (latest request): fix the redis bug in the API\nassistant: ${assistantLong}`;
  assert.equal(splitFocus(focusText).primary, "fix the redis bug in the API");
  assert.ok(!splitFocus(focusText).stripped.includes("user (latest request):"));
  const seenEmbed = [];
  const r2 = new LocalRetriever(open(), {
    embeddings: {
      embed: () => ({ backend: "test", vector: [1] }),
      embedMany: (texts) => {
        seenEmbed.push(...texts);
        return texts.map(() => ({ backend: "test", vector: [1] }));
      },
    },
    maxTurns: 1,
  });
  const m2 = [
    msg("hit", "user", "redis api bug fix"),
    msg("miss", "user", assistantLong.split(" ").slice(0, 10).join(" ")),
  ];
  assert.deepEqual(await recall(r2, m2, focusText), ["redis api bug fix"]);
  assert.ok(!seenEmbed.at(-1).includes("user (latest request):"));
});

test("failed helper batches are retried later, and FTS backfills vector-only rows when FTS5 becomes available", async () => {
  const db = open();
  let fail = true;
  const flaky = {
    embed() {
      throw new Error("unused");
    },
    embedMany: (texts) =>
      texts.map(() => ({
        backend: fail ? "lexical-fallback" : "macos-natural-language:en",
        vector: [1],
        ...(fail ? { failed: true } : {}),
      })),
  };
  const r = new LocalRetriever(db, { embeddings: flaky });
  const msgs = [msg("m1", "user", "hello world")];
  await r.index("chat", msgs);
  // vec_ok stayed 0 because helper failed; next call retries and succeeds.
  assert.equal(
    db.prepare("SELECT vec_ok FROM retrieval_status WHERE message_id='m1'").get().vec_ok,
    0,
  );
  fail = false;
  await r.index("chat", msgs);
  assert.equal(
    db.prepare("SELECT vec_ok FROM retrieval_status WHERE message_id='m1'").get().vec_ok,
    1,
  );
  assert.equal(
    db.prepare("SELECT backend FROM chunk_embeddings WHERE message_id='m1'").get().backend,
    "macos-natural-language:en",
  );

  // Simulate a DB indexed without FTS5 (fts_ok=0, vec_ok=1), then reopened with FTS5: FTS backfills without re-embedding.
  db.exec("DELETE FROM retrieval_chunks; UPDATE retrieval_status SET fts_ok=0;");
  let embedCalls = 0;
  const r2 = new LocalRetriever(db, {
    embeddings: {
      embed: () => {
        embedCalls++;
        return { backend: "macos-natural-language:en", vector: [1] };
      },
    },
  });
  await r2.index("chat", msgs);
  assert.equal(embedCalls, 0);
  assert.equal(
    db.prepare("SELECT fts_ok FROM retrieval_status WHERE message_id='m1'").get().fts_ok,
    1,
  );
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM retrieval_chunks WHERE message_id='m1'").get().n,
    1,
  );
});

test("Turkish dotless ı/I matches across cases", async () => {
  const r = new LocalRetriever(open(), { embeddings: none, maxTurns: 1 });
  const msgs = [msg("m1", "user", "YAZILIM IĞDIR dağıtımı"), msg("m2", "user", "diğer konu")];
  assert.deepEqual(await recall(r, msgs, "yazılım ığdır"), ["YAZILIM IĞDIR dağıtımı"]);
});

test("LocalEmbeddings uses the lexical fallback when swiftc or macOS is unavailable, without starting a helper", async (t) => {
  const cacheDir = mkdtempSync(join(tmpdir(), "jai-emb-test-"));
  t.after(() => rmSync(cacheDir, { recursive: true, force: true }));
  const runs = [];
  const run = async (command) => {
    runs.push(command);
    return { status: 1, output: "" };
  };
  const off = new LocalEmbeddings({ run, platform: "linux", cacheDir });
  assert.deepEqual(
    (await off.embedMany(["a", "b"])).map((e) => e.backend),
    ["lexical-fallback", "lexical-fallback"],
  );
  assert.deepEqual(runs, []);
  const noCompiler = new LocalEmbeddings({ run, platform: "darwin", cacheDir });
  assert.equal((await noCompiler.embed("x")).backend, "lexical-fallback");
  assert.ok(runs.every((command) => command === "/usr/bin/swiftc"));
});
