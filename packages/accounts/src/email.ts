// The Email block (docs/planner-plan.md, "Part 5 build design"): search, read, draft, mark, move and trash on one Gmail or Outlook
// account, with Undo, and the watchers that find an inbox's new mail for email schedules. Every request goes through the account's
// `send`, so through the request list (provider-request.ts), which has no send, reply or forward. Nothing here sends a draft.
//
// Every write reads the message fresh first. A message that asks for a read receipt is not marked read, and while unread is not moved
// or trashed (guard f). A draft is never moved, nothing is moved to Outbox, Drafts or Sent, and a message waiting in Outbox is not
// touched.
import { createHash } from "node:crypto";
import { chooseAccount, type Provider } from "./account-defaults.ts";
import { AccountReconnectError } from "./account-session.ts";
import { EMAIL_TEXT_LIMIT, htmlToText, parseMessage, type GmailEmail } from "./gmail.ts";
import type { AccountView } from "./google.ts";
import {
  WriteRefused,
  createFailure,
  ok,
  signedOut,
  writeFailure,
  type WriteOptions,
} from "./planner-writes.ts";
import { keyFor } from "./planner-sources.ts";
import type {
  AccountDefaults,
  PlannerChange,
  PlannerDraftFields,
  PlannerOp,
} from "@jai/plugin-api/contracts";

type Method = "GET" | "POST" | "PATCH" | "DELETE";
export type MailSend = (
  method: Method,
  url: string,
  options?: { body?: unknown; signal?: AbortSignal; prefer?: string[] },
) => Promise<{ status: number; body: any }>;

export type MailOp = Extract<PlannerOp, { op: `email.${string}` }>;
export const isMailOp = (op: PlannerOp): op is MailOp => op.op.startsWith("email.");

export type MailRow = {
  key: string;
  provider: "google" | "microsoft";
  account: string;
  id: string;
  from: string;
  subject: string;
  date: string;
  unread: boolean;
  flagged: boolean;
  draft: boolean;
};
export type MailMessage = MailRow & {
  to: string;
  cc: string;
  folder: string;
  text: string;
  /** File names; the files are not read. */
  attachments: string[];
};
export type MailSearch = {
  words?: string;
  folder?: MailFolder;
  unread?: boolean;
  account?: string;
  limit?: number;
};
export type MailFolder = "inbox" | "archive" | "sent" | "drafts" | "junk" | "trash";

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const GRAPH = "https://graph.microsoft.com/v1.0/me";
/** Ids that don't change when a message is moved, so Undo finds it again. */
const IMMUTABLE = 'IdType="ImmutableId"';
const AS_TEXT = 'outlook.body-content-type="text"';
const TIMEOUT_MS = 20_000;
export const MAIL_LIMIT = 20;
const BODY_MAX = 20_000;
const CARD_BODY = 1_000;
const RECIPIENTS_MAX = 50;
/** How many ids JAI remembers from reads; an older one has to be searched for again. */
const KNOWN_MAX = 2_000;

const text = (value: unknown) => (typeof value === "string" ? value : "");
const line = (value: unknown, max = 300) => {
  const clean = text(value)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};
const cut = (value: string) =>
  value.length > EMAIL_TEXT_LIMIT
    ? `${value.slice(0, EMAIL_TEXT_LIMIT)}\n\n[The email is cut here: ${value.length - EMAIL_TEXT_LIMIT} more characters.]`
    : value;
const limit = () => AbortSignal.timeout(TIMEOUT_MS);
const enc = encodeURIComponent;

/** The addresses in a list such as "a@x.test, Bo <b@y.test>". Throws for one that isn't an address. */
export function addressList(value: string | undefined, what: string): string[] {
  const given = String(value ?? "").trim();
  if (!given) return [];
  const out = given
    .split(/[,;]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => /^[^<>]*<([^<>]*)>$/.exec(part)?.[1].trim() ?? part);
  for (const address of out)
    if (!/^[^\s<>@",;:\\()[\]]+@[^\s<>@",;:\\()[\]]+$/.test(address) || address.length > 320)
      throw new WriteRefused(`${what} holds something that isn’t an email address.`);
  if (out.length > RECIPIENTS_MAX)
    throw new WriteRefused(`${what} names at most ${RECIPIENTS_MAX} addresses.`);
  return out;
}

type Draft = { to: string[]; cc: string[]; bcc: string[]; subject: string; body: string };
function draftOf(fields: PlannerDraftFields): Draft {
  const subject = fields.subject?.trim() ?? "";
  const body = fields.body ?? "";
  // A line break in a header would start another one.
  if (/[\r\n\0]/.test(subject) || subject.length > 300)
    throw new WriteRefused("A subject is one line of at most 300 characters.");
  if (body.length > BODY_MAX || body.includes("\0"))
    throw new WriteRefused(`A draft’s text is at most ${BODY_MAX} characters.`);
  const draft = {
    to: addressList(fields.to, "To"),
    cc: addressList(fields.cc, "Cc"),
    bcc: addressList(fields.bcc, "Bcc"),
    subject,
    body,
  };
  if (!subject && !body) throw new WriteRefused("A draft needs a subject or some text.");
  return draft;
}

