import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createGitHubRefs,
  parseGitHubRemote,
  queryFor,
  statusFromNode,
  cardFromNode,
  CARD_QUERY,
} from "../src/github-refs.ts";

const node = (fields) => ({ title: "t", ...fields });
const response = (map) => JSON.stringify({ data: { repository: map } });
const setup = ({ onGh, git = "git@github.com:acme/app.git\n", folder = "/work/app" } = {}) => {
  const calls = [];
  let clock = 1_000;
  const run = async (file, args) => {
    calls.push({ file, args });
    if (file === "/usr/bin/git") {
      if (git instanceof Error) throw git;
      return { stdout: git };
    }
    return onGh(args);
  };
  const refs = createGitHubRefs({
    run,
    resolveFolder: () => folder,
    now: () => clock,
    home: "/Users/x",
    gh: "/opt/homebrew/bin/gh",
  });
  return {
    refs,
    calls,
    advance: (ms) => {
      clock += ms;
    },
    gh: () => calls.filter((call) => call.file !== "/usr/bin/git"),
  };
};

test("only github.com remotes give a repository", () => {
  for (const url of [
    "https://github.com/acme/app.git",
    "https://github.com/acme/app",
    "git@github.com:acme/app.git",
    "ssh://git@github.com/acme/app.git",
    "https://x-token@github.com/acme/app.git",
  ])
    assert.deepEqual(parseGitHubRemote(url), { owner: "acme", name: "app" }, url);
  for (const url of [
    "https://gitlab.com/acme/app.git",
    "git@ghe.example.com:acme/app.git",
    "https://github.com/acme",
    "",
    "file:///a/b",
  ])
    assert.equal(parseGitHubRemote(url), null, url);
});

test("a chat folder gives its repository once, and a folder that is not a repo gives null", async () => {
  const one = setup({ onGh: async () => ({ stdout: "{}" }) });
  assert.equal(await one.refs.chatRepo("c"), "acme/app");
  assert.equal(await one.refs.chatRepo("c"), "acme/app");
  assert.equal(
    one.calls.filter((call) => call.file === "/usr/bin/git").length,
    1,
    "cached per folder",
  );
  assert.equal(
    await setup({
      git: new Error("not a repo"),
      onGh: async () => ({ stdout: "{}" }),
    }).refs.chatRepo("c"),
    null,
  );
  assert.equal(
    await setup({ folder: null, onGh: async () => ({ stdout: "{}" }) }).refs.chatRepo("c"),
    null,
  );
});

test("states are read from the response, one query per repository, with owner and name as variables", async () => {
  const { refs, gh } = setup({
    onGh: async () => ({
      stdout: response({
        n1: node({ __typename: "Issue", state: "OPEN" }),
        n2: node({ __typename: "Issue", state: "CLOSED", stateReason: "COMPLETED" }),
        n3: node({ __typename: "Issue", state: "CLOSED", stateReason: "NOT_PLANNED" }),
        n4: node({ __typename: "PullRequest", state: "OPEN", isDraft: false, merged: false }),
        n5: node({ __typename: "PullRequest", state: "OPEN", isDraft: true, merged: false }),
        n6: node({ __typename: "PullRequest", state: "MERGED", isDraft: false, merged: true }),
        n7: node({ __typename: "PullRequest", state: "CLOSED", isDraft: false, merged: false }),
        n8: null,
      }),
    }),
  });
  const out = await refs.status(
    [1, 2, 3, 4, 5, 6, 7, 8].map((number) => ({ owner: "acme", name: "app", number })),
  );
  assert.deepEqual(
    Object.entries(out).map(([key, value]) => [key, value && `${value.kind}:${value.state}`]),
    [
      ["acme/app#1", "issue:open"],
      ["acme/app#2", "issue:closed"],
      ["acme/app#3", "issue:not_planned"],
      ["acme/app#4", "pull:open"],
      ["acme/app#5", "pull:draft"],
      ["acme/app#6", "pull:merged"],
      ["acme/app#7", "pull:closed"],
      ["acme/app#8", null],
    ],
  );
  assert.equal(gh().length, 1, "one call for one repository");
  const args = gh()[0].args;
  assert.equal(args[args.indexOf("-f", args.indexOf("-f") + 1) + 1], "owner=acme");
  assert.ok(args.includes("name=app"));
  assert.doesNotMatch(
    args.find((arg) => arg.startsWith("query=")),
    /acme|app\b/,
    "owner and name are never in the query text",
  );
});

test("refs that fail validation are never sent, and a request is capped", async () => {
  const { refs, gh } = setup({
    onGh: async () => ({ stdout: response({ n1: node({ __typename: "Issue", state: "OPEN" }) }) }),
  });
  const out = await refs.status([
    { owner: "a b", name: "x", number: 1 },
    { owner: "acme", name: "x;rm", number: 1 },
    { owner: "acme", name: "app", number: 0 },
    { owner: "acme", name: "app", number: 1.5 },
    { owner: "acme", name: "app", number: 1 },
    null,
  ]);
  assert.deepEqual(Object.keys(out), ["acme/app#1"]);
  assert.equal(gh().length, 1);
  assert.match(
    queryFor([1, 22]),
    /n1:issueOrPullRequest\(number:1\).*n22:issueOrPullRequest\(number:22\)/,
  );
});

