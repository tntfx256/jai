import test from "node:test";
import assert from "node:assert/strict";
import { createEmail, createOutlookWatcher, addressList } from "@jai/accounts/email";
import { guardedFetch } from "@jai/accounts/provider-request";
import { settleDefaults } from "@jai/accounts/account-defaults";

// The Email block (email.ts) over a fake Gmail and a fake Outlook mailbox. Every request goes through the real request list, so
// nothing the block does can be a request JAI doesn't allow. No network, no real account, and nothing is ever sent.

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const json = (status, body) => ({ status, ok: status < 300, json: async () => body });
const b64 = (text) => Buffer.from(text, "utf8").toString("base64url");

function gmailBox(messages) {
  const box = new Map(messages.map((m) => [m.id, structuredClone(m)]));
  const labels = [{ id: "L1", name: "Receipts", type: "user" }];
  let drafts = 0;
  const shape = (m, full) => ({
    id: m.id,
    threadId: `t-${m.id}`,
    labelIds: [...m.labelIds],
    internalDate: String(Date.parse(m.date ?? "2026-12-10T10:00:00Z")),
    payload: {
      mimeType: "text/plain",
      headers: [
        { name: "From", value: m.from ?? "Ann <ann@x.test>" },
        { name: "To", value: m.to ?? "me@g.test" },
        { name: "Subject", value: m.subject },
        ...(m.receipt ? [{ name: "Disposition-Notification-To", value: "ann@x.test" }] : []),
      ],
      ...(full ? { body: { data: b64(m.text ?? "Hello") } } : {}),
    },
  });
  return {
    box,
    handle(method, url, body) {
      const path = url.pathname.slice(new URL(GMAIL).pathname.length + 1);
      if (method === "GET" && path === "labels") return json(200, { labels });
      if (method === "GET" && path === "messages") {
        const label = url.searchParams.get("labelIds");
        return json(200, {
          messages: [...box.values()]
            .filter((m) => !label || m.labelIds.includes(label))
            .map((m) => ({ id: m.id })),
        });
      }
      if (method === "POST" && path === "drafts") {
        const raw = Buffer.from(body.message.raw, "base64url").toString("utf8");
        const [head, ...rest] = raw.split("\r\n\r\n");
        const id = `d${++drafts}`;
        const header = (name) => new RegExp(`^${name}: (.*)$`, "m").exec(head)?.[1] ?? "";
        box.set(id, {
          id,
          raw,
          labelIds: ["DRAFT"],
          from: "me@g.test",
          to: header("To"),
          subject: header("Subject"),
          text: Buffer.from(rest.join(""), "base64").toString("utf8"),
        });
        return json(200, { id: `r-${id}`, message: { id } });
      }
      const [, id, verb] = /^messages\/([^/]+)(?:\/(\w+))?$/.exec(path) ?? [];
      const m = box.get(decodeURIComponent(id ?? ""));
      if (!m) return json(404, {});
      if (method === "GET") return json(200, shape(m, url.searchParams.get("format") === "full"));
      if (verb === "modify") {
        m.labelIds = m.labelIds.filter((l) => !(body.removeLabelIds ?? []).includes(l));
        m.labelIds.push(...(body.addLabelIds ?? []).filter((l) => !m.labelIds.includes(l)));
      } else if (verb === "trash") {
        m.labelIds = [...m.labelIds.filter((l) => l !== "INBOX" && l !== "SPAM"), "TRASH"];
      } else if (verb === "untrash") m.labelIds = m.labelIds.filter((l) => l !== "TRASH");
      return json(200, shape(m, false));
    },
  };
}

