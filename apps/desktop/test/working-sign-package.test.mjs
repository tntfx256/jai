// @jai/working-sign is JAI's face and the line it leads (docs/mobile-step-3-plan.md, P4b-0): the Mac's transcript and the phone's chat draw
// the same one. The Mac's old paths re-export it, its stylesheet is its own file that both builds append, and the pure helpers the phone's
// chat needs (streaming markdown, safe links) live in @jai/chat-state.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { root } from "../scripts/phone-node-surface.mjs";

const read = (...parts) => readFileSync(join(root, ...parts), "utf8");
const importsOf = (text) =>
  [...text.matchAll(/^(?:import|export)\b[^"';]*?from\s*"([^"]+)"|^import\s*"([^"]+)"/gm)].map(
    (match) => match[1] ?? match[2],
  );

test("working-sign is its files, and imports only itself, @jai/plugin-api, lucide-react and react", () => {
  const src = join(root, "packages/working-sign/src");
  assert.deepEqual(readdirSync(src).sort(), ["jai-face.tsx", "tool-info.tsx", "working-sign.css"]);
  for (const file of ["jai-face.tsx", "tool-info.tsx"])
    for (const name of importsOf(read("packages/working-sign/src", file)))
      assert.ok(
        name.startsWith("./") ||
          name.startsWith("@jai/plugin-api/") ||
          name === "lucide-react" ||
          name === "react",
        `${file} imports ${name}`,
      );
});

test("the working line's stylesheet is its own file, not duplicated in app feature styles, and the Mac's build appends it", () => {
  const css = read("packages/working-sign/src/working-sign.css");
  for (const rule of [".wk-line", ".wk-text", ".jf-stack", ".jf[data-still] *", "@keyframes jf-in"])
    assert.ok(css.includes(rule), `working-sign.css lacks ${rule}`);
  const styles = "apps/desktop/renderer/src/mac/styles";
  const layout = readdirSync(join(root, styles))
    .filter((name) => name.endsWith(".css"))
    .map((name) => read(styles, name))
    .join("\n");
  assert.doesNotMatch(layout, /^\.wk-line \{/m, "the working line's rules are in two places");
  assert.doesNotMatch(layout, /^\.jf-stack \{/m);
  assert.match(read("apps/desktop/renderer/bundle.mjs"), /@jai\/working-sign\/working-sign\.css/);
});

test("the Mac's old paths re-export what moved", () => {
  const at = (name) => read("apps/desktop/renderer/src/mac", name);
  assert.match(at("JaiFace.tsx"), /export \* from "@jai\/working-sign\/jai-face"/);
  assert.match(at("links.ts"), /export \* from "@jai\/chat-state\/links"/);
  assert.match(at("streamingMarkdown.ts"), /export \* from "@jai\/chat-state\/streaming-markdown"/);
  assert.match(at("ToolActivity.tsx"), /@jai\/working-sign\/tool-info/);
});

test("the pure helpers in chat-state import nothing", () => {
  for (const file of ["links.ts", "streaming-markdown.ts"])
    assert.deepEqual(importsOf(read("packages/chat-state/src", file)), [], file);
});
