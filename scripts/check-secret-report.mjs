import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

const [reportFile, sourceDirectory = process.cwd()] = process.argv.slice(2);
if (!reportFile)
  throw Error(
    "Usage: node scripts/check-secret-report.mjs REDACTED_REPORT.json [SOURCE_DIRECTORY]",
  );
const source = path.resolve(sourceDirectory);
const expected = JSON.parse(
  readFileSync(new URL("./secret-fixtures.json", import.meta.url), "utf8"),
);
const report = JSON.parse(readFileSync(reportFile, "utf8"));
if (!Array.isArray(report)) throw Error("Invalid secret scan report.");
const unexpected = [];
for (const finding of report) {
  const file = path.resolve(source, finding.File);
  const relative = path.relative(source, file);
  if (relative.startsWith("..") || path.isAbsolute(relative))
    throw Error("Secret scan reported a path outside the source tree.");
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  const hash = createHash("sha256")
    .update(lines.slice(finding.StartLine - 1, finding.EndLine).join("\n"))
    .digest("hex");
  if (
    !expected.some(
      (entry) =>
        entry.file === relative && entry.rule === finding.RuleID && entry.sourceSha256 === hash,
    )
  )
    unexpected.push(`${finding.RuleID}: ${relative}:${finding.StartLine}`);
}
if (unexpected.length) {
  console.error(`Unreviewed secret scan findings:\n${unexpected.join("\n")}`);
  process.exitCode = 1;
} else console.log(`No unreviewed secret findings (${report.length} reviewed synthetic fixtures).`);
