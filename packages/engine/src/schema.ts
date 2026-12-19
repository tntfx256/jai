import type { DatabaseSync } from "node:sqlite";

/**
 * The database of a fresh start (data/jai.sqlite): every table the engine uses, made in one transaction. Nothing of an older database is
 * read; those files stay where they are, unopened. The retriever makes its own full-text index (retrieval.ts).
 */
const baseline = `
  CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);

  CREATE TABLE folders(
    id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL, parent_id TEXT REFERENCES folders(id),
    position INTEGER NOT NULL, workspace_path TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE UNIQUE INDEX folders_name_key ON folders(name_key);

  CREATE TABLE chats(
    id TEXT PRIMARY KEY, role TEXT NOT NULL DEFAULT 'chat' CHECK(role IN ('chat','agent')),
    parent_chat_id TEXT REFERENCES chats(id),
    title TEXT NOT NULL, auto_title INTEGER NOT NULL DEFAULT 1, draft TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'idle', preferred_route TEXT NOT NULL DEFAULT 'automatic', preferred_effort TEXT,
    folder_id TEXT REFERENCES folders(id), position INTEGER NOT NULL DEFAULT 0,
    workspace_path TEXT, workspace_root TEXT,
    summary TEXT, compacted_through TEXT,
    task_class TEXT, brief TEXT, brief_context TEXT, acceptance TEXT, origin_message_id TEXT,
    start_batch_id TEXT, start_ordinal INTEGER,
    work_state TEXT, outcome TEXT, outcome_evidence TEXT, result_summary TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_used_at TEXT NOT NULL DEFAULT '');
  CREATE INDEX chats_parent ON chats(parent_chat_id);
  CREATE UNIQUE INDEX chats_start_key ON chats(parent_chat_id,start_batch_id,start_ordinal) WHERE start_batch_id IS NOT NULL;

  CREATE TABLE messages(
    id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), role TEXT NOT NULL, content TEXT NOT NULL,
    status TEXT NOT NULL, route TEXT, route_reason TEXT, error TEXT, created_at TEXT NOT NULL, metrics TEXT,
    sender TEXT, source_id TEXT, event_id TEXT, batch_id TEXT, seq INTEGER);
  CREATE INDEX messages_chat ON messages(chat_id,created_at);

  CREATE TABLE events(
    id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), kind TEXT NOT NULL, sender TEXT NOT NULL,
    source_id TEXT, payload TEXT NOT NULL, created_at TEXT NOT NULL, batch_id TEXT,
    input_message_id TEXT REFERENCES messages(id), claimed_at TEXT, delivered_at TEXT, cancelled_at TEXT);
  CREATE INDEX events_chat ON events(chat_id,delivered_at,claimed_at);
  CREATE INDEX events_batch ON events(batch_id);
  CREATE TABLE event_batches(
    id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, claimed_at TEXT NOT NULL, user_led INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0, stopped INTEGER NOT NULL DEFAULT 0);

  CREATE TABLE decisions(
    id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id), tool_call_id TEXT,
    question TEXT NOT NULL, options TEXT NOT NULL, recommended INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('open','answered','cancelled')), answer TEXT, created_at TEXT NOT NULL, closed_at TEXT);
  CREATE INDEX decisions_chat ON decisions(chat_id,state);

  CREATE TABLE tool_calls(
    id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    parent_call_id TEXT REFERENCES tool_calls(id) ON DELETE CASCADE, invocation_id TEXT NOT NULL,
    call_id TEXT NOT NULL, name TEXT NOT NULL, implementation TEXT NOT NULL, version TEXT NOT NULL,
    arguments TEXT NOT NULL, status TEXT NOT NULL, result TEXT, spill TEXT, started_at TEXT NOT NULL, finished_at TEXT,
    UNIQUE(invocation_id, call_id));
  CREATE INDEX tool_calls_message ON tool_calls(message_id);

  -- One row per request to the model within a reply: what the provider counted, how large the request was and how long it took. Never
  -- message text. A request that failed after its retries is a row too.
  CREATE TABLE turn_rounds(
    message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE, n INTEGER NOT NULL,
    input_tokens INTEGER, output_tokens INTEGER, cached_tokens INTEGER,
    request_chars INTEGER NOT NULL, request_bytes INTEGER, tool_calls INTEGER NOT NULL, retries INTEGER NOT NULL, ms INTEGER NOT NULL,
    failed INTEGER NOT NULL DEFAULT 0, output_limit TEXT CHECK(output_limit IN ('retry','stop')),
    PRIMARY KEY(message_id, n));

  CREATE TABLE attachment_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE attachment_blobs(sha256 TEXT PRIMARY KEY, mime_type TEXT NOT NULL, byte_size INTEGER NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE attachments(
    id TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
    message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
    event_id TEXT REFERENCES events(id) ON DELETE SET NULL,
    sha256 TEXT NOT NULL REFERENCES attachment_blobs(sha256),
    kind TEXT NOT NULL CHECK(kind IN ('image','pdf','text')),
    filename TEXT NOT NULL, mime_type TEXT NOT NULL, byte_size INTEGER NOT NULL,
    width INTEGER, height INTEGER, page_count INTEGER, extracted_text TEXT,
    estimated_tokens INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ready' CHECK(status IN ('processing','ready','error')),
    error TEXT, is_draft INTEGER NOT NULL DEFAULT 1, position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
  CREATE INDEX attachments_chat_draft ON attachments(chat_id, is_draft, position);
  CREATE INDEX attachments_event ON attachments(event_id);
  CREATE INDEX attachments_message ON attachments(message_id);
  CREATE INDEX attachments_sha256 ON attachments(sha256);

  CREATE TABLE chunk_embeddings(
    message_id TEXT NOT NULL, seq INTEGER NOT NULL, chat_id TEXT NOT NULL, backend TEXT NOT NULL, vector TEXT NOT NULL,
    PRIMARY KEY(message_id,seq));
  CREATE INDEX chunk_embeddings_chat ON chunk_embeddings(chat_id,backend);
  CREATE TABLE retrieval_status(
    message_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, version INTEGER NOT NULL,
    fts_ok INTEGER NOT NULL DEFAULT 0, vec_ok INTEGER NOT NULL DEFAULT 0);
  CREATE INDEX retrieval_status_chat ON retrieval_status(chat_id);

  -- Memories and lessons JAI learns, by store, with every revision of their text. Files under <data>/knowledge are rendered from these
  -- rows. reach: recall (when relevant) or off. See docs/learning-memory-plan.md, section 1.
  CREATE TABLE learned_items(
    id TEXT PRIMARY KEY, store_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('memory','lesson')),
    name TEXT NOT NULL, name_generated INTEGER NOT NULL DEFAULT 0,
    reach TEXT NOT NULL DEFAULT 'recall' CHECK(reach IN ('recall','off')),
    current_rev INTEGER NOT NULL, created_at TEXT NOT NULL, retired_at TEXT, retired_reason TEXT);
  CREATE UNIQUE INDEX learned_items_name ON learned_items(store_id, kind, name) WHERE retired_at IS NULL;
  CREATE TABLE learned_revisions(
    item_id TEXT NOT NULL REFERENCES learned_items(id), rev INTEGER NOT NULL, text TEXT NOT NULL, hash TEXT NOT NULL,
    author TEXT NOT NULL CHECK(author IN ('user','model')), source_turn_id TEXT, created_at TEXT NOT NULL,
    PRIMARY KEY(item_id, rev));
  CREATE TABLE learned_uses(
    item_id TEXT NOT NULL, rev INTEGER NOT NULL, turn_id TEXT NOT NULL,
    verdict TEXT NOT NULL CHECK(verdict IN ('helpful','harmful','unused','unknown')), evidence TEXT,
    outcome_source TEXT NOT NULL CHECK(outcome_source IN ('claimed','verified','user')), PRIMARY KEY(item_id, rev, turn_id),
    FOREIGN KEY(item_id, rev) REFERENCES learned_revisions(item_id, rev));
  -- An edit that names a revision the lesson has moved past is kept for the next reflection on that lesson.
  CREATE TABLE learned_proposals(
    id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES learned_items(id), base_rev INTEGER NOT NULL,
    text TEXT NOT NULL, turn_id TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE INDEX learned_proposals_item ON learned_proposals(item_id);
  CREATE TABLE learned_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
  -- What a reflection's retry needs, as the turn saw it: the chat, its store, its route, the stated outcome and evidence, and the lessons
  -- (item and revision) that were in its context.
  CREATE TABLE reflections(
    turn_id TEXT PRIMARY KEY, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, applied_at TEXT, chat_id TEXT, store_id TEXT,
    route TEXT, outcome TEXT, evidence TEXT, outcome_source TEXT NOT NULL DEFAULT 'claimed', shown TEXT NOT NULL DEFAULT '[]',
    created_at TEXT, error TEXT, memory TEXT NOT NULL DEFAULT 'learned@1');
  CREATE INDEX reflections_state ON reflections(state);
`;

