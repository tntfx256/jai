import test from "node:test";
import assert from "node:assert/strict";
import "./fixtures/dom.mjs";
import {
  blend,
  cornerColours,
  innerRadius,
  parseColour,
  reachesBottom,
} from "../renderer/src/mac/browserCorners.ts";

// What the pane reads off its own page to say how round the bottom of the page's view is and in what colours it is drawn.

test("a colour is read in the forms the browser and the style sheets give it, and nothing else", () => {
  assert.deepEqual(parseColour("#f6f6f7"), [246, 246, 247, 1]);
  assert.deepEqual(parseColour("#FFF"), [255, 255, 255, 1]);
  assert.deepEqual(parseColour("rgb(246, 246, 247)"), [246, 246, 247, 1]);
  assert.deepEqual(parseColour("rgba(0, 0, 0, 0.1)"), [0, 0, 0, 0.1]);
  assert.deepEqual(parseColour("rgba(255,255,255,.1)"), [255, 255, 255, 0.1]);
  assert.deepEqual(parseColour("rgb(0 0 0 / 0.1)"), [0, 0, 0, 0.1]);
  for (const other of [
    "",
    "red",
    "transparent",
    "color(srgb 1 1 1)",
    "rgb(300, 0, 0)",
    "#12345",
    "rgba(0, 0, 0, 2)",
    "url(x)",
  ])
    assert.equal(parseColour(other), null, other);
});

test("the hairline is its translucent colour put over the ground, opaque, as it looks on the toolbar", () => {
  assert.equal(blend("rgba(0, 0, 0, 0.1)", "#f6f6f7"), "#ddddde");
  assert.equal(blend("rgba(255, 255, 255, 0.1)", "#2f2f30"), "#444445");
  assert.equal(blend("rgb(1, 2, 3)", "#ffffff"), "#010203");
  assert.equal(blend("rgba(0, 0, 0, 0)", "#123456"), "#123456");
  assert.equal(blend("red", "#ffffff"), undefined);
  assert.equal(
    blend("rgba(0, 0, 0, 0.1)", "rgba(0, 0, 0, 0.5)"),
    undefined,
    "the ground must be opaque",
  );
});

const style = (css) => {
  const element = document.createElement("style");
  element.textContent = css;
  document.head.appendChild(element);
  return () => element.remove();
};

test("the colours come from the theme's tokens, and none is made up when they are missing", () => {
  assert.equal(cornerColours(), null, "no tokens");
  const remove = style(":root{--card:#2f2f30;--line:rgba(255,255,255,.1)}");
  try {
    assert.deepEqual(cornerColours(), { ground: "#2f2f30", hairline: "#444445" });
  } finally {
    remove();
  }
  const half = style(":root{--card:#2f2f30}");
  try {
    assert.equal(cornerColours(), null, "a ground without a hairline is no pair");
  } finally {
    half();
  }
});

function pane({ tail = false, container = true } = {}) {
  document.body.innerHTML = "";
  const box = document.createElement("section");
  if (container) box.className = "ws-inspector-body";
  box.style.borderBottomLeftRadius = "8px";
  box.innerHTML = `<section class="br-pane"><div class="br-toolbar"></div><div class="br-page"><div class="br-slot"></div></div>${tail ? '<div class="br-strip br-notice"></div>' : ""}</section>`;
  document.body.appendChild(box);
  return { box, slot: box.querySelector(".br-slot") };
}

test("the page reaches the container's bottom when nothing is drawn under it", () => {
  assert.equal(reachesBottom(pane().slot), true);
  assert.equal(reachesBottom(pane({ tail: true }).slot), false, "a notice or the pointer's strip");
  assert.equal(reachesBottom(null), false);
  assert.equal(reachesBottom(document.createElement("div")), false, "not in a pane");
});

test("the container's inner radius is its radius less the hairline, and none without a rounded container", () => {
  assert.equal(innerRadius(pane().box), 7);
  const square = pane().box;
  square.style.borderBottomLeftRadius = "0px";
  assert.equal(innerRadius(square), 0);
  square.style.borderBottomLeftRadius = "1px";
  assert.equal(innerRadius(square), 0, "less the hairline there is nothing left");
  square.style.borderBottomLeftRadius = "50%";
  assert.equal(innerRadius(square), 0, "only a length is a radius here");
  assert.equal(innerRadius(null), 0);
});
