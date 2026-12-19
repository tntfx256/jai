import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { memoryCandidates, NEAR_MATCH } from "../../plugin-api/src/recall.ts";
import { call, fixture, listed, reason } from "./memory-fixture.mjs";

// docs/learning-memory-plan.md, section 3: memory_write with retrieve-then-decide.
test("a fact stated, corrected and asked about in three chats: one item, two revisions, only the correction recalled", async (t) => {
  const f = await fixture(t);
  await f.turn("Remember the API port", async (tools, r) =>
    r.push(
      await call(tools, "memory_write", "a", {
        op: "add",
        text: "The API listens on port 8080.",
        reason,
      }),
    ),
  );
  await f.turn("The port changed", async (tools, r) => {
    const tried = await call(tools, "memory_write", "b", {
      op: "add",
      text: "The API listens on port 8081.",
      reason,
    });
    assert.equal(tried.isError, true);
    const [match] = listed(tried.content);
    r.push(
      await call(tools, "memory_write", "c", {
        op: "update",
        name: match.id,
        text: "The API listens on port 8081.",
        reason: "The user corrected the port.",
      }),
    );
  });
  const { request } = await f.turn("Which port does the API listen on?");
  const sent = JSON.stringify(request);
  assert.match(sent, /The API listens on port 8081\./);
  assert.doesNotMatch(sent, /8080/);
  const [item, ...others] = f.engine.learned.list(f.storeId, { kind: "memory" });
  assert.equal(others.length, 0);
  assert.deepEqual(
    f.engine.learned.revisions(item.id).map((r) => [r.rev, r.author, r.text]),
    [
      [1, "model", "The API listens on port 8080."],
      [2, "model", "The API listens on port 8081."],
    ],
  );
  assert.equal(item.reach, "recall");
});

test("a near-identical add writes nothing and returns the match with its ID", async (t) => {
  const f = await fixture(t);
  await f.turn("first", async (tools) =>
    assert.match(
      (
        await call(tools, "memory_write", "a", {
          op: "add",
          text: "Deploys happen on Fridays after the review.",
          reason,
        })
      ).content,
      /^Saved memory/,
    ),
  );
  await f.turn("second", async (tools) => {
    const result = await call(tools, "memory_write", "b", {
      op: "add",
      text: "Deploys happen on Fridays, after the review!",
      reason,
    });
    assert.equal(result.isError, true);
    assert.match(result.content, /^Nothing was saved/);
    const [match] = listed(result.content);
    assert.equal(match.id, f.engine.learned.list(f.storeId)[0].id);
    assert.ok(match.similarity >= NEAR_MATCH);
  });
  assert.equal(f.engine.learned.list(f.storeId).length, 1);
});

test("two distinct facts with similar wording are both saved after one confirmation", async (t) => {
  const f = await fixture(t);
  await f.turn("web port", async (tools) =>
    call(tools, "memory_write", "a", {
      op: "add",
      text: "The web service listens on port 3000.",
      reason,
    }),
  );
  await f.turn("api port", async (tools) => {
    const first = await call(tools, "memory_write", "b", {
      op: "add",
      text: "The API service listens on port 8080.",
      reason,
    });
    assert.equal(first.isError, true);
    const ids = listed(first.content).map((c) => c.id);
    const second = await call(tools, "memory_write", "c", {
      op: "add",
      text: "The API service listens on port 8080.",
      reason,
      confirm_distinct_from: ids,
    });
    assert.match(second.content, /^Saved memory/);
  });
  assert.deepEqual(
    f.engine.learned.list(f.storeId).map((m) => m.text),
    ["The web service listens on port 3000.", "The API service listens on port 8080."],
  );
});

test("a near match saved between the two calls sends the candidates back again", async (t) => {
  const f = await fixture(t);
  await f.turn("web port", async (tools) =>
    call(tools, "memory_write", "a", {
      op: "add",
      text: "The web service listens on port 3000.",
      reason,
    }),
  );
  let ids;
  await f.turn("api port", async (tools) => {
    ids = listed(
      (
        await call(tools, "memory_write", "b", {
          op: "add",
          text: "The API service listens on port 8080.",
          reason,
        })
      ).content,
    ).map((c) => c.id);
  });
  // Another chat saves a third similar fact before the confirmation arrives.
  await f.turn("worker port", async (tools) =>
    call(tools, "memory_write", "c", {
      op: "add",
      text: "The worker service listens on port 9090.",
      reason,
      confirm_distinct_from: ids,
    }),
  );
  await f.turn("api port again", async (tools) => {
    const again = await call(tools, "memory_write", "d", {
      op: "add",
      text: "The API service listens on port 8080.",
      reason,
      confirm_distinct_from: ids,
    });
    assert.equal(again.isError, true);
    const worker = f.engine.learned.list(f.storeId).find((m) => m.text.includes("worker"));
    assert.ok(listed(again.content).some((c) => c.id === worker.id));
  });
  assert.equal(f.engine.learned.list(f.storeId).length, 2);
});

