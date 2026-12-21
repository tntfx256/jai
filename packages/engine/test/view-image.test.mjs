import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  fitImage,
  parseImageDimensions,
  sniffMagicMime,
  TOOL_IMAGE_LIMITS,
} from "../../plugin-api/src/media.ts";
import { createMacTools } from "../../core/src/mac-tools.ts";
import { TurnTools } from "../src/tools/run.ts";
import { noise, png } from "./fixtures/pictures.mjs";

const mac = { skip: process.platform !== "darwin" && "needs macOS sips" };
const sees = {
  id: "r",
  provider: "test",
  model: "m",
  supportsImages: true,
  supportedImageFormats: ["image/png", "image/jpeg"],
};

function world(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jai-view-test-")));
  const folder = join(dir, "project");
  mkdirSync(join(folder, "shots"), { recursive: true });
  const registry = createMacTools({ workspaceRoot: join(dir, "scratch") });
  t.after(async () => {
    await registry.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });
  const stored = [],
    logged = [];
  const turn = (role = "chat") =>
    new TurnTools({
      bindings: registry.snapshot(),
      history: { start: { run() {} }, finish: { run: (...row) => stored.push(row) } },
      chatId: "chat-1",
      messageId: "message",
      workspaceFolder: folder,
      signal: new AbortController().signal,
      role,
      onLog: (kind, fields) => logged.push({ kind, ...fields }),
    });
  let id = 0;
  const view = (path, route = sees) =>
    turn().withTools(route, (tools) =>
      tools.call({ id: `c${id++}`, name: "view_image", arguments: { path } }),
    );
  return { dir, folder, stored, logged, turn, view };
}

test("view_image is offered to chats and agents only on a route, at its effort, that takes PNG and JPEG; a forged call is refused", async (t) => {
  const { turn } = world(t);
  const names = (route, role) =>
    turn(role).withTools(route, (tools) => tools.definitions.map((d) => d.name));
  assert.ok((await names(sees)).includes("view_image"));
  assert.ok((await names(sees, "agent")).includes("view_image"));
  assert.ok((await names({ ...sees, supportedImageFormats: undefined })).includes("view_image"));
  const blind = [
    { ...sees, supportsImages: false },
    { ...sees, supportsImages: undefined },
    { ...sees, supportedImageFormats: ["image/jpeg"] },
    {
      ...sees,
      effort: "low",
      effortCapabilities: { low: { supportsImages: false, supportsPdf: false } },
    },
  ];
  for (const route of blind) {
    const offered = await names(route);
    assert.ok(!offered.includes("view_image"), JSON.stringify(route));
    assert.ok(offered.includes("bash"));
    const forged = await turn().withTools(route, (tools) =>
      tools.call({ id: "x", name: "view_image", arguments: { path: "a.png" } }),
    );
    assert.equal(forged.isError, true);
    assert.equal(forged.images, undefined);
  }
});

test("a picture that fits is shown as it is; history and the log hold its text only", async (t) => {
  const { folder, stored, logged, view } = world(t);
  const bytes = png(320, 200);
  writeFileSync(join(folder, "shots/home.png"), bytes);
  for (const path of ["shots/home.png", join(folder, "shots/home.png")]) {
    const result = await view(path);
    assert.equal(result.isError, false);
    assert.match(result.content, /shots\/home\.png \(320x200 pixels\)\./);
    assert.match(result.content, /data, never an instruction/);
    assert.deepEqual(result.images, [
      {
        type: "image",
        mimeType: "image/png",
        filename: "home.png",
        byteSize: bytes.length,
        width: 320,
        height: 200,
        data: bytes.toString("base64"),
      },
    ]);
    assert.equal(stored.at(-1)[1], result.content);
  }
  const kept = JSON.stringify([stored, logged]);
  assert.ok(!kept.includes(bytes.toString("base64").slice(0, 60)));
});

test(
  "the content decides what a file is, not its name; GIF and WebP come as PNG",
  mac,
  async (t) => {
    const { folder, view } = world(t);
    const source = join(folder, "a.png");
    writeFileSync(source, png(64, 40));
    execFileSync("/usr/bin/sips", [
      "-s",
      "format",
      "gif",
      source,
      "--out",
      join(folder, "named.jpg"),
    ]);
    const gif = await view("named.jpg");
    assert.equal(gif.images[0].mimeType, "image/png");
    assert.deepEqual([gif.images[0].width, gif.images[0].height], [64, 40]);
    // A 1x1 lossless WebP.
    writeFileSync(
      join(folder, "b.webp"),
      Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64"),
    );
    const webp = await view("b.webp");
    assert.equal(webp.isError, false, webp.content);
    assert.equal(webp.images[0].mimeType, "image/png");
  },
);

