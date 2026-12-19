import test from "node:test";
import assert from "node:assert/strict";
import { frontmatter } from "../../plugins/instructions/src/loaders/files.ts";
import { frontmatterField, skillFrontmatter } from "../src/workspace-knowledge.ts";

const paths = (front) => frontmatter(`---\n${front}\n---\nbody`).paths;

test("paths: a list or a comma-separated string, braces kept whole", () => {
  for (const [front, expected] of [
    ["paths: src/**/*.{ts,tsx}", ["src/**/*.{ts,tsx}"]],
    ['paths: "src/**/*.{ts,tsx}, docs/**"', ["src/**/*.{ts,tsx}", "docs/**"]],
    ["paths: **/*.{ts,tsx}, lib/**", ["**/*.{ts,tsx}", "lib/**"]],
    ["paths: {src,lib}/**", ["{src,lib}/**"]],
    ["paths: [src/**, 'docs/**']", ["src/**", "docs/**"]],
    ['paths: ["*.{ts,tsx}", a]', ["*.{ts,tsx}", "a"]],
    ["paths: [src/{a,b}.ts, c]", ["src/{a,b}.ts", "c"]],
    ["paths: [**/*.ts, **/*.md]", ["**/*.ts", "**/*.md"]],
    ["paths:\n  - **/*.ts\n  - '*.md'", ["**/*.ts", "*.md"]],
    ["paths:\n- a/**\n\n- b/**\nname: x", ["a/**", "b/**"]],
    ["paths:\n  - !dist/**\n  - a", ["!dist/**", "a"]],
    ["paths:\n  - *.{ts,tsx}", ["*.{ts,tsx}"]],
    ["paths: a # b", ["a # b"]],
    ["paths: a, b\ndescription: Use when: x", ["a", "b"]],
    ["paths:", []],
    ["name: x", []],
  ])
    assert.deepEqual(paths(front), expected, front);
});

test("the body follows the frontmatter, and a file without one is all body", () => {
  assert.deepEqual(frontmatter("---\r\npaths: a\r\n---\r\ntext"), { paths: ["a"], body: "text" });
  assert.deepEqual(frontmatter("# no frontmatter"), { paths: [], body: "# no frontmatter" });
});

test("a field reads as before, in valid YAML and in the loose files the line reader took", () => {
  for (const [front, expected] of [
    ["description: Use when asked.", "Use when asked."],
    ["description: Use when: asked", "Use when: asked"],
    ["description: Fix issue #12", "Fix issue #12"],
    ["description: #hashtags", "#hashtags"],
    ['description: "quoted: yes"', "quoted: yes"],
    ["description: 'quoted'", "quoted"],
    ['description: " spaced "', " spaced "],
    ['description: "C:\\Users"', "C:\\Users"],
    ["description: [draft] notes", "[draft] notes"],
    ["description: [a, b]", "[a, b]"],
    ["description: *bold* words", "*bold* words"],
    ["description: &anchor x", "&anchor x"],
    ["description: !important x", "!important x"],
    ["description: >\n  one\n  two\n\n  three\nname: a", "one two three"],
    ["description: |-\n  one\n  two", "one two"],
    ["description: true", "true"],
    ["description: 1.10", "1.10"],
    ["description: null", "null"],
    ["description:", ""],
    ["description: a\nbroken\ndescription: b", "a"],
    ["name: x", undefined],
  ])
    assert.equal(frontmatterField(front, "description"), expected, front);
  assert.equal(frontmatterField(undefined, "name"), undefined);
  assert.equal(skillFrontmatter("---\nname: a\n---\n"), "name: a");
  assert.equal(skillFrontmatter("name: a"), undefined);
});

test("valid YAML the line reader got wrong: a value over several lines, and quote escapes", () => {
  assert.equal(frontmatterField("description: one\n  two", "description"), "one two");
  assert.equal(frontmatterField('description: "say \\"hi\\""', "description"), 'say "hi"');
  assert.equal(frontmatterField("description: 'it''s'", "description"), "it's");
});

test("a block too deeply nested for the YAML parser is still read", () => {
  const front = `description: x\nother: ${"[".repeat(20_000)}`;
  assert.equal(frontmatterField(front, "description"), "x");
});
