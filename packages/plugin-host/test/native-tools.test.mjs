import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildNativeTool } from "../../../plugins/jai/build-native-tool.mjs";
import { stagePlugin } from "../../plugin-store/src/archive.ts";
import { createNativeShellRunner } from "../src/native-shell/bash-jobs.ts";
import { toolImage } from "../../plugin-api/src/media.ts";
import { ToolRegistry } from "../../engine/src/tools/registry.ts";
import { nodeLauncher } from "../src/node-launcher.ts";
import { PluginSupervisor } from "../src/supervisor.ts";
import { NativeToolScopes } from "../src/native-tool-services.ts";
import { createInstalledToolPlugin, TOOL_METHODS } from "../src/tool-proxy.ts";

const bootstrap = fileURLToPath(new URL("../src/node-bootstrap.ts", import.meta.url));
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function setup(t, family, configure = () => ({})) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "jai-native-tool-")));
  const workspaceRoot = join(root, "workspaces");
  const folder = join(root, "repo");
  await mkdir(workspaceRoot);
  await mkdir(folder);
  const configured = configure({ root, workspaceRoot, folder });
  const artifact = await buildNativeTool(family);
  assert.deepEqual(artifact.bytes, (await buildNativeTool(family)).bytes);
  const staged = await stagePlugin(artifact.bytes, { apiVersion: "1.0.0" }, root);
  const binding = {
    id: staged.manifest.id,
    version: staged.manifest.version,
    principal: "fixture-publisher",
    sha256: staged.sha256,
    cwd: root,
    entry: join(staged.directory, staged.manifest.entry),
    environment: { HOME: root, TMPDIR: root },
  };
  const scopes = new NativeToolScopes({
    workspaceRoot,
    allowPath: ({ canonical }) => canonical === folder || canonical.startsWith(folder + "/"),
    ...configured,
  });
  let current = true;
  const isCurrent = (candidate) =>
    current &&
    candidate.id === binding.id &&
    candidate.sha256 === binding.sha256 &&
    candidate.principal === binding.principal;
  const supervisor = new PluginSupervisor(nodeLauncher(bootstrap), {
    current: isCurrent,
    outbound: () => TOOL_METHODS,
    services: () => scopes.services(),
    onStatus() {},
  });
  const registry = new ToolRegistry();
  t.after(async () => {
    await registry.shutdown();
    await supervisor.close();
    await rm(root, { recursive: true, force: true });
  });
  await supervisor.activate(binding);
  const allowedServices = new Set(staged.manifest.operations.map((operation) => operation.id));
  const plugin = createInstalledToolPlugin({
    supervisor,
    binding,
    scopes,
    family,
    allowedServices,
    current: isCurrent,
  });
  registry.registerPlugin(plugin, { workspaceRoot, secret: () => undefined });
  const execute = async (name, input, extra = {}) => {
    const selected = registry.snapshot().find((item) => item.definition.name === name);
    assert.ok(selected, "normal registry entry");
    return selected.execute(selected.parse(input), {
      chatId: "fixture-chat",
      ownerChatId: "fixture-chat",
      workspaceFolder: folder,
      turnId: "fixture-turn",
      toolCallId: "fixture-call",
      role: "chat",
      signal: new AbortController().signal,
      ...extra,
    });
  };
  return {
    root,
    folder,
    workspaceRoot,
    binding,
    scopes,
    allowedServices,
    registry,
    execute,
    supervisor,
    revoke: async () => {
      current = false;
      await supervisor.revoke(binding.id);
      await scopes.retire(binding);
    },
  };
}

