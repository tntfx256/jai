import { approvalDigest } from "../src/planner.ts";
import { createFixture, installPlan } from "./lifecycle-fixture.mjs";

const [profile, crash] = process.argv.slice(2);
const fixture = await createFixture(profile, (phase) => {
  if (phase === crash) process.kill(process.pid, "SIGKILL");
});
const plan = await installPlan(fixture);
await fixture.lifecycle.execute(plan, approvalDigest(plan));
fixture.ledger.close();
fixture.host.close();
