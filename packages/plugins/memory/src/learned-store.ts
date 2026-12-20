import {
  closeSync,
  constants,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type {} from "@jai/plugin-api/sqlite-rows";
import { join } from "node:path";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

/**
 * The learned store (docs/learning-memory-plan.md, section 1). SQLite holds every learned memory and lesson and every
 * revision of its text; Markdown files under the knowledge root are a projection of the current revisions:
 *
 *   <root>/<store-id>/memories/<name>.md   one memory, its text exactly
 *   <root>/<store-id>/playbook.md          every lesson, each after a `<!-- lesson <name> rev <n> -->` marker
 *   <root>/<store-id>/conflicts/           files changed outside JAI, kept before JAI restored them
 *
 * The app has one store, PERSONAL_STORE, which every chat reads and writes. Each write commits first and then renders
 * the affected file through a temporary file and a rename, so a crash leaves a stale file, never a half-written one.
 * The files are read-only projections, written with mode 0444: edits go through JAI (Settings), and importing hand edits
 * is a later step. repair() re-renders stale or missing files. A file that differs from the last one JAI rendered there
 * was changed outside JAI: it is copied to conflicts/ and reported before JAI restores it, so a forced save is not lost.
 * Nothing here touches a checkout.
 *
 * The root belongs to one database: an owner marker holding that database's ID is written when the root is claimed, and
 * no file is read, written or removed under a root another database owns. Every path below the root is checked to be a
 * real folder or a regular file, never a link, so nothing reaches outside it.
 */
export { PERSONAL_STORE } from "@jai/plugin-api/memory";
export type LearnedKind = "memory" | "lesson";
export type LearnedAuthor = "user" | "model";
/**
 * What chats receive of a memory. recall: its name and a short preview in
 * the memory catalogue, and its text when a message shares its words. off: nothing unless a chat searches or reads memory.
 */
export type LearnedReach = "recall" | "off";
export const REACHES: readonly LearnedReach[] = ["recall", "off"];
export type LearnedItem = {
  id: string;
  storeId: string;
  kind: LearnedKind;
  name: string;
  reach: LearnedReach;
  nameGenerated: boolean;
  rev: number;
  text: string;
  hash: string;
  author: LearnedAuthor;
  createdAt: string;
  revisedAt: string;
  retiredAt: string | null;
  retiredReason: string | null;
};
export type LearnedRevision = {
  rev: number;
  text: string;
  hash: string;
  author: LearnedAuthor;
  sourceTurnId: string | null;
  createdAt: string;
};
export type LearnedInput = {
  storeId: string;
  kind: LearnedKind;
  name?: string;
  text: string;
  author: LearnedAuthor;
  sourceTurnId?: string | null;
  /** By default 'recall'. */
  reach?: LearnedReach;
  /** For a migrated item: when the original was written. */
  createdAt?: string;
  /** Names a generated name must not take, such as hand-written memories in scope; compared ignoring case. */
  reserved?: string[];
};
/** The result of a revision, before its file is rendered. */
export type Revised = {
  id: string;
  storeId: string;
  kind: LearnedKind;
  rev: number;
  changed: boolean;
  name: string;
  previousName: string;
};
export type RepairReport = {
  rendered: string[];
  removed: string[];
  conflicts: string[];
  errors: string[];
};
/** Test seams: called after the SQLite commit, before the rename that puts a rendered file in place. */
import type { LearnedStoreFaults } from "@jai/plugin-api/memory";
export type { LearnedStoreFaults } from "@jai/plugin-api/memory";

const KINDS = new Set(["memory", "lesson"]),
  AUTHORS = new Set(["user", "model"]);
const STORE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const NAME = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,79}$/u;
const TEMP = /^\..+\.tmp-\d+-[0-9a-f]+$/;
const OWNER_FILE = ".jai-knowledge-owner";
/** Text as stored: line endings unified, outer whitespace dropped. */
export const normalizeLearned = (text: unknown) =>
  String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .trim();
