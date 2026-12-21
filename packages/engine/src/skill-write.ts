import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { frontmatterField, skillFrontmatter } from "./workspace-knowledge.ts";
import type { WorkspaceSnapshot } from "./workspace-knowledge.ts";
import type { SkillCard, SkillLine } from "@jai/plugin-api/contracts";

/**
 * skill_write (docs/skill-system-plan.md, step 5): a chat proposes a new skill or a change to one, and only the user's Save on the card
 * writes it. Nothing is written during the call: the proposal is stored with the exact bytes Save writes, and the card is drawn from
 * them. Only two folders are written, `~/.agents/skills` (shared) and `.agents/skills` at the root of the chat's own checkout
 * (project), and never through a link. The card is not a security boundary: a chat can write any file with bash.
 */

/** The card's two options, in this order: Save writes, anything else (the other button, or a typed answer) does not. */
export const SKILL_SAVE = "Save";
export const SKILL_DONT_SAVE = "Don’t Save";
export const SKILL_NAME_CHARS = 64;
/** A proposed SKILL.md, in UTF-8 bytes: well under what discovery reads (128 KiB), so a saved skill is listed next turn. */
export const SKILL_FILE_BYTES = 64 * 1024;
export const SKILL_EDITS = 20;
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export type SkillPlace = SkillCard["place"];
export type { SkillCard, SkillLine };
export type SkillWriteInput = {
  action: "create" | "update";
  name: string;
  place?: SkillPlace;
  content?: string;
  source?: string;
  revision?: string;
  edits?: { old: string; new: string }[];
};
export type SkillWriteSnapshot = WorkspaceSnapshot["skillWrite"];
type Prepared = {
  action: "create" | "update";
  name: string;
  place: SkillPlace;
  anchor: string;
  shown: string;
  baseRevision: string | null;
  content: string;
  lines: SkillLine[];
  /** For a new skill: the same name's folder in every other folder discovery reads, which must still be free at Save. */
  others: string[];
};

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
/** A file's text as discovery reads it: strict UTF-8, a leading BOM dropped, so its hash is the revision skill_read gave. */
const readText = (file: string) =>
  new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(file));
const skillFile = (anchor: string, name: string) =>
  path.join(anchor, ".agents", "skills", name, "SKILL.md");

