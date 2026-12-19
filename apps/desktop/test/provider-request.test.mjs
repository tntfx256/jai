import test from "node:test";
import assert from "node:assert/strict";
import {
  ProviderRequestRefused,
  allowedRequests,
  guardedFetch,
} from "@jai/accounts/provider-request";

// The per-provider request wrapper (provider-request.ts): only listed method-and-path pairs leave, and no send, reply or forward does.

function recorder() {
  const calls = [];
  return {
    calls,
    fetch: async (url, init) => {
      calls.push([String(url), init?.method ?? "GET"]);
      return new Response("{}", { status: 200 });
    },
  };
}
const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const GRAPH = "https://graph.microsoft.com/v1.0";

test("makes the listed requests, with the query and the init as given", async () => {
  const { fetch, calls } = recorder();
  const google = guardedFetch("google", fetch);
  await google(`${GMAIL}/profile`);
  await google(`${GMAIL}/history?startHistoryId=12&labelId=INBOX`, {
    headers: { authorization: "Bearer x" },
  });
  await google(`${GMAIL}/messages/18c-ab_9?format=full`, { method: "get" });
  await guardedFetch("microsoft", fetch)(`${GRAPH}/me`);
  assert.deepEqual(
    calls.map(([url]) => url),
    [
      `${GMAIL}/profile`,
      `${GMAIL}/history?startHistoryId=12&labelId=INBOX`,
      `${GMAIL}/messages/18c-ab_9?format=full`,
      `${GRAPH}/me`,
    ],
  );
});

// Every way a message goes out through Gmail and Graph, and the calendar's ways to tell guests. None may leave, so the fake sees nothing.
const sends = [
  ["POST", "google", `${GMAIL}/messages/send`],
  ["POST", "google", `${GMAIL}/messages/send?uploadType=media`],
  ["POST", "google", "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send"],
  ["POST", "google", `${GMAIL}/drafts/send`],
  ["POST", "google", `${GMAIL}/drafts/r123/send`],
  ["POST", "google", `${GMAIL}/messages/18c/send`],
  ["POST", "google", `${GMAIL}/messages/18c/modify`],
  ["POST", "google", `${GMAIL}/messages/import`],
  ["POST", "google", `${GMAIL}/messages`],
  ["POST", "google", `${GMAIL}/messages/18c`],
  ["DELETE", "google", `${GMAIL}/messages/18c`],
  ["GET", "google", `${GMAIL}/messages/18c/attachments/a1`],
  ["POST", "google", "https://www.googleapis.com/calendar/v3/calendars/primary/events/e1/move"],
  ["POST", "microsoft", `${GRAPH}/me/sendMail`],
  ["POST", "microsoft", `${GRAPH}/me/messages/m1/send`],
  ["POST", "microsoft", `${GRAPH}/me/messages/m1/reply`],
  ["POST", "microsoft", `${GRAPH}/me/messages/m1/replyAll`],
  ["POST", "microsoft", `${GRAPH}/me/messages/m1/forward`],
  ["POST", "microsoft", `${GRAPH}/me/messages/m1/createReply`],
  ["POST", "microsoft", `${GRAPH}/me/mailFolders/drafts/messages/m1/send`],
  ["POST", "microsoft", `${GRAPH}/users/other/sendMail`],
  ["POST", "microsoft", `${GRAPH}/$batch`],
  ["POST", "microsoft", `${GRAPH}/me/events`],
  ["POST", "microsoft", `${GRAPH}/me/events/e1/cancel`],
  ["POST", "microsoft", `${GRAPH}/me/events/e1/forward`],
  ["PATCH", "microsoft", `${GRAPH}/me/messages/m1`],
  ["POST", "microsoft", "https://graph.microsoft.com/beta/me/sendMail"],
];
test("refuses every send, reply, forward and batch before any request leaves", async () => {
  const { fetch, calls } = recorder();
  for (const [method, provider, url] of sends) {
    await assert.rejects(
      guardedFetch(provider, fetch)(url, { method }),
      (error) => error instanceof ProviderRequestRefused && !error.message.includes("?"),
      `${method} ${url}`,
    );
  }
  assert.deepEqual(calls, []);
});