const wrapped = (value: string) => value.replace(/.{1,76}/g, "$&\r\n").trimEnd();
const word = (value: string) =>
  // eslint-disable-next-line no-control-regex
  /^[\u0020-\u007e]*$/.test(value)
    ? value
    : `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
/** A draft as the message Gmail stores. */
function mime(draft: Draft): string {
  const to = (name: string, list: string[]) =>
    list.length ? [`${name}: ${list.join(",\r\n ")}`] : [];
  return Buffer.from(
    [
      ...to("To", draft.to),
      ...to("Cc", draft.cc),
      ...to("Bcc", draft.bcc),
      `Subject: ${word(draft.subject)}`,
      "MIME-Version: 1.0",
      'Content-Type: text/plain; charset="UTF-8"',
      "Content-Transfer-Encoding: base64",
      "",
      wrapped(Buffer.from(draft.body, "utf8").toString("base64")),
    ].join("\r\n"),
    "utf8",
  ).toString("base64url");
}

/** A mark of what a draft says, so Undo doesn't trash one that was edited since. */
const seenOf = (subject: string, to: string, body: string) =>
  createHash("sha256")
    .update([subject, to, body.replace(/\s+/g, " ").trim()].join("\0"))
    .digest("base64url")
    .slice(0, 16);

// ---- What a message says ----

const headerOf = (message: any, name: string) =>
  text(
    message?.payload?.headers?.find((h: any) => text(h?.name).toLowerCase() === name.toLowerCase())
      ?.value,
  );
const RECEIPT_HEADERS = [
  "Disposition-Notification-To",
  "Return-Receipt-To",
  "X-Confirm-Reading-To",
];
const ALL_HEADERS = ["From", "To", "Cc", "Subject", "Date", ...RECEIPT_HEADERS];

function attachmentNames(part: any, out: string[] = []): string[] {
  if (part?.filename) out.push(line(part.filename, 200));
  for (const child of part?.parts ?? []) attachmentNames(child, out);
  return out;
}

const address = (value: any) => {
  const name = line(value?.emailAddress?.name, 200),
    mail = line(value?.emailAddress?.address, 320);
  return name && name !== mail ? `${name} <${mail}>` : mail;
};
const addresses = (list: unknown) => (Array.isArray(list) ? list.map(address).join(", ") : "");

/** A message's state, read fresh, as a write needs it. */
type State = {
  subject: string;
  read: boolean;
  flagged: boolean;
  draft: boolean;
  receipt: boolean;
  /** Gmail's label ids. */
  labels: string[];
  /** Outlook's folder id. */
  parent: string;
  to: string;
  body: string;
};

type Folder = { id: string; name: string };
/** The names a move may give for the folders every account has, and Graph's own name for each. */
const KNOWN: Record<string, { graph: string; gmail: string; name: string }> = {
  inbox: { graph: "inbox", gmail: "INBOX", name: "Inbox" },
  archive: { graph: "archive", gmail: "", name: "Archive" },
  junk: { graph: "junkemail", gmail: "SPAM", name: "Junk" },
  spam: { graph: "junkemail", gmail: "SPAM", name: "Junk" },
};
const NEVER = /^(outbox|drafts?|sent( items| mail)?|sentitems|recoverable.*)$/i;
const TRASH = /^(trash|bin|deleted( items)?|deleteditems)$/i;

export type MailLocator = {
  provider: "google" | "microsoft";
  account: string;
  id: string;
  subject: string;
};

export interface EmailOptions {
  views(account?: string): Promise<AccountView[]>;
  /** The stored defaults, settled over these accounts (account-defaults.ts). */
  defaults(views: AccountView[]): Promise<AccountDefaults>;
  send(view: AccountView): MailSend;
  /** Host-approved native writer may resolve ids independently observed by its account broker. */
  knownMail?(key: string): MailLocator | undefined;
}

export function createEmail({ views, defaults, send, knownMail }: EmailOptions) {
  type Known = MailLocator;
  const known = new Map<string, Known>();
  const keyOf = (row: Known) => {
    const key = keyFor(row.provider, row.account, "mail", row.id);
    known.delete(key);
    known.set(key, row);
    if (known.size > KNOWN_MAX) known.delete(known.keys().next().value!);
    return key;
  };

  /** A request as the account, asking Outlook for immutable ids. */
  const as = (view: AccountView): MailSend => {
    const run = send(view);
    return view.provider === "microsoft"
      ? (method, url, options) =>
          run(method, url, { ...options, prefer: [IMMUTABLE, ...(options?.prefer ?? [])] })
      : run;
  };

  async function viewOf(account: string, provider: "google" | "microsoft", anyState = false) {
    const view = (await views(account)).find((v) => v.provider === provider);
    if (!view) throw new WriteRefused(`${account} isn’t connected.`);
    if (view.state === "reconnect" && !anyState)
      throw new WriteRefused(
        `${account} is signed out. Connect it again in Settings > Accounts. Nothing changed.`,
        "failed",
      );
    if (!view.blocks.mail)
      throw new WriteRefused(`${account} has no Mail: sign it in again with Mail ticked.`);
    return view;
  }

  // ---- Reads ----

  const gmailRow = (view: AccountView, message: any): MailRow => {
    const labels: string[] = message?.labelIds ?? [];
    const parsed = parseMessage(message);
    const row = {
      provider: view.provider,
      account: view.address,
      id: text(message?.id),
      subject: line(parsed.subject),
    };
    return {
      ...row,
      key: keyOf(row),
      from: line(parsed.from),
      date: parsed.date,
      unread: labels.includes("UNREAD"),
      flagged: labels.includes("STARRED"),
      draft: labels.includes("DRAFT"),
    };
  };
  const graphRow = (view: AccountView, message: any): MailRow => {
    const row = {
      provider: view.provider,
      account: view.address,
      id: text(message?.id),
      subject: line(message?.subject),
    };
    return {
      ...row,
      key: keyOf(row),
      from: address(message?.from),
      date: text(message?.receivedDateTime),
      unread: message?.isRead === false,
      flagged: message?.flag?.flagStatus === "flagged",
      draft: message?.isDraft === true,
    };
  };

  const metadata = (headers: string[]) => {
    const query = new URLSearchParams({ format: "metadata" });
    for (const header of headers) query.append("metadataHeaders", header);
    return query.toString();
  };

  async function searchOne(view: AccountView, input: MailSearch, signal: AbortSignal) {
    const run = as(view);
    const max = Math.min(input.limit ?? MAIL_LIMIT, MAIL_LIMIT);
    const words = input.words?.trim() ?? "";
    if (view.provider === "google") {
      const query = new URLSearchParams({ maxResults: String(max) });
      const q: string[] = [];
      if (words) q.push(words);
      if (input.unread) q.push("is:unread");
      const label = {
        inbox: "INBOX",
        sent: "SENT",
        drafts: "DRAFT",
        junk: "SPAM",
        trash: "TRASH",
      }[input.folder as Exclude<MailFolder, "archive">];
      if (label) query.set("labelIds", label);
      else if (input.folder === "archive") q.push("-in:inbox -in:sent -in:drafts");
      else if (!words) query.set("labelIds", "INBOX");
      if (input.folder === "junk" || input.folder === "trash")
        query.set("includeSpamTrash", "true");
      if (q.length) query.set("q", q.join(" "));
      const { status, body } = await run("GET", `${GMAIL}/messages?${query}`, { signal });
      ok(view, status);
      const rows = await Promise.all(
        (body.messages ?? []).slice(0, max).map(async (m: any) => {
          const one = await run(
            "GET",
            `${GMAIL}/messages/${enc(text(m.id))}?${metadata(ALL_HEADERS)}`,
            { signal },
          );
          return one.status === 200 ? gmailRow(view, one.body) : null;
        }),
      );
      return rows.filter((row): row is MailRow => row !== null);
    }
    const folder = input.folder
      ? {
          inbox: "inbox",
          archive: "archive",
          sent: "sentitems",
          drafts: "drafts",
          junk: "junkemail",
          trash: "deleteditems",
        }[input.folder]
      : words
        ? ""
        : "inbox";
    const query = new URLSearchParams({
      $select: "id,subject,from,receivedDateTime,isRead,isDraft,flag",
      // Unread only is filtered here (Graph can't combine a search with a filter), so more are asked for.
      $top: String(input.unread ? 50 : max),
    });
    // Graph searches by relevance and takes no order with it.
    if (words) query.set("$search", `"${words.replace(/["\\]/g, " ")}"`);
    else query.set("$orderby", "receivedDateTime desc");
    const { status, body } = await run(
      "GET",
      `${GRAPH}/${folder ? `mailFolders/${folder}/` : ""}messages?${query}`,
      { signal },
    );
    ok(view, status);
    return (body.value ?? [])
      .filter((m: any) => !input.unread || m.isRead === false)
      .slice(0, max)
      .map((m: any) => graphRow(view, m)) as MailRow[];
  }

  /** The newest mail, or what matches, on every account with Mail. An account that can't be asked says why. */
  async function search(input: MailSearch, signal: AbortSignal = limit()) {
    const rows: MailRow[] = [];
    const issues: string[] = [];
    const wanted = input.account?.trim().toLowerCase();
    const list = await views(wanted);
    if (!list.length)
      issues.push(
        wanted ? `${wanted} isn’t connected.` : "No account is connected (Settings > Accounts).",
      );
    await Promise.all(
      list.map(async (view) => {
        if (view.state === "reconnect")
          return void issues.push(
            `${view.address} is signed out: connect it again in Settings > Accounts.`,
          );
        if (!view.blocks.mail)
          return void issues.push(
            `${view.address} has no Mail: sign it in again with Mail ticked.`,
          );
        try {
          rows.push(...(await searchOne(view, input, signal)));
        } catch (error) {
          issues.push(`${view.address}: ${writeFailure(error, false).message}`);
        }
      }),
    );
    rows.sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
    return { rows, issues };
  }

  const found = (key: string): Known => {
    const row = known.get(key) ?? knownMail?.(key);
    if (!row) throw new WriteRefused("No email has that id here. Search for it again first.");
    return row;
  };

  async function read(key: string, signal: AbortSignal = limit()): Promise<MailMessage> {
    const row = found(key);
    try {
      const view = await viewOf(row.account, row.provider);
      const run = as(view);
      if (view.provider === "google") {
        const { status, body } = await run("GET", `${GMAIL}/messages/${enc(row.id)}?format=full`, {
          signal,
        });
        ok(view, status);
        const parsed = parseMessage(body);
        const labels: string[] = body.labelIds ?? [];
        return {
          ...gmailRow(view, body),
          to: line(headerOf(body, "To"), 2_000),
          cc: line(headerOf(body, "Cc"), 2_000),
          folder: gmailFolderName(labels, []),
          text: parsed.text,
          attachments: attachmentNames(body.payload),
        };
      }
      const query = new URLSearchParams({
        $select:
          "id,subject,from,toRecipients,ccRecipients,receivedDateTime,body,isRead,isDraft,flag,hasAttachments",
        $expand: "attachments($select=name)",
      });
      const { status, body } = await run("GET", `${GRAPH}/messages/${enc(row.id)}?${query}`, {
        signal,
        prefer: [AS_TEXT],
      });
      ok(view, status);
      const content = text(body.body?.content);
      return {
        ...graphRow(view, body),
        to: addresses(body.toRecipients),
        cc: addresses(body.ccRecipients),
        folder: "",
        text: cut(
          body.body?.contentType === "html"
            ? htmlToText(content)
            : content.replace(/\r\n/g, "\n").trim(),
        ),
        attachments: (body.attachments ?? []).map((a: any) => line(a?.name, 200)).filter(Boolean),
      };
    } catch (error) {
      throw writeFailure(error, false);
    }
  }

  // ---- Fresh state and folders ----

  async function fresh(view: AccountView, id: string): Promise<State> {
    const run = as(view);
    if (view.provider === "google") {
      const { status, body } = await run(
        "GET",
        `${GMAIL}/messages/${enc(id)}?${metadata(ALL_HEADERS)}`,
        { signal: limit() },
      );
      ok(view, status);
      const labels: string[] = body.labelIds ?? [];
      return {
        subject: line(parseMessage(body).subject),
        read: !labels.includes("UNREAD"),
        flagged: labels.includes("STARRED"),
        draft: labels.includes("DRAFT"),
        receipt: RECEIPT_HEADERS.some((name) => headerOf(body, name)),
        labels,
        parent: "",
        to: line(headerOf(body, "To"), 2_000),
        body: "",
      };
    }
    const query = new URLSearchParams({
      $select:
        "id,subject,isRead,isDraft,flag,parentFolderId,isReadReceiptRequested,toRecipients,body",
    });
    const { status, body } = await run("GET", `${GRAPH}/messages/${enc(id)}?${query}`, {
      signal: limit(),
      prefer: [AS_TEXT],
    });
    ok(view, status);
    return {
      subject: line(body.subject),
      read: body.isRead === true,
      flagged: body.flag?.flagStatus === "flagged",
      draft: body.isDraft === true,
      // A message that doesn't say is taken to ask.
      receipt: body.isReadReceiptRequested !== false && body.isDraft !== true,
      labels: [],
      parent: text(body.parentFolderId),
      to: addresses(body.toRecipients),
      body: text(body.body?.content),
    };
  }

  /** A Gmail draft's own text, for the mark of what it says. */
  async function gmailText(view: AccountView, id: string) {
    const { status, body } = await as(view)("GET", `${GMAIL}/messages/${enc(id)}?format=full`, {
      signal: limit(),
    });
    ok(view, status);
    return parseMessage(body).text;
  }

  async function gmailLabels(view: AccountView): Promise<Folder[]> {
    const { status, body } = await as(view)("GET", `${GMAIL}/labels`, { signal: limit() });
    ok(view, status);
    return (body.labels ?? [])
      .filter((l: any) => l?.type === "user")
      .map((l: any) => ({ id: text(l.id), name: line(l.name, 200) }));
  }

  function gmailFolderName(labels: string[], user: Folder[]): string {
    if (labels.includes("TRASH")) return "Trash";
    if (labels.includes("SPAM")) return "Junk";
    if (labels.includes("INBOX")) return "Inbox";
    if (labels.includes("DRAFT")) return "Drafts";
    const own = user.filter((l) => labels.includes(l.id)).map((l) => l.name);
    return own.length ? own.join(", ") : "Archive";
  }

  /** One of Outlook's own folders by its well-known name; null when the account has none. */
  async function graphKnown(view: AccountView, name: string): Promise<Folder | null> {
    const { status, body } = await as(view)(
      "GET",
      `${GRAPH}/mailFolders/${name}?$select=id,displayName`,
      { signal: limit() },
    );
    if (status === 404) return null;
    ok(view, status);
    return { id: text(body.id), name: line(body.displayName, 200) };
  }

  async function graphFolders(view: AccountView): Promise<Folder[]> {
    const { status, body } = await as(view)(
      "GET",
      `${GRAPH}/mailFolders?$top=100&$select=id,displayName`,
      { signal: limit() },
    );
    ok(view, status);
    return (body.value ?? []).map((f: any) => ({ id: text(f.id), name: line(f.displayName, 200) }));
  }

  /**
   * The ids of the folders a move never goes to. Outbox's must be known, or nothing is moved: it is the one place a message could be
   * sent from.
   */
  async function graphClosed(view: AccountView) {
    const [outbox, drafts, sent] = await Promise.all(
      ["outbox", "drafts", "sentitems"].map((name) => graphKnown(view, name)),
    );
    if (!outbox?.id)
      throw new WriteRefused("Outlook didn’t say where its Outbox is, so nothing was moved.");
    return { outbox: outbox.id, drafts: drafts?.id ?? "", sent: sent?.id ?? "" };
  }

  // ---- Writes ----

  const base = (
    view: AccountView,
    action: PlannerChange["action"],
    zone: string,
  ): PlannerChange => ({
    v: 1,
    action,
    kind: "email",
    provider: view.provider,
    account: view.address,
    container: "",
    containerName: "Mail",
    id: "",
    key: "",
    title: "",
    day: "",
    zone,
    state: "asking",
    undoable: true,
  });

  /** A card's change is made only on the message as the card showed it. */
  function asShown(expect: PlannerChange | undefined, change: PlannerChange) {
    if (!expect) return;
    const same =
      JSON.stringify(expect.before ?? {}) === JSON.stringify(change.before ?? {}) &&
      (expect.mail?.from ?? "") === (change.mail?.from ?? "");
    if (!same)
      throw new WriteRefused(
        "It was changed since the card was drawn, so nothing was done.",
        "failed",
      );
  }

  const receiptRefused =
    "This message asks for a read receipt, so JAI doesn’t mark it read, or move or trash it while unread: the sender could be told. Open it in your mail app.";
  const unreadReceipt = (state: State) => {
    if (!state.read && state.receipt) throw new WriteRefused(receiptRefused);
  };

  const modify = async (view: AccountView, id: string, add: string[], remove: string[]) => {
    if (!add.length && !remove.length) return;
    const { status } = await as(view)("POST", `${GMAIL}/messages/${enc(id)}/modify`, {
      body: {
        ...(add.length ? { addLabelIds: add } : {}),
        ...(remove.length ? { removeLabelIds: remove } : {}),
      },
      signal: limit(),
    });
    ok(view, status);
  };
  const move = async (view: AccountView, id: string, destinationId: string) => {
    const { status } = await as(view)("POST", `${GRAPH}/messages/${enc(id)}/move`, {
      body: { destinationId },
      signal: limit(),
    });
    ok(view, status);
  };
  const mark = async (
    view: AccountView,
    id: string,
    fields: { read?: boolean; flagged?: boolean },
  ) => {
    if (view.provider === "google") {
      const add: string[] = [],
        remove: string[] = [];
      if (fields.read !== undefined) (fields.read ? remove : add).push("UNREAD");
      if (fields.flagged !== undefined) (fields.flagged ? add : remove).push("STARRED");
      return modify(view, id, add, remove);
    }
    const { status } = await as(view)("PATCH", `${GRAPH}/messages/${enc(id)}`, {
      body: {
        ...(fields.read === undefined ? {} : { isRead: fields.read }),
        ...(fields.flagged === undefined
          ? {}
          : { flag: { flagStatus: fields.flagged ? "flagged" : "notFlagged" } }),
      },
      signal: limit(),
    });
    ok(view, status);
  };

  /** The account a draft goes to (account-defaults.ts): the one named, else the default. */
  async function draftAccount(account: string | undefined, provider: Provider | undefined) {
    const all = await views();
    const chosen = chooseAccount(all, await defaults(all), { account, provider, block: "mail" });
    if ("refuse" in chosen) throw new WriteRefused(chosen.refuse);
    return chosen;
  }

  /** Makes one change, or with `dry` only checks and describes it, as the Planner's other writes do (planner-writes.ts). */
  async function write(
    op: MailOp,
    zone: string,
    options: WriteOptions = {},
  ): Promise<PlannerChange> {
    const expect = options.expect;
    let change: PlannerChange | undefined;
    let sent = false;
    const leave = () => {
      options.sending?.({ ...change!, state: "sending" });
      sent = true;
    };
    try {
      if (op.op === "email.draft") {
        const { view, byDefault } = expect
          ? {
              view: await viewOf(expect.account, expect.provider, true),
              byDefault: Boolean(expect.byDefault),
            }
          : await draftAccount(op.account, op.provider);
        const draft = draftOf(op.fields);
        change = {
          ...base(view, "create", zone),
          ...(byDefault ? { byDefault } : {}),
          title: draft.subject || "(no subject)",
          containerName: "Drafts",
          after: {
            to: draft.to.join(", "),
            ...(draft.cc.length ? { cc: draft.cc.join(", ") } : {}),
            ...(draft.bcc.length ? { bcc: draft.bcc.join(", ") } : {}),
            subject: draft.subject,
            body: draft.body.length > CARD_BODY ? `${draft.body.slice(0, CARD_BODY)}…` : draft.body,
          },
        };
        if (view.state === "reconnect")
          throw signedOut(
            `${view.address} is signed out. Connect it again in Settings > Accounts. Nothing changed.`,
          );
        if (options.dry) return change;
        const run = as(view);
        const recipients = (list: string[]) =>
          list.map((mail) => ({ emailAddress: { address: mail } }));
        leave();
        const made =
          view.provider === "google"
            ? await run("POST", `${GMAIL}/drafts`, {
                body: { message: { raw: mime(draft) } },
                signal: limit(),
              })
            : await run("POST", `${GRAPH}/messages`, {
                body: {
                  subject: draft.subject,
                  body: { contentType: "text", content: draft.body },
                  toRecipients: recipients(draft.to),
                  ccRecipients: recipients(draft.cc),
                  bccRecipients: recipients(draft.bcc),
                },
                signal: limit(),
              });
        ok(view, made.status);
        const id = text(view.provider === "google" ? made.body.message?.id : made.body.id);
        // What the provider kept, for Undo to compare with.
        const kept = await fresh(view, id)
          .then(async (state) =>
            seenOf(
              state.subject,
              state.to,
              view.provider === "google" ? await gmailText(view, id) : state.body,
            ),
          )
          .catch(() => "");
        const key = keyOf({
          provider: view.provider,
          account: view.address,
          id,
          subject: draft.subject,
        });
        return { ...change, id, key, mail: { seen: kept }, undoable: Boolean(kept), state: "done" };
      }

      // The message: what this run read under the id, or what the card holds (after a restart the ids are gone from memory).
      const row: Known =
        expect && expect.key === op.key
          ? { provider: expect.provider, account: expect.account, id: expect.id, subject: "" }
          : found(op.key);
      const view = await viewOf(row.account, row.provider);
      const state = await fresh(view, row.id);
      change = {
        ...base(view, op.op === "email.trash" ? "delete" : "change", zone),
        id: row.id,
        key: op.key,
        title: state.subject || "(no subject)",
      };

      if (op.op === "email.mark") {
        const before: { read?: boolean; flagged?: boolean } = {},
          after: { read?: boolean; flagged?: boolean } = {};
        for (const name of ["read", "flagged"] as const) {
          const wanted = op.fields[name];
          if (wanted === undefined || wanted === state[name]) continue;
          before[name] = state[name];
          after[name] = wanted;
        }
        if (!Object.keys(after).length) throw new WriteRefused("That is already how it is.");
        if (after.read === true && state.receipt) throw new WriteRefused(receiptRefused);
        change = { ...change, before, after };
        asShown(expect, change);
        if (options.dry) return change;
        leave();
        await mark(view, row.id, after);
        return { ...change, state: "done" };
      }

      if (view.provider === "microsoft") {
        const closed = await graphClosed(view);
        if (state.parent === closed.outbox)
          throw new WriteRefused("It is waiting in Outbox, so JAI doesn’t touch it.");
        const all = await graphFolders(view);
        const nameOf = async (folderId: string) => {
          const listed = all.find((f) => f.id === folderId)?.name;
          if (listed) return listed;
          for (const known of ["inbox", "archive", "junkemail", "deleteditems"])
            if ((await graphKnown(view, known))?.id === folderId)
              return (await graphKnown(view, known))!.name;
          return "another folder";
        };
        let target: Folder;
        if (op.op === "email.trash") {
          const trash = await graphKnown(view, "deleteditems");
          if (!trash?.id) throw new WriteRefused("Outlook has no Deleted Items here.");
          target = { id: trash.id, name: trash.name || "Deleted Items" };
          unreadReceipt(state);
        } else {
          if (state.draft) throw new WriteRefused("JAI doesn’t move a draft.");
          const wanted = (op as { folder: string }).folder.trim();
          if (TRASH.test(wanted)) throw new WriteRefused("Use email_trash to trash it.");
          if (NEVER.test(wanted)) throw new WriteRefused(`JAI never moves mail to ${wanted}.`);
          const known = KNOWN[wanted.toLowerCase()];
          const match = known
            ? await graphKnown(view, known.graph)
            : (all.find((f) => f.name.toLowerCase() === wanted.toLowerCase()) ?? null);
          if (!match?.id)
            throw new WriteRefused(
              `${view.address} has no folder “${wanted}”. Its folders: ${all.map((f) => f.name).join(", ")}.`,
            );
          if ([closed.outbox, closed.drafts, closed.sent].includes(match.id))
            throw new WriteRefused(`JAI never moves mail to ${match.name}.`);
          unreadReceipt(state);
          target = match;
        }
        if (state.parent === target.id) throw new WriteRefused("It is already there.");
        change = {
          ...change,
          containerName: target.name,
          before: { folder: await nameOf(state.parent) },
          after: { folder: target.name },
          mail: { from: state.parent, to: target.id },
          // Undo would move it into Drafts, which nothing is moved to.
          ...(state.parent === closed.drafts
            ? { undoable: false, reason: "Restore it from Deleted Items in Outlook." }
            : {}),
        };
        asShown(expect, change);
        if (options.dry) return change;
        leave();
        await move(view, row.id, target.id);
        return { ...change, state: "done" };
      }

      const user = await gmailLabels(view);
      const before = gmailFolderName(state.labels, user);
      if (op.op === "email.trash") {
        if (state.labels.includes("TRASH")) throw new WriteRefused("It is already there.");
        unreadReceipt(state);
        change = {
          ...change,
          containerName: "Trash",
          before: { folder: before },
          after: { folder: "Trash" },
          // What it is in now, which trashing may take off.
          mail: { removed: state.labels.filter((l) => l === "INBOX" || l === "SPAM") },
        };
        asShown(expect, change);
        if (options.dry) return change;
        leave();
        const { status } = await as(view)("POST", `${GMAIL}/messages/${enc(row.id)}/trash`, {
          signal: limit(),
        });
        ok(view, status);
        return { ...change, state: "done" };
      }
      if (state.draft) throw new WriteRefused("JAI doesn’t move a draft.");
      const wanted = (op as { folder: string }).folder.trim();
      if (TRASH.test(wanted)) throw new WriteRefused("Use email_trash to trash it.");
      if (NEVER.test(wanted)) throw new WriteRefused(`JAI never moves mail to ${wanted}.`);
      if (state.labels.includes("TRASH"))
        throw new WriteRefused("It is in Trash. Undo the trash, or restore it in Gmail.");
      const known = KNOWN[wanted.toLowerCase()];
      const label = known ? null : user.find((l) => l.name.toLowerCase() === wanted.toLowerCase());
      if (!known && !label)
        throw new WriteRefused(
          `${view.address} has no label “${wanted}”. Its labels: ${user.map((l) => l.name).join(", ")}.`,
        );
      const target = known ? known.gmail : label!.id;
      // To the inbox it leaves Junk; anywhere else it leaves the inbox and Junk.
      const add = target && !state.labels.includes(target) ? [target] : [];
      const remove = ["INBOX", "SPAM"].filter((l) => l !== target && state.labels.includes(l));
      if (!add.length && !remove.length) throw new WriteRefused("It is already there.");
      unreadReceipt(state);
      const name = known ? known.name : label!.name;
      change = {
        ...change,
        containerName: name,
        before: { folder: before },
        after: { folder: name },
        mail: { added: add, removed: remove },
      };
      asShown(expect, change);
      if (options.dry) return change;
      leave();
      await modify(view, row.id, add, remove);
      return { ...change, state: "done" };
    } catch (error) {
      if (op.op === "email.draft") throw createFailure(error, sent, change);
      const failure = writeFailure(error, sent) as WriteRefused & { change?: PlannerChange };
      if (change) failure.change = { ...change, state: failure.state, reason: failure.message };
      throw failure;
    }
  }

  /** Puts a change back, only if the message is still as the change left it. */
  async function undo(change: PlannerChange): Promise<PlannerChange> {
    if (change.state !== "done" && change.state !== "undo-failed")
      throw new WriteRefused("There is nothing here to undo.");
    if (!change.undoable) throw new WriteRefused("This can’t be undone.");
    let sent = false;
    const changed = () =>
      new WriteRefused("It was changed since, so Undo would overwrite that.", "failed");
    try {
      const view = await viewOf(change.account, change.provider);
      const state = await fresh(view, change.id);
      const google = view.provider === "google";
      const done = { ...change, state: "undone" as const, reason: undefined };
      if (change.action === "create") {
        const now = seenOf(
          state.subject,
          state.to,
          google ? await gmailText(view, change.id) : state.body,
        );
        if (!state.draft || now !== change.mail?.seen) throw changed();
        if (google) {
          sent = true;
          const { status } = await as(view)("POST", `${GMAIL}/messages/${enc(change.id)}/trash`, {
            signal: limit(),
          });
          ok(view, status);
        } else {
          const trash = await graphKnown(view, "deleteditems");
          if (!trash?.id) throw new WriteRefused("Outlook has no Deleted Items here.");
          sent = true;
          await move(view, change.id, trash.id);
        }
        return done;
      }
      if (change.after?.read !== undefined || change.after?.flagged !== undefined) {
        if (
          Object.entries(change.after).some(
            ([name, value]) => state[name as "read" | "flagged"] !== value,
          )
        )
          throw changed();
        const back = change.before as { read?: boolean; flagged?: boolean };
        if (back.read === true && state.receipt) throw new WriteRefused(receiptRefused);
        sent = true;
        await mark(view, change.id, back);
        return done;
      }
      if (!google) {
        if (state.parent !== change.mail?.to) throw changed();
        const closed = await graphClosed(view);
        const from = change.mail.from!;
        // Nothing goes back to Outbox or Drafts: the request list refuses both.
        if (from === closed.outbox) throw new WriteRefused("JAI never moves mail to Outbox.");
        unreadReceipt(state);
        sent = true;
        await move(view, change.id, from);
        return done;
      }
      const added = change.mail?.added ?? [],
        removed = change.mail?.removed ?? [];
      unreadReceipt(state);
      if (change.action === "delete") {
        if (!state.labels.includes("TRASH")) throw changed();
        sent = true;
        const { status } = await as(view)("POST", `${GMAIL}/messages/${enc(change.id)}/untrash`, {
          signal: limit(),
        });
        ok(view, status);
        await modify(view, change.id, removed, []);
        return done;
      }
      if (
        state.labels.includes("TRASH") ||
        added.some((l) => !state.labels.includes(l)) ||
        removed.some((l) => state.labels.includes(l))
      )
        throw changed();
      sent = true;
      await modify(view, change.id, removed, added);
      return done;
    } catch (error) {
      throw writeFailure(error, sent);
    }
  }

  return { search, read, write, undo };
}
export type Email = ReturnType<typeof createEmail>;

