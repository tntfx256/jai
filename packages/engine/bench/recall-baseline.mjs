// Phase 0 of docs/learning-memory-plan.md: reruns the archived memory queries against the current resolver and reports
// automatic recall (term overlap) and memory_search (FTS5) separately.
// Usage: node bench/recall-baseline.mjs [--json out.json]
import { cpSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createWorkspaceKnowledge } from "../src/workspace-knowledge.ts";
import { bm25Recall, bm25SearchMemory, wordOverlapRecall } from "@jai/plugin-api/recall";
import { hasFts5 } from "@jai/plugin-api/fts";

const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "retrieval-baseline");
const TOP = 3;

/** The queries the workspace knowledge plan measured: agent surface, memory answers or none. Skills and library are out. */
export function selectQueries(corpus) {
  const kind = new Map(corpus.documents.map((d) => [d.id, d.kind]));
  const groups = { paraphrase: [], "cross-language": [], "no-answer": [], "literal-and-scope": [] };
  for (const q of corpus.queries) {
    if (q.surface !== "agents") continue;
    if (!q.relevant.length) {
      if (q.tag === "no-answer") groups["no-answer"].push(q);
      continue;
    }
    if (!q.relevant.some((id) => kind.get(id) === "memory")) continue;
    if (q.tag === "paraphrase" || q.tag === "cross-language") groups[q.tag].push(q);
    else if (["exact", "exact-code", "literal", "scope", "legacy"].includes(q.tag))
      groups["literal-and-scope"].push(q);
  }
  return groups;
}

/**
 * The memory IDs a memory_search result lists, best first, all of them. A failed search is an error, never an empty
 * result: counting it as "no answer" would credit the no-answer queries.
 */
export function searchedIds(result, idOf = new Map()) {
  if (result?.isError)
    throw new Error(`memory_search failed: ${String(result.content).slice(0, 200)}`);
  return [...String(result.content).matchAll(/^ {3}source: (.+)$/gm)].map(
    (m) => idOf.get(m[1]) ?? m[1],
  );
}

export async function runRecallBaseline({ mode = "v1" } = {}) {
  const labels = readFileSync(join(fixture, "corpus.json"));
  if (
    createHash("sha256").update(labels).digest("hex") !==
    readFileSync(join(fixture, "corpus.sha256"), "utf8").split(/\s/)[0]
  )
    throw new Error("Fixture labels changed: corpus.json");
  const corpus = JSON.parse(labels.toString("utf8"));
  for (const d of corpus.documents) {
    const sum = createHash("sha256")
      .update(readFileSync(join(fixture, "corpus", d.path)))
      .digest("hex");
    if (sum !== d.sha256) throw new Error(`Fixture source changed: ${d.path}`);
  }
  // A home with the shared library, and two sibling projects: queries run from orchid, so maple stays out of scope.
  const base = realpathSync(mkdtempSync(join(tmpdir(), "jai-recall-baseline-")));
  try {
    const home = join(base, "home"),
      orchid = join(home, "Projects", "orchid");
    cpSync(join(fixture, "corpus", "shared", ".agents"), join(home, ".agents"), {
      recursive: true,
    });
    for (const name of ["orchid", "maple"])
      cpSync(join(fixture, "corpus", name), join(home, "Projects", name), { recursive: true });
    const idOf = new Map(
      corpus.documents.map((d) => [
        d.path.split("/")[0] === "shared"
          ? join(home, d.path.slice("shared/".length))
          : join(home, "Projects", d.path),
        d.id,
      ]),
    );
    const knowledge = createWorkspaceKnowledge({
      home,
      git: async () => {
        throw new Error("not a repository");
      },
    });
    const groups = selectQueries(corpus);
    const rows = [];
    const recall = mode === "v3" ? bm25Recall : wordOverlapRecall;
    const searchMemory = mode === "v3" ? bm25SearchMemory : undefined;
    for (const [group, queries] of Object.entries(groups))
      for (const q of queries) {
        const snap = await knowledge.snapshot({
          folder: orchid,
          workspaceRoot: orchid,
          folderRoot: orchid,
          focus: q.text,
          recall,
          ...(searchMemory ? { searchMemory } : {}),
        });
        const recalled = snap.memory.map((m) => idOf.get(m.source) ?? m.source);
        const searched = searchedIds(await snap.searchMemory({ query: q.text }), idOf);
        const hit = (list) =>
          q.relevant.length
            ? list.slice(0, TOP).some((id) => q.relevant.includes(id))
            : list.length === 0;
        rows.push({
          id: q.id,
          group,
          recall: hit(recalled),
          search: hit(searched),
          recalled,
          searched,
        });
      }
    const summary = Object.fromEntries(
      Object.keys(groups).map((group) => {
        const r = rows.filter((row) => row.group === group);
        return [
          group,
          {
            queries: r.length,
            recall: r.filter((x) => x.recall).length,
            search: r.filter((x) => x.search).length,
          },
        ];
      }),
    );
    const probe = new DatabaseSync(":memory:");
    const fts5 = hasFts5(probe);
    probe.close();
    return { mode, fts5, top: TOP, summary, rows };
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2),
    at = args.indexOf("--json");
  const modeAt = args.indexOf("--mode");
  const mode = modeAt >= 0 ? args[modeAt + 1] : "v1";
  const result = await runRecallBaseline({ mode });
  console.log(
    `Mode: ${result.mode}. FTS5 available: ${result.fts5}. A hit is a relevant memory in the top ${result.top}; for no-answer, an empty result.`,
  );
  console.table(result.summary);
  console.table(
    result.rows.map(({ id, group, recall, search, recalled, searched }) => ({
      id,
      group,
      recall,
      search,
      recalled: recalled.join(" "),
      searched: searched.slice(0, result.top).join(" "),
    })),
  );
  if (at >= 0) writeFileSync(args[at + 1], JSON.stringify(result, null, 2) + "\n");
}
