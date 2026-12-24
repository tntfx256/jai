# What every plugin gets

These work the same for every kind of plugin. What a kind adds is on [Write a plugin](write-a-plugin.md) and [Plugin packages](plugins.md).

## Calls to JAI

JAI calls your methods with `run(args, context)`. `context.host.call(name, args)` calls JAI back. Name each call you use in `hostMethods`, or it is refused:

```js
export const activate = () => ({
  version: 1,
  hostMethods: ["secrets.get"],
  methods: {
    "logger.usage": {
      args: () => true,
      result: () => true,
      run: async (_args, { host }) => {
        const token = await host.call("secrets.get", { key: "token" });
        if (token === null) return { bytes: 0, days: 0 };
        // Use the token.
        return { bytes: 0, days: 0 };
      },
    },
  },
});
```

`context.host` works only until `run` finishes or JAI stops the call. `activate` has no `host`, so read a key when you are called, not while you load.

## Keys

| Call             | Arguments        | Answer               |
| ---------------- | ---------------- | -------------------- |
| `secrets.get`    | `{ key }`        | the text, or `null`  |
| `secrets.set`    | `{ key, value }` | `null` when it is in |
| `secrets.delete` | `{ key }`        | `null`               |

- `key` is a name you choose: up to 128 letters, digits and `. _ : / -`, starting with a letter or digit. `value` is text of 16 KB at most.
- JAI encrypts the value with the Mac's secure storage. It asks the person nothing, since a plugin reaches only its own keys: the same name in another plugin is another key.
- Keys stay through restarts, updates and turning the plugin off. **Delete Data** removes them. The same plugin from another publisher, or from a file, starts without them.
- JAI does not hide a key from your own process, so do not print it: it would show in the [developer log](write-a-plugin.md#if-it-does-not-work).

A failed call throws an error with a `code`:

| `code`                   | Meaning                                                                             |
| ------------------------ | ----------------------------------------------------------------------------------- |
| `INVALID_ARGUMENT`       | A wrong name, or a value that is too long                                           |
| `CANCELLED`              | The call it belongs to has ended                                                    |
| `PERMISSION_DENIED`      | The call is not one of yours, or the plugin was turned off, changed or withdrawn    |
| `CAPABILITY_UNAVAILABLE` | Secure storage can't be used now                                                    |
| `OUTCOME_UNKNOWN`        | JAI can't say whether the key was saved or deleted. Read it before you try it again |

## Files

The plugin starts in a folder of its own, which is also its `HOME`. Keep your files there: use a relative path, or `process.cwd()`. **Delete Data** removes the folder. **Go Back** restores it only when the newer version declared that it changes the data, under `migrations` in the manifest.

## What you print

JAI shows it to you for a plugin installed from a file or a folder, and throws it away for one from the Marketplace. See [If it does not work](write-a-plugin.md#if-it-does-not-work).
