// pnpm --filter @jai/desktop bench:scale
//
// The baseline for docs/desktop-performance-plan.md, run again after every step of it. It prints a Markdown table (for the PR
// description), then one JSON object with everything behind it, both on stdout; progress goes to stderr. Takes about two minutes.
//
//   Engine half (plain Node, bench-scale-engine.mjs): a temporary database seeded through the real ChatEngine, and a fake transport.
//     (a) listing every chat as boot does, (b) one streamed reply, (c) ten replies at once with tool rounds.
//   Window half (Electron, never shown: test/fixtures/bench-scale-main.cjs, with the page of bench-scale-page.js): the renderer, built here
//     with the benchmark hooks on (renderer/src/mac/bench.ts) and otherwise as the shipped one is, against a stub window.jai that serves
//     what the engine half dumped. (d) first transcript paint, (e) cold switches, (f) renders while chats stream, (g) a Markdown reply,
//     (h) BrowserHost's tick.
//
// The machine is shared, and times move with its load: the load average is printed, and compare numbers taken at similar load. Counts
// (statements, writes, events, renders) do not move with load.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, loadavg } from "node:os";
import { join } from "node:path";
import {
  design,
  bundle,
  buildChunks,
  buildCss,
  rendererEntry,
  rendererShell,
} from "../renderer/bundle.mjs";
import {
  electronAvailable,
  root,
  runElectron,
  skipReason,
} from "../test/fixtures/run-electron.mjs";
import { runEngineHalf, SEED, SEED_CHATS, tempDir } from "./bench-scale-engine.mjs";

const PLAN = { bootRounds: 5, switchRounds: 20 };
/** What one IPC round trip costs the stub's answers beyond the engine's measured time, in ms: a stated allowance, not a measurement. */
const IPC_ALLOWANCE_MS = 0.25;
const log = (text) => console.error(`[bench-scale] ${text}`);
if (!electronAvailable) {
  console.error(`bench:scale cannot run: ${skipReason}`);
  process.exit(1);
}

