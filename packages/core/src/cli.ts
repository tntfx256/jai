#!/usr/bin/env node
import { openRuntime } from "./runtime.ts";
import { profileArgument, serve } from "./serve.ts";
if (process.versions.node !== "26.15.1") {
  console.error("Install Node 26.15.1 to run JAI Core.");
  process.exit(1);
}
try {
  const profile = profileArgument(process.argv.slice(2));
  await serve(() => openRuntime({ profile }));
} catch {
  console.error("JAI Core could not start. Check the profile and Node version.");
  process.exitCode = 1;
}