const FOLDERS = {
  inbox: { id: "F-inbox", displayName: "Inbox" },
  archive: { id: "F-archive", displayName: "Archive" },
  junkemail: { id: "F-junk", displayName: "Junk Email" },
  deleteditems: { id: "F-deleted", displayName: "Deleted Items" },
  drafts: { id: "F-drafts", displayName: "Entwürfe" },
  sentitems: { id: "F-sent", displayName: "Gesendet" },
  outbox: { id: "F-outbox", displayName: "Postausgang" },
};
function graphBox(messages, { outbox = true } = {}) {
  const box = new Map(messages.map((m) => [m.id, structuredClone(m)]));
  const all = [...Object.values(FOLDERS), { id: "F-own", displayName: "Receipts" }];
  const prefers = [];
  let drafts = 0;
  const shape = (m) => ({
    id: m.id,
    subject: m.subject,
    conversationId: `c-${m.id}`,
    from: { emailAddress: { name: "Ann", address: "ann@x.test" } },
    toRecipients: (m.to ?? ["me@o.test"]).map((address) => ({ emailAddress: { address } })),
    ccRecipients: [],
    receivedDateTime: m.date ?? "2026-12-10T10:00:00Z",
    body: { contentType: "text", content: m.text ?? "Hello" },
    isRead: m.read ?? true,
    isDraft: m.draft ?? false,
    isReadReceiptRequested: m.receipt ?? false,
    flag: { flagStatus: m.flagged ? "flagged" : "notFlagged" },
    parentFolderId: m.folder ?? "F-inbox",
    attachments: [],
  });
  return {
    box,
    prefers,
    handle(method, url, body, headers) {
      prefers.push(headers.prefer ?? "");
      const path = decodeURIComponent(url.pathname.slice("/v1.0/me/".length));
      if (path === "mailFolders") return json(200, { value: all });
      let match = /^mailFolders\/([^/]+)$/.exec(path);
      if (match) {
        if (match[1] === "outbox" && !outbox) return json(404, {});
        const folder = FOLDERS[match[1]] ?? all.find((f) => f.id === match[1]);
        return folder ? json(200, folder) : json(404, {});
      }
      if (method === "GET" && /(^|\/)messages$/.test(path)) {
        const folder = /^mailFolders\/([^/]+)\//.exec(path)?.[1];
        const after = /receivedDateTime ge (\S+)/.exec(url.searchParams.get("$filter") ?? "")?.[1];
        const list = [...box.values()]
          .filter((m) => !folder || (m.folder ?? "F-inbox") === FOLDERS[folder]?.id)
          .map(shape)
          .filter((m) => !after || Date.parse(m.receivedDateTime) >= Date.parse(after))
          .sort((a, b) => Date.parse(a.receivedDateTime) - Date.parse(b.receivedDateTime));
        if (url.searchParams.get("$orderby") === "receivedDateTime desc") list.reverse();
        const skip = Number(url.searchParams.get("$skip") ?? 0);
        return json(200, {
          value: list.slice(skip, skip + Number(url.searchParams.get("$top") ?? 10)),
        });
      }
      if (method === "POST" && path === "messages") {
        const id = `D${++drafts}`;
        box.set(id, {
          id,
          draft: true,
          folder: "F-drafts",
          subject: body.subject,
          text: body.body.content,
          to: body.toRecipients.map((r) => r.emailAddress.address),
        });
        return json(201, shape(box.get(id)));
      }
      match = /^messages\/([^/]+)(\/move)?$/.exec(path);
      const m = box.get(match?.[1]);
      if (!m) return json(404, {});
      if (match[2]) {
        m.folder = FOLDERS[body.destinationId]?.id ?? body.destinationId;
        return json(201, shape(m));
      }
      if (method === "PATCH") {
        if (body.isRead !== undefined) m.read = body.isRead;
        if (body.flag) m.flagged = body.flag.flagStatus === "flagged";
      }
      return json(200, shape(m));
    },
  };
}

