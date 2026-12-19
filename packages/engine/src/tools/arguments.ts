/** A tool call's argument object: refused when it isn't one, or has a key the tool doesn't take, in the tool's own words. */
export function argumentObject(
  input: unknown,
  allowed: string[],
  unknownKey: (key: string) => string,
): Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw Error("Expected an argument object.");
  for (const key of Object.keys(input)) if (!allowed.includes(key)) throw Error(unknownKey(key));
  return input as Record<string, unknown>;
}
