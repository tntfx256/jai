// What the Browser pane reads off its own page to say how the bottom of the page's native view is drawn. The view is square (Electron rounds
// all four corners of a view or none), so the main process puts two small views over its bottom corners, painting the ground outside the
// container's arc and the container's hairline on it (browser-corners.ts there). The pane says how round, and in what two colours.

type Rgba = [number, number, number, number];

/** A colour as a style sheet or the browser writes it: #rgb, #rrggbb, rgb() or rgba() with commas or spaces. Anything else is null. */
export function parseColour(text: string): Rgba | null {
  const value = text.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value);
  if (hex) {
    const digits =
      hex[1].length === 3 ? [...hex[1]].map((digit) => digit + digit) : hex[1].match(/../g)!;
    const [r, g, b] = digits.map((pair) => parseInt(pair, 16));
    return [r, g, b, 1];
  }
  const fn =
    /^rgba?\(\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*[,\s]\s*(\d{1,3})\s*(?:[,/]\s*(\d*\.?\d+)\s*)?\)$/i.exec(
      value,
    );
  if (!fn) return null;
  const [r, g, b] = [fn[1], fn[2], fn[3]].map(Number);
  const a = fn[4] === undefined ? 1 : Number(fn[4]);
  return r > 255 || g > 255 || b > 255 || a > 1 ? null : [r, g, b, a];
}

const hex = (r: number, g: number, b: number) =>
  "#" + [r, g, b].map((part) => Math.round(part).toString(16).padStart(2, "0")).join("");

/** `top` (translucent) put over `under` (opaque) as an opaque #rrggbb, or undefined when either is not a colour or `under` is not opaque. */
export function blend(top: string, under: string): string | undefined {
  const above = parseColour(top);
  const below = parseColour(under);
  if (!above || !below || below[3] !== 1) return undefined;
  const [r, g, b, a] = above;
  return hex(r * a + below[0] * (1 - a), g * a + below[1] * (1 - a), b * a + below[2] * (1 - a));
}

/** The container's inner corner radius: its own, less the 1 px hairline drawn inside it. 0 where it is square or not a length. */
export function innerRadius(container: Element | null): number {
  if (!container) return 0;
  const radius = getComputedStyle(container).borderBottomLeftRadius;
  return radius.endsWith("px") && parseFloat(radius) > 1 ? parseFloat(radius) - 1 : 0;
}

/** Whether the page is the last thing in its pane: no notice, pointer or other strip is drawn under it, so its bottom is the container's. */
export function reachesBottom(slot: Element | null): boolean {
  const page = slot?.closest(".br-page");
  return Boolean(
    page && page.parentElement?.matches(".br-pane") && page.parentElement.lastElementChild === page,
  );
}

/** The ground the container sits on (`--card`) and the hairline over it (`--line`, translucent, put over it), as plain #rrggbb; null if the tokens are not there. */
export function cornerColours(): { ground: string; hairline: string } | null {
  const probe = document.createElement("div");
  probe.style.cssText = "position:fixed;width:0;height:0";
  document.body.appendChild(probe);
  const read = (token: string) => {
    probe.style.background = `var(${token})`;
    return getComputedStyle(probe).backgroundColor;
  };
  const ground = read("--card");
  const line = read("--line");
  probe.remove();
  const solid = parseColour(ground);
  const hairline = solid && blend(line, ground);
  return solid && hairline ? { ground: hex(solid[0], solid[1], solid[2]), hairline } : null;
}
