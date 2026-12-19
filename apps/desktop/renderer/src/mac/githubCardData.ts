import type { RefCard } from "./githubRefs";

/**
 * The hover card's data, asked for when a card first opens and not before (docs/design/message-cards.md). The main process keeps its
 * own cache and asks GitHub through the user's `gh`; this one only spares a card that closes and opens again a second question, for
 * five minutes, and for good once the pull request is merged. `null` is "nothing to show": no card opens then.
 */
type Entry = { card: RefCard | null; until: number };
const entries = new Map<string, Entry>();
const inflight = new Map<string, Promise<RefCard | null>>();

export const cardKey = (ref: { owner: string; name: string; number: number }) =>
  `${ref.owner}/${ref.name}#${ref.number}`;

/** What a card shows now if it was read before, else undefined. */
export const knownCard = (key: string): RefCard | null | undefined => {
  const entry = entries.get(key);
  return entry && entry.until > Date.now() ? entry.card : undefined;
};

export function loadCard(ref: {
  owner: string;
  name: string;
  number: number;
}): Promise<RefCard | null> {
  const key = cardKey(ref);
  const known = knownCard(key);
  if (known !== undefined) return Promise.resolve(known);
  const pending = inflight.get(key);
  if (pending) return pending;
  const call = window.jai?.githubRefCard;
  if (!call) return Promise.resolve(null);
  // Only owner, repository and number leave the machine.
  const one = call({ owner: ref.owner, name: ref.name, number: ref.number })
    .catch(() => null)
    .then((card) => {
      entries.set(key, {
        card,
        until:
          card?.status.state === "merged" ? Infinity : Date.now() + (card ? 5 * 60_000 : 60_000),
      });
      return card;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, one);
  return one;
}
