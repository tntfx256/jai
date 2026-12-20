import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FixtureChatEngine } from "./fixtures/engine.mjs";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { createWorkspaceKnowledge } from "../src/workspace-knowledge.ts";
import { moveTarget } from "../src/worktrees.ts";

const route = { id: "one", provider: "test", account: "a", model: "model" };
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd });

/** A repository with a worktree, another repository with one of its own, and a chat attached to the first. */
function setup(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-work-in-")));
  const repo = (name) => {
    const root = join(dir, name);
    mkdirSync(join(root, "sub"), { recursive: true });
    git(root, "init", "-q", "-b", "main");
    git(root, "commit", "-q", "--allow-empty", "-m", "start");
    git(root, "worktree", "add", "-q", "-b", `feat/${name}`, join(dir, `${name}-tree`));
    return root;
  };
  const home = repo("project");
  repo("other");
  mkdirSync(join(dir, "sibling"));
  mkdirSync(join(dir, "nobody"));
  symlinkSync(join(dir, "sibling"), join(home, "link-out"));
  const tools = createMacTools({ workspaceRoot: join(dir, "scratch") });
  const steps = [];
  const requests = [];
  const engine = new FixtureChatEngine({
    dbPath: join(dir, "db.sqlite"),
    routes: [route],
    toolRegistry: tools,
    workspaceKnowledge: createWorkspaceKnowledge({ home: join(dir, "nobody") }),
    transport: {
      async run({ messages, tools: turn }) {
        requests.push(messages);
        const results = [];
        for (const [name, args] of steps.shift() ?? [])
          results.push(await turn.call({ name, id: `c${results.length}`, arguments: args }));
        requests.at(-1).results = results;
        return "done";
      },
    },
  });
  t.after(async () => {
    await engine.whenIdle();
    await engine.close();
    await tools.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const chat = engine.createChat();
  const send = async (...calls) => {
    steps.push(calls);
    await engine.send(chat.id, "go", route.id);
    await engine.whenIdle();
    return requests.at(-1).results;
  };
  return { dir, home, engine, chat, send, requests };
}
const pwd = ["bash", { command: "pwd -P" }];
const move = (folder) => ["work_in", { folder }];
const where = (result) => result.content.match(/\/[^\s"\\]+/)?.[0];

test("a chat moves to a worktree of its project: the same turn and the next work there, and it can go back", async (t) => {
  const { dir, home, engine, chat, send } = setup(t);
  await engine.setChatWorkspace(chat.id, home);
  const tree = join(dir, "project-tree");
  const [before, moved, after] = await send(pwd, move(tree), pwd);
  assert.equal(where(before), home);
  assert.equal(moved.isError, false, moved.content);
  assert.equal(where(after), tree);
  assert.deepEqual((await engine.chatWorkspace(chat.id)).worktree, {
    project: "project",
    branch: "feat/project",
  });
  assert.equal((await engine.chatWorkspace(chat.id)).folder, tree);
  assert.equal(engine.getChat(chat.id).workspacePath, home, "the attached folder is unchanged");
  const [next, back, atHome] = await send(pwd, move(home), pwd);
  assert.equal(where(next), tree);
  assert.equal(back.isError, false);
  assert.equal(where(atHome), home);
  assert.equal((await engine.chatWorkspace(chat.id)).worktree, undefined);
  assert.deepEqual(
    engine.toolActivity(chat.id).flatMap((call) => (call.folderMove ? [call.folderMove] : [])),
    [
      { kind: "moved", folder: "project-tree", branch: "feat/project" },
      { kind: "back", folder: "project", branch: "main" },
    ],
  );
});

test("a chat may move inside its folder and nowhere else", async (t) => {
  const { dir, home, engine, chat, send } = setup(t);
  const [unattached] = await send(move(home));
  assert.equal(unattached.isError, true, "no attached folder, nowhere to move");
  await engine.setChatWorkspace(chat.id, home);
  const refused = [
    join(dir, "sibling"),
    "..",
    "link-out",
    join(dir, "other"),
    join(dir, "other-tree"),
    join(dir, "project-tree", ".."),
    "/",
    join(dir, "nowhere"),
  ];
  const results = await send(...refused.map(move), pwd);
  for (const [i, folder] of refused.entries()) assert.equal(results[i].isError, true, folder);
  assert.equal(where(results.at(-1)), home);
  const [inside, at] = await send(move("sub"), pwd);
  assert.equal(inside.isError, false, inside.content);
  assert.equal(where(at), join(home, "sub"));
});

test("a removed worktree puts the chat back, says so once, and the user's own choice ends a move", async (t) => {
  const { dir, home, engine, chat, send, requests } = setup(t);
  await engine.setChatWorkspace(chat.id, home);
  const tree = join(dir, "project-tree");
  await send(move(tree));
  // Removed by the chat itself, mid-turn: nothing runs until it moves back, whatever it calls in between.
  const remove = ["bash", { command: `cd '${home}' && git worktree remove '${tree}'` }];
  const write = ["bash", { command: "echo no > written.txt" }];
  const [removed, refused, note, again, back, after] = await send(
    remove,
    write,
    ["notify_user", { title: "t", message: "m" }],
    write,
    move(home),
    pwd,
  );
  assert.equal(removed.isError, false, removed.content);
  for (const result of [refused, again]) {
    assert.equal(result.isError, true);
    assert.match(result.content, /is gone\. Nothing ran/);
  }
  assert.ok(note);
  assert.equal(existsSync(join(home, "written.txt")), false);
  assert.equal(back.isError, false, back.content);
  assert.equal(where(after), home);
  assert.equal((await engine.chatWorkspace(chat.id)).folder, home);

  // Removed by someone else, between turns: the chat is told, once.
  git(home, "worktree", "add", "-q", tree, "feat/project");
  await send(move(tree));
  git(home, "worktree", "remove", tree);
  await send(pwd);
  assert.match(JSON.stringify(requests.at(-1)), /You are back in /);
  assert.equal(engine.getChat(chat.id).messages.at(-1).metrics.folderLost, "project");
  await send(pwd);
  assert.equal(engine.getChat(chat.id).messages.at(-1).metrics.folderLost, undefined);

  // The attached folder itself gone is the tool's own error, not an invitation to call again.
  await engine.setChatWorkspace(chat.id, join(dir, "sibling"));
  const [, missing] = await send(["bash", { command: `rm -rf '${join(dir, "sibling")}'` }], pwd);
  assert.equal(missing.isError, true);
  assert.doesNotMatch(missing.content, /Call work_in/);
  mkdirSync(join(dir, "sibling"));
  await engine.setChatWorkspace(chat.id, home);

  await send(move("sub"));
  await engine.setChatWorkspace(chat.id, join(dir, "sibling"));
  assert.equal((await engine.chatWorkspace(chat.id)).folder, join(dir, "sibling"));
  await engine.setChatWorkspace(chat.id, home);
  assert.equal((await engine.chatWorkspace(chat.id)).folder, home, "the move did not come back");
});

test("an agent started after a move works in the worktree, and has no way to move", async (t) => {
  const { dir, home, engine, chat, send, requests } = setup(t);
  await engine.setChatWorkspace(chat.id, home);
  const tree = join(dir, "project-tree");
  await send(move(tree), ["agent_start", { brief: "look", acceptance: "seen" }]);
  const [agent] = engine.listAgents(chat.id);
  assert.equal(engine.workspaceBinding(agent.id).folder, tree);
  const agentRequest = requests.find((messages) =>
    messages.some((m) => m.role === "system" && m.content.startsWith("You are an agent:")),
  );
  assert.ok(agentRequest);
});

test("git files written by hand do not open another repository, and a pipe among them does not hang", (t) => {
  const { dir, home } = setup(t);
  const other = join(dir, "other");
  // Inside a real .git directory, `commondir` is not followed.
  writeFileSync(join(home, ".git", "commondir"), `${other}/.git\n`);
  assert.equal(moveTarget(home, other), null);
  assert.equal(moveTarget(home, join(dir, "project-tree"))?.kind, "worktree");
  // A folder that only says it belongs to a repository is not a repository.
  writeFileSync(join(dir, "sibling", ".git"), `gitdir: ${other}/.git\n`);
  assert.equal(moveTarget(join(dir, "sibling"), other), null);
  rmSync(join(dir, "sibling", ".git"));
  execFileSync("mkfifo", [join(dir, "sibling", ".git")]);
  assert.equal(moveTarget(join(dir, "sibling"), other), null);
});

test("a move never goes above the attached folder, and a worktree inside it is shown as one", (t) => {
  const { dir, home } = setup(t);
  assert.equal(moveTarget(join(home, "sub"), home), null);
  assert.equal(moveTarget(join(home, "sub"), join(dir, "project-tree"))?.kind, "worktree");
  const inner = join(home, "inner");
  git(home, "worktree", "add", "-q", "-b", "feat/inner", inner);
  assert.deepEqual(moveTarget(home, inner), {
    kind: "worktree",
    branch: "feat/inner",
    project: "project",
  });
});

test("a folder the user changes in the sidebar ends the moves made from it", async (t) => {
  const { dir, home, engine, chat, send } = setup(t);
  const folder = (await engine.createFolder("Work", null, home)).folders.at(-1);
  engine.moveChat(chat.id, folder.id);
  const tree = join(dir, "project-tree");
  await send(move(tree));
  await engine.setFolderWorkspace(folder.id, join(dir, "sibling"));
  await engine.setFolderWorkspace(folder.id, home);
  assert.equal((await engine.chatWorkspace(chat.id)).folder, home, "the move did not come back");
  await send(move(tree));
  engine.moveChat(chat.id, null);
  engine.moveChat(chat.id, folder.id);
  assert.equal((await engine.chatWorkspace(chat.id)).folder, home);
});
