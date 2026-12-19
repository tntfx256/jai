import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrate, migrations } from "@jai/engine/schema";
import { createAccountTokenStore } from "../../src/router-key-store.ts";

export const safeStorage = {
  isAsyncEncryptionAvailable: async () => true,
  encryptStringAsync: async (value) => Buffer.from(`fixture:${value}`),
  decryptStringAsync: async (buffer) => ({
    result: buffer.toString().slice(8),
    shouldReEncrypt: false,
  }),
};

export async function seedOldProfile(profile) {
  const data = path.join(profile, "data");
  mkdirSync(data);
  const dbPath = path.join(data, "jai.sqlite");
  const db = new DatabaseSync(dbPath);
  migrate(
    db,
    migrations.filter(({ version }) => version <= 12),
  );
  const at = "2025-01-01T00:00:00.000Z";
  const content = Buffer.from("example attachment");
  const hash = createHash("sha256").update(content).digest("hex");
  db.prepare(
    "INSERT INTO chats(id,title,draft,queue_paused,created_at,updated_at) VALUES(?,?,?,?,?,?)",
  ).run("chat", "Fixture", "draft text", "stopped", at, at);
  db.prepare(
    "INSERT INTO messages(id,chat_id,role,content,status,created_at) VALUES(?,?,?,?,?,?)",
  ).run("message", "chat", "user", "hello", "complete", at);
  db.prepare(
    "INSERT INTO events(id,chat_id,kind,sender,payload,created_at) VALUES(?,?,?,?,?,?)",
  ).run("queued", "chat", "user_reply", "user", JSON.stringify({ content: "waiting" }), at);
  db.prepare(
    "INSERT INTO decisions(id,chat_id,question,options,recommended,state,created_at) VALUES(?,?,?,?,?,?,?)",
  ).run("decision", "chat", "Continue?", JSON.stringify(["Yes", "No"]), 0, "open", at);
  db.prepare("INSERT INTO settings(key,value) VALUES(?,?)").run(
    "fixture",
    JSON.stringify("setting"),
  );
  db.prepare("INSERT INTO attachment_meta(key,value) VALUES('owner_id','fixture-owner')").run();
  db.prepare(
    "INSERT INTO attachment_blobs(sha256,mime_type,byte_size,created_at) VALUES(?,?,?,?)",
  ).run(hash, "text/plain", content.length, at);
  db.prepare(
    "INSERT INTO attachments(id,chat_id,sha256,kind,filename,mime_type,byte_size,created_at) VALUES(?,?,?,?,?,?,?,?)",
  ).run("attachment", "chat", hash, "text", "note.txt", "text/plain", content.length, at);
  db.prepare(
    "INSERT INTO schedules(id,name,task,trigger,enabled,checked_at,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)",
  ).run(
    "schedule",
    "Fixture schedule",
    "Do something",
    JSON.stringify({ kind: "time", cron: "0 9 * * *" }),
    0,
    at,
    at,
    at,
  );
  db.close();
  const attachments = path.join(data, "attachments");
  mkdirSync(path.join(attachments, "blobs"), { recursive: true });
  writeFileSync(path.join(attachments, ".jai-attachments-owner"), "fixture-owner\n");
  writeFileSync(path.join(attachments, "blobs", hash), content);
  const accounts = () => createAccountTokenStore({ userDataPath: profile, safeStorage });
  await accounts().setKey("google:fixture@example.test", "fixture-token");
  return { dbPath, content, accounts };
}