// ---- New mail, for email schedules: Gmail by its history id, Outlook by received time ----

/** How far before the newest seen time a check asks again: a message can show up a little after one received later. */
const OVERLAP_MS = 10 * 60_000;
const OUTLOOK_PAGES = 10;
const PAGE = 50;
const SEEN = 500;

type OutlookCursor = { from: string; since: string; seen: [string, string][] };

/** Outlook's cursor as it is kept, or nothing when the saved one can't be read. */
function readCursor(value: string | undefined): OutlookCursor | null {
  try {
    const saved = JSON.parse(value ?? "");
    return typeof saved?.from === "string" && typeof saved?.since === "string" && saved.seen
      ? saved
      : null;
  } catch {
    return null;
  }
}

/**
 * An Outlook inbox's new mail, handed to onEmail oldest first: what was received after the watch began and hasn't been seen. The
 * first check only marks where to start. Reading or marking a message never delivers it again, since its received time doesn't change.
 */
export function createOutlookWatcher({
  get,
  cursor,
  onEmail,
  now = Date.now,
  signal,
}: {
  /** A GET as the account, through the request list. */
  get(url: string, prefer: string[], signal?: AbortSignal): Promise<{ status: number; body: any }>;
  cursor: { get(): string | undefined; set(value: string): void };
  onEmail: (email: GmailEmail) => unknown;
  now?: () => number;
  signal?: AbortSignal;
}) {
  let running: Promise<GmailCheck> | null = null;
  const inbox = (query: Record<string, string>) =>
    `${GRAPH}/mailFolders/inbox/messages?${new URLSearchParams(query)}`;

  async function run(): Promise<GmailCheck> {
    try {
      const saved = readCursor(cursor.get());
      if (!saved) {
        // Starts from the newest message the inbox has, so the server's clock is the one that counts.
        const { status, body } = await get(
          inbox({ $orderby: "receivedDateTime desc", $top: "1", $select: "id,receivedDateTime" }),
          [IMMUTABLE],
          signal,
        );
        if (status !== 200) return { error: "Outlook didn't answer. JAI will try again." };
        const newest = body.value?.[0];
        const at = text(newest?.receivedDateTime) || new Date(now()).toISOString();
        cursor.set(
          JSON.stringify({ from: at, since: at, seen: newest ? [[text(newest.id), at]] : [] }),
        );
        return { delivered: 0 };
      }
      const after = new Date(
        Math.max(Date.parse(saved.from), Date.parse(saved.since) - OVERLAP_MS),
      ).toISOString();
      const seen = new Map(saved.seen);
      let since = saved.since;
      let count = 0;
      const keep = () =>
        cursor.set(JSON.stringify({ from: saved.from, since, seen: [...seen].slice(-SEEN) }));
      for (let page = 0; page < OUTLOOK_PAGES; page++) {
        const { status, body } = await get(
          inbox({
            $filter: `receivedDateTime ge ${after}`,
            $orderby: "receivedDateTime asc",
            $top: String(PAGE),
            $skip: String(page * PAGE),
            $select: "id,receivedDateTime,isDraft",
          }),
          [IMMUTABLE],
          signal,
        );
        if (status !== 200) return { error: "Outlook didn't answer. JAI will try again." };
        const list: any[] = body.value ?? [];
        for (const item of list) {
          const id = text(item?.id),
            at = text(item?.receivedDateTime);
          if (!id || item.isDraft || seen.has(id)) continue;
          const one = await get(
            `${GRAPH}/messages/${enc(id)}?${new URLSearchParams({
              $select: "id,conversationId,subject,from,receivedDateTime,body,internetMessageId",
            })}`,
            [IMMUTABLE, AS_TEXT],
            signal,
          );
          if (one.status === 404) continue;
          if (one.status !== 200) {
            keep();
            return { error: "Outlook didn't send a new email. JAI will try again." };
          }
          // Saved before it is handed on, so a failure further on never delivers it twice.
          seen.set(id, at);
          if (Date.parse(at) > Date.parse(since)) since = at;
          keep();
          const content = text(one.body.body?.content);
          try {
            await onEmail({
              id,
              threadId: text(one.body.conversationId),
              from: address(one.body.from),
              subject: line(one.body.subject),
              date: at,
              messageId: line(one.body.internetMessageId) || undefined,
              text: cut(
                one.body.body?.contentType === "html"
                  ? htmlToText(content)
                  : content.replace(/\r\n/g, "\n").trim(),
              ),
            });
          } catch {}
          count++;
        }
        if (list.length < PAGE) break;
      }
      keep();
      return { delivered: count };
    } catch (error) {
      if (error instanceof AccountReconnectError) return { error: error.message };
      return { error: (error as Error)?.message || "Outlook couldn't be checked." };
    }
  }

  /** One check at a time. */
  const check = () => (running ??= run().finally(() => (running = null)));
  return { check };
}

