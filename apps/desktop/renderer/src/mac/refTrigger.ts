/** What opens the composer's lists: "@" at the start of a word, "/" at the start of the message. */
export type RefTrigger = { char: "@" | "/"; start: number; query: string };

export function refTrigger(text: string, caret: number): RefTrigger | null {
  const before = text.slice(0, caret);
  const skill = /^\/([^\s/]*)$/.exec(before);
  if (skill) return { char: "/", start: 0, query: skill[1] };
  const mention = /(^|\s)@([^\s@]*)$/.exec(before);
  if (!mention) return null;
  const start = mention.index + mention[1].length;
  return { char: "@", start, query: mention[2] };
}

/**
 * The draft after a pick: the typed "@…" or "/…" gone, and `name` in its place when there is one, with the caret past the space after
 * it, so the list doesn't open again.
 */
export function afterPick(draft: string, trigger: RefTrigger, name = "") {
  const rest = draft.slice(trigger.start + 1 + trigger.query.length);
  const words = name && !/^[^\S\r\n]/.test(rest) ? `${name} ` : name;
  return {
    text: draft.slice(0, trigger.start) + words + rest,
    caret: trigger.start + (name ? name.length + 1 : 0),
  };
}
