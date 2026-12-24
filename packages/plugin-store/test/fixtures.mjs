import { AGENT_PLUGINS_SCHEMA } from "@jai/plugin-api/marketplace";

export const options = { apiVersion: "1.1.0" };
export const namespace = "io.tntfx.jai";
export const json = (value) => Buffer.from(JSON.stringify(value));
export function fixture() {
  return {
    $schema: AGENT_PLUGINS_SCHEMA,
    name: "context",
    version: "1.0.0",
    extensions: {
      [namespace]: {
        id: "example/context",
        version: "1.0.0",
        apiVersion: "^1.0.0",
        label: "Context",
        line: "Chat context",
        publisher: "Example",
        kinds: ["context"],
        choices: [{ kind: "context", tag: "example@1" }],
        routes: [],
        accountPrefix: null,
        things: [],
        hosts: [],
        programs: [],
        operations: [],
        settings: [{ id: "enabled", type: "boolean", packSettable: true }],
        where: "both",
        entry: namespace + "/entry.mjs",
        assets: [],
        migrations: [],
      },
    },
  };
}
export function fixtureFiles(raw = fixture()) {
  return new Map([
    ["plugin.json", json(raw)],
    [namespace + "/entry.mjs", Buffer.from("export function activate(services, api) {}")],
  ]);
}
