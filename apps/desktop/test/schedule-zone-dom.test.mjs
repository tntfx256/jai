import test, { after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { stop as stopEsbuild } from "esbuild";
import React from "react";
import dom from "./fixtures/dom.mjs";
import { load } from "./fixtures/renderer-load.mjs";

// The editor's Time zone menu (Schedules.tsx, docs/design/schedules.md "A time zone per schedule") as a person uses it: This Mac first,
// the zones after it, a zone of the schedule's own that the list lacks, and the next runs labelled in this Mac's time.
// The editor is a dialog's content: its title needs the dialog, so both come from one bundle.
const { ScheduleEditor, Dialog } = await load(
  "Schedules",
  "../../../../../packages/ui/src/components/ui/dialog",
);
await stopEsbuild();
after(() => dom.close());
afterEach(() => dom.document.body.replaceChildren());
const h = React.createElement;
const editor = (props) => h(Dialog, { open: true, modal: false }, h(ScheduleEditor, props));

const value = {
  name: "Standup notes",
  task: "List what I merged.",
  kind: "time",
  repeat: "Weekdays",
  time: "09:00",
  timeZone: "",
  macZone: "Europe/Istanbul",
  zones: ["America/New_York", "Europe/Istanbul", "UTC"],
  next: ["Tomorrow 09:00"],
  model: "automatic",
  effort: "",
  folder: "",
  wake: false,
};
const zoneMenu = (container) =>
  [...container.querySelectorAll("label")]
    .find((l) => l.querySelector("span")?.textContent === "Time zone")
    .querySelector("select");

test("This Mac first, then the zones; picking one sends its name", async () => {
  const changes = [];
  const view = await dom.mount(editor({ value, onChange: (p) => changes.push(p) }));
  const menu = zoneMenu(view.container);
  assert.deepEqual(
    [...menu.options].map((o) => [o.value, o.textContent]),
    [
      ["", "This Mac (Istanbul)"],
      ["America/New_York", "America/New York"],
      ["Europe/Istanbul", "Europe/Istanbul"],
      ["UTC", "UTC"],
    ],
  );
  assert.equal(menu.value, "");
  assert.match(view.container.textContent, /Next: Tomorrow 09:00/);
  await dom.run(() => {
    menu.value = "America/New_York";
    menu.dispatchEvent(new dom.win.Event("change", { bubbles: true }));
  });
  assert.deepEqual(changes.at(-1), { timeZone: "America/New_York" });
  await view.unmount();
});

test("a zone the list lacks is shown and chosen; the next runs say they are this Mac's time", async () => {
  const view = await dom.mount(
    editor({
      value: { ...value, timeZone: "Asia/Kolkata", next: ["Today 06:30"], nextHere: true },
      onChange: () => {},
    }),
  );
  const menu = zoneMenu(view.container);
  assert.equal(menu.value, "Asia/Kolkata");
  assert.equal(menu.options[1].value, "Asia/Kolkata");
  assert.match(view.container.textContent, /Next, this Mac’s time: Today 06:30/);
  await view.unmount();
});
