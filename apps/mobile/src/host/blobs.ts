// Where an attachment's bytes live on the phone: a table in the engine's own database (the engine's `attachmentBlobs` option), so
// they outlive the Worker. The engine's attachment store only needs these five calls of a Map (attachments.ts, `memoryBlobs`).
type Database = {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...args: unknown[]): unknown;
    run(...args: unknown[]): unknown;
    all(...args: unknown[]): unknown[];
  };
};

export function createSqliteBlobMap(db: Database): Map<string, Buffer> {
  db.exec(
    "CREATE TABLE IF NOT EXISTS attachment_bytes(sha256 TEXT PRIMARY KEY, bytes BLOB NOT NULL)",
  );
  const has = db.prepare("SELECT 1 AS one FROM attachment_bytes WHERE sha256=?");
  const read = db.prepare("SELECT bytes FROM attachment_bytes WHERE sha256=?");
  const put = db.prepare("INSERT OR REPLACE INTO attachment_bytes(sha256, bytes) VALUES(?,?)");
  const drop = db.prepare("DELETE FROM attachment_bytes WHERE sha256=?");
  const hashes = db.prepare("SELECT sha256 FROM attachment_bytes");
  const map = {
    has: (sha: string) => has.get(sha) !== undefined,
    get(sha: string) {
      const row = read.get(sha) as { bytes: Uint8Array } | undefined;
      return row ? Buffer.from(row.bytes) : undefined;
    },
    set(sha: string, bytes: Buffer) {
      put.run(sha, bytes);
      return map;
    },
    delete(sha: string) {
      const had = map.has(sha);
      drop.run(sha);
      return had;
    },
    /** The hashes only, as a list made now: `repair` deletes while it walks them. */
    keys: () => (hashes.all() as { sha256: string }[]).map((row) => row.sha256)[Symbol.iterator](),
  };
  return map as unknown as Map<string, Buffer>;
}