// ---- New Gmail, by its history id ----

/** How many delivered message ids the watcher remembers, so a message is never delivered twice. */
const REMEMBERED = 1000;

export interface GmailWatcherOptions {
  /** One Google account's reads of its mailbox (google.ts, bound to the address). */
  account: {
    get(path: string, signal?: AbortSignal): Promise<{ status: number; body: any }>;
    profile(signal?: AbortSignal): Promise<{ email: string; historyId: string }>;
  };
  /** The last history id seen; kept by the caller so it survives a restart. */
  cursor: { get(): string | undefined; set(id: string): void };
  onEmail: (email: GmailEmail) => unknown;
  signal?: AbortSignal;
}
export type GmailCheck = { delivered: number; gap?: true } | { error: string };

/**
 * Finds the inbox's new mail since the cursor and hands each email to onEmail, oldest first. The first check after a connect only sets
 * the cursor: mail from before the connect never starts a run. A cursor Gmail has forgotten (404) starts again from now and says
 * `gap`. Calls made while a check runs share the next check; check() never throws.
 */
export function createGmailWatcher({ account, cursor, onEmail, signal }: GmailWatcherOptions) {
  const delivered = new Set<string>();
  let running: Promise<GmailCheck> | null = null;
  let next: Promise<GmailCheck> | null = null;

  const remember = (id: string) => {
    delivered.add(id);
    if (delivered.size > REMEMBERED) delivered.delete(delivered.values().next().value!);
  };

  async function run(): Promise<GmailCheck> {
    try {
      const start = cursor.get();
      if (!start) {
        const { historyId } = await account.profile(signal);
        if (historyId) cursor.set(historyId);
        return { delivered: 0 };
      }
      const added: { id: string; threadId: string }[] = [];
      const seen = new Set<string>();
      let latest = start;
      let page: string | undefined;
      do {
        const query = new URLSearchParams({
          startHistoryId: start,
          historyTypes: "messageAdded",
          labelId: "INBOX",
          maxResults: "500",
        });
        if (page) query.set("pageToken", page);
        const { status: code, body } = await account.get(`history?${query}`, signal);
        if (code === 404) {
          const { historyId } = await account.profile(signal);
          if (historyId) cursor.set(historyId);
          return { delivered: 0, gap: true };
        }
        if (code !== 200) return { error: "Gmail didn't answer. JAI will try again." };
        for (const record of Array.isArray(body.history) ? body.history : [])
          for (const item of Array.isArray(record?.messagesAdded) ? record.messagesAdded : []) {
            const message = item?.message;
            const id = text(message?.id);
            if (!id || seen.has(id)) continue;
            if (Array.isArray(message.labelIds) && !message.labelIds.includes("INBOX")) continue;
            seen.add(id);
            added.push({ id, threadId: text(message.threadId) });
          }
        if (body.historyId) latest = String(body.historyId);
        page = typeof body.nextPageToken === "string" ? body.nextPageToken : undefined;
      } while (page);
      let count = 0;
      for (const { id } of added) {
        if (delivered.has(id)) continue;
        const { status: code, body } = await account.get(
          `messages/${encodeURIComponent(id)}?format=full`,
          signal,
        );
        if (code === 404) continue;
        if (code !== 200) return { error: "Gmail didn't send a new email. JAI will try again." };
        remember(id);
        try {
          await onEmail(parseMessage(body));
        } catch {}
        count++;
      }
      cursor.set(latest);
      return { delivered: count };
    } catch (error) {
      if (error instanceof AccountReconnectError) return { error: error.message };
      if ((error as Error)?.name === "AbortError") return { error: "The Gmail check was stopped." };
      return { error: (error as Error)?.message || "Gmail couldn't be checked." };
    }
  }

  function check(): Promise<GmailCheck> {
    if (!running) {
      running = run().finally(() => (running = null));
      return running;
    }
    next ??= running.then(() => {
      next = null;
      return check();
    });
    return next;
  }

  return { check };
}

