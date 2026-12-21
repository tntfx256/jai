import { RpcPeer } from "../src/rpc.ts";
import { nodeChildTransport } from "../src/node-transport.ts";
const { identity } = JSON.parse(process.argv[2]);
const text = (value) => typeof value === "string";
const method = { args: text, result: text };
let previous;
let peer;
peer = new RpcPeer({
  transport: nodeChildTransport(),
  identity,
  outbound: new Map([
    ["host.read", method],
    ["host.write", { ...method, mutates: true }],
    ["nativeModel.write", { ...method, mutates: true }],
  ]),
  inbound: new Map([
    ["runtime.ready", { args: (v) => v === null, result: (v) => v === true, run: () => true }],
    [
      "model.read",
      {
        ...method,
        run: async (value, { handle }) => {
          const result = await peer.call("host.read", value, { handle });
          previous = handle;
          return result;
        },
      },
    ],
    [
      "model.reuse",
      { ...method, run: (value) => peer.call("host.read", value, { handle: previous }) },
    ],
    [
      "model.write",
      {
        ...method,
        mutates: true,
        run: (value, { handle }) => peer.call("host.write", value, { handle }),
      },
    ],
    ["model.crash", { ...method, run: () => process.exit(1) }],
    [
      "provider.send",
      {
        ...method,
        event: text,
        run: async (value, { handle, emit }) => {
          await emit("before reverse");
          try {
            return await peer.call("nativeModel.write", value, { handle });
          } catch {
            // A child can catch a refused service and still return a valid outbound result.
            return "refused";
          }
        },
      },
    ],
  ]),
  onProtocolFault: () => process.exit(1),
});