const load = () => loadavg().map((n) => Math.round(n * 10) / 10);
const loadStart = load();
const started = performance.now();
const { dir, remove } = tempDir();
try {
  // ---- Engine half ------------------------------------------------------------------------------------------------------------------
  log("engine half: seeding and measuring (a), (b), (c)");
  const { results: engine, seed } = await runEngineHalf({ dir: join(dir, "engine"), log });
  if (engine.a.chats !== SEED_CHATS)
    throw new Error(`the seed has ${engine.a.chats} chats, not ${SEED_CHATS}`);

  // ---- The page: the renderer with the hooks on, and the stub that serves the seed ---------------------------------------------------------
  log("building the benchmark renderer");
  const pageDir = join(dir, "page");
  mkdirSync(pageDir, { recursive: true });
  const cssDir = join(dir, "css");
  mkdirSync(cssDir);
  writeFileSync(
    join(pageDir, "renderer.js"),
    await bundle(rendererEntry, { bench: true, split: true }),
  );
  writeFileSync(join(pageDir, "renderer.css"), await buildCss(cssDir));
  mkdirSync(join(pageDir, "chunks"));
  for (const [name, body] of Object.entries(await buildChunks()))
    writeFileSync(join(pageDir, "chunks", name + ".js"), body);
  writeFileSync(
    join(pageDir, "renderer.html"),
    rendererShell(
      readFileSync(join(design, "src/index.html"), "utf8"),
      '<script src="seed.js"></script><script src="bench-scale-page.js"></script><script src="renderer.js"></script>',
    ),
  );
  copyFileSync(join(root, "scripts", "bench-scale-page.js"), join(pageDir, "bench-scale-page.js"));
  writeFileSync(
    join(pageDir, "seed.js"),
    `window.__benchSeed = ${JSON.stringify({ ...seed, ipcAllowanceMs: IPC_ALLOWANCE_MS })};\n`,
  );

  // ---- Window half ------------------------------------------------------------------------------------------------------------------
  log("window half: Electron, windows never shown (about a minute)");
  const { result: window, err } = await runElectron({
    main: join(root, "test", "fixtures", "bench-scale-main.cjs"),
    env: { JAI_BENCH_PAGE: pageDir, JAI_BENCH_PLAN: JSON.stringify(PLAN) },
    timeoutMs: 540_000,
  });
  if (window.error) throw new Error("the window half failed:\n" + window.error + "\n" + err);
  const trouble = [
    ...window.consoleErrors,
    ...window.problems.errors,
    ...window.switchProblems.errors,
    ...window.browserProblems.errors,
  ];
  if (trouble.length) throw new Error("the page reported errors:\n" + trouble.join("\n"));
  // (g) must have timed every chunk: one left out would make the number mean something else from run to run.
  if (window.markdown.unchanged || window.markdown.perChunkMs.n !== window.markdown.chunks)
    throw new Error(
      `(g) timed ${window.markdown.perChunkMs.n} of ${window.markdown.chunks} chunks; ${window.markdown.unchanged} changed nothing on the page`,
    );

  // ---- Report -----------------------------------------------------------------------------------------------------------------------
  const median = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor((sorted.length - 1) / 2)];
  };
  const sha = (() => {
    try {
      return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
        cwd: root,
        encoding: "utf8",
      }).trim();
    } catch {
      return null;
    }
  })();
  const report = {
    when: new Date().toISOString(),
    commit: sha,
    machine: { cpus: cpus().length, platform: process.platform, arch: process.arch },
    versions: { node: process.versions.node, electron: window.electron, chrome: window.chrome },
    loadAverage: { start: loadStart, end: load() },
    framesPerSecond: window.frame,
    seed: {
      chats: engine.a.chats,
      ...SEED,
      messages:
        SEED.plainChats * SEED.messages +
        SEED.mediumChats * SEED.mediumMessages +
        SEED.longChats * SEED.longMessages,
      messagesPerPlainChat: SEED.messages,
    },
    stub: { ipcAllowanceMs: IPC_ALLOWANCE_MS, engineMs: seed.engineMs },
    a: engine.a,
    b: engine.b,
    c: engine.c,
    d: {
      loads: window.boot.length,
      fromBundleStartMs: median(window.boot.map((r) => r.fromBundleStartMs)),
      fromBundleStartMsRounds: window.boot.map((r) => Math.round(r.fromBundleStartMs)),
      fromNavigationMs: median(window.boot.map((r) => r.fromNavigationMs)),
      firstItemInDomMs: median(window.boot.map((r) => r.domFromBundleStartMs)),
      items: window.boot[0].items,
      sidebarRows: window.boot[0].rows,
      calls: window.boot[0].calls,
    },
    e: {
      switchesPerSize: PLAN.switchRounds,
      medium: window.switch.medium,
      long: window.switch.long,
    },
    f: window.stream,
    g: window.markdown,
    h: window.tick,
    missingApi: [
      ...new Set([
        ...window.problems.missingApi,
        ...window.switchProblems.missingApi,
        ...window.browserProblems.missingApi,
      ]),
    ],
    seconds: { engineAndWindow: Math.round((performance.now() - started) / 1000) },
  };

  const ms = (n) => (n === undefined || n === null ? "n/a" : `${Math.round(n * 10) / 10} ms`);
  const mb = (n) => `${(n / 1_000_000).toFixed(2)} MB`;
  const f = report.f;
  const bootCalls = report.d.calls;
  const listCalls = (bootCalls.listChats ?? 0) + (bootCalls.listChatSummaries ?? 0);
  const getChatMsAt = (n) => report.stub.engineMs.getChat.find(([count]) => count === n)?.[1];
  const rows = [
    [
      "(a)",
      `List every chat as boot does (${report.a.flow}; ${report.a.chats} chats); median of 5; the engine alone, no IPC`,
      `${ms(report.a.wallMs)}, ${report.a.statements} SQL statements`,
    ],
    [
      "(b)",
      "One reply, 500 deltas = 30 KB over 2 s: writes of its content, bytes written, time writing it (its content statements plus every BEGIN and COMMIT of the reply; median of 3)",
      `${report.b.contentWrites} writes, ${mb(report.b.contentBytes)}, ${ms(report.b.writeMs)} (${report.b.writeStatements} write statements of all kinds in the reply)`,
    ],
    [
      "(c)",
      `10 replies at once (${report.c.maxRunningAtOnce} in flight), each ${report.c.deltasPerReply} deltas = ${report.c.replyBytes / 1000} KB over ${report.c.deliveredOverMs / 1000} s with ${report.c.toolRounds} tool rounds spread through it: \`change\` events the engine emits, their JSON bytes, time in \`getChat\` building them; with the coalescer of \`main.ts\` (when the checkout has one) the events and bytes that reach the window; content writes and the time they took, all replies together (median of 3; whole run ${ms(report.c.wallMs)})`,
      `${report.c.changeEvents} events, ${mb(report.c.changeBytes)}, ${ms(report.c.getChatMs)}${report.c.sentEvents === null ? "" : `; to the window ${report.c.sentEvents} events, ${mb(report.c.sentBytes)}`}; ${report.c.contentWrites} content writes, ${ms(report.c.writeMs)}`,
    ],
    [
      "(d)",
      `First transcript paint, from the start of the renderer bundle (median of ${report.d.loads} loads; ${report.d.items} messages, ${report.d.sidebarRows} sidebar rows)`,
      ms(report.d.fromBundleStartMs),
    ],
    [
      "(d)",
      "Calls the renderer made to the engine at boot (`getChat` calls, list calls): criterion 2's own measure",
      `${bootCalls.getChat ?? 0} getChat, ${listCalls} list`,
    ],
    [
      "(e)",
      `Cold switch to an ${SEED.mediumMessages}-message chat the page has not shown before, click to the frame after layout (median / p95 of ${PLAN.switchRounds} chats, each a chat of the seed; ${report.e.medium.items} items mounted; to layout alone ${ms(report.e.medium.layout.median)} / ${ms(report.e.medium.layout.p95)}; ${report.e.medium.getChatCallsPerSwitch} \`getChat\` calls per switch; cold check ${report.e.medium.coldCheck})`,
      `${ms(report.e.medium.frame.median)} / ${ms(report.e.medium.frame.p95)}`,
    ],
    [
      "(e)",
      `Cold switch to a ${SEED.longMessages}-message chat the page has not shown before (same; ${report.e.long.items} items mounted; to layout alone ${ms(report.e.long.layout.median)} / ${ms(report.e.long.layout.p95)}; ${report.e.long.getChatCallsPerSwitch} \`getChat\` calls per switch; cold check ${report.e.long.coldCheck})`,
      `${ms(report.e.long.frame.median)} / ${ms(report.e.long.frame.p95)}`,
    ],
    [
      "(e)",
      `Draws per cold switch to an ${SEED.mediumMessages}-message chat (median of ${PLAN.switchRounds}; the benchmark hooks count the bodies of \`JaiApp\`, \`ChatSidebar\` and the sidebar's rows, \`ChatRow\`; the sidebar has ${report.e.medium.sidebarRows} rows)`,
      `${report.e.medium.drawn.JaiApp} / ${report.e.medium.drawn.ChatSidebar} / ${report.e.medium.drawn.ChatRow} (shell / sidebar / rows)`,
    ],
    [
      "(f)",
      `Bodies of \`JaiApp\` / \`ChatSidebar\` run while 10 background chats stream (${f.background.events} deltas)`,
      `${f.background.renders.JaiApp ?? 0} / ${f.background.renders.ChatSidebar ?? 0}`,
    ],
    [
      "(f)",
      `Bodies of \`JaiApp\` / \`ChatSidebar\` run while the active chat streams (${f.active.events} deltas)`,
      `${f.active.renders.JaiApp ?? 0} / ${f.active.renders.ChatSidebar ?? 0}`,
    ],
    [
      "(g)",
      `Render per chunk of a ${report.g.bytes / 1000} KB streaming Markdown reply in the shown chat (${report.g.chunks} chunks of ${Math.round(report.g.bytes / report.g.chunks)} B, each timed to a change in the streaming message and forced layout; chunks that changed nothing: ${report.g.unchanged}; median / p95; whole reply ${report.g.totalMs} ms)`,
      `${ms(report.g.perChunkMs.median)} / ${ms(report.g.perChunkMs.p95)}`,
    ],
    [
      "(h)",
      `\`BrowserHost\` tick per frame, Browser pane open, page idle (median / p95 / max of ${report.h.idle.frames.n} frames); this is the row decision 9's 1 ms gate reads`,
      `${ms(report.h.idle.frames.median)} / ${ms(report.h.idle.frames.p95)} / ${ms(report.h.idle.frames.max)}`,
    ],
    [
      "(h)",
      `Same while the shown chat streams (${report.h.streaming.frames.n} frames); includes the layout that React's commit forces when the tick reads the slot's box`,
      `${ms(report.h.streaming.frames.median)} / ${ms(report.h.streaming.frames.p95)} / ${ms(report.h.streaming.frames.max)}`,
    ],
  ];
  const table = [
    `Load average (1, 5, 15 min) at start ${report.loadAverage.start.join(", ")}, at end ${report.loadAverage.end.join(", ")} on ${report.machine.cpus} cores; ${report.framesPerSecond.hz} frames/s in the never-shown window; Electron ${report.versions.electron}, Node ${report.versions.node}; commit ${report.commit}.`,
    `Seed: ${report.seed.chats} chats, the same in every window: ${SEED.plainChats} of ${SEED.messages} messages, ${SEED.mediumChats} of ${SEED.mediumMessages} and ${SEED.longChats} of ${SEED.longMessages} (${report.seed.messages} messages). The stub window.jai answers \`getChat\` after the engine's own median for a chat of that size (${SEED.messages} messages ${ms(getChatMsAt(SEED.messages))}, ${SEED.mediumMessages} ${ms(getChatMsAt(SEED.mediumMessages))}, ${SEED.longMessages} ${ms(getChatMsAt(SEED.longMessages))}) plus ${IPC_ALLOWANCE_MS} ms for IPC, one request at a time; the list the same way (${ms(report.stub.engineMs.listChats)}).`,
    "",
    "| | What it measures | Result |",
    "|---|---|---|",
    ...rows.map(([id, what, value]) => `| ${id} | ${what.replaceAll("|", "\\|")} | ${value} |`),
  ].join("\n");

  console.log(table);
  console.log("");
  console.log(JSON.stringify(report, null, 2));
  if (report.missingApi.length)
    log("window.jai methods the stub does not have, and the page called: " + report.missingApi);
  log(`done in ${Math.round((performance.now() - started) / 1000)} s`);
} finally {
  remove();
}
