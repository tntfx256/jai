# What every plugin gets

These work the same for every kind of plugin. What a kind adds is on [Write a plugin](write-a-plugin.md) and [Plugin packages](plugins.md).

## Calls to JAI

JAI calls your methods with `run(args, context)`. `context.host.call(name, args)` calls JAI back. Name each call you use in `hostMethods`, or JAI answers `INVALID_ARGUMENT`:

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

## Settings

Declare what you need under `settings` in the manifest, and set `apiVersion` to `"^1.1.0"`. JAI draws the form, on **Manage**:

```json
"settings": [
  {
    "id": "token",
    "type": "secret",
    "packSettable": false,
    "title": "API key",
    "help": "From your account page.",
    "needed": true
  },
  {
    "id": "region",
    "type": "string",
    "packSettable": true,
    "title": "Region",
    "choices": [
      { "value": "eu", "label": "Europe" },
      { "value": "us", "label": "United States" }
    ],
    "default": "eu"
  }
]
```

| Field          | Meaning                                                                                                                |
| -------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `id`           | The name you read it by                                                                                                |
| `type`         | `string`, `number`, `boolean` for a switch, or `secret` for a key                                                      |
| `packSettable` | Whether a pack may set it. Never for a `secret`                                                                        |
| `title`        | The label, 60 characters at most. Without it the form shows the `id`                                                   |
| `help`         | One line under the label, 300 characters at most                                                                       |
| `choices`      | The only values a `string` or `number` can have, 64 at most, shown as a list                                           |
| `default`      | What you get until the person chooses. Not for a `secret`                                                              |
| `needed`       | You can't work without it. JAI says "Needs a key" or "Needs a setting". Not for a `boolean` or together with `default` |

`settings.get` takes `null` and gives every value except the keys, such as `{ "region": "eu" }`. A value the person did not set is its `default`, `false` for a switch, or `null`. A value your new version no longer allows counts as not set. Read a key with `secrets.get` and the setting's `id`:

```js
const { region } = await host.call("settings.get", null);
const token = await host.call("secrets.get", { key: "token" });
```

- A change counts from your next call. JAI does not restart the plugin.
- A needed setting can still be empty when JAI calls you. Answer without it, or throw.
- The values stay through restarts, updates and **Go Back**. **Delete Data** removes them.
- JAI writes above the form that the words in it are your plugin's, and shows every setting with its help before the install and again when an update changes it.
- Titles, help and labels are plain text on one line. JAI refuses hidden characters and double spaces.
- The key of a model plugin is not in the form. It is under **Connect**, with the account.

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

| `code`                   | Meaning                                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `INVALID_ARGUMENT`       | A call that is not in `hostMethods`, a wrong name, or a value that is too long                                           |
| `CANCELLED`              | You called after `run` had finished or JAI had stopped it                                                                |
| `PERMISSION_DENIED`      | The plugin has no such call, or it was turned off, changed or withdrawn                                                  |
| `CAPABILITY_UNAVAILABLE` | Secure storage can't be used now                                                                                         |
| `OUTCOME_UNKNOWN`        | The call was cut off before JAI's answer came, so a key may or may not be saved or deleted. Read it before you try again |
| `BUSY`                   | More than 64 calls are open at once                                                                                      |

## Files

The plugin starts in a folder of its own, which is also its `HOME`. Keep your files there: use a relative path, or `process.cwd()`. **Delete Data** removes the folder. **Go Back** restores it only when the newer version declared that it changes the data, under `migrations` in the manifest.

## What you print

JAI shows it to you for a plugin installed from a file or a folder, and throws it away for one from the Marketplace. See [If it does not work](write-a-plugin.md#if-it-does-not-work).
