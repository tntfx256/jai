import { access } from "node:fs/promises";
import { constants } from "node:fs";

/**
 * GitHub status for the references in chat. Only owner, repository and number leave the machine, through the user's
 * own `gh` sign-in. Anything that goes wrong (no gh, signed out, offline, no access, not found) is "no status".
 */
export type RefState = "open" | "closed" | "not_planned" | "draft" | "merged";
export type RefStatus = { kind: "issue" | "pull"; state: RefState; title?: string };
export type RefRequest = { owner: string; name: string; number: number };
/** What the hover card of a link shows (docs/design/message-cards.md): fetched when the card first opens, never with the icons. */
export type RefCard = {
  status: RefStatus;
  repo: string;
  number: number;
  title: string;
  author: string | null;
  /** When it was opened, merged or closed, by its state. */
  when: { kind: "opened" | "merged" | "closed"; at: string };
  /** Pull requests only. */
  branches?: string;
  diff?: { add: number; del: number; files: number };
  /** Open and draft pull requests only. */
  checks?: "passing" | "failing" | "pending";
  review?: "approved" | "changes" | "required";
  comments: number;
  labels?: { name: string; color: string }[];
  assignee?: string | null;
};
export type Run = (
  file: string,
  args: string[],
  options: { timeoutMs: number; env?: Record<string, string | undefined> },
) => Promise<{ stdout: string }>;

const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const NAME = /^[A-Za-z0-9._-]{1,100}$/;
const maxRefs = 100;
const perQuery = 50;
const queryTimeoutMs = 10_000;
const gitTimeoutMs = 3_000;
const ttl = {
  open: 10 * 60_000,
  closed: 6 * 3_600_000,
  merged: Infinity,
  none: 10 * 60_000,
  unavailable: 5 * 60_000,
};

/** github.com remotes only: https, scp-style and ssh forms. GitHub Enterprise and other hosts are not asked. */
export function parseGitHubRemote(url: string): { owner: string; name: string } | null {
  const match =
    /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(
      url.trim(),
    );
  return match && OWNER.test(match[1]) && NAME.test(match[2])
    ? { owner: match[1], name: match[2] }
    : null;
}

export function queryFor(numbers: number[]): string {
  const fields =
    "__typename ... on Issue{state stateReason title} ... on PullRequest{state isDraft merged title}";
  // The numbers are integers checked before this point; owner and name travel as variables, never in the text.
  return `query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${numbers.map((number) => `n${number}:issueOrPullRequest(number:${number}){${fields}}`).join(" ")}}}`;
}

type Node =
  | {
      __typename?: string;
      state?: string;
      stateReason?: string | null;
      isDraft?: boolean;
      merged?: boolean;
      title?: string;
    }
  | null
  | undefined;
export function statusFromNode(node: Node): RefStatus | null {
  if (!node || !node.state) return null;
  const title = typeof node.title === "string" ? node.title.slice(0, 200) : undefined;
  if (node.__typename === "PullRequest") {
    const state: RefState =
      node.merged || node.state === "MERGED"
        ? "merged"
        : node.state === "CLOSED"
          ? "closed"
          : node.isDraft
            ? "draft"
            : "open";
    return { kind: "pull", state, title };
  }
  if (node.__typename === "Issue")
    return {
      kind: "issue",
      state:
        node.state === "CLOSED"
          ? node.stateReason === "NOT_PLANNED"
            ? "not_planned"
            : "closed"
          : "open",
      title,
    };
  return null;
}

