/** GitHub references in chat text: #233, PR 234, issue 233, owner/repo#233 and issue or pull request URLs. */

export type RefState = "open" | "closed" | "not_planned" | "draft" | "merged";
export type RefStatus = { kind: "issue" | "pull"; state: RefState; title?: string };
/** What the hover card of a link shows, fetched when it first opens (main process: github-refs.ts). */
export type RefCard = {
  status: RefStatus;
  repo: string;
  number: number;
  title: string;
  author: string | null;
  when: { kind: "opened" | "merged" | "closed"; at: string };
  branches?: string;
  diff?: { add: number; del: number; files: number };
  checks?: "passing" | "failing" | "pending";
  review?: "approved" | "changes" | "required";
  comments: number;
  labels?: { name: string; color: string }[];
  assignee?: string | null;
};
export type GitHubRef = {
  owner: string;
  name: string;
  number: number;
  kind: "issue" | "pull" | "any";
};

export const refKey = (ref: Pick<GitHubRef, "owner" | "name" | "number">) =>
  `${ref.owner}/${ref.name}#${ref.number}`;
export const refUrl = (ref: GitHubRef) =>
  `https://github.com/${ref.owner}/${ref.name}/${ref.kind === "pull" ? "pull" : "issues"}/${ref.number}`;

/** An issue or pull request page on github.com, with an optional fragment or /files tab. */
export function parseGitHubUrl(href: string | null | undefined): GitHubRef | null {
  if (!href) return null;
  const match =
    /^https:\/\/github\.com\/([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})\/(issues|pull)\/(\d{1,7})(?:[/?#].*)?$/.exec(
      href,
    );
  return match
    ? {
        owner: match[1],
        name: match[2],
        number: Number(match[4]),
        kind: match[3] === "pull" ? "pull" : "issue",
      }
    : null;
}

export function splitRepo(repo: string | null | undefined): { owner: string; name: string } | null {
  const match = /^([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})$/.exec(repo ?? "");
  return match ? { owner: match[1], name: match[2] } : null;
}

// One pass over three shapes: owner/repo#N, a word then N (PR 12, issue #12), and a bare #N.
const pattern =
  /(?<![\w/.-])([A-Za-z0-9][A-Za-z0-9-]{0,38})\/([A-Za-z0-9._-]{1,100})#(\d{1,7})(?!\w)|(?<![\w/])(PR|pull request|pull|issue)\s+#?(\d{1,7})(?!\w|\.\d)|(?<![\w&#])(?<!(?<!\d)\/)#(\d{1,7})(?!\w|\.\d)/gi;

type Node = {
  type: string;
  value?: string;
  url?: string;
  children?: Node[];
  data?: Record<string, unknown>;
};
const skipped = new Set(["link", "linkReference", "code", "inlineCode", "definition", "html"]);

/**
 * Turns references in text into links to the chat's repository. The text stays as written.
 * A bare #N is marked, so it is shown as a link only once GitHub has confirmed it exists.
 */
export function remarkGitHubRefs({ repo }: { repo?: string | null } = {}) {
  const home = splitRepo(repo);
  const visit = (parent: Node) => {
    const next: Node[] = [];
    for (const child of parent.children ?? []) {
      if (child.type === "text" && typeof child.value === "string") {
        const lone =
          parent.type === "tableCell" &&
          (parent.children?.length ?? 0) === 1 &&
          /^\s*#\d+\s*$/.test(child.value);
        next.push(...(lone ? [child] : split(child.value, home)));
      } else {
        if (!skipped.has(child.type)) visit(child);
        next.push(child);
      }
    }
    parent.children = next;
  };
  return (tree: Node) => {
    visit(tree);
  };
}

function split(text: string, home: { owner: string; name: string } | null): Node[] {
  const out: Node[] = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const [whole, owner, name, explicitNumber, word, wordNumber, bareNumber] = match;
    let ref: GitHubRef | null = null;
    let bare = false;
    if (owner) ref = { owner, name, number: Number(explicitNumber), kind: "any" };
    else if (home && word)
      ref = { ...home, number: Number(wordNumber), kind: /^issue$/i.test(word) ? "issue" : "pull" };
    else if (home && bareNumber) {
      ref = { ...home, number: Number(bareNumber), kind: "any" };
      bare = true;
    }
    if (!ref) continue;
    const at = match.index ?? 0;
    // A run like #1/#2/#3 has no place to break; a zero-width space after each slash gives the line somewhere to end.
    if (at > last) {
      const between = text.slice(last, at);
      out.push({ type: "text", value: out.length && between === "/" ? "/\u200b" : between });
    }
    out.push({
      type: "link",
      url: refUrl(ref),
      children: [{ type: "text", value: whole }],
      data: {
        hProperties: { "data-gh": refKey(ref), ...(bare ? { "data-gh-bare": "true" } : {}) },
      },
    });
    last = at + whole.length;
  }
  if (!out.length) return [{ type: "text", value: text }];
  if (last < text.length) out.push({ type: "text", value: text.slice(last) });
  return out;
}
