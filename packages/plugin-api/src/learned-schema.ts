/** The learned store schema shared by the in-process adapter and plugin-owned SQLite. */
export const learnedSchema = `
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
`;