// ---- Run Now: the latest matching email of one mailbox (docs/design/run-now-email.md) ----

/** How far back Run Now looks, and how many of the newest inbox messages it reads. */
export const LATEST_DAYS = 30;
export const LATEST_SCAN = 50;
/** How many messages are read at once while looking. */
const LATEST_BATCH = 10;
export type LatestEmail =
  | { email: GmailEmail | null }
  /** The mailbox could not be read; `reconnect` when the account needs signing in again. */
  | { error: string; reconnect?: boolean };

/** A read that was stopped, or that ran out of the time it was given. */
const timedOut = (error: unknown) =>
  ["AbortError", "TimeoutError"].includes(String((error as Error)?.name));

/** The first item, in order, that the test accepts: the items are read a batch at a time, so the newest match wins. */
async function firstThat<T, R>(
  items: T[],
  read: (item: T) => Promise<R>,
  accept: (read: R) => boolean,
): Promise<R | null> {
  for (let i = 0; i < items.length; i += LATEST_BATCH) {
    const batch = await Promise.all(items.slice(i, i + LATEST_BATCH).map(read));
    const found = batch.find(accept);
    if (found !== undefined) return found;
  }
  return null;
}

/**
 * The newest email in an Outlook inbox from the last `LATEST_DAYS` days that `matches` accepts, read whole; none is `{ email: null }`.
 * Only the newest `LATEST_SCAN` messages are looked at. Nothing is marked read or moved.
 */