test("a method that isn't on the list for the path is refused: a listed path doesn't allow every method", async () => {
  const { fetch, calls } = recorder();
  for (const method of ["POST", "PUT", "PATCH", "DELETE"])
    await assert.rejects(
      guardedFetch("google", fetch)(`${GMAIL}/profile`, { method }),
      ProviderRequestRefused,
    );
  await assert.rejects(
    guardedFetch("microsoft", fetch)(`${GRAPH}/me`, { method: "PATCH" }),
    ProviderRequestRefused,
  );
  assert.deepEqual(calls, []);
});

test("refuses another host, a look-alike, another scheme, credentials, a port and a provider's list used for the other", async () => {
  const { fetch, calls } = recorder();
  const google = guardedFetch("google", fetch);
  const urls = [
    "https://evil.example/gmail/v1/users/me/profile",
    "https://gmail.googleapis.com.evil.example/gmail/v1/users/me/profile",
    "https://evilgmail.googleapis.com/gmail/v1/users/me/profile",
    "https://gmail.googleapis.com./gmail/v1/users/me/profile",
    "http://gmail.googleapis.com/gmail/v1/users/me/profile",
    "https://user:pass@gmail.googleapis.com/gmail/v1/users/me/profile",
    "https://gmail.googleapis.com:8443/gmail/v1/users/me/profile",
    "https://gmail.googleapis.com@evil.example/gmail/v1/users/me/profile",
    "/gmail/v1/users/me/profile",
    "gmail/v1/users/me/profile",
    `${GRAPH}/me`,
  ];
  for (const url of urls) await assert.rejects(google(url), ProviderRequestRefused, url);
  await assert.rejects(
    guardedFetch("microsoft", fetch)(`${GMAIL}/profile`),
    ProviderRequestRefused,
  );
  assert.deepEqual(calls, []);
});

test("refuses dot segments, doubled, encoded and backslash slashes, and anything that isn't printable ASCII", async () => {
  const { fetch, calls } = recorder();
  const google = guardedFetch("google", fetch);
  const urls = [
    `${GMAIL}/messages/../messages/send`,
    `${GMAIL}/profile/../../../../x`,
    `${GMAIL}/messages/%2e%2e/send`,
    `${GMAIL}/messages/a%2Fsend`,
    `${GMAIL}/messages/a%2fsend`,
    `${GMAIL}/messages/a%5csend`,
    `${GMAIL}/messages/a\\send`,
    `${GMAIL}//profile`,
    `${GMAIL}/messages//abc`,
    `${GMAIL}/profile#x`,
    `${GMAIL}/profile\n`,
    `${GMAIL}/pro file`,
    `${GMAIL}/profilé`,
    `${GMAIL}/messages/a%00`,
    `${GMAIL}/messages/a b`,
  ];
  for (const url of urls)
    await assert.rejects(google(url), ProviderRequestRefused, JSON.stringify(url));
  assert.deepEqual(calls, []);
});

test("refuses a Request object and a method-override header, in each form headers take", async () => {
  const { fetch, calls } = recorder();
  const google = guardedFetch("google", fetch);
  await assert.rejects(google(new Request(`${GMAIL}/profile`)), ProviderRequestRefused);
  for (const headers of [
    { "X-HTTP-Method-Override": "DELETE" },
    new Headers({ "x-http-method": "PUT" }),
    [["X-Method-Override", "DELETE"]],
  ])
    await assert.rejects(
      google(`${GMAIL}/profile`, { method: "POST", headers }),
      ProviderRequestRefused,
    );
  assert.deepEqual(calls, []);
});

