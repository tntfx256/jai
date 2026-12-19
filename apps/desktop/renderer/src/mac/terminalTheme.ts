/** The terminal's colours are the app's: built from the tokens (`packages/ui/src/tokens.css`), in light and dark, as one pure function. */
export type Rgba = { r: number; g: number; b: number; a: number };

/** Reads `#rgb`, `#rrggbb`, `rgb(…)` and `rgba(…)` (the forms a computed style comes in). */
export function parseColour(text: string): Rgba | null {
  const value = text.trim().toLowerCase();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(value);
  if (hex) {
    const h = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join("") : hex[1];
    return {
      r: parseInt(h.slice(0, 2), 16),
      g: parseInt(h.slice(2, 4), 16),
      b: parseInt(h.slice(4, 6), 16),
      a: 1,
    };
  }
  const fn = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(
    value,
  );
  if (!fn) return null;
  const alpha =
    fn[4] === undefined ? 1 : fn[4].endsWith("%") ? parseFloat(fn[4]) / 100 : parseFloat(fn[4]);
  return { r: +fn[1], g: +fn[2], b: +fn[3], a: Math.min(1, Math.max(0, alpha)) };
}

/** A colour with alpha, laid over a ground: what the eye sees, as an opaque colour (xterm's theme does not take a translucent text colour). */
export function composite(over: Rgba, ground: Rgba): Rgba {
  const mix = (a: number, b: number) => Math.round(a * over.a + b * (1 - over.a));
  return { r: mix(over.r, ground.r), g: mix(over.g, ground.g), b: mix(over.b, ground.b), a: 1 };
}

export const toHex = (c: Rgba) =>
  "#" + [c.r, c.g, c.b].map((n) => Math.round(n).toString(16).padStart(2, "0")).join("");

const luminance = (c: Rgba) => {
  const f = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
};

/** WCAG contrast ratio of two colours (text over its ground). */
export function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** The sixteen colours: xterm's theme key, and the token that holds it. */
export const ansiColours = [
  ["black", "--term-black"],
  ["red", "--term-red"],
  ["green", "--term-green"],
  ["yellow", "--term-yellow"],
  ["blue", "--term-blue"],
  ["magenta", "--term-magenta"],
  ["cyan", "--term-cyan"],
  ["white", "--term-white"],
  ["brightBlack", "--term-bright-black"],
  ["brightRed", "--term-bright-red"],
  ["brightGreen", "--term-bright-green"],
  ["brightYellow", "--term-bright-yellow"],
  ["brightBlue", "--term-bright-blue"],
  ["brightMagenta", "--term-bright-magenta"],
  ["brightCyan", "--term-bright-cyan"],
  ["brightWhite", "--term-bright-white"],
] as const;

export type TerminalTheme = Record<string, string>;

/**
 * The xterm theme from the tokens: `read(name)` gives a token's colour as CSS (`--card`, `--fg`, `--accent`, `--term-*`). The ground is the
 * pane's body card; `--fg` is translucent and is composited over it; the selection is the accent at 30 % over the ground (opaque, so the
 * text stays readable); no colour of xterm's own default theme is left.
 */
export function terminalTheme(read: (name: string) => string): TerminalTheme {
  const take = (name: string): Rgba => {
    const colour = parseColour(read(name));
    if (!colour) throw new Error(`The token ${name} is not a colour: ${read(name)}`);
    return colour;
  };
  const ground = composite(take("--card"), { r: 255, g: 255, b: 255, a: 1 });
  const hex = (name: string) => toHex(composite(take(name), ground));
  const theme: TerminalTheme = {
    background: toHex(ground),
    foreground: hex("--fg"),
    cursor: hex("--accent"),
    cursorAccent: toHex(ground),
    selectionBackground: toHex(composite({ ...take("--accent"), a: 0.3 }, ground)),
    selectionInactiveBackground: toHex(composite({ ...take("--fg"), a: 0.12 }, ground)),
  };
  for (const [key, token] of ansiColours) theme[key] = hex(token);
  return theme;
}

/** The tokens as the page resolves them now, through a probe element (so `var()` and `color-mix` are resolved). */
export function readTerminalTheme(root: HTMLElement = document.body): TerminalTheme {
  const probe = document.createElement("span");
  probe.style.cssText = "position:absolute;visibility:hidden;pointer-events:none";
  root.appendChild(probe);
  try {
    return terminalTheme((name) => {
      probe.style.color = `var(${name})`;
      return getComputedStyle(probe).color;
    });
  } finally {
    probe.remove();
  }
}

/** The font stack as the page resolves it (xterm takes no `var()`). */
export const terminalFont = () =>
  getComputedStyle(document.documentElement).getPropertyValue("--mono").trim() ||
  "Menlo, monospace";