const hashOf = (text: string) => createHash("sha256").update(text).digest("hex");
const nameKey = (name: string) => name.normalize("NFC").toLowerCase();

export class LearnedStore {
  declare db: DatabaseSync;
  declare root: string | null;
  declare faults: LearnedStoreFaults;
  constructor(
    db: DatabaseSync,
    { root = null, faults = {} }: { root?: string | null; faults?: LearnedStoreFaults } = {},
  ) {
    this.db = db;
    this.root = root;
    this.faults = faults;
  }

  // ---- reads

  get(id: string): LearnedItem | null {
    const row = this.db
      .prepare(`SELECT i.*, r.text, r.hash, r.author, r.created_at AS revised_at FROM learned_items i
      JOIN learned_revisions r ON r.item_id=i.id AND r.rev=i.current_rev WHERE i.id=?`)
      .get(id);
    return row ? toItem(row) : null;
  }
  /** Current revisions in one store, oldest first. Retired items only when asked. */
  list(
    storeId: string,
    { kind, includeRetired = false }: { kind?: LearnedKind; includeRetired?: boolean } = {},
  ): LearnedItem[] {
    const rows = this.db
      .prepare(`SELECT i.*, r.text, r.hash, r.author, r.created_at AS revised_at FROM learned_items i
      JOIN learned_revisions r ON r.item_id=i.id AND r.rev=i.current_rev
      WHERE i.store_id=? AND (? IS NULL OR i.kind=?) AND (? OR i.retired_at IS NULL)
      ORDER BY i.created_at, i.rowid`)
      .all(storeId, kind ?? null, kind ?? null, includeRetired ? 1 : 0);
    return rows.map(toItem);
  }
  revisions(id: string): LearnedRevision[] {
    return this.db
      .prepare(
        "SELECT rev,text,hash,author,source_turn_id,created_at FROM learned_revisions WHERE item_id=? ORDER BY rev",
      )
      .all(id)
      .map((r) => ({
        rev: r.rev,
        text: r.text,
        hash: r.hash,
        author: r.author,
        sourceTurnId: r.source_turn_id ?? null,
        createdAt: r.created_at,
      }));
  }
  /**
   * Every store with items in SQLite or a folder under the root. A root that cannot be listed (unreadable, or a file in
   * its place) is reported in `errors` when given, else thrown; the stores SQLite knows are returned either way.
   */
  storeIds(errors?: string[]): string[] {
    const ids = new Set<string>(
      this.db
        .prepare("SELECT DISTINCT store_id FROM learned_items")
        .all()
        .map((r) => r.store_id),
    );
    try {
      if (this.root) {
        const base = this.base();
        for (const e of readdirSync(base, { withFileTypes: true })) {
          if (!STORE_ID.test(e.name)) continue;
          if (e.isDirectory()) ids.add(e.name);
          else if (e.isSymbolicLink())
            errors?.push(`${join(base, e.name)}: a link, not a folder; JAI leaves it alone.`);
        }
      }
    } catch (error) {
      if (!errors) throw error;
      errors.push(`${this.root}: ${(error as Error).message}`);
    }
    return [...ids].sort();
  }
  // ---- writes