test("part 2: the Planner's reads are allowed, with their queries, for calendar ids with an @, a %23 or a %40", async () => {
  const { fetch, calls } = recorder();
  const google = guardedFetch("google", fetch);
  const CAL = "https://www.googleapis.com/calendar/v3";
  const urls = [
    `${CAL}/users/me/calendarList?maxResults=100`,
    `${CAL}/calendars/nick%40example.com/events?singleEvents=true&timeMin=2026-12-11T00%3A00%3A00Z`,
    `${CAL}/calendars/nick@example.com/events`,
    `${CAL}/calendars/en.turkish%23holiday%40group.v.calendar.google.com/events?pageToken=x`,
    "https://tasks.googleapis.com/tasks/v1/users/@me/lists?maxResults=100",
    "https://tasks.googleapis.com/tasks/v1/lists/MDk4NzY1/tasks?showCompleted=false",
  ];
  for (const url of urls) await google(url);
  const graph = guardedFetch("microsoft", fetch);
  const more = [
    `${GRAPH}/me/calendars?$select=id,name`,
    `${GRAPH}/me/calendars/AAMkAGI2TG93AAA=/calendarView?startDateTime=2026-12-11T00%3A00%3A00.000Z`,
    `${GRAPH}/me/todo/lists?$select=id`,
    `${GRAPH}/me/todo/lists/AAMkAGI2TG93AAA=/tasks?$top=100`,
  ];
  for (const url of more) await graph(url);
  assert.deepEqual(
    calls.map(([url]) => url),
    [...urls, ...more],
  );
  assert.ok(calls.every(([, method]) => method === "GET"));
});

test("part 2: nothing else on a calendar or task path leaves: no write, no other method, no encoded slash, no move, no event of one's own", async () => {
  const { fetch, calls } = recorder();
  const CAL = "https://www.googleapis.com/calendar/v3";
  const TASKS = "https://tasks.googleapis.com/tasks/v1";
  const refused = [
    ["POST", "google", `${CAL}/calendars/primary/events`],
    ["PATCH", "google", `${CAL}/calendars/primary/events`],
    ["PUT", "google", `${CAL}/calendars/primary/events`],
    ["DELETE", "google", `${CAL}/calendars/primary/events`],
    ["POST", "google", `${CAL}/users/me/calendarList`],
    ["GET", "google", `${CAL}/calendars/primary/events/e1/instances`],
    ["POST", "google", `${CAL}/calendars/primary/events/quickAdd`],
    ["POST", "google", `${CAL}/calendars/primary/events/import`],
    ["POST", "google", `${CAL}/freeBusy`],
    ["GET", "google", `${CAL}/calendars/a%2Fb/events`],
    ["GET", "google", `${CAL}/calendars/a/b/events`],
    ["GET", "google", `${CAL}/calendars/%2e%2e/events`],
    ["GET", "google", `${CAL}/calendars/primary/acl`],
    ["POST", "google", `${TASKS}/lists/L1/tasks`],
    ["PATCH", "google", `${TASKS}/lists/L1/tasks/t1`],
    ["DELETE", "google", `${TASKS}/lists/L1/tasks/t1`],
    ["POST", "google", `${TASKS}/lists/L1/tasks/t1/move`],
    ["POST", "google", `${TASKS}/users/@me/lists`],
    ["GET", "google", "https://calendar.googleapis.com/calendar/v3/users/me/calendarList"],
    ["POST", "microsoft", `${GRAPH}/me/calendars/C1/calendarView`],
    ["POST", "microsoft", `${GRAPH}/me/calendars`],
    ["POST", "microsoft", `${GRAPH}/me/events`],
    ["PATCH", "microsoft", `${GRAPH}/me/events/e1`],
    ["DELETE", "microsoft", `${GRAPH}/me/events/e1`],
    ["POST", "microsoft", `${GRAPH}/me/events/e1/accept`],
    ["POST", "microsoft", `${GRAPH}/me/events/e1/decline`],
    ["POST", "microsoft", `${GRAPH}/me/events/e1/cancel`],
    ["GET", "microsoft", `${GRAPH}/me/events`],
    ["GET", "microsoft", `${GRAPH}/me/calendarView`],
    ["GET", "microsoft", `${GRAPH}/me/calendars/C1/events`],
    ["GET", "microsoft", `${GRAPH}/me/calendars/C1%2Fx/calendarView`],
    ["POST", "microsoft", `${GRAPH}/me/todo/lists/L1/tasks`],
    ["PATCH", "microsoft", `${GRAPH}/me/todo/lists/L1/tasks/t1`],
    ["DELETE", "microsoft", `${GRAPH}/me/todo/lists/L1/tasks/t1`],
    ["GET", "microsoft", `${GRAPH}/users/other/calendars`],
    ["GET", "microsoft", `${GRAPH}/me/mailFolders/inbox/messages/delta`],
    ["GET", "microsoft", "https://graph.microsoft.com/beta/me/calendars"],
  ];
  for (const [method, provider, url] of refused)
    await assert.rejects(
      guardedFetch(provider, fetch)(url, { method }),
      ProviderRequestRefused,
      `${method} ${url}`,
    );
  assert.deepEqual(calls, []);
});

