// Synthetic packaged plugin. It uses the stable runtime contract, rather than implementing the transport itself.
await new Promise((resolve) => setTimeout(resolve, 20));
const text = (value) => typeof value === "string";
export const activate = () => ({
  version: 1,
  hostMethods: ["host.read"],
  methods: {
    "model.send": {
      args: text,
      result: text,
      event: text,
      async run(query, { host, emit }) {
        await emit(await host.call("host.read", query));
        return "complete";
      },
    },
  },
});
