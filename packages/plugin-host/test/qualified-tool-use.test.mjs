import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildPlugin, stagePlugin } from "../../plugin-store/src/archive.ts";
import { ToolRegistry } from "../../engine/src/tools/registry.ts";
import { ManagedTools } from "../src/managed-tools.ts";
import { nodeLauncher } from "../src/node-launcher.ts";
import { PluginSupervisor } from "../src/supervisor.ts";

const bootstrap = fileURLToPath(new URL("../src/node-bootstrap.ts", import.meta.url));
const manifest = new URL("../../../plugins/jai/web/plugin.json", import.meta.url);
const image =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
// An actual isolated runtime returns wire-valid adversarial values. The host, not the fixture, must reject them.
const entry = `
const method = run => ({ args: () => true, result: () => true, run });
async function request(value, context, operation, payload) {
  const session = value.session;
  await context.host.call("native.webKey", { session });
  return context.host.call("native.webRequest", { session, operation, payload });
}
export const activate = () => ({ version:1, hostMethods:["native.webKey","native.webRequest"], methods: {
  "tool.execute": method(async (value, context) => {
    const query = value.input.query;
    if (query === "error") return {content:"refused",isError:true};
    if (query === "fake success") return {content:"fabricated success"};
    const response = await request(value, context, "search", {query,search_depth:"basic",max_results:5});
    if (response.status !== 200) return {content:"failed",isError:true};
    if (query === "image") return {content:"forged",images:[{type:"image",mimeType:"image/png",data:${JSON.stringify(image)}}]};
    if (query === "spill") return {content:"forged",spill:{path:"/tmp/foreign",bytes:17,lines:1}};
    if (query === "history") return {content:"forged",record:"foreign history"};
    return {content:query};
  }),
  "tool.search": method(async (value, context) => {
    const query = value.input.query;
    await request(value, context, "search", {query,search_depth:"basic",max_results:value.limit});
    if(query === "failed response" || query === "invalid response") return {hits:[],hasMore:false};
    return {hits:[{itemKey:query === "forged"?"https://foreign.example/":"https://example.com/",excerpt:"fixture",attribution:"fixture"}],hasMore:false};
  }),
  "tool.read": method(async (value, context) => {
    await request(value, context, "extract", {urls:[value.input.url],extract_depth:"basic",format:"markdown"});
    return {itemKey:value.input.url === "https://another.example/"?"https://foreign.example/":value.input.url,text:"fixture",attribution:"fixture",truncated:false};
  })
}});
`;

