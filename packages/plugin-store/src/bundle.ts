import { isBuiltin } from "node:module";
import { parse } from "acorn";
import { full } from "acorn-walk";
import { decodeUtf8 } from "./json.ts";

/** The parser's own errors can repeat a name from the file, which is a stranger's words, so only the place is said. */
function parseModule(source: string) {
  try {
    return parse(source, { ecmaVersion: "latest", sourceType: "module" });
  } catch (error) {
    const { line, column } = (error as { loc?: { line: number; column: number } }).loc ?? {};
    throw new Error(
      `Bundle is not valid JavaScript${line === undefined ? "" : `, at line ${line}, column ${column! + 1}`}`,
    );
  }
}
/** Package hygiene; this does not restrict the permissions of running JavaScript. */
export function checkBundle(bytes: Uint8Array): void {
  const source = decodeUtf8(bytes, 16 * 1024 * 1024);
  const program = parseModule(source);
  function checkImport(node: { type: string; value?: unknown }) {
    if (
      node.type !== "Literal" ||
      typeof node.value !== "string" ||
      !node.value.startsWith("node:") ||
      !isBuiltin(node.value)
    )
      throw new Error("Bundle imports must use literal node: built-in specifiers");
  }
  let exportsActivate = false;
  full(program, (node) => {
    if (node.type === "ImportDeclaration" || node.type === "ExportAllDeclaration")
      checkImport(node.source);
    if (node.type === "ImportExpression") checkImport(node.source);
    if (node.type === "ExportNamedDeclaration") {
      if (node.source) checkImport(node.source);
      if (
        node.declaration?.type === "FunctionDeclaration" &&
        node.declaration.id?.name === "activate"
      )
        exportsActivate = true;
      if (
        node.declaration?.type === "VariableDeclaration" &&
        node.declaration.declarations.some(
          (declaration) =>
            declaration.id.type === "Identifier" && declaration.id.name === "activate",
        )
      )
        exportsActivate = true;
      if (
        node.specifiers.some(
          (specifier) =>
            specifier.exported.type === "Identifier" && specifier.exported.name === "activate",
        )
      )
        exportsActivate = true;
    }
    if (node.type === "Identifier" && ["require", "createRequire", "dlopen"].includes(node.name))
      throw new Error("Unsupported module-loading idiom");
    if (node.type === "MemberExpression") {
      const property = node.property;
      if (
        (property.type === "Identifier" &&
          ["require", "createRequire", "dlopen"].includes(property.name)) ||
        (property.type === "Literal" &&
          ["require", "createRequire", "dlopen"].includes(String(property.value)))
      )
        throw new Error("Unsupported module-loading idiom");
    }
    // acorn-walk skips non-computed property and import names when walking a binding.
    if (
      node.type === "ImportSpecifier" &&
      node.imported.type === "Identifier" &&
      ["createRequire", "dlopen", "require"].includes(node.imported.name)
    )
      throw new Error("Unsupported module-loading idiom");
  });
  if (!exportsActivate) throw new Error("Bundle must export activate");
}
