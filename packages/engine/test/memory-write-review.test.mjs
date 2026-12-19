import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import { call, fixture, listed, reason } from "./memory-fixture.mjs";

// Review rounds on #912: where memory_write writes, what chats receive, and what tool history keeps.
const add = (tools, id, text, extra = {}) =>
  call(tools, "memory_write", id, { op: "add", text, reason, ...extra });
const toolRows = (engine) =>
  engine.db
    .prepare("SELECT status,result FROM tool_calls WHERE name='memory_write' ORDER BY rowid")
    .all();

test("a memory set off is out of every request: never in an unrelated one, but found by an explicit search", async (t) => {
  const f = await fixture(t);
  const { id } = f.engine.learned.create({
    storeId: f.storeId,
    kind: "memory",
    text: "Tally cards are blue.",
    author: "user",
  });
  f.engine.learned.setReach(id, "off");
  const { request } = await f.turn("How many sides does a square have?", async (tools, r) =>
    r.push(await call(tools, "memory_search", "s", { query: "tally cards" })),
  );
  assert.doesNotMatch(JSON.stringify(request), /Tally cards are blue|tally-cards/);
  // An explicit search still finds it.
  const [searched] = (
    await f.turn("Search the tally note", async (tools, r) =>
      r.push(await call(tools, "memory_search", "s", { query: "tally cards blue" })),
    )
  ).results;
  assert.match(searched.content, /tally-cards-are-blue/);
});

test("a memory saved for when it is relevant is catalogued by name and a short preview, not its full text", async (t) => {
  const f = await fixture(t);
  await f.turn("save", async (tools) =>
    add(tools, "a", "Tally cards are blue and kept in drawer three."),
  );
  const [item] = f.engine.learned.list(f.storeId);
  assert.equal(item.reach, "recall");
  const { request } = await f.turn("How many sides does a square have?");
  const sent = JSON.stringify(request);
  assert.match(sent, new RegExp(item.name));
  assert.doesNotMatch(sent, /kept in drawer three/);
});

test("every near match is checked against the confirmations, not only the first page", async (t) => {
  const f = await fixture(t);
  const store = f.engine.learned;
  for (let n = 1; n <= 8; n++)
    store.create({
      storeId: f.storeId,
      kind: "memory",
      text: `The service number ${n} listens on port ${8000 + n}.`,
      author: "model",
    });
  let ids;
  await f.turn("first try", async (tools) => {
    ids = listed((await add(tools, "a", "The service number 9 listens on port 9009.")).content).map(
      (c) => c.id,
    );
  });
  assert.equal(ids.length, 8);
  const ninth = store.create({
    storeId: f.storeId,
    kind: "memory",
    text: "The service number 10 listens on port 8010.",
    author: "model",
  });
  await f.turn("second try", async (tools) => {
    const again = await add(tools, "b", "The service number 9 listens on port 9009.", {
      confirm_distinct_from: ids,
    });
    assert.equal(again.isError, true);
    assert.deepEqual(
      listed(again.content).map((c) => c.id),
      [ninth.id],
    );
  });
  assert.equal(store.list(f.storeId).length, 9);
  // More near matches than confirm_distinct_from can list: the add is refused with a way out.
  for (let n = 11; n <= 22; n++)
    store.create({
      storeId: f.storeId,
      kind: "memory",
      text: `The service number ${n} listens on port ${8000 + n}.`,
      author: "model",
    });
  await f.turn("third try", async (tools) =>
    assert.match(
      (await add(tools, "c", "The service number 9 listens on port 9009.")).content,
      /more than 20/,
    ),
  );
});

test("reads and searches on the same turn see that turn's updates and deletions", async (t) => {
  const f = await fixture(t);
  await f.turn("save", async (tools) =>
    add(tools, "a", "Tally cards are blue.", { name: "tally" }),
  );
  const [{ id }] = f.engine.learned.list(f.storeId);
  await f.turn("change and read", async (tools) => {
    await call(tools, "memory_write", "u", {
      op: "update",
      name: "tally",
      text: "Tally cards are green.",
      reason,
    });
    assert.match(
      (await call(tools, "memory_read", "r", { name: "tally" })).content,
      /Tally cards are green\./,
    );
    await call(tools, "memory_write", "d", { op: "delete", name: "tally", reason });
    assert.ok(
      !(await call(tools, "memory_search", "s", { query: "tally cards" })).content.includes(id),
    );
    assert.equal((await call(tools, "memory_read", "r2", { name: "tally" })).isError, true);
  });
});

