// The session helper a stranger's model plugin uses, run by JAI's own tool loop.
import test from "node:test";
import assert from "node:assert/strict";
import { plainSession } from "@jai/plugin-api/plain-session";
import { CHECKPOINT_PROMPT, runRounds } from "../src/rounds.ts";

const call = (id) => ({ id, name: "bash", arguments: { command: "ls" } });
function scripted(answers) {
  const sent = [];
  const events = [];
  let late;
  const session = plainSession({
    items: [{ role: "user", content: "hello" }],
    contextWindow: 100_000,
    body: (items, { final }) => ({ items, ...(final ? { tools: "none" } : {}) }),
    async send(body, { onText }) {
      sent.push(body);
      const answer = answers.shift();
      for (const text of answer.text ?? []) onText(text);
      late = onText;
      return { calls: answer.calls ?? [], items: answer.items, usage: answer.usage };
    },
    result: ({ call: { id }, content }) => ({ role: "tool", id, content }),
    message: (content) => ({ role: "user", content }),
  });
  return { session, sent, events, late: (text) => late(text) };
}
const options = (events) => ({
  final: false,
  onText: (text) => events.push(text),
  onRequest: (chars, bytes) => events.push({ chars, bytes }),
});

test("a plain session counts what it sends and keeps each answer before its results", async () => {
  const { session, sent } = scripted([
    { text: ["Look", "ing."], calls: [call("a")], items: [{ role: "assistant", call: "a" }] },
    { text: ["Done é"], items: [{ role: "assistant", content: "Done é" }] },
  ]);
  const sizes = [];
  const text = await runRounds(session, {
    tools: {
      definitions: [{ name: "bash", description: "", inputSchema: { type: "object" } }],
      call: async () => ({ content: "a.txt", isError: false }),
    },
    onRound: (round) => sizes.push([round.requestChars, round.requestBytes]),
  });
  assert.equal(text, "Looking.\n\nDone é");
  assert.equal(session.size, sent[0].length);
  assert.deepEqual(
    sizes,
    sent.map((body) => [body.length, Buffer.byteLength(body)]),
  );
  assert.deepEqual(
    JSON.parse(sent[1]).items.map(({ role }) => role),
    ["user", "assistant", "tool"],
  );
});

test("a plain session keeps the order: request, text, then results for exactly those calls", async () => {
  const { session, sent, events, late } = scripted([
    { text: ["a"], calls: [call("1"), call("2")], items: [{ role: "assistant" }] },
    { items: [] },
  ]);
  const outcome = await session.send(options(events));
  assert.deepEqual(events, [{ chars: sent[0].length, bytes: sent[0].length }, "a"]);
  assert.equal(outcome.chars, JSON.stringify([{ role: "assistant" }]).length);
  // What the service writes after its answer ended reaches nobody.
  late("z");
  assert.equal(events.length, 2);
  await assert.rejects(session.send(options(events)), /no results yet/);
  const result = (id) => ({ call: call(id), content: id, isError: false });
  for (const wrong of [[result("1")], [result("2"), result("1")]])
    assert.throws(() => session.results(wrong, { checkpoint: false }), /in their order/);
  session.results([result("1"), result("2")], { checkpoint: true });
  await session.send({ ...options(events), final: true });
  const request = JSON.parse(sent[1]);
  assert.equal(request.tools, "none");
  assert.equal(request.items.at(-1).content, CHECKPOINT_PROMPT);
});

test("a failed or forbidden answer leaves the request as it was", async () => {
  const { session, sent } = scripted([
    { calls: [call("1")], items: [{ role: "assistant" }] },
    { items: [] },
  ]);
  await assert.rejects(session.send({ ...options([]), final: true }), /forbids/);
  await session.send(options([]));
  assert.equal(sent[1], sent[0].replace('],"tools":"none"}', "]}"));
});
