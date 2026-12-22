import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const markdown = (dir) =>
  existsSync(dir)
    ? readdirSync(dir, { recursive: true })
        .filter((name) => name.endsWith(".md"))
        .map((name) => join(dir, name))
    : [];
const publicDocs = markdown(join(root, "docs/public"));
const pages = [
  ...publicDocs,
  ...markdown(join(root, ".agents/skills")),
  ...readdirSync(root)
    .filter((name) => name.endsWith(".md"))
    .map((name) => join(root, name)),
];
const links = (page) =>
  [...readFileSync(page, "utf8").matchAll(/\]\(([^)\s]+)\)/g)]
    .map((match) => match[1].split("#")[0])
    .filter((target) => target && !/^[a-z]+:/i.test(target))
    .map((target) => resolve(dirname(page), target));

test("every relative link in the docs resolves", () => {
  const broken = pages.flatMap((page) =>
    links(page)
      .filter((target) => !existsSync(target))
      .map((target) => `${relative(root, page)} -> ${relative(root, target)}`),
  );
  assert.deepEqual(broken, []);
});

test("every public doc is reachable from the documentation index", () => {
  const seen = new Set([join(root, "docs/public/README.md")]);
  for (const page of seen)
    for (const target of links(page)) if (publicDocs.includes(target)) seen.add(target);
  assert.deepEqual(
    publicDocs.filter((page) => !seen.has(page)).map((page) => relative(root, page)),
    [],
  );
});

test("every root pnpm script named in the docs exists", () => {
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const builtin = new Set(["install", "exec", "add", "dlx", "audit"]);
  const missing = pages.flatMap((page) =>
    [...readFileSync(page, "utf8").matchAll(/(?:^|`)pnpm ([a-z][\w:-]*)/gm)]
      .map((match) => match[1])
      .filter((name) => !builtin.has(name) && !scripts[name])
      .map((name) => `${relative(root, page)}: pnpm ${name}`),
  );
  assert.deepEqual(missing, []);
});