test("results are cached by state: merged for good, open for ten minutes, and nothing is asked twice meanwhile", async () => {
  let reply = response({
    n1: node({ __typename: "Issue", state: "OPEN" }),
    n2: node({ __typename: "PullRequest", state: "MERGED", merged: true }),
  });
  const { refs, gh, advance } = setup({ onGh: async () => ({ stdout: reply }) });
  const ask = () => refs.status([1, 2].map((number) => ({ owner: "acme", name: "app", number })));
  await ask();
  await ask();
  assert.equal(gh().length, 1, "second ask is served from the cache");
  advance(11 * 60_000);
  reply = response({
    n1: node({ __typename: "Issue", state: "CLOSED", stateReason: "COMPLETED" }),
  });
  const later = await refs.status([
    { owner: "acme", name: "app", number: 1 },
    { owner: "acme", name: "app", number: 2 },
  ]);
  assert.equal(gh().length, 2, "the open one expired");
  assert.equal(later["acme/app#1"].state, "closed");
  assert.equal(later["acme/app#2"].state, "merged", "merged is kept");
});

test("overlapping asks for the same ref share one call", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const { refs, gh } = setup({
    onGh: async () => {
      await gate;
      return { stdout: response({ n1: node({ __typename: "Issue", state: "OPEN" }) }) };
    },
  });
  const ref = [{ owner: "acme", name: "app", number: 1 }];
  const first = refs.status(ref),
    second = refs.status(ref);
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(gh().length, 1);
  assert.equal(a["acme/app#1"].state, "open");
  assert.equal(b["acme/app#1"].state, "open");
});

test("a missing gh, a failed call or unreadable output gives no status and does not throw; not-found still reads the rest", async () => {
  const none = setup({
    onGh: async () => {
      throw new Error("gh: not logged in");
    },
  });
  assert.deepEqual(await none.refs.status([{ owner: "acme", name: "app", number: 1 }]), {
    "acme/app#1": null,
  });
  const junk = setup({ onGh: async () => ({ stdout: "not json" }) });
  assert.deepEqual(await junk.refs.status([{ owner: "acme", name: "app", number: 1 }]), {
    "acme/app#1": null,
  });
  const partial = setup({
    onGh: async () => {
      throw Object.assign(new Error("exit 1"), {
        stdout: response({ n1: node({ __typename: "Issue", state: "OPEN" }), n9: null }),
      });
    },
  });
  const out = await partial.refs.status(
    [1, 9].map((number) => ({ owner: "acme", name: "app", number })),
  );
  assert.equal(out["acme/app#1"].state, "open");
  assert.equal(out["acme/app#9"], null);
});

test("when gh is unavailable the next asks within five minutes do not call it again", async () => {
  const { refs, gh, advance } = setup({ onGh: async () => ({ stdout: "not json" }) });
  await refs.status([{ owner: "acme", name: "app", number: 1 }]);
  await refs.status([{ owner: "acme", name: "app", number: 2 }]);
  assert.equal(gh().length, 1);
  advance(6 * 60_000);
  await refs.status([{ owner: "acme", name: "app", number: 3 }]);
  assert.equal(gh().length, 2);
});

test("statusFromNode ignores nodes it does not know", () => {
  assert.equal(statusFromNode(null), null);
  assert.equal(statusFromNode({ __typename: "Discussion", state: "OPEN" }), null);
});

/* ---------- the hover card ---------- */

const pullNode = (fields = {}) => ({
  __typename: "PullRequest",
  state: "OPEN",
  isDraft: false,
  merged: false,
  title: "Add the rollout checklist",
  createdAt: "2026-12-03T10:00:00Z",
  closedAt: null,
  mergedAt: null,
  author: { login: "nick" },
  comments: { totalCount: 3 },
  labels: {
    nodes: [
      { name: "design", color: "a2eeef" },
      { name: "odd", color: "not-a-colour" },
    ],
  },
  assignees: { nodes: [] },
  headRefName: "checklist",
  baseRefName: "main",
  additions: 120,
  deletions: 34,
  changedFiles: 6,
  reviewDecision: "APPROVED",
  commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
  ...fields,
});

test("a pull request's card has its branches, diff, checks, review, comments and labels, and only a colour that is a colour", () => {
  assert.deepEqual(cardFromNode("acme", "app", 104, pullNode()), {
    status: { kind: "pull", state: "open", title: "Add the rollout checklist" },
    repo: "acme/app",
    number: 104,
    title: "Add the rollout checklist",
    author: "nick",
    when: { kind: "opened", at: "2026-12-03T10:00:00Z" },
    comments: 3,
    labels: [{ name: "design", color: "a2eeef" }],
    branches: "checklist → main",
    diff: { add: 120, del: 34, files: 6 },
    checks: "passing",
    review: "approved",
  });
  const failing = cardFromNode(
    "acme",
    "app",
    104,
    pullNode({
      isDraft: true,
      reviewDecision: "CHANGES_REQUESTED",
      commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] },
    }),
  );
  assert.deepEqual(
    [failing.status.state, failing.checks, failing.review],
    ["draft", "failing", "changes"],
  );
  const none = cardFromNode(
    "acme",
    "app",
    104,
    pullNode({ reviewDecision: null, commits: { nodes: [] } }),
  );
  assert.equal(
    "checks" in none || "review" in none,
    false,
    "what GitHub does not say is not drawn",
  );
});