/** metadata.version from a SKILL.md's frontmatter, and whether it is quoted; undefined when there is none. */
export function metadataVersion(text: string) {
  const front = skillFrontmatter(text);
  const block = front?.match(/^metadata:[ \t]*\r?\n((?:[ \t]+[^\r\n]*(?:\r?\n|$))*)/m)?.[1];
  // Only a key at the block's own indent: a version nested deeper belongs to another key.
  const indent = block?.match(/^([ \t]+)\S/m)?.[1];
  const raw = indent
    ? block!.match(new RegExp(`^${indent}version:[ \\t]*(.*?)[ \\t]*$`, "m"))?.[1]
    : undefined;
  if (raw === undefined || raw === "") return undefined;
  const quoted = raw.match(/^(["'])(.*)\1$/);
  return { value: quoted ? quoted[2] : raw, quoted: Boolean(quoted) };
}

/** Dotted numbers compared part by part; null when either is not dotted numbers. */
export function compareVersions(a: string, b: string): number | null {
  const shape = /^\d+(?:\.\d+)*$/;
  if (!shape.test(a) || !shape.test(b)) return null;
  const x = a.split(".").map(Number),
    y = b.split(".").map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return 0;
}

/** Refuses a file discovery would not list, or that breaks the skill rules (~/.agents/knowledge-policy.md). Returns its version. */
export function checkSkillFile(name: string, text: string): string {
  if (text.includes("\0")) throw new Error("The skill file can't contain a NUL character.");
  if (Buffer.byteLength(text) > SKILL_FILE_BYTES)
    throw new Error(`The skill file is over ${SKILL_FILE_BYTES / 1024} KB. Make it shorter.`);
  const front = skillFrontmatter(text);
  if (front === undefined)
    throw new Error("SKILL.md must start with frontmatter between two --- lines.");
  if (frontmatterField(front, "name") !== name)
    throw new Error(`The frontmatter's name must be ${name}, the skill's folder name.`);
  if (!frontmatterField(front, "description"))
    throw new Error("The frontmatter needs a description: when to use the skill.");
  const version = metadataVersion(text);
  if (!version?.quoted)
    throw new Error(
      'The frontmatter needs a quoted metadata.version, such as:\nmetadata:\n  version: "1.0.0"',
    );
  return version.value;
}

/** Applies exact replacements in order; each old text must appear exactly once in the file as it stands then. */
export function applyEdits(text: string, edits: { old: string; new: string }[]) {
  let out = text;
  edits.forEach((edit, i) => {
    const at = out.indexOf(edit.old);
    if (!edit.old || at < 0)
      throw new Error(
        `Edit ${i + 1}: its old text is not in the file. Copy it exactly from skill_read.`,
      );
    if (out.indexOf(edit.old, at + 1) >= 0)
      throw new Error(
        `Edit ${i + 1}: its old text appears more than once. Include more of the lines around it.`,
      );
    out = out.slice(0, at) + edit.new + out.slice(at + edit.old.length);
  });
  return out;
}

/** The changed lines with one line around each, and a gap where unchanged lines are left out. */
export function diffLines(before: string, after: string): SkillLine[] {
  const a = before.split(/\r?\n/),
    b = after.split(/\r?\n/);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length,
    endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA),
    midB = b.slice(start, endB);
  const ops: { text: string; change?: "add" | "del" }[] = a
    .slice(0, start)
    .map((text) => ({ text }));
  const n = midA.length,
    m = midB.length;
  if (n * m <= 1_000_000) {
    // Longest common subsequence of the changed middle.
    const w = m + 1,
      table = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--)
      for (let j = m - 1; j >= 0; j--)
        table[i * w + j] =
          midA[i] === midB[j]
            ? table[(i + 1) * w + j + 1] + 1
            : Math.max(table[(i + 1) * w + j], table[i * w + j + 1]);
    let i = 0,
      j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && midA[i] === midB[j]) {
        ops.push({ text: midA[i++] });
        j++;
      } else if (i < n && (j >= m || table[(i + 1) * w + j] >= table[i * w + j + 1]))
        ops.push({ text: midA[i++], change: "del" });
      else ops.push({ text: midB[j++], change: "add" });
    }
  } else {
    ops.push(...midA.map((text) => ({ text, change: "del" as const })));
    ops.push(...midB.map((text) => ({ text, change: "add" as const })));
  }
  ops.push(...a.slice(endA).map((text) => ({ text })));
  const changed = (i: number) => Boolean(ops[i]?.change);
  const out: SkillLine[] = [];
  let skipped = false;
  ops.forEach((op, i) => {
    if (op.change || changed(i - 1) || changed(i + 1)) {
      if (skipped && out.length) out.push({ text: "", change: "gap" });
      skipped = false;
      out.push(op);
    } else skipped = true;
  });
  return out;
}

/** Why a skill can't be written at anchor/.agents/skills/name/SKILL.md, or null: no part of the path may be a link. */
export function linkProblem(anchor: string, name: string): string | null {
  try {
    if (fs.realpathSync(anchor) !== anchor) return `${anchor} is reached through a link`;
  } catch {
    return `${anchor} is gone`;
  }
  let current = anchor;
  for (const part of [".agents", "skills", name, "SKILL.md"]) {
    current = path.join(current, part);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return null; // Missing from here down: nothing to follow.
    }
    if (stat.isSymbolicLink())
      return `${current} is a link, and skills are written only to real folders`;
    if (part === "SKILL.md" ? !stat.isFile() : !stat.isDirectory())
      return `${current} is not a ${part === "SKILL.md" ? "file" : "folder"}`;
  }
  return null;
}

