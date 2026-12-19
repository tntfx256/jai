/** The soft budget of a reply, shared by the context choices and the tool loop. */

/**
 * The soft budget of a reply, in tokens: 65% of the route's window. A route with no known window uses the
 * 32,000-token default. The context manager keeps its compaction line at or under this number, so a prompt is measured against the
 * budget the reply it starts will be held to.
 */
export function softBudgetTokens(
  window: number | undefined,
  {
    trigger = 0.65,
    maxTokens = Infinity,
    fallbackWindow = 32_000,
  }: { trigger?: number; maxTokens?: number; fallbackWindow?: number } = {},
): number {
  const known = Number.isFinite(window) && window! > 0 ? window! : 0;
  return Math.min(Math.floor((known || fallbackWindow) * trigger), maxTokens);
}