test("an explicit name survives a correction, a generated one follows it, and the result names what is saved", async (t) => {
  const f = await fixture(t);
  await f.turn("explicit", async (tools) => {
    await add(tools, "a", "Sample count is 12.", { name: "sample-count" });
    assert.match(
      (
        await call(tools, "memory_write", "u", {
          op: "update",
          name: "sample-count",
          text: "Final count is 14.",
          reason,
        })
      ).content,
      /^Updated memory sample-count /,
    );
    assert.match(
      (
        await call(tools, "memory_write", "u2", {
          op: "update",
          name: "sample-count",
          text: "Final count is 15.",
          reason,
        })
      ).content,
      /^Updated memory sample-count /,
    );
  });
  await f.turn("generated", async (tools) => {
    await add(tools, "b", "Redis cache expires after thirty seconds.");
    const updated = await call(tools, "memory_write", "u", {
      op: "update",
      name: "redis-cache-expires-after-thirty-seconds",
      text: "Session tokens expire after ten minutes.",
      reason,
    });
    assert.match(
      updated.content,
      /^Updated memory session-tokens-expire-after-ten-minutes .*renamed from redis-cache-expires-after-thirty-seconds/,
    );
    assert.match(
      (
        await call(tools, "memory_write", "d", {
          op: "delete",
          name: "session-tokens-expire-after-ten-minutes",
          reason,
        })
      ).content,
      /^Deleted/,
    );
  });
});

test("update and delete commit their receipt with the change, so a stop at the file write leaves them complete", async (t) => {
  let atRender = null;
  const f = await fixture(t, {
    learnedFaults: {
      beforeRename: () => {
        if (atRender) {
          const fn = atRender;
          atRender = null;
          fn();
        }
      },
    },
  });
  await f.turn("save", async (tools) =>
    add(tools, "a", "Tally cards are blue.", { name: "tally" }),
  );
  const seen = [];
  await f.turn("update and delete", async (tools) => {
    atRender = () => seen.push(toolRows(f.engine).at(-1));
    await call(tools, "memory_write", "u", {
      op: "update",
      name: "tally",
      text: "Tally cards are green.",
      reason,
    });
    await call(tools, "memory_write", "d", { op: "delete", name: "tally", reason });
  });
  assert.equal(seen[0].status, "complete");
  assert.match(seen[0].result, /revision 2/);
  f.engine.close();
  const rows = toolRows(f.open());
  assert.deepEqual(
    rows.map((r) => r.status),
    ["complete", "complete", "complete"],
  );
  assert.match(rows[1].result, /^Updated memory tally .*revision 2/);
  assert.match(rows[2].result, /^Deleted memory tally/);
  assert.ok(rows.every((r) => !/Workspace skill read/.test(r.result)));
});

test("one name rule for read and write: a hand-written memory shadows a learned one with its name", async (t) => {
  const f = await fixture(t);
  const file = path.join(f.home, ".agents", "memories", "packing.md");
  await fs.writeFile(file, "Pack light.\n");
  // A learned memory with the same name, as an older build could have saved it.
  const shadowed = f.engine.learned.create({
    storeId: f.storeId,
    kind: "memory",
    name: "packing",
    text: "Pack everything you own.",
    author: "model",
  });
  const { request } = await f.turn("What should I pack for the trip?", async (tools) => {
    const refused = await call(tools, "memory_write", "d", {
      op: "delete",
      name: "packing",
      reason,
    });
    assert.equal(refused.isError, true);
    assert.ok(refused.content.includes(file));
    const named = await add(tools, "a", "Ship boxes on Monday.", { name: "Packing" });
    assert.equal(named.isError, true);
    assert.ok(named.content.includes(file));
    // A generated name that a hand-written file already uses gets a number instead.
    assert.match((await add(tools, "g", "Packing")).content, /^Saved memory packing-2 /);
  });
  assert.doesNotMatch(JSON.stringify(request), /Pack everything you own/);
  assert.ok(f.engine.learned.get(shadowed.id).retiredAt === null);
  await f.turn("delete by id", async (tools) =>
    assert.match(
      (await call(tools, "memory_write", "d", { op: "delete", name: shadowed.id, reason })).content,
      /^Deleted memory packing/,
    ),
  );
  assert.ok(f.engine.learned.get(shadowed.id).retiredAt);
});

test("a refused add shows its near matches to the model but keeps only their IDs in tool history", async (t) => {
  const f = await fixture(t);
  await f.turn("near hand-written", async (tools, r) =>
    r.push(await add(tools, "a", "Answer in plain sentences, never bullet fragments.")),
  );
  const [row] = toolRows(f.engine);
  assert.equal(row.status, "error");
  assert.doesNotMatch(row.result, /bullet fragments/);
  assert.match(row.result, /style\.md/);
});