/** Checks a skill_write call against the turn's skills and folders, and returns the bytes Save would write. Throws what the model reads. */
export async function prepareSkillWrite(
  input: SkillWriteInput,
  skills: SkillWriteSnapshot,
): Promise<Prepared> {
  const { action, name } = input;
  if (name.length > SKILL_NAME_CHARS || !SKILL_NAME.test(name))
    throw new Error(
      `A skill name is lowercase letters and digits in words joined by hyphens, up to ${SKILL_NAME_CHARS} characters, such as release-notes.`,
    );
  const shown = (file: string) => {
    const rel = path.relative(skills.home, file);
    return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? `~/${rel}` : file;
  };
  const where = async (place: SkillPlace) => {
    const target = await skills.target(place, name);
    if ("refused" in target) throw new Error(target.refused);
    const problem = linkProblem(target.anchor, name);
    if (problem) throw new Error(`Not proposed: ${problem}.`);
    return target.anchor;
  };
  if (action === "create") {
    const taken = skills.found.find((skill) => skill.name === name);
    if (taken)
      throw new Error(
        `A skill named ${name} already exists at ${taken.source}. Pick another name, or update that one.`,
      );
    const place = input.place!;
    const anchor = await where(place);
    const file = skillFile(anchor, name);
    if (fs.existsSync(path.dirname(file)))
      throw new Error(`The folder ${path.dirname(file)} already exists. Pick another name.`);
    const content = input.content!;
    checkSkillFile(name, content);
    return {
      action,
      name,
      place,
      anchor,
      shown: shown(file),
      baseRevision: null,
      content,
      lines: content.split(/\r?\n/).map((text) => ({ text })),
      others: skills.roots
        .filter((root) => root !== anchor)
        .map((root) => path.join(root, ".agents", "skills", name)),
    };
  }
  const skill = skills.found.find((s) => s.name === name && s.source === input.source);
  if (!skill)
    throw new Error(
      `No skill named ${name} at ${input.source}. Give the name and source that skill_read or the skill catalogue shows.`,
    );
  let place: SkillPlace = "shared";
  let anchor: string;
  if (skill.source === skillFile(skills.home, name)) anchor = await where("shared");
  else {
    place = "project";
    const target = await skills.target("project", name);
    if ("refused" in target || skill.source !== skillFile(target.anchor, name))
      throw new Error(
        `Only skills in ~/.agents/skills or in .agents/skills at the root of this chat's checkout can be changed here, and ${skill.source} is in neither. Tell the user what to change instead.`,
      );
    anchor = await where("project");
  }
  if (skill.text == null)
    throw new Error(`${skill.source} can't be read, so it can't be changed here.`);
  if (input.revision !== skill.revision)
    throw new Error(
      `${name} is not at that revision: it changed since it was read. Read it again with skill_read, then propose the change against what it shows.`,
    );
  const content = applyEdits(skill.text, input.edits!);
  if (content === skill.text) throw new Error("The edits change nothing.");
  const version = checkSkillFile(name, content);
  const before = metadataVersion(skill.text)?.value;
  if (before !== undefined) {
    const order = compareVersions(version, before);
    if (order === null ? version === before : order <= 0)
      throw new Error(
        `Raise metadata.version: it is "${before}" now, and the changed skill must have a higher one.`,
      );
  }
  return {
    action,
    name,
    place,
    anchor,
    shown: shown(skillFile(anchor, name)),
    baseRevision: skill.revision ?? null,
    content,
    lines: diffLines(skill.text, content),
    others: [],
  };
}

const sameFile = (file: string, content: string) => {
  try {
    return readText(file) === content;
  } catch {
    return false;
  }
};

/**
 * Writes a saved proposal's exact bytes, from its row and the disk alone (the card outlives a restart). A new skill's file must not
 * exist; an update's must still be the revision it was proposed against. A file already holding these bytes counts as saved.
 */
