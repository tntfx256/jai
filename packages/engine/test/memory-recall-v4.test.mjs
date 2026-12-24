import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { memoryByTag, onlyNamedShared } from "../../plugins/memory/src/memory.ts";
import { createWorkspaceKnowledge } from "../src/workspace-knowledge.ts";
import { wordOverlapRecall } from "../../plugin-api/src/recall.ts";

const memory = (name, scope, text) => ({
  name,
  scope,
  text,
  source: `/m/${scope}/${name}.md`,
  dir: "",
});
const shared = [
  memory(
    "job-quillfern",
    "shared",
    "Quillfern engagement: contract, deploy pipeline, design reviews, console, questions for the client.",
  ),
  memory(
    "project-sparrow",
    "shared",
    "Sparrow: an AI chat console, design, deploy, architecture of the assistant.",
  ),
  memory(
    "movies-taste-profile",
    "shared",
    "Movies we liked, ratings and what not to suggest again.",
  ),
  memory("project-heal", "shared", "Heal project: design and deploy notes."),
];
const own = memory(
  "nubex-context",
  "project",
  "Nubex: the console, the assistant, the deploy and the design.",
);
const all = [...shared, own];
const recall = onlyNamedShared(wordOverlapRecall);
const names = async (focus, context) => (await recall(all, focus, all, context)).map((m) => m.name);

test("learned@4 recalls a shared memory only when the turn or the chat's folder names its subject", async () => {
  // The Nubex chat's words matched every shared memory under learned@1; under learned@4 only the project's own is recalled.
  const focus = [
    "let's finalize the design of the assistant in the console, and the deploy architecture",
  ];
  const before = (await wordOverlapRecall(all, focus, all)).map((m) => m.name);
  assert.ok(
    before.some((n) => n !== "nubex-context"),
    `learned@1 recalled ${before}`,
  );
  assert.deepEqual(await names(focus), ["nubex-context"]);

  // A word of its name that no other memory's name has, or its singular.
  assert.ok((await names(["what did Quillfern's contract say?"])).includes("job-quillfern"));
  assert.ok((await names(["suggest a horror movie for tonight"])).includes("movies-taste-profile"));
  // A word other names share is no subject: `project` names two memories.
  assert.deepEqual(await names(["which project is this?"]), []);
  // The chat's folder names it.
  assert.ok(
    (
      await names(["draft me a reply"], { folder: "/Users/n/Documents/Engagements/Quillfern" })
    ).includes("job-quillfern"),
  );
  // Named exactly, by name or file.
  assert.ok((await names(["read project-sparrow.md"])).includes("project-sparrow"));
});

test("learned@4's three slots: a shared memory named exactly, then the folder's, then the chat's own, then the turn's subjects", async () => {
  const many = [
    ...["alpha-notes", "bravo-notes", "charlie-notes"].map((n) => memory(n, "shared", `${n} text`)),
    memory("delta-notes", "shared", "delta text"),
    memory("nubex-context", "project", "Nubex: the console and the deploy."),
  ];
  const got = async (focus, context) =>
    (await recall(many, focus, many, context)).map((m) => m.name);
  // Three shared subjects named, and the chat's own memory by its words: the own one stays, first.
  assert.deepEqual(await got(["alpha bravo charlie: the console and the deploy"]), [
    "nubex-context",
    "alpha-notes",
    "bravo-notes",
  ]);
  // A memory named exactly comes before one whose subject is named, and the folder's subject before the turn's.
  assert.deepEqual(await got(["alpha, and read delta-notes"], { folder: "/x/Charlie" }), [
    "delta-notes",
    "charlie-notes",
    "alpha-notes",
  ]);
  // The memory the folder names comes before the chat's own; a subject the turn names, after them.
  assert.deepEqual(await got(["alpha: the console and the deploy"], { folder: "/x/Charlie" }), [
    "charlie-notes",
    "nubex-context",
    "alpha-notes",
  ]);
  // The folder's name is folded as the words are: a folder named İSTANBUL names istanbul-trip.
  const trip = [memory("istanbul-trip", "shared", "the trip")];
  assert.deepEqual(
    (await recall(trip, ["hello there"], trip, { folder: "/x/İSTANBUL" })).map((m) => m.name),
    ["istanbul-trip"],
  );
  // The folder's name counts whole: a folder named alpha-tools names no memory by its parts.
  assert.deepEqual(await got(["hello there"], { folder: "/x/alpha-tools" }), []);
  // A subject is unique among shared names only: an own or learned memory with the same word doesn't take it away.
  const withLearned = [...many, memory("alpha-steps", "learned", "steps")];
  assert.ok(
    (await recall(withLearned, ["alpha"], withLearned)).some((m) => m.name === "alpha-notes"),
  );
});

test("learned@4 keeps learned@1's choice among the chat's own and learned memories, and is the tag the app records", async () => {
  const learned = memory(
    "deploy-checklist",
    "learned",
    "Before a deploy: run the checks, then the smoke test.",
  );
  const corpus = [...all, learned];
  const focus = ["run the deploy checks and the smoke test"];
  const ownOnly = [own, learned];
  assert.deepEqual(
    (await recall(corpus, focus, corpus)).map((m) => m.name),
    (await wordOverlapRecall(ownOnly, focus, corpus)).map((m) => m.name),
  );
  const v4 = memoryByTag["learned@4"]({ db: null, root: null });
  assert.equal(v4.id, "learned");
  assert.equal(v4.version, 4);
});

test("a workspace snapshot under learned@4 sends the folder's memory and leaves an unnamed shared one in the catalogue", async (t) => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "jai-recall-v4-")));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const write = async (file, text) => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, text);
  };
  const front = (name, description, body) =>
    `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;
  await write(
    path.join(home, ".agents/memories/project-sparrow.md"),
    front(
      "project-sparrow",
      "Sparrow, an AI chat console.",
      "Sparrow's console, design and deploy architecture.",
    ),
  );
  const project = path.join(home, "Projects/nubex");
  await write(
    path.join(project, ".agents/memories/nubex-context.md"),
    front(
      "nubex-context",
      "Nubex working facts.",
      "Nubex console, assistant design and deploy architecture.",
    ),
  );
  const knowledge = createWorkspaceKnowledge({
    home,
    git: async () => {
      throw new Error("not a repository");
    },
  });
  const snap = await knowledge.snapshot({
    folder: project,
    focus: "the console design and the deploy architecture",
    recall: onlyNamedShared(wordOverlapRecall),
  });
  assert.deepEqual(
    snap.memory.map((m) => path.basename(m.source)),
    ["nubex-context.md"],
  );
  assert.ok(snap.memoryCatalog.some((m) => m.name === "project-sparrow"));
});