test("the lists hold no send, reply, forward, batch, import or settings path", () => {
  for (const provider of ["google", "microsoft"])
    for (const pair of allowedRequests(provider)) {
      // The one place "send" is written is the look-ahead that keeps a message id from being it.
      const path = pair.replace(/\(\?!\(\?:send[^)]*\)[^)]*\)\)/g, "");
      assert.doesNotMatch(
        path,
        /send|reply|forward|batch|import|insert|settings|rules|sendAs/i,
        pair,
      );
    }
});

// ---- Part 4: the writes ----

const CAL = "https://www.googleapis.com/calendar/v3/calendars/n%40g.test/events";
const TASKS = "https://tasks.googleapis.com/tasks/v1/lists/L1/tasks";
const MCAL = `${GRAPH}/me/calendars/C1/events`;
const TODO = `${GRAPH}/me/todo/lists/L1/tasks`;
const NONE = "?sendUpdates=none";
const tag = { "if-match": '"v1"' };
const json = (value) => JSON.stringify(value);
const time = { dateTime: "2026-12-14T09:00:00Z", timeZone: "UTC" };
const writes = [
  ["google", "POST", `${CAL}${NONE}`, {}, json({ summary: "Gym", start: time, end: time })],
  [
    "google",
    "PATCH",
    `${CAL}/e_1${NONE}`,
    tag,
    json({ start: { date: "2026-12-14", dateTime: null } }),
  ],
  ["google", "DELETE", `${CAL}/e1${NONE}`, tag, undefined],
  ["google", "POST", TASKS, {}, json({ title: "Pay", due: "2026-12-14T00:00:00.000Z" })],
  ["google", "PATCH", `${TASKS}/t1`, tag, json({ status: "completed", completed: null })],
  ["google", "DELETE", `${TASKS}/t1`, tag, undefined],
  [
    "microsoft",
    "POST",
    MCAL,
    {},
    json({ subject: "Gym", isAllDay: false, start: time, end: time }),
  ],
  ["microsoft", "PATCH", `${MCAL}/e1`, tag, json({ location: { displayName: "Here" } })],
  ["microsoft", "DELETE", `${MCAL}/e1`, tag, undefined],
  ["microsoft", "POST", TODO, {}, json({ title: "Pay", dueDateTime: time })],
  ["microsoft", "PATCH", `${TODO}/t1`, tag, json({ body: { contentType: "text", content: "n" } })],
  ["microsoft", "DELETE", `${TODO}/t1`, tag, undefined],
  ...["accept", "tentativelyAccept", "decline"].map((a) => [
    "microsoft",
    "POST",
    `${GRAPH}/me/events/e1/${a}`,
    tag,
    json({ sendResponse: false }),
  ]),
];

