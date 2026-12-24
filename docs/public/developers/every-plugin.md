# What every plugin gets

These work the same for every kind of plugin. What a kind adds is on [Write a plugin](write-a-plugin.md), [Write a Logger](logger-plugin.md) and [Plugin packages](plugins.md).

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

JAI stops a method after 30 seconds, unless its interface sets another limit. If yours needs more than 30 seconds, also set `timeoutMs` beside `run`: the shorter of the two counts.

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
| `id`           | The name you read it by: up to 128 letters, digits and `. _ -`, starting with a letter or digit                        |
| `type`         | `string`, `number`, `boolean` for a switch, or `secret` for a key                                                      |
| `packSettable` | Whether a pack may set it. Never for a `secret`                                                                        |
| `title`        | The label, 60 characters at most. Without it the form shows the `id`                                                   |
| `help`         | One line under the label, 300 characters at most                                                                       |
| `choices`      | The only values a `string` or `number` can have, 64 at most, shown as a list                                           |
| `default`      | What you get until the person chooses. Not for a `secret`                                                              |
| `needed`       | You can't work without it. JAI says "Needs a key" or "Needs a setting". Not for a `boolean` or together with `default` |

`settings.get` takes `null` and gives every value except the keys, such as `{ "region": "eu" }`. A value the person did not set, or cleared, is its `default`, `false` for a switch, or `null`. A value your new version no longer allows counts as not set. Read a key with `secrets.get` and the setting's `id`:

```js
const { region } = await host.call("settings.get", null);
const token = await host.call("secrets.get", { key: "token" });
```

- A change counts from your next call. JAI does not restart the plugin.
- A needed setting can still be empty when JAI calls you. Do what you can without it, or throw if you can do nothing. A [Logger](logger-plugin.md) does not throw.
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

A failed call, also `settings.get`, throws an error with a `code`:

| `code`                   | Meaning                                                                                                                  |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------ |
| `INVALID_ARGUMENT`       | A call that is not in `hostMethods`, a wrong name, or a value that is too long                                           |
| `CANCELLED`              | You called after `run` had finished or JAI had stopped it                                                                |
| `PERMISSION_DENIED`      | The plugin has no such call, or it was turned off, changed or withdrawn                                                  |
| `CAPABILITY_UNAVAILABLE` | Secure storage can't be used now, or JAI is stopping the plugin                                                          |
| `OUTCOME_UNKNOWN`        | The call was cut off before JAI's answer came, so a key may or may not be saved or deleted. Read it before you try again |
| `BUSY`                   | More than 64 calls are open at once, or a `signIn.finish` is already waiting                                             |

## Sign-in

If your service has accounts, declare a sign-in in the manifest:

```json
"signIn": { "title": "Example account", "help": "The one your team uses.", "needed": true }
```

`help` and `needed` can be left out. JAI then shows the accounts on **Manage**, with buttons to sign in, use another account and sign out. For each button it calls one of these methods, so your plugin must have all four:

| Method            | Arguments | Return                                                                                |
| ----------------- | --------- | ------------------------------------------------------------------------------------- |
| `account.list`    | `null`    | `[{ id, label, inUse }]`, 32 at most, each `id` once                                  |
| `account.signIn`  | `{ id }`  | `null` when it is done. `id` is `null` for a new account, or the one to sign in again |
| `account.use`     | `{ id }`  | `null`. Use this account from now on                                                  |
| `account.signOut` | `{ id }`  | `null`. Tell the service, and forget the account                                      |

`id` is up to 256 characters without control characters, and the person never sees it. `label` is what they see, such as the email address. JAI cuts it at 120 characters and leaves out hidden ones. If a method returns something else than this table says, JAI stops the plugin until JAI starts again.

Inside `account.signIn`, and nowhere else, you can use the browser:

| Call            | Arguments                  | Answer                                      |
| --------------- | -------------------------- | ------------------------------------------- |
| `signIn.begin`  | `null` or `{ host, path }` | `{ redirect, state, verifier, challenge }`  |
| `signIn.finish` | `{ url }`                  | what the service sent back, without `state` |

```js
run: async ({ id }, { host }) => {
  const { redirect, state, verifier, challenge } = await host.call("signIn.begin", null);
  const query = new URLSearchParams({
    client_id: "your-client",
    response_type: "code",
    redirect_uri: redirect,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  });
  const answer = await host.call("signIn.finish", {
    url: `https://login.example.com/authorize?${query}`,
  });
  if (answer.error) throw new Error(`The service said ${answer.error}`);
  const tokens = await trade(answer.code, verifier, redirect); // Your own code.
  await host.call("secrets.set", { account: tokens.user, key: "tokens", value: tokens.text });
  return null;
};
```

- `signIn.begin` listens on this Mac. `redirect` is `http://127.0.0.1:<port>`. With `{ "host": "localhost", "path": "/callback" }` it is `http://localhost:<port>/callback`. The port changes each time.
- `signIn.finish` asks the person, with your plugin's name and the site, then opens the browser and waits. The address must be https, have a site name of only letters, digits, `-` and `.`, and hold the `state` from `signIn.begin`, or JAI answers `INVALID_ARGUMENT`. JAI checks the `state` that comes back.
- The person has five minutes from each `signIn.begin`, also while JAI asks. After that you get `TIMED_OUT`, and `CANCELLED` when they cancel. Let the error through: JAI says the right thing. The whole `account.signIn` may take 11 minutes.
- For a second consent, call both again, after the first is finished. JAI does not ask again for the same site.
- JAI does not see the tokens. Trade the code yourself, check whose account it is, and renew the tokens when you need them.
- Save each key with `account`, the `id` you use for that account. When the person signs out, JAI deletes that account's keys, even if your `account.signOut` fails. From then on `secrets.set` for that account answers `PERMISSION_DENIED`, until the next `account.signIn` saves one. If the person signs in again while an old renewal still runs, that renewal could replace the new key. So before you save a renewed key, read the saved one and check that it is still the one you renewed. `secrets.get` and `secrets.delete` take `account` too.
- Do everything else in `account.signIn` first, and save the keys at the end. A key you saved stays, even if the person cancels after that.
- Name a new account before saving its keys. Write its `id` in your own list, marked as not finished, then the keys, then take the mark away. On a later call, delete the keys of an account that is still marked, but not one that is signing in right now. Never mark an account that is already saved: when the person signs in to it again and stops, its old keys must stay. A sign-in that is stopped then leaves no key that nothing knows of, which would also stop JAI from saying "Needs a sign-in".
- In `account.signIn`, write only the keys of the account that signs in. Your sign-in can write for an account the person signed out, so an old renewal saved there would bring its key back.
- One key holds 16 KB. Save a longer text in several keys: write them under new names, then change one small key that points to them, then delete the old ones. So a stop never leaves half of it.
- A call can be stopped after the service has already changed the pass. Renew in one place for each account, keep the new pass in memory until it is saved, and save it on your next call.
- JAI says "Needs a sign-in" while a needed sign-in has no key saved with `account`.

## Files

The plugin starts in a folder of its own, which is also its `HOME`. Keep your files there: use a relative path, or `process.cwd()`. **Delete Data** removes the folder. **Go Back** restores it only when the newer version declared that it changes the data, under `migrations` in the manifest.

## What you print

JAI shows it to you for a plugin installed from a file or a folder, and throws it away for one from the Marketplace. See [If it does not work](write-a-plugin.md#if-it-does-not-work).
