const text = (value) => typeof value === "string";
export const activate = () => ({
  version: 1,
  hostMethods: ["host.read"],
  methods: {
    "model.send": {
      args: text,
      result: text,
      event: text,
      async run(value, { emit, host }) {
        console.log("printed", value);
        console.error("printed as an error");
        await emit(await host.call("host.read", value));
        return "complete";
      },
    },
  },
});