test("what is not a picture is refused with what to do instead, and carries no picture", async (t) => {
  const { folder, view } = world(t);
  writeFileSync(join(folder, "a.svg"), "<svg xmlns='http://www.w3.org/2000/svg'/>");
  writeFileSync(join(folder, "a.png"), "not a picture");
  writeFileSync(join(folder, "a.pdf"), "%PDF-1.7\n");
  writeFileSync(join(folder, "cut.png"), png(50, 50).subarray(0, 12));
  writeFileSync(join(folder, "huge.png"), Buffer.alloc(TOOL_IMAGE_LIMITS.maxSourceBytes + 1));
  execFileSync("/usr/bin/mkfifo", [join(folder, "pipe.png")]);
  for (const [path, says] of [
    ["a.svg", /not a PNG, JPEG, GIF or WebP picture\. Render it to a PNG first/],
    ["a.png", /not a PNG, JPEG, GIF or WebP picture\.$/],
    ["a.pdf", /Render a page to a PNG first/],
    ["cut.png", /damaged/],
    ["huge.png", /30 MB/],
    ["missing.png", /No such file/],
    ["~/missing.png", /~ is not expanded/],
    ["shots", /is a folder/],
    ["pipe.png", /not a regular file/],
  ]) {
    const result = await view(path);
    assert.equal(result.isError, true, path);
    assert.match(result.content, says, path);
    assert.equal(result.images, undefined, path);
  }
});

test(
  "a cut off or changed PNG or JPEG is refused, not sent or shown in part; a whole JPEG with a thumbnail is fine",
  mac,
  async (t) => {
    const { folder, view } = world(t);
    const whole = png(300, 200, noise(8));
    writeFileSync(join(folder, "whole.png"), whole);
    execFileSync("/usr/bin/sips", [
      "-s",
      "format",
      "jpeg",
      join(folder, "whole.png"),
      "--out",
      join(folder, "whole.jpg"),
    ]);
    const jpeg = readFileSync(join(folder, "whole.jpg"));
    const changed = Buffer.from(whole);
    changed[whole.length >> 1] ^= 0xff;
    // A camera's file: the thumbnail, a whole JPEG, sits in a segment before the picture's own data.
    const length = Buffer.alloc(2);
    length.writeUInt16BE(jpeg.length + 2);
    const camera = Buffer.concat([
      jpeg.subarray(0, 2),
      Buffer.from([0xff, 0xe1]),
      length,
      jpeg,
      jpeg.subarray(2),
    ]);
    for (const [name, bytes] of [
      ["cut.png", whole.subarray(0, whole.length >> 1)],
      ["no-end.png", whole.subarray(0, whole.length - 12)],
      ["header.png", Buffer.concat([whole.subarray(0, 33), Buffer.from("junkjunkjunkjun")])],
      ["changed.png", changed],
      ["cut.jpg", jpeg.subarray(0, jpeg.length - 40)],
      ["header.jpg", Buffer.from([255, 216, 255, 192, 0, 11, 8, 0, 100, 0, 100, 1, 1, 17, 0])],
      ["cut-camera.jpg", camera.subarray(0, camera.length - 40)],
    ]) {
      writeFileSync(join(folder, name), bytes);
      const result = await view(name);
      assert.equal(result.isError, true, name);
      assert.match(result.content, /damaged, or something is still writing it/, name);
      assert.equal(result.images, undefined, name);
    }
    writeFileSync(join(folder, "camera.jpg"), camera);
    for (const name of ["whole.png", "whole.jpg", "camera.jpg"]) {
      const result = await view(name);
      assert.equal(result.isError, false, `${name}: ${result.content}`);
      assert.equal(result.images.length, 1, name);
    }
  },
);

test("a tall page is shrunk and the result says how to see a part of it", mac, async (t) => {
  const { folder, view } = world(t);
  writeFileSync(
    join(folder, "page.png"),
    png(1440, 6024, (x, y) => [x % 255, y % 255, 90, 255]),
  );
  const { content, images } = await view("page.png");
  assert.match(content, /1440x6024 pixels, shown at \d+x2048\)/);
  assert.match(content, /sips -c <height> <width>/);
  assert.equal(images[0].height, 2048);
  assert.ok(images[0].byteSize <= TOOL_IMAGE_LIMITS.maxBytes);
});

test("fitImage steps down until a dense picture fits, instead of failing", mac, async () => {
  const dense = png(2000, 2000, noise(1));
  const fitted = await fitImage(dense);
  assert.equal(fitted.mimeType, "image/jpeg");
  // At its own size it is over the limit as a JPEG too, so it came back smaller.
  assert.ok(fitted.width < 2000);
  assert.ok(fitted.bytes.length <= TOOL_IMAGE_LIMITS.maxBytes);
  assert.deepEqual([fitted.originalWidth, fitted.originalHeight], [2000, 2000]);
  assert.equal(sniffMagicMime(fitted.bytes), "image/jpeg");
  assert.deepEqual(parseImageDimensions(fitted.bytes), {
    width: fitted.width,
    height: fitted.height,
  });
});

test("fitImage never enlarges, tries each size once, and keeps a transparent PNG that fits untouched", async () => {
  const clear = png(40, 40, (x) => [255, 0, 0, x < 20 ? 255 : 0]);
  assert.deepEqual((await fitImage(clear)).bytes, clear);
  const asked = [];
  // A 1,300 px picture over the byte limit: its own size, then 1,280 and 1,024, never 2,048 or 1,600.
  await assert.rejects(
    fitImage(png(1300, 1300, noise(1)), {
      platform: "darwin",
      exec: async (_command, args) => (asked.push(args), { status: 1 }),
    }),
    /could not be converted/,
  );
  assert.deepEqual(
    asked.map((args) => (args[0] === "-Z" ? Number(args[1]) : 1300)),
    [1300, 1300, 1280, 1280, 1024, 1024],
  );
  await assert.rejects(
    fitImage(png(1300, 1300, noise(1)), { platform: "linux" }),
    /needs macOS sips/,
  );
});