  /**
   * Adds an item with its first revision and renders it. A lesson without a name is numbered pb-0001, pb-0002, … and a
   * memory without one is named after its first words, within its store.
   */
  create(input: LearnedInput) {
    let created = { id: "", name: "" };
    this.write(() => {
      created = this.insert(input);
    });
    return {
      ...created,
      rev: 1,
      ...this.renderAfterCommit(input.storeId, input.kind, created.name),
    };
  }
  /**
   * create() without its own transaction or render, for a caller that commits the item together with its own rows (a
   * tool call's receipt, a migration). The caller must be in a transaction and call renderAfterCommit() after it commits.
   */
  insert({
    storeId,
    kind,
    name,
    text,
    author,
    sourceTurnId = null,
    reach = "recall",
    createdAt,
    reserved = [],
  }: LearnedInput) {
    if (!REACHES.includes(reach)) throw new Error(`Unknown reach: ${reach}`);
    checkStore(storeId);
    if (!KINDS.has(kind)) throw new Error(`Unknown learned kind: ${kind}`);
    const body = checkText(text, kind);
    checkAuthor(author);
    if (name != null) checkName(name);
    if (!this.db.isTransaction) throw new Error("insert() runs inside the caller's transaction.");
    const id = randomUUID(),
      now = createdAt ?? new Date().toISOString();
    // Names are compared ignoring case, as a case-insensitive disk would. Only active items hold a name, but an automatic
    // lesson number is never given out twice: a playbook marker names one lesson.
    const names = this.db
      .prepare("SELECT name, retired_at FROM learned_items WHERE store_id=? AND kind=?")
      .all(storeId, kind);
    const taken = new Set(names.filter((r) => !r.retired_at).map((r) => nameKey(r.name))),
      used = new Set(names.map((r) => nameKey(r.name)));
    let finalName = name;
    if (finalName == null && kind === "lesson") {
      let n = 1;
      while (used.has(`pb-${String(n).padStart(4, "0")}`)) n++;
      finalName = `pb-${String(n).padStart(4, "0")}`;
    } else if (finalName == null)
      finalName = uniqueName(autoName(body), new Set([...taken, ...reserved.map(nameKey)]));
    checkName(finalName);
    if (taken.has(nameKey(finalName)))
      throw new Error(`A learned ${kind} named ${finalName} already exists.`);
    this.db
      .prepare(
        "INSERT INTO learned_items(id,store_id,kind,name,reach,name_generated,current_rev,created_at) VALUES(?,?,?,?,?,?,1,?)",
      )
      .run(id, storeId, kind, finalName, reach, name == null ? 1 : 0, now);
    this.db
      .prepare(
        "INSERT INTO learned_revisions(item_id,rev,text,hash,author,source_turn_id,created_at) VALUES(?,1,?,?,?,?,?)",
      )
      .run(id, body, hashOf(body), author, sourceTurnId, now);
    return { id, name: finalName };
  }
  /**
   * Appends a revision and makes it current. Writes never overwrite each other: two overlapping writes to one item land as
   * consecutive revisions. Text equal to the current revision adds nothing.
   */
  revise(
    id: string,
    request: {
      text: string;
      author: LearnedAuthor;
      sourceTurnId?: string | null;
      reserved?: string[];
    },
  ) {
    this.requireActive(id);
    let revised: Revised | null = null;
    this.write(() => {
      revised = this.reviseRows(id, request);
    });
    return this.renderRevised(revised!);
  }
  /**
   * revise() without its own transaction or render, for a caller that commits it with its own rows. A memory whose name
   * JAI generated is renamed from the new words, so its name never repeats a corrected fact; a chosen name stays.
   */
  reviseRows(
    id: string,
    {
      text,
      author,
      sourceTurnId = null,
      reserved = [],
    }: { text: string; author: LearnedAuthor; sourceTurnId?: string | null; reserved?: string[] },
  ): Revised {
    if (!this.db.isTransaction)
      throw new Error("reviseRows() runs inside the caller's transaction.");
    const item = this.requireActive(id);
    const body = checkText(text, item.kind);
    checkAuthor(author);
    const result: Revised = {
      id,
      storeId: item.storeId,
      kind: item.kind,
      rev: item.rev,
      changed: false,
      name: item.name,
      previousName: item.name,
    };
    if (item.hash === hashOf(body)) return result;
    result.rev =
      this.db.prepare("SELECT max(rev) AS n FROM learned_revisions WHERE item_id=?").get(id).n + 1;
    this.db
      .prepare(
        "INSERT INTO learned_revisions(item_id,rev,text,hash,author,source_turn_id,created_at) VALUES(?,?,?,?,?,?,?)",
      )
      .run(id, result.rev, body, hashOf(body), author, sourceTurnId, new Date().toISOString());
    if (item.kind === "memory" && item.nameGenerated) {
      const taken = new Set([
        ...this.db
          .prepare(
            "SELECT name FROM learned_items WHERE store_id=? AND kind='memory' AND retired_at IS NULL AND id<>?",
          )
          .all(item.storeId, id)
          .map((r) => nameKey(r.name)),
        ...reserved.map(nameKey),
      ]);
      result.name = uniqueName(autoName(body), taken);
    }
    this.db
      .prepare("UPDATE learned_items SET current_rev=?, name=? WHERE id=?")
      .run(result.rev, result.name, id);
    result.changed = true;
    return result;
  }
  /** Renders a committed revision. A renamed memory's old file goes once the new one is written. */
  renderRevised(revised: Revised) {
    const { storeId, kind, name, previousName } = revised;
    const rendered = this.renderAfterCommit(storeId, kind, name);
    // The old file's record shows it was JAI's, so it is not kept as a conflict. If the new file failed, the old one stays
    // until a repair writes the new one and removes it.
    const old: { renderError?: string; conflicts?: string[] } =
      name !== previousName && !rendered.renderError
        ? this.renderAfterCommit(storeId, kind, previousName)
        : {};
    const renderError = rendered.renderError ?? old.renderError,
      conflicts = [...(rendered.conflicts ?? []), ...(old.conflicts ?? [])];
    return {
      id: revised.id,
      rev: revised.rev,
      changed: revised.changed,
      name,
      ...(renderError ? { renderError } : {}),
      ...(conflicts.length ? { conflicts } : {}),
    };
  }
  /** Retires an item; its revisions stay for undo. Its file is removed (a lesson leaves the playbook). */
  retire(id: string, reason: string) {
    const before = this.requireActive(id);
    this.write(() => this.retireRows(id, reason));
    return this.renderAfterCommit(before.storeId, before.kind, before.name);
  }
  /** retire() without its own transaction or render. */
  retireRows(id: string, reason: string) {
    if (!this.db.isTransaction)
      throw new Error("retireRows() runs inside the caller's transaction.");
    const item = this.requireActive(id);
    this.db
      .prepare("UPDATE learned_items SET retired_at=?,retired_reason=? WHERE id=?")
      .run(new Date().toISOString(), String(reason ?? ""), id);
    // Edits waiting on a retired lesson have nothing left to apply to.
    this.db.prepare("DELETE FROM learned_proposals WHERE item_id=?").run(id);
    return item;
  }
  /** Sets what chats receive of an item. */
  setReach(id: string, reach: LearnedReach) {
    if (!REACHES.includes(reach)) throw new Error(`Unknown reach: ${reach}`);
    this.write(() => {
      this.requireActive(id);
      this.db.prepare("UPDATE learned_items SET reach=? WHERE id=?").run(reach, id);
    });
  }
  // ---- ownership and paths

