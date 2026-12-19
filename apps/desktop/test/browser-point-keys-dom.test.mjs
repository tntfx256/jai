import test, { after } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

const { keyIsTheirs } = await load("BrowserHost");
after(() => stopEsbuild());

// While pointing, the pane's Esc, Return and ↑ ↓ are pointing's unless what has the keyboard owns them.
const focus = (html, selector) => {
  document.body.innerHTML = html;
  const at = document.querySelector(selector);
  at.focus();
  assert.equal(document.activeElement, at, `${selector} has the keyboard`);
};

test("the pointer button keeps the keyboard after a click: Return there picks, it is not the button's", () => {
  focus('<button class="br-btn br-point" aria-pressed="true">Point</button>', ".br-point");
  for (const key of ["enter", "escape", "up", "down"]) assert.equal(keyIsTheirs(key), false, key);
});

test("a field, a button or link (Return), and an open dialog, menu or list keep their keys", () => {
  focus("<textarea></textarea>", "textarea");
  assert.equal(keyIsTheirs("escape"), true);
  focus("<button>Send</button>", "button");
  assert.equal(keyIsTheirs("enter"), true);
  assert.equal(keyIsTheirs("escape"), false);
  focus('<div role="dialog"><button>OK</button></div>', "button");
  assert.equal(keyIsTheirs("escape"), true);
  focus('<div role="listbox" tabindex="0"></div>', "[role=listbox]");
  assert.equal(keyIsTheirs("down"), true);
  document.body.innerHTML = "";
  assert.equal(keyIsTheirs("enter"), false);
});
