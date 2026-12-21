import { migrationFixture } from "./migration-fixture.mjs";
const [profile, phase, operation] = process.argv.slice(2);
const fixture = await migrationFixture(profile, {
  existing: true,
  crashWork: phase === "migration-work-complete",
  fault: (point) => {
    if (point === phase) process.kill(process.pid, "SIGKILL");
  },
});
try {
  await fixture[operation]();
} finally {
  fixture.close();
}