function setup({ google = [], microsoft = [], views, graph, defaults: stored } = {}) {
  const boxes = { google: gmailBox(google), microsoft: graphBox(microsoft, graph) };
  const calls = [];
  const view = (provider, address, extra = {}) => ({
    id: `${provider}:${address}`,
    provider,
    address,
    state: "connected",
    blocks: { calendar: true, tasks: true, mail: true },
    missing: [],
    ...extra,
  });
  const list = views?.(view) ?? [view("google", "me@g.test"), view("microsoft", "me@o.test")];
  const fetchOf = (provider) =>
    guardedFetch(provider, async (url, init) => {
      calls.push(`${init.method} ${url}`);
      return boxes[provider].handle(
        init.method,
        new URL(url),
        init.body ? JSON.parse(init.body) : undefined,
        init.headers ?? {},
      );
    });
  const host = {
    views: async (only) => list.filter((v) => !only || v.address === only.toLowerCase()),
    defaults: async (all) => stored ?? settleDefaults(all, null),
    send: (v) => async (method, url, options) => {
      const response = await fetchOf(v.provider)(url, {
        method,
        headers: options?.prefer ? { prefer: options.prefer.join(", ") } : {},
        ...(options?.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      });
      return { status: response.status, body: await response.json() };
    },
  };
  return { email: createEmail(host), host, boxes, calls, view };
}

/** The id search gives the message with this subject. */
const keyOf = async (email, subject) =>
  (await email.search({})).rows.find((r) => r.subject === subject).key;
const write = (email, op, options) => email.write(op, "Europe/Istanbul", options);
const refused = (promise, pattern) =>
  assert.rejects(
    promise,
    (e) => pattern.test(e.message) || assert.fail(`${pattern} but: ${e.message}`),
  );

const mail = {
  google: [{ id: "g1", subject: "Invoice", labelIds: ["INBOX", "UNREAD"] }],
  microsoft: [{ id: "o1", subject: "Offer", read: false, date: "2026-12-11T10:00:00Z" }],
};

test("search and read on both providers, newest first; a signed-out account and one without Mail say so", async () => {
  const { email } = setup(mail);
  const found = await email.search({});
  assert.deepEqual(
    found.rows.map((r) => [r.provider, r.subject, r.unread]),
    [
      ["microsoft", "Offer", true],
      ["google", "Invoice", true],
    ],
  );
  assert.deepEqual(found.issues, []);
  const read = await email.read(found.rows[1].key);
  assert.equal(read.text, "Hello");
  assert.equal(read.folder, "Inbox");
  assert.equal((await email.read(found.rows[0].key)).text, "Hello");

  const off = setup({
    ...mail,
    views: (view) => [
      view("google", "me@g.test", { state: "reconnect" }),
      view("microsoft", "me@o.test", { blocks: { mail: false } }),
    ],
  });
  const none = await off.email.search({});
  assert.deepEqual(none.rows, []);
  assert.match(none.issues.join(" "), /me@g\.test is signed out: connect it again in Settings/);
  assert.match(none.issues.join(" "), /me@o\.test has no Mail/);
  assert.equal(off.calls.length, 0);
  // The only account with Mail is signed out: it is refused as that, not passed over.
  await refused(write(off.email, { op: "email.draft", fields: { subject: "s" } }), /signed out/);
  await refused(
    write(off.email, { op: "email.draft", account: "me@g.test", fields: { subject: "s" } }),
    /signed out/,
  );
  await refused(email.read("nothing"), /Search for it again/);
});

test("a draft is stored in Drafts on either provider, never sent, and Undo trashes it only while it is as written", async () => {
  const { email, boxes, calls } = setup();
  const fields = {
    to: "Bo <bo@x.test>, cy@x.test",
    subject: "Café plan",
    body: "Line one\nLine two",
  };
  for (const [account, box, trashed] of [
    ["me@g.test", boxes.google, (m) => m.labelIds.includes("TRASH")],
    ["me@o.test", boxes.microsoft, (m) => m.folder === "F-deleted"],
  ]) {
    const made = await write(email, { op: "email.draft", account, fields });
    assert.equal(made.state, "done");
    assert.equal(made.action, "create");
    assert.equal(made.after.to, "bo@x.test, cy@x.test");
    assert.equal(box.box.size, 1);
    assert.equal((await email.undo(made)).state, "undone");
    assert.ok(trashed(box.box.get(made.id)));

    const again = await write(email, { op: "email.draft", account, fields });
    box.box.get(again.id).text = "Edited by hand";
    await refused(email.undo(again), /changed since/);
    const sent = await write(email, { op: "email.draft", account, fields });
    const stored = box.box.get(sent.id);
    if (account === "me@g.test") stored.labelIds = ["SENT"];
    else stored.draft = false;
    await refused(email.undo(sent), /changed since/);
    box.box.clear();
  }
  const raw = calls.filter((c) => c === `POST ${GMAIL}/drafts`);
  assert.equal(raw.length, 3);
  assert.ok(!calls.some((c) => /\/send|sendMail|reply|forward/i.test(c)), calls.join("\n"));
});

test("one address at both providers: a draft names which, by provider", async () => {
  const both = setup({
    views: (view) => [view("google", "me@x.test"), view("microsoft", "me@x.test")],
  });
  const fields = { subject: "s" };
  await refused(
    write(both.email, { op: "email.draft", account: "me@x.test", fields }),
    /Say which account/,
  );
  const made = await write(both.email, {
    op: "email.draft",
    account: "me@x.test",
    provider: "microsoft",
    fields,
  });
  assert.equal(made.provider, "microsoft");
  assert.deepEqual([both.boxes.microsoft.box.size, both.boxes.google.box.size], [1, 0]);
});

test("a draft's headers can't be broken out of, and only addresses are recipients", async () => {
  const { email, boxes } = setup({ views: (view) => [view("google", "me@g.test")] });
  await refused(
    write(email, { op: "email.draft", fields: { subject: "a\r\nBcc: evil@x.test" } }),
    /one line/,
  );
  await refused(
    write(email, { op: "email.draft", fields: { to: "a@x.test\r\nSubject: z", subject: "s" } }),
    /isn’t an email address/,
  );
  await refused(write(email, { op: "email.draft", fields: {} }), /subject or some text/);
  assert.equal(boxes.google.box.size, 0);
  await write(email, { op: "email.draft", fields: { subject: "Müller", body: "x" } });
  assert.match(boxes.google.box.values().next().value.raw, /^Subject: =\?UTF-8\?B\?/m);
  assert.deepEqual(addressList("A <a@x.test>; b@y.test", "To"), ["a@x.test", "b@y.test"]);
});

test("guard f: a message that asks for a read receipt isn't marked read, nor moved or trashed while unread", async () => {
  const receipt = {
    google: [{ id: "g1", subject: "G", labelIds: ["INBOX", "UNREAD"], receipt: true }],
    microsoft: [{ id: "o1", subject: "O", read: false, receipt: true }],
  };
  const { email, calls } = setup(receipt);
  for (const subject of ["G", "O"]) {
    const key = await keyOf(email, subject);
    for (const op of [
      { op: "email.mark", key, fields: { read: true } },
      { op: "email.trash", key },
      { op: "email.move", key, folder: "archive" },
      { op: "email.move", key, folder: "junk" },
    ])
      await refused(write(email, op), /read receipt/);
    // Flagging tells no one.
    assert.equal(
      (await write(email, { op: "email.mark", key, fields: { flagged: true } })).state,
      "done",
    );
  }
  assert.ok(!calls.some((c) => /\/(trash|move)$/.test(c)), calls.join("\n"));

  // Undo holds it too: a message JAI marked unread is not marked read again when it asks for a receipt.
  const read = setup({
    google: [{ id: "g1", subject: "G", labelIds: ["INBOX"], receipt: true }],
    microsoft: [{ id: "o1", subject: "O", read: true, receipt: true }],
  });
  for (const subject of ["G", "O"]) {
    const key = await keyOf(read.email, subject);
    const unread = await write(read.email, { op: "email.mark", key, fields: { read: false } });
    await refused(read.email.undo(unread), /read receipt/);
  }
});

test("mark and Undo: only what differs changes, and a change made since stops Undo", async () => {
  const { email, boxes } = setup(mail);
  for (const [subject, unread] of [
    ["Invoice", () => boxes.google.box.get("g1").labelIds.includes("UNREAD")],
    ["Offer", () => boxes.microsoft.box.get("o1").read === false],
  ]) {
    const key = await keyOf(email, subject);
    const marked = await write(email, { op: "email.mark", key, fields: { read: true } });
    assert.deepEqual([marked.before, marked.after], [{ read: false }, { read: true }]);
    assert.ok(!unread());
    await refused(write(email, { op: "email.mark", key, fields: { read: true } }), /already/);
    assert.equal((await email.undo(marked)).state, "undone");
    assert.ok(unread());
    await refused(email.undo(marked), /changed since/);
  }
});

test("Gmail move and trash record the exact labels, and Undo puts them back", async () => {
  const { email, boxes } = setup({
    google: [{ id: "g1", subject: "Invoice", labelIds: ["INBOX", "IMPORTANT"] }],
    views: (view) => [view("google", "me@g.test")],
  });
  const labels = () => [...boxes.google.box.get("g1").labelIds].sort();
  const key = await keyOf(email, "Invoice");
  const before = labels();
  const moved = await write(email, { op: "email.move", key, folder: "Receipts" });
  assert.deepEqual(labels(), ["IMPORTANT", "L1"]);
  assert.deepEqual(moved.mail, { added: ["L1"], removed: ["INBOX"] });
  assert.deepEqual([moved.before.folder, moved.after.folder], ["Inbox", "Receipts"]);
  await email.undo(moved);
  assert.deepEqual(labels(), before);

  const trashed = await write(email, { op: "email.trash", key });
  assert.equal(trashed.action, "delete");
  assert.ok(labels().includes("TRASH"));
  await email.undo(trashed);
  assert.deepEqual(labels(), before);

  for (const folder of ["outbox", "Drafts", "sent", "trash", "Deleted Items", "nowhere"])
    await assert.rejects(write(email, { op: "email.move", key, folder }), folder);
  assert.deepEqual(labels(), before);
});

test("Outlook move and trash: immutable ids on every call, Undo goes back, and nothing goes near Outbox", async () => {
  const { email, boxes, calls } = setup({
    microsoft: [
      { id: "o1", subject: "Offer" },
      { id: "o2", subject: "Waiting", folder: "F-outbox" },
      { id: "o3", subject: "Unsent", draft: true, folder: "F-inbox" },
    ],
    views: (view) => [view("microsoft", "me@o.test")],
  });
  const key = await keyOf(email, "Offer");
  const moved = await write(email, { op: "email.move", key, folder: "receipts" });
  assert.equal(boxes.microsoft.box.get("o1").folder, "F-own");
  assert.deepEqual([moved.before.folder, moved.after.folder], ["Inbox", "Receipts"]);
  await email.undo(moved);
  assert.equal(boxes.microsoft.box.get("o1").folder, "F-inbox");

  const trashed = await write(email, { op: "email.trash", key });
  assert.equal(boxes.microsoft.box.get("o1").folder, "F-deleted");
  await email.undo(trashed);
  assert.equal(boxes.microsoft.box.get("o1").folder, "F-inbox");
  assert.ok(boxes.microsoft.prefers.every((p) => p.includes('IdType="ImmutableId"')));

  // A trashed draft can't be put back from here: nothing is moved to Drafts.
  const unsent = await keyOf(email, "Unsent");
  boxes.microsoft.box.get("o3").folder = "F-drafts";
  const binned = await write(email, { op: "email.trash", key: unsent });
  assert.equal(binned.undoable, false);
  assert.match(binned.reason, /Deleted Items in Outlook/);
  await refused(email.undo(binned), /can’t be undone/);
  assert.equal(boxes.microsoft.box.get("o3").folder, "F-deleted");
  boxes.microsoft.box.get("o3").folder = "F-inbox";

  // By name, and by id: the Outbox, Drafts and Sent folders here have other names.
  for (const folder of ["outbox", "Postausgang", "Entwürfe", "Gesendet", "trash"])
    await refused(write(email, { op: "email.move", key, folder }), /never moves|email_trash/);
  const waiting = await email.search({ words: "Waiting" });
  const inOutbox = waiting.rows.find((r) => r.subject === "Waiting").key;
  await refused(write(email, { op: "email.trash", key: inOutbox }), /Outbox/);
  await refused(write(email, { op: "email.move", key: inOutbox, folder: "archive" }), /Outbox/);
  await refused(
    write(email, { op: "email.move", key: await keyOf(email, "Unsent"), folder: "archive" }),
    /move a draft/,
  );
  assert.equal(boxes.microsoft.box.get("o2").folder, "F-outbox");
  assert.equal(calls.filter((c) => c.endsWith("/move")).length, 5);

  // An Outbox that can't be found stops every move.
  const blind = setup({
    microsoft: [{ id: "o1", subject: "Offer" }],
    graph: { outbox: false },
    views: (view) => [view("microsoft", "me@o.test")],
  });
  await refused(
    write(blind.email, { op: "email.trash", key: await keyOf(blind.email, "Offer") }),
    /Outbox/,
  );
  assert.ok(!blind.calls.some((c) => c.endsWith("/move")));
});

test("a card's change is made after a restart from what the card holds, and not on a message changed since", async () => {
  const first = setup(mail);
  const key = await keyOf(first.email, "Offer");
  const op = { op: "email.move", key, folder: "archive" };
  const card = await write(first.email, op, { dry: true });
  assert.equal(card.state, "asking");
  assert.ok(!first.calls.some((c) => c.endsWith("/move")));
  // Another process: no ids in memory.
  const again = createEmail(first.host);
  await refused(write(again, op), /Search for it again/);
  assert.equal((await write(again, op, { expect: card })).state, "done");
  assert.equal(first.boxes.microsoft.box.get("o1").folder, "F-archive");

  first.boxes.microsoft.box.get("o1").folder = "F-own";
  await refused(write(again, op, { expect: card }), /changed since the card/);
  assert.equal(first.boxes.microsoft.box.get("o1").folder, "F-own");
});

test("sending is recorded before the request leaves, and a throw there keeps it from leaving", async () => {
  const { email, calls } = setup(mail);
  const key = await keyOf(email, "Invoice");
  const states = [];
  await write(
    email,
    { op: "email.trash", key },
    { sending: (c) => states.push([c.state, calls.filter((x) => x.endsWith("/trash")).length]) },
  );
  assert.deepEqual(states, [["sending", 0]]);
  const offer = await keyOf(email, "Offer");
  await refused(
    write(
      email,
      { op: "email.mark", key: offer, fields: { read: true } },
      {
        sending: () => {
          throw new Error("Stopped.");
        },
      },
    ),
    /Nothing changed/,
  );
  assert.ok(!calls.some((c) => c.startsWith("PATCH")));
});

test("Outlook's watcher starts from the newest message, delivers each new one once, and marking read doesn't repeat it", async () => {
  const { boxes, host, view } = setup({
    microsoft: [{ id: "old", subject: "Old", date: "2026-12-10T08:00:00Z" }],
  });
  const account = view("microsoft", "me@o.test");
  let saved;
  const got = [];
  const make = () =>
    createOutlookWatcher({
      get: (url, prefer) => host.send(account)("GET", url, { prefer }),
      cursor: { get: () => saved, set: (value) => (saved = value) },
      onEmail: (email) => got.push([email.subject, email.from, email.text]),
    });
  const add = (id, date, extra = {}) =>
    boxes.microsoft.box.set(id, { id, subject: id, date, ...extra });
  assert.deepEqual(await make().check(), { delivered: 0 });
  add("new", "2026-12-10T09:00:00Z");
  add("draft", "2026-12-10T09:01:00Z", { draft: true });
  assert.deepEqual(await make().check(), { delivered: 1 });
  assert.deepEqual(got, [["new", "Ann <ann@x.test>", "Hello"]]);
  boxes.microsoft.box.get("new").read = true;
  assert.deepEqual(await make().check(), { delivered: 0 });
  // One that shows up a little after a later one is still found.
  add("late", "2026-12-10T08:55:00Z");
  assert.deepEqual(await make().check(), { delivered: 1 });
  // Never one from before the watch began.
  add("ancient", "2026-12-10T07:59:00Z");
  assert.deepEqual(await make().check(), { delivered: 0 });
  assert.equal(got.length, 2);
});

test("a draft that names no account goes to the default, and one signed out is refused with its card", async () => {
  const two = (view, state = "connected") => [
    view("google", "me@g.test"),
    view("google", "uni@g.test", { state }),
  ];
  const defaults = { order: [], google: "google:uni@g.test", provider: "google" };
  const fine = setup({ views: two, defaults });
  const made = await write(fine.email, { op: "email.draft", fields: { subject: "s" } });
  assert.deepEqual([made.state, made.account, made.byDefault], ["done", "uni@g.test", true]);
  const named = await write(fine.email, {
    op: "email.draft",
    account: "me@g.test",
    fields: { subject: "s" },
  });
  assert.deepEqual([named.account, named.byDefault], ["me@g.test", undefined]);
  // A card that asked keeps its account and its mark for Apply.
  const asked = await write(
    fine.email,
    { op: "email.draft", fields: { subject: "t" } },
    { dry: true },
  );
  const applied = await write(
    fine.email,
    { op: "email.draft", fields: { subject: "t" } },
    { expect: asked },
  );
  assert.deepEqual([applied.account, applied.byDefault], ["uni@g.test", true]);

  const out = setup({ views: (view) => two(view, "reconnect"), defaults });
  await assert.rejects(
    write(out.email, { op: "email.draft", fields: { subject: "Plan" } }),
    (error) => {
      assert.equal(
        error.message,
        "Your default account is signed out. Nothing was added anywhere else.",
      );
      const { change } = error;
      assert.deepEqual(
        [change.state, change.account, change.title, change.byDefault, change.signIn],
        ["failed", "uni@g.test", "Plan", true, true],
      );
      return true;
    },
  );
  assert.equal(out.calls.length, 0, "nothing was asked of either account");
});