  /** This database's ID, made on first use. The owner marker in the root holds it. */
  ownerId(): string {
    const read = () =>
      this.db.prepare("SELECT value FROM learned_meta WHERE key='owner'").get()?.value as
        | string
        | undefined;
    const known = read();
    if (known) return known;
    this.db
      .prepare("INSERT OR IGNORE INTO learned_meta(key,value) VALUES('owner',?)")
      .run(randomUUID());
    return read()!;
  }
  /**
   * The root's real path, once it is known to belong to this database. An absent or empty root is claimed by writing the
   * marker; a root another database owns, or one holding files and no marker, is refused, so nothing in it is touched.
   */
  base(): string {
    if (!this.root) throw new Error("No knowledge folder");
    const uid = this.ownerId();
    if (!lstatOrNull(this.root)) mkdirSync(this.root, { recursive: true });
    if (!statSync(this.root).isDirectory()) throw new Error(`${this.root} is not a folder.`);
    const real = realpathSync(this.root),
      marker = join(real, OWNER_FILE);
    const owner = readRegular(marker)?.trim();
    if (owner === uid) return real;
    if (owner)
      throw new Error(`${this.root} belongs to another database; JAI leaves its files alone.`);
    if (readdirSync(real).length)
      throw new Error(
        `${this.root} holds files from another database (no owner marker); JAI leaves them alone.`,
      );
    const temp = join(real, `.owner.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
    writeFileSync(temp, uid + "\n", { flag: "wx" });
    // link() fails if another database claimed the root first, and never leaves a half-written marker.
    try {
      linkSync(temp, marker);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    } finally {
      rmSync(temp, { force: true });
    }
    if (readRegular(marker)?.trim() !== uid)
      throw new Error(`${this.root} belongs to another database; JAI leaves its files alone.`);
    return real;
  }
  /** A store folder, or one of its subfolders, under the root: null when absent (unless `create`), an error when it is a link or a file. */
  dirPath(storeId: string, sub: "memories" | "conflicts" | null, create: boolean): string | null {
    checkStore(storeId);
    let dir = this.base();
    for (const part of sub ? [storeId, sub] : [storeId]) {
      dir = join(dir, part);
      let st = lstatOrNull(dir);
      if (!st) {
        if (!create) return null;
        try {
          mkdirSync(dir);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        st = lstatSync(dir);
      }
      if (st.isSymbolicLink() || !st.isDirectory())
        throw new Error(`${dir} is a link or not a folder; JAI leaves it alone.`);
    }
    return dir;
  }

  // ---- files

  /** Where an item's file is, or would be, under this database's root. Not checked: reads and writes go through dirPath(). */
  fileOf(storeId: string, kind: LearnedKind, name: string) {
    checkStore(storeId);
    if (!this.root) return null;
    const dir = join(this.base(), storeId);
    return kind === "memory" ? join(dir, "memories", `${name}.md`) : join(dir, "playbook.md");
  }
  /** The playbook as rendered from current lessons, or null when the store has none. */
  playbookText(storeId: string) {
    const lessons = this.list(storeId, { kind: "lesson" });
    if (!lessons.length) return null;
    return (
      `# Playbook\n\nLessons JAI learned. JAI writes this file; change lessons in JAI, since edits here are replaced.\n\n` +
      lessons.map((l) => `<!-- lesson ${l.name} rev ${l.rev} -->\n${l.text}\n`).join("\n")
    );
  }
  /**
   * Brings files in line with SQLite: re-renders whatever is stale or missing, removes files of retired items and leftover
   * temporary files, and keeps a copy of any file changed outside JAI. Runs at start-up and before each snapshot. Never
   * throws: a file it cannot handle is listed in `errors` and left alone.
   */
  repair(storeId?: string): RepairReport {
    const report: RepairReport = { rendered: [], removed: [], conflicts: [], errors: [] };
    if (!this.root) return report;
    for (const id of storeId ? [storeId] : this.storeIds(report.errors)) {
      try {
        this.repairStore(id, report);
      } catch (error) {
        report.errors.push(`${id}: ${(error as Error).message}`);
      }
    }
    return report;
  }