/** One issue or pull request with everything its hover card shows, for the variables `$owner`, `$name` and `$number`. */
export const CARD_QUERY =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issueOrPullRequest(number:$number){" +
  "__typename ... on Issue{state stateReason title createdAt closedAt author{login} comments{totalCount} labels(first:3){nodes{name color}} assignees(first:1){nodes{login}}} " +
  "... on PullRequest{state isDraft merged title createdAt closedAt mergedAt author{login} comments{totalCount} labels(first:3){nodes{name color}} assignees(first:1){nodes{login}} " +
  "headRefName baseRefName additions deletions changedFiles reviewDecision commits(last:1){nodes{commit{statusCheckRollup{state}}}}}}}}";

type CardNode = Node & {
  createdAt?: string;
  closedAt?: string | null;
  mergedAt?: string | null;
  author?: { login?: string } | null;
  comments?: { totalCount?: number };
  labels?: { nodes?: { name?: string; color?: string }[] };
  assignees?: { nodes?: { login?: string }[] };
  headRefName?: string;
  baseRefName?: string;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  reviewDecision?: string | null;
  commits?: {
    nodes?: { commit?: { statusCheckRollup?: { state?: string } | null } }[];
  };
};
const text = (value: unknown, max: number) =>
  typeof value === "string" && value ? value.slice(0, max) : null;
const count = (value: unknown) =>
  Number.isInteger(value) && (value as number) >= 0 ? (value as number) : 0;
const when = (value: unknown) =>
  typeof value === "string" && !Number.isNaN(Date.parse(value)) ? value : null;

/** What the hover card shows from one GraphQL node; null when it is not an issue or pull request, or says too little to draw. */
export function cardFromNode(
  owner: string,
  name: string,
  number: number,
  node: CardNode,
): RefCard | null {
  const status = statusFromNode(node);
  const title = text(node?.title, 200);
  if (!node || !status || !title) return null;
  const at =
    status.state === "merged"
      ? { kind: "merged" as const, at: when(node.mergedAt) }
      : status.state === "closed" || status.state === "not_planned"
        ? { kind: "closed" as const, at: when(node.closedAt) }
        : { kind: "opened" as const, at: when(node.createdAt) };
  if (!at.at) return null;
  const card: RefCard = {
    status,
    repo: `${owner}/${name}`,
    number,
    title,
    author: text(node.author?.login, 39),
    when: { kind: at.kind, at: at.at },
    comments: count(node.comments?.totalCount),
  };
  const labels = (node.labels?.nodes ?? [])
    .filter(
      (label) => typeof label?.name === "string" && /^[0-9a-fA-F]{6}$/.test(label.color ?? ""),
    )
    .slice(0, 3)
    .map((label) => ({ name: label.name!.slice(0, 50), color: label.color! }));
  if (labels.length) card.labels = labels;
  const assignee = text(node.assignees?.nodes?.[0]?.login, 39);
  if (assignee) card.assignee = assignee;
  if (status.kind === "pull") {
    const head = text(node.headRefName, 100);
    const base = text(node.baseRefName, 100);
    if (head && base) card.branches = `${head} → ${base}`;
    if (Number.isInteger(node.additions) && Number.isInteger(node.deletions))
      card.diff = {
        add: count(node.additions),
        del: count(node.deletions),
        files: count(node.changedFiles),
      };
    if (status.state === "open" || status.state === "draft") {
      const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
      if (rollup === "SUCCESS") card.checks = "passing";
      else if (rollup === "FAILURE" || rollup === "ERROR") card.checks = "failing";
      else if (rollup === "PENDING" || rollup === "EXPECTED") card.checks = "pending";
      if (node.reviewDecision === "APPROVED") card.review = "approved";
      else if (node.reviewDecision === "CHANGES_REQUESTED") card.review = "changes";
      else if (node.reviewDecision === "REVIEW_REQUIRED") card.review = "required";
    }
  }
  return card;
}

const lifetime = (status: RefStatus | null) =>
  !status
    ? ttl.none
    : status.state === "merged"
      ? ttl.merged
      : status.state === "closed" || status.state === "not_planned"
        ? ttl.closed
        : ttl.open;

export function createGitHubRefs({
  run,
  resolveFolder,
  now = Date.now,
  home = process.env.HOME,
  gh: knownGh,
}: {
  run: Run;
  /** The folder a chat works in, or null. */
  resolveFolder: (chatId: string) => string | null;
  now?: () => number;
  home?: string;
  /** Where gh is, when already known (tests); otherwise it is looked for once. */
  gh?: string | null;
}) {
  const repos = new Map<string, string | null>();
  const cache = new Map<string, { status: RefStatus | null; until: number }>();
  const inflight = new Map<string, Promise<RefStatus | null>>();
  const cards = new Map<string, { card: RefCard | null; until: number }>();
  const cardsInflight = new Map<string, Promise<RefCard | null>>();
  let ghPath: Promise<string | null> | undefined =
    knownGh === undefined ? undefined : Promise.resolve(knownGh);
  let unavailableUntil = 0;

  async function findGh(): Promise<string | null> {
    for (const candidate of ["/opt/homebrew/bin/gh", "/usr/local/bin/gh"]) {
      try {
        await access(candidate, constants.X_OK);
        return candidate;
      } catch {
        /* next */
      }
    }
    try {
      const { stdout } = await run("/bin/zsh", ["-lc", "command -v gh"], {
        timeoutMs: gitTimeoutMs,
      });
      const found = stdout.trim().split("\n").pop() ?? "";
      return found.startsWith("/") ? found : null;
    } catch {
      return null;
    }
  }

  async function chatRepo(chatId: string): Promise<string | null> {
    let folder: string | null = null;
    try {
      folder = resolveFolder(chatId);
    } catch {
      return null;
    }
    if (!folder) return null;
    if (repos.has(folder)) return repos.get(folder) ?? null;
    let repo: string | null = null;
    try {
      const { stdout } = await run("/usr/bin/git", ["-C", folder, "remote", "get-url", "origin"], {
        timeoutMs: gitTimeoutMs,
      });
      const parsed = parseGitHubRemote(stdout);
      repo = parsed ? `${parsed.owner}/${parsed.name}` : null;
    } catch {
      repo = null;
    }
    repos.set(folder, repo);
    return repo;
  }

  async function query(
    owner: string,
    name: string,
    numbers: number[],
  ): Promise<Map<number, RefStatus | null> | null> {
    const gh = await (ghPath ??= findGh());
    if (!gh) return null;
    const env = {
      ...process.env,
      PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: home,
      GH_PROMPT_DISABLED: "1",
      NO_COLOR: "1",
    };
    let stdout = "";
    try {
      stdout = (
        await run(
          gh,
          [
            "api",
            "graphql",
            "-f",
            `query=${queryFor(numbers)}`,
            "-f",
            `owner=${owner}`,
            "-f",
            `name=${name}`,
          ],
          { timeoutMs: queryTimeoutMs, env },
        )
      ).stdout;
    } catch (error) {
      // gh exits non-zero when any one number is not found, but still prints the rest.
      stdout =
        typeof (error as { stdout?: unknown })?.stdout === "string"
          ? (error as { stdout: string }).stdout
          : "";
    }
    let repository: Record<string, Node> | undefined;
    try {
      repository = JSON.parse(stdout)?.data?.repository;
    } catch {
      /* unreadable */
    }
    if (!repository) return null;
    return new Map(numbers.map((number) => [number, statusFromNode(repository![`n${number}`])]));
  }

  /** Statuses by "owner/name#number". A ref without a status maps to null. */
  async function status(requests: RefRequest[]): Promise<Record<string, RefStatus | null>> {
    const result: Record<string, RefStatus | null> = {};
    const wanted = new Map<string, Set<number>>();
    const waits: Promise<void>[] = [];
    for (const ref of (Array.isArray(requests) ? requests : []).slice(0, maxRefs)) {
      if (
        !ref ||
        !OWNER.test(ref.owner) ||
        !NAME.test(ref.name) ||
        !Number.isInteger(ref.number) ||
        ref.number < 1 ||
        ref.number > 9_999_999
      )
        continue;
      const key = `${ref.owner}/${ref.name}#${ref.number}`;
      const cached = cache.get(key);
      if (cached && cached.until > now()) {
        result[key] = cached.status;
        continue;
      }
      const pending = inflight.get(key);
      if (pending) {
        waits.push(
          pending.then((value) => {
            result[key] = value;
          }),
        );
        continue;
      }
      result[key] = null;
      const repo = `${ref.owner}/${ref.name}`;
      if (!wanted.has(repo)) wanted.set(repo, new Set());
      wanted.get(repo)!.add(ref.number);
    }
    if (unavailableUntil > now()) {
      await Promise.all(waits);
      return result;
    }
    for (const [repo, numbers] of wanted) {
      const [owner, name] = repo.split("/");
      const all = [...numbers];
      for (let at = 0; at < all.length; at += perQuery) {
        const chunk = all.slice(at, at + perQuery);
        const call = query(owner, name, chunk);
        for (const number of chunk) {
          const key = `${repo}#${number}`;
          const one = call.then((found) => found?.get(number) ?? null);
          inflight.set(key, one);
          waits.push(
            one.then((value) => {
              result[key] = value;
            }),
          );
        }
        waits.push(
          call
            .then((found) => {
              if (!found) {
                unavailableUntil = now() + ttl.unavailable;
                return;
              }
              for (const number of chunk) {
                const value = found.get(number) ?? null;
                cache.set(`${repo}#${number}`, { status: value, until: now() + lifetime(value) });
              }
            })
            .catch(() => {
              unavailableUntil = now() + ttl.unavailable;
            })
            .finally(() => {
              for (const number of chunk) inflight.delete(`${repo}#${number}`);
            }),
        );
      }
    }
    await Promise.all(waits);
    return result;
  }

  async function fetchCard(owner: string, name: string, number: number): Promise<RefCard | null> {
    const gh = await (ghPath ??= findGh());
    if (!gh) return null;
    const env = {
      ...process.env,
      PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH ?? "/usr/bin:/bin"}`,
      HOME: home,
      GH_PROMPT_DISABLED: "1",
      NO_COLOR: "1",
    };
    let stdout = "";
    try {
      stdout = (
        await run(
          gh,
          [
            "api",
            "graphql",
            "-f",
            `query=${CARD_QUERY}`,
            "-f",
            `owner=${owner}`,
            "-f",
            `name=${name}`,
            "-F",
            `number=${number}`,
          ],
          { timeoutMs: queryTimeoutMs, env },
        )
      ).stdout;
    } catch (error) {
      stdout =
        typeof (error as { stdout?: unknown })?.stdout === "string"
          ? (error as { stdout: string }).stdout
          : "";
    }
    try {
      return cardFromNode(
        owner,
        name,
        number,
        JSON.parse(stdout)?.data?.repository?.issueOrPullRequest,
      );
    } catch {
      return null;
    }
  }

  /**
   * The hover card of one issue or pull request, fetched when it first opens. Cached for five minutes, and for good once merged; a
   * link with nothing to show (no `gh`, signed out, offline, no access) is asked again after a minute. Null is "no card".
   */
  async function card(ref: RefRequest): Promise<RefCard | null> {
    if (
      !ref ||
      !OWNER.test(ref.owner) ||
      !NAME.test(ref.name) ||
      !Number.isInteger(ref.number) ||
      ref.number < 1 ||
      ref.number > 9_999_999
    )
      return null;
    const key = `${ref.owner}/${ref.name}#${ref.number}`;
    const cached = cards.get(key);
    if (cached && cached.until > now()) return cached.card;
    const pending = cardsInflight.get(key);
    if (pending) return pending;
    if (unavailableUntil > now()) return null;
    const one = fetchCard(ref.owner, ref.name, ref.number)
      .then((found) => {
        cards.set(key, {
          card: found,
          until:
            now() + (found?.status.state === "merged" ? Infinity : found ? 5 * 60_000 : 60_000),
        });
        return found;
      })
      .catch(() => null)
      .finally(() => cardsInflight.delete(key));
    cardsInflight.set(key, one);
    return one;
  }

  return { chatRepo, status, card };
}
