/**
 * Text from outside JAI (an email, an event's notes) put in a fence for a model to read as data. The fence is longer than any run of
 * backticks in the text, so the text can't close it and write outside it.
 */
export function fenceText(text: string, info = "text"): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${info}\n${text}\n${fence}`;
}
