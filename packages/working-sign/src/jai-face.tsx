import * as React from "react";
import type { ToolActivityEntry } from "@jai/plugin-api/contracts";
import { toolInfo } from "./tool-info";

/*
 * JAI's face, and the line it leads at the end of a transcript while the chat works or waits on you (docs/design/working-sign.md). It
 * follows the archived Swift JAI's face (a ring of maths glyphs whose shape and motion say the state, still unless JAI works) with
 * forms of its own. Its words say what goes on, since a reply's tool calls sit above its text and are often off screen. The motion is
 * CSS alone (working-sign.css, `.jf`): nothing here re-renders to move it, and Reduce Motion holds each state on a still frame of its own.
 */

/** What the chat is doing. Each has its own face; see `JaiFace`. */
export type SignState = "think" | "write" | "tool" | "tools" | "waits";

const glyphs = "∑∂λ∫√∞πθ∇Ωμφσψ≈∈∀∃±∆";
/** A fixed pseudo-random number in [0, 1): the same on every draw. */
const rand = (i: number, k = 0) => {
  const x = Math.sin(i * 12.9898 + k * 78.233) * 43758.5453;
  return x - Math.floor(x);
};
type Mark = { x: number; y: number; glyph: string; size: number; opacity: number };
/** `count` glyphs evenly round a circle of `radius` about (50, 50) in a box of 100, from the top, clockwise. */
function ring(
  count: number,
  radius: number,
  size: number,
  opacity: (i: number) => number,
  seed = 0,
) {
  return Array.from({ length: count }, (_, i): Mark => {
    const a = (2 * Math.PI * i) / count;
    return {
      x: 50 + radius * Math.sin(a),
      y: 50 - radius * Math.cos(a),
      glyph: glyphs[(i * 7 + seed) % glyphs.length],
      size: size * (0.85 + 0.3 * rand(i, seed + 1)),
      opacity: opacity(i),
    };
  });
}
/**
 * A comet of glyphs on a circle of `radius`: its head at `start` (radians from the top, clockwise), its tail trailing back
 * `arc` radians. Glyphs crowd and grow at the head and thin, shrink and fade toward the tail.
 */
function comet(count: number, radius: number, start: number, arc: number, seed = 0) {
  return Array.from({ length: count }, (_, j): Mark => {
    const t = j / (count - 1); // 0 at the head, 1 at the tail
    // Close together along the head, which runs a good part of the arc, and further apart toward the tail; never piled on one
    // point, which drew a round head on a thin tail.
    const a = start - arc * (0.45 * t + 0.55 * t * t);
    return {
      x: 50 + radius * Math.sin(a),
      y: 50 - radius * Math.cos(a),
      glyph: glyphs[(j * 5 + seed) % glyphs.length],
      size: 13 - 7 * t ** 1.4,
      opacity: 1 - 0.85 * t ** 1.2,
    };
  });
}
function Glyphs({ marks, className }: { marks: Mark[]; className?: string }) {
  return (
    <g className={className}>
      {marks.map((m, i) => (
        <text
          key={i}
          x={m.x.toFixed(1)}
          y={m.y.toFixed(1)}
          opacity={m.opacity}
          style={{ fontSize: `${m.size.toFixed(1)}px`, "--i": i } as React.CSSProperties}
        >
          {m.glyph}
        </text>
      ))}
    </g>
  );
}

/**
 * JAI's face in a state:
 * - thinking: two rings of glyphs that turn against each other, the inner one fainter;
 * - writing: the ring is written glyph by glyph, clockwise from the top, then written again;
 * - one tool: a spinner, one comet of glyphs going round, crowded and large at its head, thin and faint at its tail;
 * - several tools: a comet a tool, spaced evenly round the ring and going round together (five at most);
 * - waits for you: the whole ring, still, in the accent colour.
 * `still` draws the state's still frame (Reduce Motion).
 */
export const JaiFace = React.memo(function JaiFace({
  state,
  n = 3,
  still = false,
}: {
  state: SignState;
  n?: number;
  still?: boolean;
}) {
  const tools = Math.min(Math.max(n, 2), 5);
  // An id a url() can name as it is (React's ids hold colons).
  const mask = "jf" + React.useId().replace(/[^\w-]/g, "");
  return (
    <svg
      className="jf"
      data-state={state}
      data-still={still || undefined}
      viewBox="0 0 100 100"
      aria-hidden="true"
    >
      {state === "think" && (
        <>
          <Glyphs className="jf-spin" marks={ring(28, 40, 12, (i) => 0.55 + 0.45 * rand(i, 2))} />
          <Glyphs className="jf-spin-back" marks={ring(14, 22, 10, () => 0.5, 3)} />
        </>
      )}
      {state === "write" && (
        <>
          <Glyphs marks={ring(28, 40, 12, () => 0.22)} />
          <mask id={mask}>
            <circle className="jf-pen" cx="50" cy="50" r="40" pathLength={100} />
          </mask>
          <g mask={`url(#${mask})`}>
            <Glyphs marks={ring(28, 40, 12, () => 1)} />
          </g>
        </>
      )}
      {state === "tool" && <Glyphs className="jf-comet" marks={comet(26, 40, 0, Math.PI * 1.6)} />}
      {state === "tools" && (
        <g className="jf-comet">
          {Array.from({ length: tools }, (_, k) => (
            <Glyphs
              key={k}
              marks={comet(
                14,
                40,
                (2 * Math.PI * k) / tools,
                ((2 * Math.PI) / tools) * 0.85,
                k * 3,
              )}
            />
          ))}
        </g>
      )}
      {state === "waits" && <Glyphs marks={ring(28, 40, 12, () => 1)} />}
    </svg>
  );
});