/** Numbered schema changes since the baseline, which is version 1. Add a change as the next number: it runs once, in a transaction with
 *  the version it sets, so an interrupted upgrade leaves nothing half done. Never edit or reorder a shipped entry. */
export const migrations: readonly { version: number; name: string; up(db: DatabaseSync): void }[] =
  [
    {
      version: 2,
      // A message sent while a chat works waits (docs/design/message-queue.md): send_now marks one given to the running turn, and
      // queue_paused says why a chat's waiting messages are not sent (stopped, failed, limited, timedout, restart), until Resume.
      name: "message queue",
      up(db) {
        db.exec("ALTER TABLE events ADD COLUMN send_now INTEGER NOT NULL DEFAULT 0");
        db.exec("ALTER TABLE chats ADD COLUMN queue_paused TEXT");
      },
    },
    {
      version: 3,
      // An ended agent the user archived leaves its chat's Agents list and its unverified item; it keeps its transcript, and a message
      // from its chat clears the mark (docs/design/agent-remove.md).
      name: "archived agents",
      up(db) {
        db.exec("ALTER TABLE chats ADD COLUMN archived_at TEXT");
      },
    },
    {
      version: 4,
      name: "external agent sessions",
      up(db) {
        db.exec("ALTER TABLE chats ADD COLUMN agent_session TEXT");
      },
    },
    {
      version: 5,
      name: "message refs",
      up(db) {
        db.exec(
          "ALTER TABLE messages ADD COLUMN refs TEXT; ALTER TABLE chats ADD COLUMN draft_refs TEXT",
        );
      },
    },
    {
      version: 6,
      // Where a chat moved its working folder with work_in (docs/design/chat-folder.md). The attached folder stays as the way back.
      name: "moved working folder",
      up(db) {
        db.exec(
          "ALTER TABLE chats ADD COLUMN work_path TEXT; ALTER TABLE chats ADD COLUMN work_home TEXT",
        );
      },
    },
    {
      version: 7,
      // Schedules (docs/design/schedules.md): a saved task that starts a chat at a time or on an email. A run's chat carries its
      // schedule and stays out of the chat list. An agent's card is a proposal tied to its tool call and its question.
      name: "schedules",
      up(db) {
        db.exec(`
          ALTER TABLE chats ADD COLUMN schedule_id TEXT;
          CREATE INDEX chats_schedule ON chats(schedule_id) WHERE schedule_id IS NOT NULL;
          CREATE TABLE schedules(
            id TEXT PRIMARY KEY, name TEXT NOT NULL, task TEXT NOT NULL, trigger TEXT NOT NULL,
            route TEXT NOT NULL DEFAULT 'automatic', effort TEXT, folder TEXT,
            wake INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1,
            made_by TEXT, changed_by TEXT, checked_at TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
          CREATE TABLE schedule_runs(
            id TEXT PRIMARY KEY, schedule_id TEXT NOT NULL, chat_id TEXT,
            state TEXT NOT NULL CHECK(state IN ('working','waiting','done','failed','stopped','missed')),
            cause TEXT NOT NULL CHECK(cause IN ('time','now','again','email')),
            due_at TEXT NOT NULL, started_at TEXT, ended_at TEXT, reason TEXT, email TEXT, email_data TEXT, created_at TEXT NOT NULL);
          CREATE INDEX schedule_runs_schedule ON schedule_runs(schedule_id, due_at);
          CREATE INDEX schedule_runs_chat ON schedule_runs(chat_id);
          CREATE INDEX schedule_runs_state ON schedule_runs(state);
          CREATE TABLE schedule_proposals(
            id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, tool_call_id TEXT, decision_id TEXT NOT NULL,
            action TEXT NOT NULL CHECK(action IN ('create','change','delete')), schedule_id TEXT, payload TEXT NOT NULL,
            state TEXT NOT NULL CHECK(state IN ('asking','saved','declined')), created_at TEXT NOT NULL, closed_at TEXT);
          CREATE INDEX schedule_proposals_chat ON schedule_proposals(chat_id);
          CREATE INDEX schedule_proposals_decision ON schedule_proposals(decision_id);
        `);
      },
    },
    {
      version: 8,
      // skill_write (docs/skill-system-plan.md, step 5): a proposed skill file, tied to its card's question and tool call. It holds the
      // exact bytes Save writes and the lines the card shows, so the card outlives a restart.
      name: "skill proposals",
      up(db) {
        db.exec(`
          CREATE TABLE skill_proposals(
            id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, tool_call_id TEXT, decision_id TEXT NOT NULL,
            action TEXT NOT NULL CHECK(action IN ('create','update')), name TEXT NOT NULL,
            place TEXT NOT NULL CHECK(place IN ('shared','project')), anchor TEXT NOT NULL, shown TEXT NOT NULL,
            base_revision TEXT, content TEXT NOT NULL, lines TEXT NOT NULL, others TEXT NOT NULL DEFAULT '[]',
            state TEXT NOT NULL CHECK(state IN ('asking','saved','declined','failed')), outcome TEXT,
            created_at TEXT NOT NULL, closed_at TEXT);
          CREATE INDEX skill_proposals_chat ON skill_proposals(chat_id);
          CREATE INDEX skill_proposals_decision ON skill_proposals(decision_id);
        `);
      },
    },
    {
      version: 9,
      // A schedule's own chat (docs/design/schedule-chat.md): the chat about its runs, beside its page. The chat also carries the
      // schedule in chats.schedule_id, so it stays out of the chat list; this column is what tells it from a run's chat.
      name: "schedule chat",
      up(db) {
        db.exec(`ALTER TABLE schedules ADD COLUMN chat_id TEXT;`);
      },
    },
    {
      version: 10,
      // The Planner's chat (docs/planner-plan.md, part 2): the one chat the Planner page is. It is an ordinary chat that the chat list
      // leaves out and that other chats can't search or read; the unique partial index allows one.
      name: "planner chat",
      up(db) {
        db.exec(`
          ALTER TABLE chats ADD COLUMN planner INTEGER NOT NULL DEFAULT 0;
          CREATE UNIQUE INDEX chats_planner ON chats(planner) WHERE planner=1;
        `);
      },
    },
    {
      version: 11,
      // The Planner's writes (docs/planner-plan.md, part 4): the change a chat other than the Planner's asks about on a card, tied to its
      // tool call and its question, and the notes that tell a chat what the user changed (ids only; told once, never a message).
      name: "planner writes",
      up(db) {
        db.exec(`
          CREATE TABLE planner_proposals(
            id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, tool_call_id TEXT, decision_id TEXT NOT NULL,
            action TEXT NOT NULL CHECK(action IN ('create','change','delete','answer')),
            kind TEXT NOT NULL CHECK(kind IN ('event','todo')), payload TEXT NOT NULL,
            state TEXT NOT NULL CHECK(state IN ('asking','applying','saved','declined','failed')),
            created_at TEXT NOT NULL, closed_at TEXT);
          CREATE INDEX planner_proposals_chat ON planner_proposals(chat_id);
          CREATE INDEX planner_proposals_decision ON planner_proposals(decision_id);
          CREATE TABLE planner_notes(
            id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, text TEXT NOT NULL, created_at TEXT NOT NULL, told_at TEXT);
          CREATE INDEX planner_notes_chat ON planner_notes(chat_id,told_at);
        `);
      },
    },
    {
      version: 12,
      // A card can ask about a change to mail too (docs/planner-plan.md, part 5): the table is rebuilt, since a CHECK can't be altered.
      name: "planner mail",
      up(db) {
        db.exec(`
          CREATE TABLE planner_proposals_mail(
            id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, tool_call_id TEXT, decision_id TEXT NOT NULL,
            action TEXT NOT NULL CHECK(action IN ('create','change','delete','answer')),
            kind TEXT NOT NULL CHECK(kind IN ('event','todo','email')), payload TEXT NOT NULL,
            state TEXT NOT NULL CHECK(state IN ('asking','applying','saved','declined','failed')),
            created_at TEXT NOT NULL, closed_at TEXT);
          INSERT INTO planner_proposals_mail SELECT * FROM planner_proposals;
          DROP TABLE planner_proposals;
          ALTER TABLE planner_proposals_mail RENAME TO planner_proposals;
          CREATE INDEX planner_proposals_chat ON planner_proposals(chat_id);
          CREATE INDEX planner_proposals_decision ON planner_proposals(decision_id);
        `);
      },
    },
    {
      version: 13,
      // A chat's summary records the context manager that wrote it (D13, docs/harness-architecture.md). A summary from before this
      // is told apart by the lead the Codex and Claude Code choices stored it with; with no maker recorded it is JAI's, `jai@1`.
      name: "summary maker",
      up(db) {
        db.exec(`
          ALTER TABLE chats ADD COLUMN summary_maker TEXT;
          UPDATE chats SET summary_maker = CASE
            WHEN summary LIKE 'Another language model started to solve this problem%' THEN 'codex@1'
            WHEN summary LIKE 'This conversation continues from an earlier part that ran out of room.%' THEN 'claude-code@1'
          END
          WHERE summary IS NOT NULL;
        `);
      },
    },
  ];

/** The schema version this build expects. */
export const schemaVersion = migrations.at(-1)?.version ?? 1;

const versionOf = (db: DatabaseSync) =>
  Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version) || 0;

/** Throws for a database a newer build wrote. The engine calls it on the connection it just opened, before any statement that writes. */
export function refuseNewer(db: DatabaseSync, list = migrations): void {
  const current = versionOf(db);
  if (current > (list.at(-1)?.version ?? 1))
    throw new Error(
      `This chat database was written by a newer JAI (schema ${current}). Update JAI to open it.`,
    );
}

/** Makes the tables of an empty database, and brings an older one up to the current version. Returns the versions it applied. */
export function migrate(db: DatabaseSync, list = migrations): number[] {
  refuseNewer(db, list);
  const current = versionOf(db);
  const applied: number[] = [];
  const steps = [{ version: 1, up: (to: DatabaseSync) => to.exec(baseline) }, ...list];
  for (const { version, up } of steps) {
    if (version <= current) continue;
    db.exec("BEGIN");
    try {
      up(db);
      db.exec(`PRAGMA user_version=${version}`);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    applied.push(version);
  }
  return applied;
}