export async function latestOutlookEmail({
  get,
  matches,
  now = Date.now,
  signal,
}: {
  get(url: string, prefer: string[], signal?: AbortSignal): Promise<{ status: number; body: any }>;
  matches: (email: Pick<GmailEmail, "from" | "subject">) => boolean;
  now?: () => number;
  signal?: AbortSignal;
}): Promise<LatestEmail> {
  try {
    const after = new Date(now() - LATEST_DAYS * 86_400_000).toISOString();
    const listed = await get(
      `${GRAPH}/mailFolders/inbox/messages?${new URLSearchParams({
        $filter: `receivedDateTime ge ${after}`,
        $orderby: "receivedDateTime desc",
        $top: String(LATEST_SCAN),
        $select: "id,receivedDateTime,isDraft,subject,from",
      })}`,
      [IMMUTABLE],
      signal,
    );
    if (listed.status !== 200) return { error: "Outlook didn't answer." };
    const hit = ((listed.body.value ?? []) as any[]).find(
      (item) =>
        text(item?.id) &&
        !item.isDraft &&
        matches({ from: address(item.from), subject: line(item.subject) }),
    );
    if (!hit) return { email: null };
    const one = await get(
      `${GRAPH}/messages/${enc(text(hit.id))}?${new URLSearchParams({
        $select: "id,conversationId,subject,from,receivedDateTime,body,internetMessageId",
      })}`,
      [IMMUTABLE, AS_TEXT],
      signal,
    );
    if (one.status === 404) return { email: null };
    if (one.status !== 200) return { error: "Outlook didn't send the email." };
    const content = text(one.body.body?.content);
    return {
      email: {
        id: text(hit.id),
        threadId: text(one.body.conversationId),
        from: address(one.body.from),
        subject: line(one.body.subject),
        date: text(hit.receivedDateTime),
        messageId: line(one.body.internetMessageId) || undefined,
        text: cut(
          one.body.body?.contentType === "html"
            ? htmlToText(content)
            : content.replace(/\r\n/g, "\n").trim(),
        ),
      },
    };
  } catch (error) {
    if (error instanceof AccountReconnectError) return { error: error.message, reconnect: true };
    if (timedOut(error)) return { error: "Outlook didn't answer in time." };
    return { error: (error as Error)?.message || "Outlook couldn't be read." };
  }
}