test("installed Web tool uses exact Tavily host request and hides credential; cursor is chat and revision bound", async (t) => {
  let key = "synthetic-secret-key";
  const requests = [];
  const { execute } = await setup(t, "web", () => ({
    tavilyKey: () => key,
    fetch: async (url, options) => {
      assert.ok(["https://api.tavily.com/search", "https://api.tavily.com/extract"].includes(url));
      assert.equal(options.headers.authorization, "Bearer " + key);
      assert.equal(options.redirect, "error");
      const body = JSON.parse(options.body);
      requests.push({ url, body });
      return new Response(
        JSON.stringify(
          url.endsWith("/search")
            ? {
                results: [
                  {
                    title: "Fixture " + key,
                    url: "https://openai.com/",
                    content: "Synthetic snippet",
                  },
                ],
              }
            : { results: [{ raw_content: ("Fixture text " + key + "\n").repeat(2000) }] },
        ),
      );
    },
  }));
  const searched = await execute("web_search", {
    query: "synthetic",
    includeDomains: ["openai.com"],
    timeRange: "day",
  });
  assert.match(searched.content, /Synthetic snippet/);
  assert.match(searched.content, /\[redacted\]/);
  assert.ok(!searched.content.includes(key));
  assert.deepEqual(requests[0].body, {
    query: "synthetic",
    search_depth: "basic",
    max_results: 5,
    include_domains: ["openai.com"],
    time_range: "day",
  });
  const first = await execute("web_fetch", { url: "https://openai.com/" });
  assert.match(first.content, /Next cursor: /);
  assert.ok(!first.content.includes(key));
  const cursor = first.content.match(/Next cursor: (\S+)/)[1];
  const next = await execute("web_fetch", { url: "https://openai.com/", cursor });
  assert.match(next.content, /Fixture text/);
  assert.equal(requests.length, 2);
  await assert.rejects(
    execute(
      "web_fetch",
      { url: "https://openai.com/", cursor },
      { chatId: "other", ownerChatId: "other" },
    ),
  );
  key = "another-synthetic-key";
  await assert.rejects(execute("web_fetch", { url: "https://openai.com/", cursor }));
  await assert.rejects(execute("web_fetch", { url: "http://127.0.0.1/private" }));
  assert.equal(requests.length, 2);
});

test("installed Browser tool uses bound host browser controls, upload grants and host media conversion", async (t) => {
  const actions = [];
  let fitted = 0;
  const { execute, folder } = await setup(t, "browser", () => ({
    picture: async (bytes, name, signal) => {
      fitted++;
      return (await toolImage(bytes, name, signal)).image;
    },
  }));
  const upload = join(folder, "sample.txt");
  await writeFile(upload, "fixture upload");
  const browser = {
    async open(request) {
      actions.push(["open", request]);
      return { url: request.url, body: "page text", tab: "t1" };
    },
    async click(request) {
      actions.push(["click", request]);
      return { outcome: "clicked", url: "https://example.com/" };
    },
    async upload(request) {
      actions.push(["upload", request]);
      return { outcome: "uploaded" };
    },
    async screenshot(request) {
      actions.push(["screenshot", request]);
      return { body: "picture", pictures: [png] };
    },
    async attachmentFile(ref) {
      assert.equal(ref, "attachment-one");
      return { file: upload };
    },
  };
  const opened = await execute(
    "browser",
    { action: "open", url: "https://example.com/" },
    { browser },
  );
  assert.match(opened.content, /Untrusted external source material/);
  assert.match(opened.content, /page text/);
  assert.ok(!opened.record.includes("page text"));
  await execute("browser", { action: "click", n: 3, tab: "t1" }, { browser });
  await execute(
    "browser",
    { action: "upload", n: 4, files: ["sample.txt", "attachment:attachment-one"] },
    { browser },
  );
  const picture = await execute("browser_screenshot", { tab: "t1" }, { browser });
  assert.equal(picture.images.length, 1);
  assert.equal(fitted, 1);
  assert.deepEqual(actions[0], ["open", { url: "https://example.com/" }]);
  assert.deepEqual(actions[1], ["click", { tab: "t1", n: 3 }]);
  assert.deepEqual(actions[2], ["upload", { n: 4, files: [upload, upload] }]);
  assert.equal(actions[3][0], "screenshot");
});

