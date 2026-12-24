# Write a plugin

This tutorial builds `example/tidy-skills`, a plugin that lists your readable skills by name. It is one JSON file and one JavaScript file, with no build step and no dependencies. Set up the repository first, as in [Development](development.md), because the packager lives there.

## What a plugin can do

A plugin supplies its own implementation of an interface JAI already has. It can't add a new kind of interface.

| Kind                            | Choice tags JAI accepts                                   |
| ------------------------------- | --------------------------------------------------------- |
| Skills                          | `workspace@1`, `workspace@2`                              |
| Instructions                    | `jai@1`, `codex@1`, `claude-code@1`, `gemini-cli@1`       |
| Router                          | `cards@1`, `keywords@1`                                   |
| Context                         | `jai@1`, `claude-code@1`, `codex@1`, or a tag of your own |
| Memory                          | `learned@1` to `learned@4`                                |
| Logger (`logs` in the manifest) | `file@1`                                                  |

Another author can replace five of these: **Context, Memory, Router, Skills and Logger**. Instructions is partly open: your plugin can claim `jai@1` only, because reading the other tools' instruction files is reserved for JAI's own plugin. The Planner interface is fixed: a plugin for it (`organizer` in the manifest) must declare exactly the `planner.read` and `planner.change` operations and works through JAI's Planner services. No other author's Planner plugin has been tried.

JAI refuses to install a plugin that declares something it would never use, and says why: a tool, a `listener`, `channel` or `ui` kind, or a choice tag it has no interface for. The packager refuses the same. A plugin already installed stays.

Two more rules:

- **One plugin is one part.** `kinds` holds exactly one kind. Make a plugin for each part, and a pack to install them together.
- **Names that start with `jai/` are JAI's own.** JAI refuses such a plugin without JAI's signature, also from a file, and does not run one that is already installed. JAI run from source allows it, so you can test a change to JAI's own plugins.

### What a plugin can't change yet

- **Tools.** Only JAI's own tool plugins work, including web search and web pages. You can't add a tool or replace one.
- **Permissions and approvals**, the **interface** and **how JAI stores chats**.
- **Apps built on JAI Core.** Plugins run in the Mac app only.