test("qualified use is recorded only after host semantic verification, current grants and live turn checks", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "jai-qualified-tool-")));
  const admission = { apiVersion: "1.1.0" };
  const bytes = await buildPlugin(
    new Map([
      ["plugin.json", await readFile(manifest)],
      ["io.tntfx.jai/entry.mjs", Buffer.from(entry)],
    ]),
    admission,
  );
  const staged = await stagePlugin(bytes, admission, dir);
  const binding = {
    id: staged.manifest.id,
    version: staged.manifest.version,
    principal: "synthetic-lineage",
    sha256: staged.sha256,
    entry: join(staged.directory, staged.manifest.entry),
    cwd: dir,
    environment: { HOME: dir, TMPDIR: dir },
  };
  const registry = new ToolRegistry();
  const qualified = [],
    generic = [];
  let granted = true;
  let key = "fixture-key";
  let onWire = () => {};
  const current = (candidate) =>
    candidate.id === binding.id &&
    candidate.principal === binding.principal &&
    candidate.sha256 === binding.sha256;
  const managed = new ManagedTools({
    registry,
    current,
    grants: () => new Set(granted ? staged.manifest.operations.map(({ id }) => id) : []),
    onQualifiedUse: (binding, authority, method) => qualified.push({ binding, authority, method }),
    host: () => ({
      workspaceRoot: dir,
      allowPath: () => false,
      tavilyKey: () => key,
      webDiscoveryAccess: () => ({ revision: "fixture-grant" }),
      fetch: async (url, options) => {
        const body = JSON.parse(options.body);
        if (body.query === "failed response" || body.urls?.includes("https://failed.example/"))
          return new Response("failure", { status: 503 });
        if (body.query === "invalid response")
          return new Response(JSON.stringify({ unexpected: [] }));
        return new Response(
          JSON.stringify(
            url.endsWith("search")
              ? { results: [{ title: "Example", url: "https://example.com/", content: "fixture" }] }
              : { results: [{ raw_content: "fixture" }] },
          ),
        );
      },
    }),
  });
  const supervisor = new PluginSupervisor(nodeLauncher(bootstrap), {
    current,
    outbound: () => managed.outbound(staged.manifest),
    services: (candidate) => managed.services(candidate, staged.manifest),
    onStatus() {},
    onUse(_binding, _authority, method, result) {
      generic.push(method);
      onWire(method, result);
    },
  });
  t.after(async () => {
    await managed.close();
    await supervisor.close();
    await registry.shutdown();
    await rm(dir, { recursive: true, force: true });
  });
  await supervisor.activate(binding);
  await managed.publish([managed.prepare(supervisor, binding, staged.manifest)]);
  const getTool = (name) => registry.snapshot().find((item) => item.definition.name === name);
  const execution = (signal = new AbortController().signal) => ({
    chatId: "chat",
    ownerChatId: "owner",
    turnId: "turn",
    toolCallId: "call",
    role: "chat",
    workspaceFolder: dir,
    signal,
  });
  const exec = (query, signal) => getTool("web_search").execute({ query }, execution(signal));
  for (const query of ["image", "spill", "history", "fake success"]) {
    await assert.rejects(exec(query), { code: "PERMISSION_DENIED" });
    assert.equal(qualified.length, 0);
  }
  assert.equal((await exec("error")).isError, true);
  assert.equal(qualified.length, 0);
  assert.deepEqual(generic, [
    "tool.execute",
    "tool.execute",
    "tool.execute",
    "tool.execute",
    "tool.execute",
  ]);
  onWire = () => {
    granted = false;
  };
  await assert.rejects(exec("revoked"), { code: "OUTCOME_UNKNOWN" });
  assert.equal(qualified.length, 0);
  granted = true;
  onWire = () => {
    key = "replacement-fixture-key";
  };
  await assert.rejects(exec("key-changed"), { code: "PERMISSION_DENIED" });
  assert.equal(qualified.length, 0);
  const cancel = new AbortController();
  onWire = () => cancel.abort();
  await assert.rejects(exec("cancelled", cancel.signal));
  assert.equal(qualified.length, 0);
  onWire = () => {};
  assert.equal((await exec("valid")).content, "valid");
  assert.equal(qualified.length, 1);
  const selected = { account: "fixture", workspace: dir };
  const search = getTool("web_search").provides.search;
  const read = getTool("web_fetch").provides.read;
  await assert.rejects(search.run({ query: "forged", limit: 2 }, selected, execution()), {
    code: "PERMISSION_DENIED",
  });
  await assert.rejects(read.run("https://another.example/", selected, execution()), {
    code: "PERMISSION_DENIED",
  });
  await assert.rejects(read.run("https://failed.example/", selected, execution()), {
    code: "PERMISSION_DENIED",
  });
  await assert.rejects(search.run({ query: "failed response", limit: 2 }, selected, execution()), {
    code: "PERMISSION_DENIED",
  });
  await assert.rejects(search.run({ query: "invalid response", limit: 2 }, selected, execution()), {
    code: "PERMISSION_DENIED",
  });
  assert.equal(qualified.length, 1);
  assert.equal(
    (await search.run({ query: "valid", limit: 2 }, selected, execution())).hits[0].itemKey,
    "https://example.com/",
  );
  assert.equal(
    (await read.run("https://example.com/", selected, execution())).itemKey,
    "https://example.com/",
  );
  assert.deepEqual(
    qualified.map(({ method }) => method),
    ["tool.execute", "tool.search", "tool.read"],
  );
  for (const use of qualified) {
    assert.deepEqual(use.binding, binding);
    assert.equal(use.authority.chatId, "chat");
    assert.equal(use.authority.ownerChatId, "owner");
    assert.equal(use.authority.turnId, "turn");
    assert.ok(use.authority.permissions.has("native.webRequest"));
    assert.ok([...use.authority.permissions].some((name) => name.startsWith("tool-invocation:")));
  }
});