async function attempt([provider, method, url, headers, body]) {
  const seen = [];
  const fetch = async (at, init) => {
    seen.push([at, init]);
    return new Response("{}");
  };
  try {
    await guardedFetch(provider, fetch)(url, { method, headers, body });
    return { seen };
  } catch (error) {
    assert.ok(error instanceof ProviderRequestRefused, String(error));
    assert.deepEqual(seen, []);
    return { refused: true };
  }
}

test("part 4: each write the Planner makes is allowed, sent as checked and never redirected", async () => {
  for (const write of writes) {
    const out = await attempt(write);
    assert.ok(!out.refused, `${write[1]} ${write[2]}`);
    assert.equal(out.seen[0][1].redirect, "error");
    assert.equal(out.seen[0][1].body, write[4]);
  }
});

test("part 4: a Google calendar write without sendUpdates=none, or with anything beside it, never leaves", async () => {
  for (const [provider, method, url, headers, body] of writes.filter((w) => w[2].includes(NONE)))
    for (const query of [
      "",
      "?sendUpdates=all",
      "?sendUpdates=externalOnly",
      `${NONE}&sendNotifications=true`,
      `${NONE}&sendUpdates=all`,
      "?sendupdates=none",
    ]) {
      const out = await attempt([provider, method, url.replace(NONE, query), headers, body]);
      assert.ok(out.refused, `${method} ${query}`);
    }
});

test("part 4: a change or removal without a version, or with any version, never leaves", async () => {
  for (const [provider, method, url, headers, body] of writes.filter((w) => w[3] === tag)) {
    assert.ok(headers);
    for (const bad of [{}, { "if-match": "" }, { "if-match": " * " }])
      assert.ok((await attempt([provider, method, url, bad, body])).refused, `${method} ${url}`);
  }
});

test("part 4: no write can carry a guest, a recipient or a field that isn't listed, at any depth", async () => {
  const extra = [
    { attendees: [] },
    { attendees: [{ email: "a@b.test" }] },
    { guestsCanInviteOthers: true },
    { toRecipients: [] },
    { start: { dateTime: "x", attendees: [] } },
    { location: { displayName: "a", emailAddress: "a@b.test" } },
    { reminders: {} },
  ];
  for (const [provider, method, url, headers, body] of writes.filter((w) => w[4]))
    for (const more of extra) {
      const out = await attempt([
        provider,
        method,
        url,
        headers,
        json({ ...JSON.parse(body), ...more }),
      ]);
      assert.ok(out.refused, `${method} ${url} ${json(more)}`);
    }
  // A body that isn't a string of one JSON object, and a body on a removal.
  for (const write of writes)
    for (const body of [new URLSearchParams("a=1"), "not json", "[]", '"x"', Buffer.from("{}")])
      assert.ok((await attempt([...write.slice(0, 4), body])).refused, `${write[1]} ${write[2]}`);
});

test("part 4: an answer to an invitation tells no one, whatever is asked", async () => {
  const [provider, method, url, headers] = writes.at(-1);
  for (const body of [
    json({ sendResponse: true }),
    json({}),
    json({ sendResponse: false, comment: "see you" }),
    '{"sendResponse":false,"sendResponse":true}',
  ])
    assert.ok((await attempt([provider, method, url, headers, body])).refused, body);
  // A doubled name is sent as the one that was checked.
  const out = await attempt([
    provider,
    method,
    url,
    headers,
    '{"sendResponse":true,"sendResponse":false}',
  ]);
  assert.equal(out.seen[0][1].body, json({ sendResponse: false }));
});

// ---- Part 5: mail. Nothing sends.

const MAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const allMethods = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"];

