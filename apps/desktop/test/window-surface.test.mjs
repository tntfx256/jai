import test from "node:test";
import assert from "node:assert/strict";
import {
  createWindowSurface,
  isWindowTheme,
  supportsWindowsMica,
  windowBackgroundColor,
  windowSurfaceFor,
} from "../src/window-surface.ts";

function fixture(
  platform = "darwin",
  initial = { dark: false, reduceTransparency: false, increaseContrast: false },
  osRelease = "",
) {
  const display = { ...initial };
  const calls = [];
  const surface = createWindowSurface({
    platform,
    osRelease,
    read: () => display,
    setBackgroundColor: (value) => calls.push(["background", value]),
    setVibrancy: (value) => calls.push(["vibrancy", value]),
    setBackgroundMaterial: (value) => calls.push(["material", value]),
    publish: (value) => calls.push(["page", value]),
  });
  return { display, calls, surface };
}

test("Mac starts vibrant regardless of theme; repeated display reads do nothing", () => {
  const { calls, surface } = fixture();
  assert.equal(surface.current(), "vibrant");
  surface.refresh();
  surface.refresh();
  assert.deepEqual(calls, []);
});

test("either Mac accessibility setting makes the window solid, even when both were enabled", () => {
  const { display, calls, surface } = fixture();
  display.dark = true;
  display.reduceTransparency = true;
  surface.refresh();
  display.increaseContrast = true;
  display.reduceTransparency = false;
  surface.refresh();
  assert.equal(surface.current(), "solid");
  assert.deepEqual(calls, [
    ["background", "#272728"],
    ["vibrancy", null],
    ["page", "solid"],
  ]);
  display.increaseContrast = false;
  surface.refresh();
  assert.equal(surface.current(), "vibrant");
  assert.deepEqual(calls.slice(-3), [
    ["background", "#00000000"],
    ["vibrancy", "sidebar"],
    ["page", "vibrant"],
  ]);
});

test("Windows 11 22H2+ uses Mica and follows OS transparency and contrast settings", () => {
  assert.equal(supportsWindowsMica("10.0.22621"), true);
  assert.equal(supportsWindowsMica("10.0.26100"), true);
  assert.equal(supportsWindowsMica("11.0.0"), true);
  assert.equal(supportsWindowsMica("10.0.22000"), false);
  assert.equal(supportsWindowsMica("10.0.19045"), false);
  assert.equal(supportsWindowsMica(""), false);

  const { display, calls, surface } = fixture(
    "win32",
    { dark: false, reduceTransparency: false, increaseContrast: false },
    "10.0.22621",
  );
  assert.equal(surface.current(), "vibrant");
  display.dark = true;
  display.reduceTransparency = true;
  surface.refresh();
  assert.equal(surface.current(), "solid");
  assert.deepEqual(calls, [
    ["background", "#272728"],
    ["material", "none"],
    ["page", "solid"],
  ]);
  display.reduceTransparency = false;
  surface.refresh();
  assert.equal(surface.current(), "vibrant");
  assert.deepEqual(calls.slice(-3), [
    ["background", "#00000000"],
    ["material", "mica"],
    ["page", "vibrant"],
  ]);
});

test("solid windows follow dark/light backing color; vibrant windows use transparent backing", () => {
  assert.equal(
    windowSurfaceFor("darwin", {
      dark: true,
      reduceTransparency: false,
      increaseContrast: false,
    }),
    "vibrant",
  );
  assert.equal(
    windowSurfaceFor(
      "win32",
      {
        dark: true,
        reduceTransparency: false,
        increaseContrast: false,
      },
      "10.0.22621",
    ),
    "vibrant",
  );
  assert.equal(
    windowBackgroundColor("darwin", {
      dark: true,
      reduceTransparency: false,
      increaseContrast: false,
    }),
    "#00000000",
  );
  assert.equal(
    windowBackgroundColor("darwin", {
      dark: true,
      reduceTransparency: true,
      increaseContrast: false,
    }),
    "#272728",
  );
  assert.equal(
    windowBackgroundColor("darwin", {
      dark: false,
      reduceTransparency: true,
      increaseContrast: false,
    }),
    "#ecebe9",
  );
});

test("older Windows and Linux remain solid regardless of accessibility flags", () => {
  for (const [platform, osRelease] of [
    ["linux", "6.8.0"],
    ["win32", "10.0.19045"],
    ["win32", "10.0.22000"],
  ]) {
    const { display, calls, surface } = fixture(platform, undefined, osRelease);
    assert.equal(surface.current(), "solid");
    display.dark = true;
    surface.refresh();
    assert.equal(surface.current(), "solid");
    assert.deepEqual(calls, [["background", "#272728"]]);
  }
  for (const value of ["system", "light", "dark"]) assert.equal(isWindowTheme(value), true);
  for (const value of ["vibrant", undefined, null, {}]) assert.equal(isWindowTheme(value), false);
});

test("initial display seeds the surface without double-reading before refresh", () => {
  let reads = 0;
  const calls = [];
  const initial = { dark: false, reduceTransparency: false, increaseContrast: false };
  const surface = createWindowSurface({
    platform: "darwin",
    initial,
    read: () => {
      reads++;
      return { dark: true, reduceTransparency: true, increaseContrast: false };
    },
    setBackgroundColor: (value) => calls.push(["background", value]),
    setVibrancy: (value) => calls.push(["vibrancy", value]),
    publish: (value) => calls.push(["page", value]),
  });
  assert.equal(reads, 0);
  assert.equal(surface.current(), "vibrant");
  surface.refresh();
  assert.equal(reads, 1);
  assert.deepEqual(calls, [
    ["background", "#272728"],
    ["vibrancy", null],
    ["page", "solid"],
  ]);
});

test("solid native backing follows the resolved custom palette and restores system contrast", () => {
  const { display, calls, surface } = fixture("darwin", {
    dark: false,
    reduceTransparency: true,
    increaseContrast: false,
  });
  display.themeGround = { light: "#eef4f0", dark: "#182c20" };
  surface.refresh();
  display.dark = true;
  surface.refresh();
  display.increaseContrast = true;
  surface.refresh();
  display.increaseContrast = false;
  surface.refresh();
  display.themeGround = undefined;
  surface.refresh();
  assert.deepEqual(calls, [
    ["background", "#eef4f0"],
    ["background", "#182c20"],
    ["background", "#272728"],
    ["background", "#182c20"],
    ["background", "#272728"],
  ]);
  assert.equal(surface.current(), "solid");
});
