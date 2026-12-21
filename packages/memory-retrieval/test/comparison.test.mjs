import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { call, fixture } from "../../engine/test/memory-fixture.mjs";
import { EVIDENCE_BYTES, rankEvidence, retrieve } from "../src/index.ts";

const notes = [
  { attribution: "release", excerpt: "Release deadline is Friday. Reference: amber." },
  { attribution: "launch", excerpt: "Release rehearsal is on Thursday. Reference: copper." },
  { attribution: "style", excerpt: "Answer in plain sentences, not bullet fragments." },
];
const cases = [
  { query: "release deadline", answer: "amber", distractor: "copper" },
  { query: "release rehearsal", answer: "copper", distractor: "amber" },
  { query: "zebra watercolor", answer: null },
];

test("existing memory_search and flat retrieval on the same workspace notes", async (t) => {
  const f = await fixture(t);
  for (const note of notes)
    await writeFile(join(f.home, ".agents", "memories", `${note.attribution}.md`), note.excerpt);
  const totals = {
    baseline: { found: 0, first: 0, abstained: 0, bytes: 0, calls: 0 },
    flat: { found: 0, first: 0, abstained: 0, bytes: 0, calls: 0 },
  };
  for (const { query, answer, distractor } of cases) {
    const { results } = await f.turn(`fixture ${query}`, async (tools, out) => {
      out.push(await call(tools, "memory_search", "test-search", { query }));
    });
    const baseline = results[0].content;
    // Independent lexical source; same records, no extra source coverage. The host uses its own FTS ranking.
    const tokens = query.split(" ");
    const flat = await retrieve({
      query,
      signal: new AbortController().signal,
      sources: [
        {
          async search() {
            return {
              hits: notes.filter((n) =>
                tokens.some((word) => n.excerpt.toLowerCase().includes(word)),
              ),
              truncated: false,
            };
          },
        },
      ],
    });
    for (const [arm, result] of [
      ["baseline", baseline],
      ["flat", JSON.stringify(flat)],
    ]) {
      const score = totals[arm];
      const bytes = Buffer.byteLength(result);
      assert.ok(bytes <= EVIDENCE_BYTES);
      score.bytes += bytes;
      score.calls++;
      if (answer) {
        const pos = result.indexOf(answer),
          noise = result.indexOf(distractor);
        score.found += Number(pos !== -1);
        score.first += Number(pos !== -1 && (noise === -1 || pos < noise));
      } else
        score.abstained += Number(
          arm === "flat" ? flat.hits.length === 0 : /no workspace memory matches/i.test(result),
        );
      t.diagnostic(`${arm}: ${query}; ${bytes} bytes`);
    }
  }
  t.diagnostic(JSON.stringify(totals));
  for (const score of Object.values(totals)) {
    assert.equal(score.found, 2);
    assert.equal(score.abstained, 1);
  }
});

test("explicit one-hop links compete with flat ranking on identical candidates under a tight cap", (t) => {
  const hits = [
    {
      id: "seed",
      attribution: "decision",
      excerpt: "Launch date changed; details in the follow-up.",
      links: ["details"],
    },
    {
      id: "noise",
      attribution: "chatter",
      excerpt: "The room has several extra chairs. ".repeat(23),
    },
    {
      id: "details",
      attribution: "follow-up",
      excerpt: "The vendor missed certification. ".repeat(22),
    },
  ];
  const inputs = [{ hits, truncated: false }];
  const options = { byteLimit: 1000 };
  const flat = rankEvidence("launch", inputs, options);
  const graph = rankEvidence("launch", inputs, { ...options, graph: true });
  assert.deepEqual(
    flat.hits.map((h) => h.attribution),
    ["decision", "chatter"],
  );
  assert.deepEqual(
    graph.hits.map((h) => h.attribution),
    ["decision", "follow-up"],
  );
  // eslint-disable-next-line no-unused-vars -- Remove only the links for the flat-ranking comparison.
  const unlinked = [{ hits: hits.map(({ links, ...hit }) => hit), truncated: false }];
  assert.deepEqual(rankEvidence("launch", unlinked, { ...options, graph: true }), flat);
  t.diagnostic(
    `Required evidence: flat 1/2, graph 2/2; ${Buffer.byteLength(JSON.stringify(flat))} vs ${Buffer.byteLength(JSON.stringify(graph))} bytes; same 3 input candidates, no model calls.`,
  );
});
