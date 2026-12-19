export type FileActionRequest = { chatId: string; folder: string; source: string } & (
  | { kind: "inspect" }
  | { kind: "trash"; identity: string }
  | { kind: "copy" | "move"; identity: string; destination: string }
);
export type FileActionAnswer =
  | { ok: true; identity?: string }
  | { ok: false; code: "unsafe" | "changed" | "exists" | "descendant" | "failed" | "partial" };
