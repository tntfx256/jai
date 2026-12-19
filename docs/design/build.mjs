// Build with Node alone, even outside a JAI checkout. Nothing in this directory
// needs an installed app, the workspace, a bundler, or an npm dependency.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
export function designPage(source = join(here, "src")) {
  const read = (file) => readFileSync(join(source, file), "utf8").trimEnd();
  const files = (dir) =>
    readdirSync(join(source, dir), { recursive: true })
      .sort()
      .map((name) => join(dir, name));
  const css = [...files("styles").filter((name) => name.endsWith(".css")), "viewer.css"]
    .map(read)
    .join("\n")
    .replace(/\n\s*/g, " ");
  const parts = Object.create(null);
  for (const dir of ["parts", "boards"])
    for (const file of files(dir).filter((f) => f.endsWith(".html"))) {
      const [intro, ...entries] = read(file).split(/^<!-- ([\w/-]+) -->$/gm);
      if (intro.trim() || !entries.length) throw Error(`Expected a named drawing in ${file}`);
      for (let i = 0; i < entries.length; i += 2) {
        const name = entries[i];
        if (Object.hasOwn(parts, name)) throw Error(`Duplicate drawing ${name} in ${file}`);
        // Indentation is for the author. Intentional line breaks in content use <br> or &#10;.
        parts[name] = entries[i + 1].trim().replace(/\n */g, "");
      }
    }
  const script = [
    read("routes.js"),
    `const drawings = ${JSON.stringify(parts)};`,
    read("draw.js"),
    read("viewer.js"),
  ].join("\n");
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>JAI</title>
<style>/*\n${read("credits.txt")}\n*/\n${css}</style></head>
<body><div id="root">${read("toolbar.html")}</div>
<script>(() => {\n${script.replace(/<\/script/gi, "<\\/script")}\n})();</script></body></html>\n`;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  writeFileSync(join(here, "index.dc.html"), designPage());
}
