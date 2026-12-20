const text = (value) => typeof value === "string";
export default {
  version: 1,
  hostMethods: ["host.read"],
  methods: {
    "model.send": {
      args: text,
      result: text,
      event: text,
      async run(value, { emit, host }) {
        await emit(await host.call("host.read", value));
        return "complete";
      },
    },
  },
};
