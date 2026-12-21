import assert from "node:assert/strict";
import { RpcPeer } from "../src/rpc.ts";
import { nodeChildTransport } from "../src/node-transport.ts";
const { identity } = JSON.parse(process.argv[2]);
const text = (value) => typeof value === "string";
const method = { args: text, result: text, event: text };
let peer;
peer = new RpcPeer({
  transport: nodeChildTransport(),
  identity,
  outbound: new Map([["host.read", method]]),
  inbound: new Map([
    [
      "model.send",
      {
        ...method,
        run: async (value, { emit }) => {
          assert.equal(process.env.JAI_TEST_SECRET, undefined);
          assert.equal(process.env.NODE_OPTIONS, undefined);
          const answer = await peer.call("host.read", value, { handle: "fixture-handle" });
          await emit(answer);
          return "complete";
        },
      },
    ],
  ]),
  onProtocolFault: () => process.exit(1),
});