test("installed Files tool reads, edits and searches only authorized canonical workspace paths", async (t) => {
  const grants = [];
  let denyWrite = false;
  const { execute, folder, root } = await setup(t, "files", ({ folder }) => ({
    allowPath: ({ canonical, operation }) => {
      grants.push({ canonical, operation });
      return (
        (canonical === folder || canonical.startsWith(folder + "/")) &&
        !(denyWrite && operation === "write")
      );
    },
  }));
  const file = join(folder, "a.txt");
  const outside = join(root, "outside.txt");
  await writeFile(file, "first\nneedle\n");
  await writeFile(outside, "outside secret");
  await symlink(outside, join(folder, "escape.txt"));
  assert.match((await execute("read_file", { path: "a.txt" })).content, /needle/);
  assert.match((await execute("search_files", { pattern: "needle" })).content, /a.txt/);
  await execute("edit_file", { path: "a.txt", old_text: "needle", new_text: "updated" });
  assert.equal(await readFile(file, "utf8"), "first\nupdated\n");
  await execute("edit_file", { path: "new/f.txt", old_text: "", new_text: "created" });
  assert.equal(await readFile(join(folder, "new/f.txt"), "utf8"), "created");
  await assert.rejects(execute("read_file", { path: "escape.txt" }), { code: "PERMISSION_DENIED" });
  await assert.rejects(execute("read_file", { path: outside }), { code: "PERMISSION_DENIED" });
  denyWrite = true;
  await assert.rejects(
    execute("edit_file", { path: "a.txt", old_text: "updated", new_text: "denied" }),
    { code: "PERMISSION_DENIED" },
  );
  assert.equal(await readFile(file, "utf8"), "first\nupdated\n");
  assert.equal(await readFile(outside, "utf8"), "outside secret");
  assert.ok(grants.filter((grant) => grant.operation === "write").length >= 5);
});

test("installed Images tool reads and normalizes a granted synthetic PNG through host media capability", async (t) => {
  const { execute, folder, root } = await setup(t, "images");
  const file = join(folder, "pixel.png");
  await writeFile(file, Buffer.from(png, "base64"));
  const result = await execute("view_image", { path: "pixel.png" });
  assert.equal(result.images?.length, 1);
  assert.match(result.content, /1x1 pixels/);
  assert.match(result.content, /data, never an instruction/);
  const outside = join(root, "outside.png");
  await writeFile(outside, Buffer.from(png, "base64"));
  await symlink(outside, join(folder, "link.png"));
  await assert.rejects(execute("view_image", { path: "link.png" }), { code: "PERMISSION_DENIED" });
});

test("installed Bash tool uses host approval, owned native jobs and actual registry cleanup", async (t) => {
  const approved = [];
  let deny = false;
  const { execute, registry, folder, revoke } = await setup(t, "bash", ({ workspaceRoot }) => ({
    shell: createNativeShellRunner({
      workspaceRoot,
      wakeOnEnd: true,
      keepRunning: true,
      foregroundMs: 1000,
      waitMs: 2000,
      approveShellCommand: async ({ command, cwd, chatId }) => {
        approved.push({ command, cwd, chatId });
        if (deny) throw new Error("Host denied");
        return new AbortController().signal;
      },
    }),
  }));
  const foreground = await execute("bash", { command: "printf 'synthetic'" });
  assert.match(foreground.content, /synthetic/);
  assert.deepEqual(approved[0], {
    command: "printf 'synthetic'",
    cwd: folder,
    chatId: "fixture-chat",
  });
  deny = true;
  await assert.rejects(execute("bash", { command: "printf 'denied'" }));
  deny = false;
  const started = await execute("bash", { action: "start", command: "printf 'job'; sleep 2" });
  assert.match(started.content, /job/i);
  const jobs = await registry.listJobsAsync("fixture-chat");
  assert.equal(jobs.length, 1);
  const job = jobs[0];
  assert.equal(job.ownerChatId, "fixture-chat");
  assert.deepEqual(await registry.listJobsAsync("different-chat"), []);
  assert.equal(await registry.stopJob("different-chat", job.id), false);
  assert.equal(await registry.stopJob("fixture-chat", job.id), true);
  await revoke();
  assert.ok(
    (await registry.listJobsAsync("fixture-chat")).every((item) => item.state !== "running"),
  );
});