A provider plugin needs a developer review file before JAI loads it, see [Developer-reviewed providers](development.md#developer-reviewed-providers). The lists come from [`slot-wire.ts`](../../../packages/plugin-api/src/slot-wire.ts), [`context-wire.ts`](../../../packages/plugin-api/src/context-wire.ts) and [`memory-wire.ts`](../../../packages/plugin-api/src/memory-wire.ts).

## 1. Create the files

```
tidy-skills/
  plugin.json
  io.tntfx.jai/entry.mjs
  README.md
```

`plugin.json`:

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "tidy-skills",
  "version": "1.0.0",
  "extensions": {
    "io.tntfx.jai": {
      "id": "example/tidy-skills",
      "version": "1.0.0",
      "apiVersion": "^1.0.0",
      "label": "Tidy Skills",
      "line": "Lists readable skills by name",
      "publisher": "Example",
      "kinds": ["skills"],
      "choices": [{ "kind": "skills", "tag": "workspace@2" }],
      "routes": [],
      "accountPrefix": null,
      "things": [],
      "hosts": [],
      "programs": [],
      "operations": [],
      "settings": [],
      "where": "mac",
      "entry": "io.tntfx.jai/entry.mjs",
      "assets": [],
      "migrations": []
    }
  }
}
```

The `name` must match the part of `id` after the slash, and both `version` fields must match.

`io.tntfx.jai/entry.mjs`:

```js
// No imports: JAI loads this file as it is. Arguments and results are plain JSON.
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const runtime = {
  version: 1,
  hostMethods: [],
  methods: {
    "skills.describe": {
      args: (value) => isObject(value) && typeof value.tag === "string",
      result: isObject,
      // No `search` or `write`, so the manifest needs no operations.
      run: () => ({}),
    },
    "skills.select": {
      args: (value) => isObject(value) && Array.isArray(value.found),
      result: Array.isArray,
      // Return the `source` of each skill to keep, in the order the model should see them.
      run: ({ found }) =>
        found
          .filter((skill) => !skill.error)
          .sort((a, b) => a.name.localeCompare(b.name))
          .map((skill) => skill.source),
    },
  },
};
export const activate = () => runtime;
```

The entry must export `activate` and may import only `node:` modules. To use the helpers in [`@jai/plugin-api`](../../../packages/plugin-api/src/runtime.ts), bundle them into this one file, as [`build-native-tool.mjs`](../../../plugins/jai/build-native-tool.mjs) does.

What each field means, and its limits, is in [Manifest fields](plugins.md#manifest-fields).

## 2. Pack it

From the repository root:

```sh
node scripts/plugin-pack.mjs plugin /absolute/path/tidy-skills /absolute/path/out 1.2.0
```

The last argument is the plugin API version. `out` must not exist yet. It receives `example-tidy-skills-1.0.0.jaiplugin` and `inventory.json`. On a problem the packager prints `Packaging failed:` and the reason, with the field that is wrong.

## 3. Install it locally

Local import is part of the installed-plugin desktop, which needs a Marketplace configuration. For local work, make a throwaway one. Save this as `make-test-config.mjs` outside the repository and run it with `node`:

```js
import { createHash, generateKeyPairSync } from "node:crypto";
import { writeFileSync } from "node:fs";
const key = () => generateKeyPairSync("ed25519").publicKey.export({ format: "der", type: "spki" });
writeFileSync(
  "test-marketplace.json",
  JSON.stringify({
    origin: "https://marketplace.invalid",
    rootPublicKey: key().toString("base64"),
    officialPublisher: {
      id: "example",
      lineage: "example",
      keyIds: [createHash("sha256").update(key()).digest("hex")],
    },
  }),
);
```

Then start JAI with a new profile. Never use your real one:

```sh
JAI_MARKETPLACE_CONFIG=/absolute/path/test-marketplace.json pnpm --filter @jai/desktop build
pnpm --filter @jai/desktop exec electron . --jai-marketplace-config=/absolute/path/test-marketplace.json --user-data-dir=/absolute/path/new-profile
```

In **Plugins…** (the **JAI** menu), choose **Advanced**, then **Import Local Plugin…** and pick the `.jaiplugin` file. While you are still editing, **Link Development Folder…** points at your source folder instead. Review and approve the install. Two plugins can't serve the same choice, so turn off another Skills plugin first. Then choose **Manage**, then **Use**, or JAI never calls it.

This throwaway catalog has no provider or Context plugin, and a chat needs both, so this setup only proves that the plugin installs. To see it work in a chat, also import a provider and Context, built as in [Plugin packages](plugins.md#build-a-package).

### If it does not work

**Manage** on the plugin says in general terms why, such as "It failed to start". Below that, **Developer log** shows what your plugin printed since JAI started: `console.log`, `console.error`, the full error when `activate` or a method throws, and which of your checks refused a value. A method that JAI stopped, or that took too long, prints nothing by itself. **Copy Log** copies it, and **Clear Log** empties it.

JAI keeps the last 500 lines, cuts a line at 4,000 characters, and forgets them when it quits. They are never saved, and never go to a chat, to **Activity** or to a Logger plugin. Only local plugins have this log. For a plugin from the Marketplace, JAI throws away everything it prints, so ask a user for the general reason, not for a log.

## 4. Share it

There is no public submission process yet, and the public Marketplace is not live. Today you can:

- send someone the `.jaiplugin` file, which they import as a Local plugin after reviewing it;
- sign it as a publisher, which proves who built it.

To sign, create a key once, keep it private and never commit it:

```sh
node -e 'require("fs").writeFileSync("publisher.pem",require("crypto").generateKeyPairSync("ed25519").privateKey.export({format:"pem",type:"pkcs8"}),{mode:0o600})'
```

Describe the package in `entry.json`. Save this as `entry.mjs` next to `out/` and `publisher.pem`, and run it with `node`:

```js
import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
const inventory = JSON.parse(readFileSync("out/inventory.json", "utf8"));
const der = createPublicKey(createPrivateKey(readFileSync("publisher.pem"))).export({
  format: "der",
  type: "spki",
});
writeFileSync(
  "entry.json",
  JSON.stringify({
    kind: "plugin",
    id: "example/tidy-skills",
    version: "1.0.0",
    sha256: inventory.sha256,
    manifestSha256: inventory.manifestSha256,
    size: statSync("out/example-tidy-skills-1.0.0.jaiplugin").size,
    publisher: "Example",
    identity: {
      publisherId: "example",
      lineageId: "example",
      policy: "ed25519",
      keyId: createHash("sha256").update(der).digest("hex"),
      publicKey: der.toString("base64"),
    },
  }),
);
```

```sh
node scripts/plugin-pack.mjs publisher /absolute/path/entry.json /absolute/path/signed /absolute/path/publisher.pem
```

`signed/` receives `publisher.sig` and the completed `entry.json`. A signature alone doesn't list your plugin anywhere: a catalog index signed by that catalog's operator does, see [Plugin packages](plugins.md#packs-and-marketplace-verification).

## Next

- [Write a Logger](logger-plugin.md): its methods, events and an example.
- [What every plugin gets](every-plugin.md): settings, keys, a sign-in, files and calls to JAI.
- [Plugin packages](plugins.md) for permissions, host calls, settings and data migrations.
- The official plugins in [`plugins/jai`](../../../plugins/jai) are working examples of every kind JAI can use. There is none for `listener`, `channel` or `ui`, which it cannot use yet.
- To have a plugin or a fix included in JAI, discuss it first and follow [CONTRIBUTING.md](../../../CONTRIBUTING.md).