test("a merged or closed pull request says when, and has no checks or review", () => {
  const merged = cardFromNode(
    "acme",
    "app",
    106,
    pullNode({ state: "MERGED", merged: true, mergedAt: "2026-12-05T08:00:00Z" }),
  );
  assert.deepEqual(merged.when, { kind: "merged", at: "2026-12-05T08:00:00Z" });
  assert.equal("checks" in merged || "review" in merged, false);
  const closed = cardFromNode(
    "acme",
    "app",
    107,
    pullNode({ state: "CLOSED", closedAt: "2026-11-30T08:00:00Z" }),
  );
  assert.deepEqual(closed.when, { kind: "closed", at: "2026-11-30T08:00:00Z" });
  assert.equal(closed.checks, undefined);
});

test("an issue's card has its assignee and comments and no branches, diff, checks or review", () => {
  const card = cardFromNode("acme", "app", 101, {
    __typename: "Issue",
    state: "CLOSED",
    stateReason: "NOT_PLANNED",
    title: "Dark launch banner",
    createdAt: "2026-11-20T10:00:00Z",
    closedAt: "2026-12-02T10:00:00Z",
    author: { login: "nick" },
    comments: { totalCount: 0 },
    labels: { nodes: [] },
    assignees: { nodes: [{ login: "mira" }] },
  });
  assert.deepEqual(
    [card.status.state, card.assignee, card.comments, card.when.kind],
    ["not_planned", "mira", 0, "closed"],
  );
  for (const key of ["branches", "diff", "checks", "review", "labels"])
    assert.equal(key in card, false, key);
});

test("a node that is not an issue or pull request, or says too little, is no card", () => {
  assert.equal(cardFromNode("a", "b", 1, null), null);
  assert.equal(cardFromNode("a", "b", 1, { __typename: "Commit" }), null);
  assert.equal(cardFromNode("a", "b", 1, pullNode({ title: "" })), null);
  assert.equal(cardFromNode("a", "b", 1, pullNode({ createdAt: "yesterday-ish" })), null);
});

test("a card is asked for with owner, name and number as variables, once, and kept: five minutes, for good when merged, a minute when nothing came", async () => {
  let merged = false;
  const t = setup({
    onGh: (args) => {
      assert.ok(args.includes(`query=${CARD_QUERY}`), "the card's own query");
      assert.ok(args.includes("owner=acme") && args.includes("name=app"));
      assert.ok(args.some((arg) => arg === "number=104" || arg === "number=105"));
      if (args.includes("number=105")) throw Object.assign(new Error("gh"), { stdout: "" });
      return {
        stdout: response({
          issueOrPullRequest: pullNode(
            merged ? { state: "MERGED", merged: true, mergedAt: "2026-12-05T08:00:00Z" } : {},
          ),
        }),
      };
    },
  });
  const first = await t.refs.card({ owner: "acme", name: "app", number: 104 });
  assert.equal(first.title, "Add the rollout checklist");
  await t.refs.card({ owner: "acme", name: "app", number: 104 });
  assert.equal(t.gh().length, 1, "the second ask is the cache's");
  t.advance(5 * 60_000 + 1);
  merged = true;
  assert.equal(
    (await t.refs.card({ owner: "acme", name: "app", number: 104 })).status.state,
    "merged",
  );
  assert.equal(t.gh().length, 2, "an open one is asked again after five minutes");
  t.advance(365 * 24 * 3_600_000);
  await t.refs.card({ owner: "acme", name: "app", number: 104 });
  assert.equal(t.gh().length, 2, "a merged one is never asked again");
  assert.equal(await t.refs.card({ owner: "acme", name: "app", number: 105 }), null);
  const asked = t.gh().length;
  await t.refs.card({ owner: "acme", name: "app", number: 105 });
  assert.equal(t.gh().length, asked, "nothing is asked again at once");
  t.advance(60_001);
  await t.refs.card({ owner: "acme", name: "app", number: 105 });
  assert.equal(t.gh().length, asked + 1, "and after a minute it is");
});

test("a card is not asked for with a ref that is not an owner, a name and a number", async () => {
  const t = setup({ onGh: () => assert.fail("nothing is asked") });
  for (const ref of [
    null,
    {},
    { owner: "a b", name: "app", number: 1 },
    { owner: "acme", name: "../x", number: 1 },
    { owner: "acme", name: "app", number: 0 },
    { owner: "acme", name: "app", number: 1.5 },
    { owner: "acme", name: "app", number: 99_999_999 },
    { owner: "acme", name: "app", number: "1; rm" },
  ])
    assert.equal(await t.refs.card(ref), null);
  assert.equal(t.gh().length, 0);
});