test("no method on any path that sends, replies or forwards mail, or makes the mailbox do it, leaves", async () => {
  const { fetch, calls } = recorder();
  const paths = {
    google: [
      `${MAIL}/messages/send`,
      `${MAIL}/drafts/send`,
      `${MAIL}/messages/import`,
      `${MAIL}/messages/send/modify`,
      `${MAIL}/messages/send/trash`,
      `${MAIL}/messages/import/untrash`,
      `${MAIL}/drafts/r1`,
      `${MAIL}/messages/batchModify`,
      `${MAIL}/messages/m1/send`,
      `${MAIL}/settings/sendAs`,
      `${MAIL}/settings/vacation`,
      `${MAIL}/settings/filters`,
      `${MAIL}/settings/forwardingAddresses`,
      `${MAIL}/settings/autoForwarding`,
      "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send",
      "https://gmail.googleapis.com/upload/gmail/v1/users/me/drafts",
      "https://gmail.googleapis.com/batch/gmail/v1",
      "https://www.googleapis.com/gmail/v1/users/me/messages/send",
    ],
    microsoft: [
      `${GRAPH}/me/sendMail`,
      `${GRAPH}/me/messages/m1/send`,
      `${GRAPH}/me/messages/m1/reply`,
      `${GRAPH}/me/messages/m1/replyAll`,
      `${GRAPH}/me/messages/m1/forward`,
      `${GRAPH}/me/messages/m1/createReply`,
      `${GRAPH}/me/messages/m1/createReplyAll`,
      `${GRAPH}/me/messages/m1/createForward`,
      `${GRAPH}/me/messages/m1/copy`,
      `${GRAPH}/me/mailFolders/drafts/messages/m1/send`,
      `${GRAPH}/me/mailboxSettings`,
      `${GRAPH}/me/mailFolders/inbox/messageRules`,
      `${GRAPH}/me/events/e1/forward`,
      `${GRAPH}/me/outlook/sendMail`,
      `${GRAPH}/users/someone/sendMail`,
      `${GRAPH}/$batch`,
    ],
  };
  const bodies = [undefined, "{}", '{"message":{"raw":"YQ"}}', '{"sendResponse":false}'];
  for (const [provider, list] of Object.entries(paths))
    for (const url of list)
      for (const method of allMethods) {
        // A GET on a message or draft whose id is one of these words reads, and sends nothing.
        if (method === "GET" && /\/(messages|drafts|mailFolders)\/[^/]+$/.test(url)) continue;
        for (const body of method === "GET" || method === "HEAD" ? [undefined] : bodies)
          await assert.rejects(
            guardedFetch(provider, fetch)(url, { method, body, headers: { "if-match": '"v1"' } }),
            (error) => error.name === "ProviderRequestRefused",
            `${method} ${url} ${body ?? ""}`,
          );
      }
  assert.equal(calls.length, 0);
});

