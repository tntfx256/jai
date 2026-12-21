# Local native model adapters

Claude Code and Antigravity are separately installed native CLIs. The adapter source is Apache-2.0. The vendor binaries are never bundled. These packages require separate clearance before public catalog admission.

Both adapters use the same provider bridge as the API adapters. The host registers a provider policy, account identity, allowed models and exact route claims. It must provide a verified absolute executable path, explicit authentication mode, protected key reader for API-key mode, and live turn/model authorization. It must also call `NativeModelServices.stopBinding` on revocation, disablement or crash, and `close` on shutdown. `configuration` must keep the same immutable object until the approved configuration changes.

- Claude Code uses the documented stream-JSON print protocol, disables native tools and uses structured output for the JAI Core tool loop. Native login is accepted only when `auth status` identifies a supported first-party subscription. API-key mode receives the key in a private HOME. No native login commands or token transfer are performed.
- Antigravity uses ACP in sandboxed, process-per-session mode. The API-key mode configures the documented Gemini model provider in the private HOME. A native-login configuration requires explicit host-reviewed subscription classification. The host validates the chosen model and every ACP action before forwarding it. Tool permissions are based on the CLI's own tool request and are granted once, through the host permission callback. A new private workspace and session are used for every turn, with the previous JAI conversation passed as context. Native session resumption and user workspace integration are future work.

Reference documentation:

- [Claude Code CLI reference](https://code.claude.com/docs/en/cli-reference)
- [Antigravity CLI installation and authentication](https://antigravity.google/docs/install/?tab=cli)
- [Antigravity ACP integration](https://antigravity.google/docs/ide/extensions/acp/)

After installing the repository's frozen dependencies, build the exact local artifact, with a strict source inventory and root license/notice:

```sh
node plugins/jai/build-native-models.mjs claude /tmp/claude.jaiplugin
node plugins/jai/build-native-models.mjs antigravity /tmp/antigravity.jaiplugin
```

Build output is unsigned and requires the normal verified installation path. Test the staged plugin package with synthetic executables and credentials only:

```sh
node --test packages/plugin-host/test/native-models.test.mjs
```

These tests exercise the actual packaged runtime, host subprocess broker, provider route/turn authority, Claude Core tool rounds, ACP permission handling and cancellation, and deterministic source packaging. The installed vendor executables, real accounts and actual provider behavior have not been tested. Neither adapter is an approved public catalog listing.