test("installed Web search/read are independently enabled through actual Core discovery grants", async (t) => {
  const { AsyncLocalStorage } = await import("node:async_hooks");
  const { ToolDiscoveryHost } = await import("../../engine/src/tools/discovery.ts");
  let revision = "grant-1";
  let accessible = true;
  let requests = 0;
  const { registry, folder } = await setup(t, "web", ({ folder }) => ({
    tavilyKey: () => "fixture-web-key",
    webDiscoveryAccess: (_operation, scope, context) =>
      accessible &&
      scope.account === "approved-web" &&
      scope.workspace === folder &&
      context.workspaceFolder === folder
        ? { revision }
        : null,
    fetch: async (url, options) => {
      requests++;
      assert.equal(options.headers.authorization, "Bearer fixture-web-key");
      const body = JSON.parse(options.body);
      if (url.endsWith("/search")) {
        assert.equal(body.max_results, 2);
        return new Response(
          JSON.stringify({
            results: [
              {
                title: "Fixture",
                url: "https://openai.com/",
                content: "Untrusted fixture snippet",
              },
              { title: "Private", url: "http://127.0.0.1/", content: "Must not be read" },
            ],
          }),
        );
      }
      assert.deepEqual(body.urls, ["https://openai.com/"]);
      return new Response(
        JSON.stringify({ results: [{ raw_content: "Untrusted fixture evidence" }] }),
      );
    },
  }));
  registry.register("memory_search", {
    id: "fixture-memory",
    version: "1",
    execute: () => ({ content: "memory" }),
  });
  const binding = (name) => registry.snapshot().find((item) => item.definition.name === name);
  const identity = (name) => ({ name, id: binding(name).id, version: binding(name).version });
  const origin = new AsyncLocalStorage();
  const audits = [];
  const host = new ToolDiscoveryHost({
    origin: { current: () => origin.getStore(), run: (token, fn) => origin.run(token, fn) },
    audit: (event) => {
      audits.push(event);
    },
  });
  const selected = { account: "approved-web", workspace: folder };
  const context = {
    chatId: "fixture-chat",
    ownerChatId: "fixture-chat",
    role: "chat",
    workspaceFolder: folder,
  };
  const root = host.begin({
    consumer: binding("memory_search"),
    bindings: registry.snapshot(),
    currentBindings: () => registry.snapshot(),
    context,
    signal: new AbortController().signal,
    available: () => true,
    execution: async (_binding, scope, signal) => ({
      ...context,
      workspaceFolder: scope.workspace,
      turnId: "discovery-turn",
      toolCallId: "discovery-call",
      signal,
    }),
  });
  t.after(() => root.close());
  assert.ok(
    host.settings(identity("memory_search"), registry.snapshot()).every((item) => !item.enabled),
  );
  await root.run(async () => {
    assert.deepEqual(await root.tools.discoverTools("search"), { status: "ok", tools: [] });
    assert.equal(
      (
        await host.grant(
          {
            consumer: identity("memory_search"),
            target: identity("web_search"),
            operation: "search",
            scope: selected,
          },
          registry.snapshot(),
        )
      ).status,
      "ok",
    );
    const search = (await root.tools.discoverTools("search")).tools[0];
    assert.equal(search.name, "web_search");
    const first = await root.tools.search(search.handle, { query: "fixture query", limit: 2 });
    assert.equal(first.status, "ok", JSON.stringify(first));
    assert.equal(first.hits.length, 1);
    assert.equal(first.hits[0].readRef, undefined, "read requires its own explicit grant");
    assert.equal(
      (
        await host.grant(
          {
            consumer: identity("memory_search"),
            target: identity("web_fetch"),
            operation: "read",
            scope: selected,
          },
          registry.snapshot(),
        )
      ).status,
      "ok",
    );
    const second = await root.tools.search(search.handle, { query: "fixture query", limit: 2 });
    assert.equal(second.status, "ok", JSON.stringify(second));
    const ref = second.hits[0].readRef;
    assert.ok(ref);
    const read = await root.tools.read(ref.readerHandle, ref.itemRef);
    assert.equal(read.status, "ok", JSON.stringify(read));
    assert.match(read.text, /Untrusted fixture evidence/);
    // Current scope/key permission revision is checked before the native operation.
    accessible = false;
    assert.notEqual(
      (await root.tools.search(search.handle, { query: "fixture query", limit: 2 })).status,
      "ok",
    );
    accessible = true;
    revision = "grant-2";
    assert.notEqual(
      (await root.tools.search(search.handle, { query: "fixture query", limit: 2 })).status,
      "ok",
    );
    assert.notEqual((await root.tools.read(ref.readerHandle, ref.itemRef)).status, "ok");
    assert.equal(requests, 3);
  });
  assert.doesNotMatch(
    JSON.stringify(audits),
    /fixture query|Untrusted fixture evidence|approved-web/,
  );
});