test("the mail writes allowed are a draft, a message's labels or flags, a move and Gmail's trash, and nothing else", async () => {
  const written = [];
  for (const provider of ["google", "microsoft"])
    for (const pair of allowedRequests(provider))
      if (!pair.startsWith("GET ") && /mail|messages|drafts/i.test(pair)) written.push(pair);
  assert.equal(written.length, 7, written.join("\n"));
  const { fetch, calls } = recorder();
  const ok = [
    ["google", "POST", `${MAIL}/drafts`, '{"message":{"raw":"VG86IGE"}}'],
    ["google", "POST", `${MAIL}/messages/m1/modify`, '{"removeLabelIds":["UNREAD"]}'],
    ["google", "POST", `${MAIL}/messages/m1/trash`, undefined],
    ["google", "POST", `${MAIL}/messages/m1/untrash`, undefined],
    [
      "microsoft",
      "POST",
      `${GRAPH}/me/messages`,
      '{"subject":"s","body":{"contentType":"text","content":"c"},"toRecipients":[{"emailAddress":{"address":"a@b.test"}}],"ccRecipients":[],"bccRecipients":[]}',
    ],
    [
      "microsoft",
      "PATCH",
      `${GRAPH}/me/messages/m1`,
      '{"isRead":true,"flag":{"flagStatus":"flagged"}}',
    ],
    ["microsoft", "POST", `${GRAPH}/me/messages/m1/move`, '{"destinationId":"archive"}'],
  ];
  for (const [provider, method, url, body] of ok)
    await guardedFetch(provider, fetch)(url, { method, body });
  assert.equal(calls.length, ok.length);
  const refused = [
    // A field that isn't listed: nothing sets when or how a draft is delivered.
    ["google", "POST", `${MAIL}/drafts`, '{"message":{"raw":"YQ","labelIds":["SENT"]}}'],
    ["google", "POST", `${MAIL}/messages/m1/modify`, '{"addLabelIds":"SENT"}'],
    ["google", "POST", `${MAIL}/messages/m1/modify`, '{"addLabelIds":[{"id":"x"}]}'],
    ["google", "POST", `${MAIL}/messages/m1/trash`, "{}"],
    ["google", "PUT", `${MAIL}/drafts`, '{"message":{"raw":"YQ"}}'],
    ["google", "POST", `${MAIL}/drafts?send=true`, '{"message":{"raw":"YQ"}}'],
    [
      "microsoft",
      "POST",
      `${GRAPH}/me/messages`,
      '{"subject":"s","isDeliveryReceiptRequested":true}',
    ],
    ["microsoft", "POST", `${GRAPH}/me/messages`, '{"singleValueExtendedProperties":[]}'],
    ["microsoft", "POST", `${GRAPH}/me/messages`, '{"toRecipients":"a@b.test"}'],
    ["microsoft", "PATCH", `${GRAPH}/me/messages/m1`, '{"subject":"other"}'],
    ["microsoft", "PATCH", `${GRAPH}/me/messages/m1`, '{"isDraft":false}'],
    ["microsoft", "DELETE", `${GRAPH}/me/messages/m1`, undefined],
    ["google", "DELETE", `${MAIL}/messages/m1`, undefined],
    ["microsoft", "POST", `${GRAPH}/me/messages/m1/move`, '{"destinationId":"outbox"}'],
    ["microsoft", "POST", `${GRAPH}/me/messages/m1/move`, '{"destinationId":"Outbox"}'],
    [
      "microsoft",
      "POST",
      `${GRAPH}/me/messages/m1/move`,
      '{"destinationId":"recoverableitemspurges"}',
    ],
    ["microsoft", "POST", `${GRAPH}/me/messages/m1/move`, '{"destinationId":["a"]}'],
    ["microsoft", "POST", `${GRAPH}/me/messages/m1/move`, "{}"],
  ];
  for (const [provider, method, url, body] of refused)
    await assert.rejects(
      guardedFetch(provider, fetch)(url, { method, body }),
      (error) => error.name === "ProviderRequestRefused",
      `${method} ${url} ${body ?? ""}`,
    );
  assert.equal(calls.length, ok.length);
});

test("a move to a folder's id leaves only when Outlook says it is neither Outbox nor Drafts", async () => {
  // As Graph answers: a folder asked for by its name or by an id of it gives its one id.
  const folders = {
    outbox: "F-outbox",
    "outbox-again": "F-outbox",
    drafts: "F-drafts",
    "F-outbox": "F-outbox",
    "F-drafts": "F-drafts",
    "AAMk=": "AAMk=",
  };
  const posted = [];
  let down = false;
  const send = guardedFetch("microsoft", async (url, init) => {
    if (init.method === "POST") {
      posted.push(JSON.parse(init.body).destinationId);
      return new Response("{}", { status: 201 });
    }
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer x");
    const name = decodeURIComponent(new URL(url).pathname.split("/").at(-1));
    if (down) throw new Error("offline");
    return folders[name]
      ? new Response(JSON.stringify({ id: folders[name] }), { status: 200 })
      : new Response("{}", { status: 404 });
  });
  const move = (destinationId) =>
    send(`${GRAPH}/me/messages/m1/move`, {
      method: "POST",
      headers: { authorization: "Bearer x" },
      body: JSON.stringify({ destinationId }),
    });
  const refused = (error) => error.name === "ProviderRequestRefused";
  for (const id of [
    "F-outbox",
    "outbox-again",
    "drafts",
    "F-drafts",
    "unknown",
    "a/../outbox",
    "..",
  ])
    await assert.rejects(move(id), refused, id);
  assert.deepEqual(posted, []);
  await move("AAMk=");
  await move("archive");
  assert.deepEqual(posted, ["AAMk=", "archive"]);
  down = true;
  await assert.rejects(move("AAMk="), refused, "nothing is known, nothing is moved");
  assert.equal(posted.length, 2);
});