  // ---- internals

  repairStore(storeId: string, report: RepairReport) {
    const dir = this.dirPath(storeId, null, false),
      memoriesDir = dir ? this.dirPath(storeId, "memories", false) : null;
    for (const folder of [dir, memoriesDir]) {
      if (!folder) continue;
      for (const e of readdirSync(folder))
        if (TEMP.test(e) && lstatSync(join(folder, e)).isFile()) {
          rmSync(join(folder, e), { force: true });
          report.removed.push(join(folder, e));
        }
    }
    const active = this.list(storeId, { kind: "memory" }).map((m) => m.name);
    // Files with no active item go after the items' own files. A name differing only in case from an item's is that item's
    // file on a case-insensitive disk (the same inode), and is left to it; otherwise it is a stray file.
    const strays: string[] = [];
    if (memoriesDir)
      for (const e of readdirSync(memoriesDir)) {
        const name = e.slice(0, -3);
        if (!e.endsWith(".md") || !NAME.test(name) || active.includes(name)) continue;
        const owner = active.find((a) => nameKey(a) === nameKey(name));
        if (
          owner &&
          lstatOrNull(join(memoriesDir, `${owner}.md`))?.ino === lstatSync(join(memoriesDir, e)).ino
        )
          continue;
        strays.push(name);
      }
    for (const name of [...active, ...strays.sort()]) {
      try {
        this.renderItem(storeId, "memory", name, report);
      } catch (error) {
        report.errors.push(`${this.fileOf(storeId, "memory", name)}: ${(error as Error).message}`);
      }
    }
    try {
      this.renderItem(storeId, "lesson", "", report);
    } catch (error) {
      report.errors.push(`${this.fileOf(storeId, "lesson", "")}: ${(error as Error).message}`);
    }
  }
  /**
   * The write has committed, so a failed render does not fail it: the error is returned, the file stays as it was, and the
   * next repair (before the next snapshot, or at start-up) renders it.
   */
  renderAfterCommit(
    storeId: string,
    kind: LearnedKind,
    name: string,
  ): { renderError?: string; conflicts?: string[] } {
    const report: RepairReport = { rendered: [], removed: [], conflicts: [], errors: [] };
    const conflicts = () => (report.conflicts.length ? { conflicts: report.conflicts } : {});
    try {
      this.renderItem(storeId, kind, name, report);
      return conflicts();
    } catch (error) {
      return { renderError: (error as Error).message, ...conflicts() };
    }
  }
  /**
   * Puts a file in line with SQLite's current state, which may already include later writes than the caller's. The file
   * is written read-only. If it differs from the last file JAI rendered at that path, it was changed outside JAI: it is
   * copied to conflicts/ first, and if that copy fails, the file is left as it is.
   */
  renderItem(storeId: string, kind: LearnedKind, name: string, report?: RepairReport) {
    if (!this.root) return;
    const wanted =
      kind === "memory"
        ? (this.activeByName(storeId, "memory", name)?.text ?? null)
        : this.playbookText(storeId);
    const dir = this.dirPath(storeId, kind === "memory" ? "memories" : null, wanted != null);
    if (!dir) return;
    const base = kind === "memory" ? `${name}.md` : "playbook.md",
      file = join(dir, base);
    const key = `rendered:${storeId}/${kind === "memory" ? "memories/" : ""}${base}`;
    const content = wanted == null ? null : kind === "memory" ? wanted + "\n" : wanted;
    const current = readRegular(file);
    if (current === content) {
      if (content != null) this.setRendered(key, content);
      return;
    }
    if (
      current != null &&
      hashOf(current) !==
        this.db.prepare("SELECT value FROM learned_meta WHERE key=?").get(key)?.value
    ) {
      this.keepConflict(storeId, base, current, file, report);
    }
    if (content == null) {
      rmSync(file, { force: true });
      this.setRendered(key, null);
      report?.removed.push(file);
      return;
    }
    // Same folder as the target, so the rename is atomic.
    const temp = join(dir, `.${base}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
    try {
      writeFileSync(temp, content, { flag: "wx", mode: 0o444 });
      this.faults.beforeRename?.(file);
      renameSync(temp, file);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    }
    this.setRendered(key, content);
    report?.rendered.push(file);
  }
  /** The hash of the file JAI last rendered at a path, so a later change outside JAI can be told from a stale file. */
  setRendered(key: string, content: string | null) {
    if (content == null) this.db.prepare("DELETE FROM learned_meta WHERE key=?").run(key);
    else
      this.db
        .prepare(
          "INSERT INTO learned_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .run(key, hashOf(content));
  }
  keepConflict(storeId: string, base: string, text: string, file: string, report?: RepairReport) {
    const dir = this.dirPath(storeId, "conflicts", true)!;
    const copy = join(
      dir,
      `${base.slice(0, -3)}.${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}.md`,
    );
    writeFileSync(copy, text, { flag: "wx" });
    report?.conflicts.push(copy);
    report?.errors.push(
      `${file} was changed outside JAI; the changed file is kept at ${copy}, and JAI restored its own.`,
    );
  }
  activeByName(storeId: string, kind: LearnedKind, name: string): LearnedItem | null {
    const row = this.db
      .prepare(
        "SELECT id FROM learned_items WHERE store_id=? AND kind=? AND name=? AND retired_at IS NULL",
      )
      .get(storeId, kind, name);
    return row ? this.get(row.id) : null;
  }
  /** An active item whose name equals this one ignoring case, as a case-insensitive disk would. */
  activeByKey(storeId: string, kind: LearnedKind, name: string) {
    return this.db
      .prepare("SELECT name FROM learned_items WHERE store_id=? AND kind=? AND retired_at IS NULL")
      .all(storeId, kind)
      .some((r) => nameKey(r.name) === nameKey(name));
  }
  requireActive(id: string) {
    const item = this.get(id);
    if (!item) throw new Error("Learned item not found");
    if (item.retiredAt) throw new Error(`Learned ${item.kind} ${item.name} is retired.`);
    return item;
  }
  /** One write transaction. BEGIN IMMEDIATE takes the write lock first, so revision numbers read inside it stay valid. */
  write(fn: () => void) {
    if (this.db.isTransaction)
      throw new Error("Learned store writes commit on their own, outside another transaction.");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

/** A memory's generated name: its first six words, lower case, cut at 60 characters by code point. */
function autoName(body: string) {
  const words = (
    body
      .normalize("NFC")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) || []
  )
    .slice(0, 6)
    .join("-");
  return Array.from(words).slice(0, 60).join("").replace(/-+$/, "") || "memory";
}
function uniqueName(base: string, taken: Set<string>) {
  let name = base;
  for (let n = 2; taken.has(nameKey(name)); n++) name = `${base}-${n}`;
  return name;
}
function lstatOrNull(file: string) {
  try {
    return lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
/** A regular file's text, or null when absent. A link or anything else is refused, and the open never follows a link. */
function readRegular(file: string): string | null {
  const st = lstatOrNull(file);
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isFile())
    throw new Error(`${file} is a link or not a regular file; JAI leaves it alone.`);
  const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
  try {
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}
function toItem(r: any): LearnedItem {
  return {
    id: r.id,
    storeId: r.store_id,
    kind: r.kind,
    name: r.name,
    reach: r.reach,
    nameGenerated: Boolean(r.name_generated),
    rev: r.current_rev,
    text: r.text,
    hash: r.hash,
    author: r.author,
    createdAt: r.created_at,
    revisedAt: r.revised_at,
    retiredAt: r.retired_at ?? null,
    retiredReason: r.retired_reason ?? null,
  };
}
function checkStore(storeId: string) {
  if (typeof storeId !== "string" || !STORE_ID.test(storeId))
    throw new Error(`Invalid learned store ID: ${storeId}`);
}
function checkName(name: string) {
  if (typeof name !== "string" || !NAME.test(name))
    throw new Error(`Invalid learned item name: ${name}. Use letters, digits, - and _.`);
}
function checkAuthor(author: string) {
  if (!AUTHORS.has(author)) throw new Error(`Unknown learned author: ${author}`);
}
function checkText(text: string, kind: LearnedKind = "lesson") {
  const body = normalizeLearned(text);
  if (!body) throw new Error("Learned text is empty.");
  if (kind === "lesson" && /^<!-- lesson /m.test(body))
    throw new Error("A lesson cannot contain a lesson marker.");
  return body;
}