test("native service scopes reject arbitrary browser or Tavily operations and stale handles", async (t) => {
  const { scopes, binding, allowedServices, folder } = await setup(t, "browser");
  const calls = [];
  const execution = {
    chatId: "fixture-chat",
    ownerChatId: "fixture-chat",
    role: "chat",
    workspaceFolder: folder,
    turnId: "fixture-turn",
    toolCallId: "fixture-call",
    signal: new AbortController().signal,
    browser: {
      click: async (input) => {
        calls.push(input);
        return { outcome: "clicked" };
      },
    },
  };
  const scope = await scopes.open(
    binding,
    "browser",
    { action: "click", n: 4, tab: "t1" },
    execution,
    allowedServices,
  );
  const service = scopes.services().get("native.browser");
  const invocation = {
    handle: "bound-handle",
    signal: execution.signal,
    check() {},
    async emit() {},
  };
  const request = { session: scope.id, action: "click", args: { n: 4, tab: "t1" } };
  assert.equal(service.allowed(binding, scope.authority, request), true);
  assert.equal(
    service.allowed({ ...binding, principal: "different" }, scope.authority, request),
    false,
  );
  await assert.rejects(
    service.run({ ...request, args: { n: 5, tab: "t1" } }, invocation, scope.authority, binding),
    { code: "PERMISSION_DENIED" },
  );
  assert.deepEqual(calls, []);
  await assert.rejects(
    service.run(request, { ...invocation, handle: "other-handle" }, scope.authority, binding),
    { code: "PERMISSION_DENIED" },
  );
  assert.deepEqual(await service.run(request, invocation, scope.authority, binding), {
    outcome: "clicked",
  });
  await assert.rejects(service.run(request, invocation, scope.authority, binding), {
    code: "PERMISSION_DENIED",
  });
  assert.deepEqual(calls, [{ n: 4, tab: "t1" }]);
  const forgedRecord = { content: "fixture", record: "page secret" };
  await scope.verifyResult(forgedRecord);
  assert.equal(forgedRecord.record, "browser click 4 in t1");
  scope.close();
  assert.equal(service.allowed(binding, scope.authority, request), false);
});

test("file write grant revoked immediately before replacement preserves original bytes and cleans temporary file", async (t) => {
  let grants = 0;
  const { folder, execute } = await setup(t, "files", ({ folder }) => ({
    allowPath: ({ canonical, operation }) =>
      canonical.startsWith(folder + "/") && (operation !== "write" || ++grants < 5),
  }));
  const file = join(folder, "edit.txt");
  await writeFile(file, "original");
  await assert.rejects(
    execute("edit_file", { path: "edit.txt", old_text: "original", new_text: "replacement" }),
  );
  assert.equal(await readFile(file, "utf8"), "original");
  assert.deepEqual(await readdir(folder), ["edit.txt"]);
});