/** How long a change of state takes, and when its words come in (docs/design/working-sign.md, "The face changes state"). Keep in step with working-sign.css. */
export const BLEND_MS = 280;
const WORDS_MS = BLEND_MS / 2;
const easeOut = (t: number) => 1 - (1 - t) ** 2;
const holdsStill = () =>
  typeof window !== "undefined" &&
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

type Shown = { state: SignState; n?: number; words: string; since: number; changed: boolean };
/** `face` and `text`: how much of the going face and the going words is on screen, 0 to 1, where the change begins. */
type Leaving = Shown & { id: number; face: number; text: number };

/**
 * The line at the end of the transcript while the chat works or waits on you: the face, then what goes on. When the state changes, the
 * old face goes out as the new one comes in (280 ms, ease-out) and the old words go out before the new ones come in, so nothing jumps
 * and two phrases are never over each other; a change that comes while another is on its way starts from what is on screen. A change
 * of words within a state, and Reduce Motion, swap at once.
 */
export function WorkingLine({
  state,
  words,
  n,
  still,
}: {
  state: SignState;
  words: string;
  n?: number;
  still?: boolean;
}) {
  const [shown, setShown] = React.useState<Shown>(() => ({
    state,
    n,
    words,
    since: Date.now(),
    changed: false,
  }));
  const [leaving, setLeaving] = React.useState<Leaving[]>([]);
  const ids = React.useRef(0);
  // Derived while rendering, which React allows: the state this line shows is the one it was given, and the one before it goes out.
  if (shown.state !== state) {
    const now = Date.now();
    // The state the line began with was never blended in: all of it is on screen.
    const age = shown.changed ? now - shown.since : BLEND_MS;
    const next: Shown = { state, n, words, since: now, changed: true };
    setShown(next);
    if (!still && !holdsStill())
      setLeaving((list) => [
        ...list,
        {
          ...shown,
          id: ++ids.current,
          face: easeOut(Math.min(1, age / BLEND_MS)),
          text: Math.min(1, Math.max(0, (age - WORDS_MS) / WORDS_MS)),
        },
      ]);
  } else if (shown.words !== words || shown.n !== n) {
    setShown({ ...shown, n, words });
  }
  const blending = shown.changed && !still && !holdsStill();
  React.useEffect(() => {
    if (!leaving.length) return;
    const timer = setTimeout(() => setLeaving([]), BLEND_MS + 40);
    return () => clearTimeout(timer);
  }, [leaving]);
  return (
    // Not a live region: it changes with every step (Writing…, Running Bash, Writing…), and each change would be read out. Stop in
    // the composer and the sidebar's status already say the chat works.
    <div className="wk-line" data-state={state}>
      <span className="jf-stack">
        {leaving.map((item) => (
          <span
            key={item.id}
            className="jf-out"
            style={{ "--from": item.face } as React.CSSProperties}
          >
            <JaiFace state={item.state} n={item.n} still={still} />
          </span>
        ))}
        <span key={state} className={blending ? "jf-in" : undefined}>
          <JaiFace state={state} n={n} still={still} />
        </span>
      </span>
      <span className="wk-text">
        {leaving.map((item) =>
          item.text <= 0 ? null : (
            <span
              key={item.id}
              className="wk-words wk-words-out"
              aria-hidden="true"
              style={{ "--from": item.text } as React.CSSProperties}
            >
              {item.words}
            </span>
          ),
        )}
        <span key={state} className={"wk-words" + (blending ? " wk-words-in" : "")}>
          {words}
        </span>
      </span>
    </div>
  );
}

/** What a chat shows at the end of its transcript: what it does while it runs, or that it waits for an answer; null when idle. */
export type Working = { state: SignState; words: string; n?: number };

/**
 * From the chat as the transcript has it: while it runs, the tools that run now (one: its name; several: how many), else Writing while
 * its latest reply has words and streams, else Thinking; while a question waits for the user and nothing runs, that.
 */
export function workingOf(
  chat: {
    status?: string;
    decision?: unknown;
    messages: { id: string; role: string; status?: string; content?: string | null }[];
  },
  tools: Map<string, ToolActivityEntry[]>,
): Working | null {
  if (chat.status !== "running")
    return chat.decision ? { state: "waits", words: "Waits for your answer" } : null;
  // Only this turn's calls: those of the messages after the last thing the user sent. A call of an earlier turn left marked
  // running must not show as running now.
  let lastAsk = chat.messages.length - 1;
  while (lastAsk >= 0 && chat.messages[lastAsk].role !== "user") lastAsk--;
  const turn = new Set(chat.messages.slice(lastAsk + 1).map((message) => message.id));
  const running = [...tools.values()]
    .flat()
    .filter((entry) => entry.status === "running" && turn.has(entry.messageId));
  if (running.length > 1)
    return { state: "tools", words: `Running ${running.length} tools`, n: running.length };
  if (running.length === 1) {
    const { category, label } = toolInfo(running[0].name);
    return {
      state: "tool",
      words: `Running ${category === "Delegation" || category === "Attachment" || category === "Image" ? label : (category ?? label)}`,
    };
  }
  const latest = chat.messages.at(-1);
  if (latest?.role === "assistant" && latest.status === "streaming" && latest.content)
    return { state: "write", words: "Writing…" };
  return { state: "think", words: "Thinking…" };
}