test("update and delete refuse a hand-written memory and name its file; delete retires a learned one", async (t) => {
  const f = await fixture(t);
  const file = path.join(f.home, ".agents", "memories", "style.md");
  await f.turn("change style", async (tools) => {
    for (const request of [
      { op: "update", name: "style", text: "Use bullets.", reason },
      { op: "delete", name: "style", reason },
    ]) {
      const result = await call(tools, "memory_write", request.op, request);
      assert.equal(result.isError, true);
      assert.ok(result.content.includes(file), result.content);
    }
    // A hand-written memory saying the same thing is a near match too, listed by its file.
    const near = await call(tools, "memory_write", "n", {
      op: "add",
      text: "Answer in plain sentences, never bullet fragments.",
      reason,
    });
    assert.equal(listed(near.content)[0].file, file);
    assert.match(
      (
        await call(tools, "memory_write", "a", {
          op: "add",
          name: "deploys",
          text: "Deploys happen on Fridays.",
          reason,
        })
      ).content,
      /^Saved memory deploys/,
    );
    assert.match(
      (
        await call(tools, "memory_write", "d", {
          op: "delete",
          name: "deploys",
          reason: "The user stopped Friday deploys.",
        })
      ).content,
      /^Deleted memory deploys/,
    );
  });
  assert.equal(
    await fs.readFile(file, "utf8"),
    "Answer in plain sentences, not bullet fragments.\n",
  );
  const [deploys] = f.engine.learned.list(f.storeId, { includeRetired: true });
  assert.ok(deploys.retiredAt);
  assert.match(deploys.retiredReason, /Friday deploys/);
  const { request } = await f.turn("When do deploys happen on Fridays?");
  assert.doesNotMatch(JSON.stringify(request), /Deploys happen on Fridays\./);
});

test("a memory of any chat, in a folder or not, goes to the one store; `pinned` is not an argument", async (t) => {
  const f = await fixture(t);
  const [folder] = (await f.engine.createFolder("Launch")).folders;
  const inside = f.engine.createChat("Inside", { folderId: folder.id });
  await f.turn(
    "in a folder",
    async (tools) => {
      const pinned = await call(tools, "memory_write", "p", {
        op: "add",
        text: "My editor is Zed.",
        reason,
        pinned: true,
      });
      assert.equal(pinned.isError, true);
      assert.match(pinned.content, /Unknown argument for memory_write/);
      assert.match(
        (await call(tools, "memory_write", "u", { op: "add", text: "My editor is Zed.", reason }))
          .content,
        /^Saved memory .*: chats recall it when it is relevant\.$/,
      );
    },
    { chat: inside },
  );
  assert.deepEqual(
    f.engine.learned.list("personal").map((m) => [m.text, m.reach]),
    [["My editor is Zed.", "recall"]],
  );
  const { request } = await f.turn("Which editor is mine, zed?");
  assert.match(JSON.stringify(request), /My editor is Zed\./);
});

test("memories are recalled and catalogued, and can be read by name", async (t) => {
  const f = await fixture(t);
  await f.turn("save it", async (tools) => {
    await call(tools, "memory_write", "u", {
      op: "add",
      name: "staging-host",
      text: "Staging runs on host alpha-7.",
      reason,
    });
  });
  const { request, results } = await f.turn("Which host runs staging?", async (tools, r) =>
    r.push(await call(tools, "memory_read", "r", { name: "staging-host" })),
  );
  const sent = JSON.stringify(request);
  assert.match(sent, /Staging runs on host alpha-7\./);
  assert.match(sent, /staging-host/);
  assert.match(results[0].content, /Staging runs on host alpha-7\./);
});

test("memoryCandidates scores by shared words, whatever the order and case", () => {
  const docs = [
    { key: "a", name: "a", text: "The API listens on port 8080." },
    { key: "b", name: "b", text: "Deploys happen on Fridays." },
  ];
  const [best] = memoryCandidates("port 8080: the api listens", docs);
  assert.equal(best.key, "a");
  assert.equal(best.score, 1);
  assert.deepEqual(memoryCandidates("kumquat orbit", docs), []);
});