/** The same for a Gmail inbox: the newest message of the last `LATEST_DAYS` days that `matches` accepts, read whole. */
export async function latestGmailEmail({
  account,
  matches,
  signal,
}: {
  account: { get(path: string, signal?: AbortSignal): Promise<{ status: number; body: any }> };
  matches: (email: Pick<GmailEmail, "from" | "subject">) => boolean;
  signal?: AbortSignal;
}): Promise<LatestEmail> {
  try {
    const listed = await account.get(
      `messages?${new URLSearchParams({
        labelIds: "INBOX",
        q: `newer_than:${LATEST_DAYS}d`,
        maxResults: String(LATEST_SCAN),
      })}`,
      signal,
    );
    if (listed.status !== 200) return { error: "Gmail didn't answer." };
    const ids = ((listed.body.messages ?? []) as any[]).map((m) => text(m?.id)).filter(Boolean);
    // The headers first, for every message; the whole message only for the one that matches.
    const hit = await firstThat(
      ids,
      async (id) => {
        const head = await account.get(
          `messages/${enc(id)}?${new URLSearchParams([
            ["format", "metadata"],
            ["metadataHeaders", "From"],
            ["metadataHeaders", "Subject"],
          ])}`,
          signal,
        );
        // A message gone since the list is skipped; any other answer is a read that failed, never "no match".
        if (head.status === 404) return { id, email: null };
        if (head.status !== 200) throw new Error("Gmail didn't answer.");
        return { id, email: parseMessage(head.body) };
      },
      (read) => read.email !== null && matches(read.email),
    );
    if (!hit) return { email: null };
    const full = await account.get(`messages/${enc(hit.id)}?format=full`, signal);
    if (full.status === 404) return { email: null };
    if (full.status !== 200) return { error: "Gmail didn't send the email." };
    return { email: parseMessage(full.body) };
  } catch (error) {
    if (error instanceof AccountReconnectError) return { error: error.message, reconnect: true };
    if (timedOut(error)) return { error: "Gmail didn't answer in time." };
    return { error: (error as Error)?.message || "Gmail couldn't be read." };
  }
}
