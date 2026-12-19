// The "@" and "/" lists: the typed letters, in order, anywhere in the name. Pure, used by the window and the main process.

export interface Match {
  score: number;
  /** Which characters of the text the typed letters landed on. */
  positions: number[];
}

const startsWord = (text: string, at: number) =>
  at === 0 ||
  /[\s_\-./(]/.test(text[at - 1]) ||
  (text[at] !== text[at].toLowerCase() && text[at - 1] === text[at - 1].toLowerCase());

/** Null when the letters are not all there. A higher score is a better match: a run of letters, word starts, a short name. */
export function fuzzy(query: string, text: string): Match | null {
  const wanted = query.toLowerCase().replace(/\s+/g, "");
  if (!wanted) return { score: 0, positions: [] };
  const lower = text.toLowerCase();
  const together = lower.indexOf(wanted);
  const positions: number[] = [];
  if (together >= 0) {
    for (let i = 0; i < wanted.length; i++) positions.push(together + i);
  } else {
    let from = 0;
    for (const letter of wanted) {
      const at = lower.indexOf(letter, from);
      if (at < 0) return null;
      positions.push(at);
      from = at + 1;
    }
  }
  let score = together >= 0 ? 100 : 0;
  for (let i = 0; i < positions.length; i++) {
    if (i && positions[i] === positions[i - 1] + 1) score += 5;
    if (startsWord(text, positions[i])) score += 8;
  }
  return { score: score - positions[0] * 0.5 - text.length * 0.1, positions };
}
