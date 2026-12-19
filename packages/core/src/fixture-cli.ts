#!/usr/bin/env node
import { fixtureRuntime } from "./fixture.ts";
import { profileArgument, serve } from "./serve.ts";
try {
  const profile = profileArgument(process.argv.slice(2));
  await serve(() => fixtureRuntime(profile));
} catch {
  console.error("JAI Core fixture could not start.");
  process.exitCode = 1;
}