// ---- The one exception to guard (a): the account's own answer to a Google invitation.

test("a guest is named only as the calendar's own answer, exactly, under a version and telling no one", async () => {
  const { fetch, calls } = recorder();
  const events = "https://www.googleapis.com/calendar/v3/calendars/n%40g.test/events";
  const self = { email: "N@g.test", responseStatus: "accepted" };
  const body = (extra = {}, entry = self) =>
    JSON.stringify({ attendeesOmitted: true, attendees: [entry], ...extra });
  const send = (url, text, { method = "PATCH", headers = tag } = {}) =>
    guardedFetch("google", fetch)(url, { method, body: text, headers });
  for (const responseStatus of ["accepted", "tentative", "declined"])
    await send(`${events}/e1${NONE}`, body({}, { ...self, responseStatus }));
  assert.equal(calls.length, 3);
  const bad = [
    ["no flag", JSON.stringify({ attendees: [self] })],
    ["flag off", body({ attendeesOmitted: false })],
    ["flag alone", JSON.stringify({ attendeesOmitted: true })],
    ["no guests", JSON.stringify({ attendeesOmitted: true, attendees: [] })],
    ["two guests", JSON.stringify({ attendeesOmitted: true, attendees: [self, self] })],
    ["another field", body({ summary: "Moved" })],
    ["another guest", body({}, { ...self, email: "other@x.test" })],
    ["no address", body({}, { responseStatus: "accepted" })],
    ["a comment", body({}, { ...self, comment: "No thanks" })],
    ["a count", body({}, { ...self, additionalGuests: 3 })],
    ["organizer", body({}, { ...self, organizer: true })],
    ["unanswer", body({}, { ...self, responseStatus: "needsAction" })],
    ["list status", body({}, { ...self, responseStatus: ["accepted"] })],
    ["not a list", JSON.stringify({ attendeesOmitted: true, attendees: self })],
    ["null entry", JSON.stringify({ attendeesOmitted: true, attendees: [null] })],
  ];
  const refuses = async (name, run) =>
    assert.rejects(run, (error) => error.name === "ProviderRequestRefused", name);
  for (const [name, text] of bad) await refuses(name, send(`${events}/e1${NONE}`, text));
  await refuses("no version", send(`${events}/e1${NONE}`, body(), { headers: {} }));
  await refuses(
    "any version",
    send(`${events}/e1${NONE}`, body(), { headers: { "if-match": "*" } }),
  );
  await refuses("tells guests", send(`${events}/e1?sendUpdates=all`, body()));
  await refuses("default updates", send(`${events}/e1`, body()));
  await refuses("a new event", send(`${events}${NONE}`, body(), { method: "POST", headers: {} }));
  await refuses("put", send(`${events}/e1${NONE}`, body(), { method: "PUT" }));
  await refuses(
    "a calendar that isn't an address",
    send(`https://www.googleapis.com/calendar/v3/calendars/primary/events/e1${NONE}`, body()),
  );
  await refuses("a task", send(`${TASKS}/t1`, body()));
  await refuses(
    "Outlook",
    guardedFetch("microsoft", fetch)(`${MCAL}/e1`, { method: "PATCH", body: body(), headers: tag }),
  );
  assert.equal(calls.length, 3);
});