export function saveSkill(p: {
  action: string;
  anchor: string;
  name: string;
  baseRevision: string | null;
  content: string;
  others?: string[];
}): { saved: true } | { saved: false; reason: string } {
  const dir = path.join(p.anchor, ".agents", "skills", p.name),
    file = path.join(dir, "SKILL.md");
  const refuse = (reason: string) => ({ saved: false as const, reason });
  let problem = linkProblem(p.anchor, p.name);
  if (problem) return refuse(problem);
  try {
    if (p.action === "create") {
      if (sameFile(file, p.content)) return { saved: true };
      // A skill of this name made meanwhile in another folder the chat reads would be hidden by, or hide, this one.
      const taken = (p.others ?? []).find((other) => fs.existsSync(other));
      if (taken) return refuse(`a skill of this name was made meanwhile in ${path.dirname(taken)}`);
      fs.mkdirSync(path.dirname(dir), { recursive: true });
      let made = false;
      try {
        fs.mkdirSync(dir);
        made = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      if ((problem = linkProblem(p.anchor, p.name))) return refuse(problem);
      // Written whole to a temporary file, then linked in place, which fails if the file appeared meanwhile.
      const temp = path.join(dir, `.SKILL.md.${randomUUID()}.tmp`);
      try {
        fs.writeFileSync(temp, p.content, { flag: "wx" });
        fs.linkSync(temp, file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST")
          return sameFile(file, p.content)
            ? { saved: true }
            : refuse("a skill with this name was saved meanwhile");
        if (made) fs.rmSync(dir, { recursive: true, force: true });
        throw error;
      } finally {
        fs.rmSync(temp, { force: true });
      }
      return { saved: true };
    }
    let current: string;
    try {
      current = readText(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return refuse("the file is gone");
      throw error;
    }
    if (current === p.content) return { saved: true };
    if (hash(current) !== p.baseRevision) return refuse("the file changed after this was proposed");
    const temp = path.join(dir, `.SKILL.md.${randomUUID()}.tmp`);
    try {
      fs.writeFileSync(temp, p.content, { flag: "wx" });
      fs.renameSync(temp, file);
    } catch (error) {
      fs.rmSync(temp, { force: true });
      throw error;
    }
    return { saved: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return refuse(
      code === "EACCES" || code === "EPERM" || code === "EROFS"
        ? "the folder can’t be written"
        : `it couldn’t be written (${code ?? (error as Error).message})`,
    );
  }
}

type Row = Record<string, unknown>;

/** The proposals behind skill cards: one row per card, tied to its question and tool call (schema.ts, version 8). */
export class SkillProposals {
  db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** Stores a proposal and its question, and the tool call's receipt. Run inside the engine's transaction. */
  open({
    chatId,
    toolCallId,
    prepared: p,
  }: {
    chatId: string;
    toolCallId: string | null;
    prepared: Prepared;
  }) {
    if (!this.db.prepare("SELECT 1 FROM chats WHERE id=? AND role='chat'").get(chatId))
      throw new Error("Only a chat can propose a skill.");
    const open = this.db
      .prepare("SELECT question FROM decisions WHERE chat_id=? AND state='open'")
      .get(chatId) as Row | undefined;
    if (open)
      throw new Error(
        `A question is already open in this chat: "${String(open.question)}". End your turn; propose the skill again after the user answers.`,
      );
    const proposalId = randomUUID(),
      decisionId = randomUUID(),
      at = new Date().toISOString();
    const question =
      p.action === "create" ? `Save the new skill “${p.name}”?` : `Update the skill “${p.name}”?`;
    const result = {
      proposalId,
      state: "waiting",
      note: `A card in this chat shows the user ${p.action === "create" ? "the whole file" : "the changes"} and where it goes (${p.shown}), with ${SKILL_SAVE} and ${SKILL_DONT_SAVE}. Nothing is written until they pick ${SKILL_SAVE}. End your turn now, and don't repeat the file in your reply: the card shows it. Their answer comes as their next message, with what happened.`,
    };
    this.db
      .prepare(
        "INSERT INTO decisions(id,chat_id,tool_call_id,question,options,recommended,state,created_at) VALUES(?,?,?,?,?,1,'open',?)",
      )
      .run(
        decisionId,
        chatId,
        toolCallId,
        question,
        JSON.stringify([SKILL_SAVE, SKILL_DONT_SAVE]),
        at,
      );
    this.db
      .prepare(
        "INSERT INTO skill_proposals(id,chat_id,tool_call_id,decision_id,action,name,place,anchor,shown,base_revision,content,lines,others,state,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'asking',?)",
      )
      .run(
        proposalId,
        chatId,
        toolCallId,
        decisionId,
        p.action,
        p.name,
        p.place,
        p.anchor,
        p.shown,
        p.baseRevision,
        p.content,
        JSON.stringify(p.lines),
        JSON.stringify(p.others),
        at,
      );
    if (toolCallId)
      this.db
        .prepare("UPDATE tool_calls SET status='complete',result=?,finished_at=? WHERE id=?")
        .run(JSON.stringify(result), at, toolCallId);
    return result;
  }

  /**
   * A card's question was answered (inside the engine's transaction that records the answer). Only a click on Save writes; a typed
   * answer cancels. Returns what the model is told, and the note the answered turn shows when nothing was saved.
   */
  decided(
    decisionId: string,
    answer: string,
    picked: boolean,
    maySave = true,
  ): { outcome: string; note?: string } | null {
    const p = this.db
      .prepare("SELECT * FROM skill_proposals WHERE decision_id=? AND state='asking'")
      .get(decisionId) as Row | undefined;
    if (!p) return null;
    const close = (state: string, outcome: string | null) =>
      this.db
        .prepare("UPDATE skill_proposals SET state=?,outcome=?,closed_at=? WHERE id=?")
        .run(state, outcome, new Date().toISOString(), String(p.id));
    if (!picked) {
      close("declined", null);
      return {
        outcome:
          "Not saved: the user replied instead of picking Save, which cancels the proposal. Propose it again if they still want it.",
        note: "Not saved.",
      };
    }
    if (answer !== SKILL_SAVE) {
      close("declined", null);
      return { outcome: `Not saved: the user picked ${SKILL_DONT_SAVE}.` };
    }
    if (!maySave) {
      close("failed", "The Skills plugin permission changed; propose the skill again.");
      return {
        outcome: "Not saved: the Skills plugin permission changed; propose the skill again.",
        note: "Not saved.",
      };
    }
    const saved = saveSkill({
      action: String(p.action),
      anchor: String(p.anchor),
      name: String(p.name),
      baseRevision: (p.base_revision as string | null) ?? null,
      content: String(p.content),
      others: JSON.parse(String(p.others ?? "[]")) as string[],
    });
    if (saved.saved) {
      close("saved", null);
      return { outcome: `Saved ${String(p.shown)}. It is in the skill list from now on.` };
    }
    close("failed", saved.reason);
    return { outcome: `Not saved: ${saved.reason}.`, note: `Not saved: ${saved.reason}.` };
  }

  /** A typed answer that was taken back (engine rollback) reopens its card. */
  reopen(decisionId: string) {
    this.db
      .prepare(
        "UPDATE skill_proposals SET state='asking',outcome=NULL,closed_at=NULL WHERE decision_id=? AND state='declined'",
      )
      .run(decisionId);
  }

  /** The card an open question draws, or null when the question is not a skill card's. */
  card(decisionId: string): SkillCard | null {
    const row = this.db
      .prepare(
        "SELECT action,name,place,shown,lines FROM skill_proposals WHERE decision_id=? AND state='asking'",
      )
      .get(decisionId) as Row | undefined;
    return row
      ? {
          kind: row.action as SkillCard["kind"],
          name: String(row.name),
          place: row.place as SkillPlace,
          path: String(row.shown),
          lines: JSON.parse(String(row.lines)) as SkillLine[],
        }
      : null;
  }
}
