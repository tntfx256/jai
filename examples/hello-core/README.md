# Hello JAI Core

This independent Node client uses the compiled SDK and real private stdio, with a scripted model fixture. No model account or API key is required. Node 26.15.1 and pnpm 12.10.1 are the tested development prerequisites. Use a fresh profile, not an official app profile.

From the repository root, build the local Core tarballs and the separate Theme tarball (the latter is used by the Tauri example):

```sh
JAI_SOURCE="$PWD"
PACKS="$(mktemp -d)"
pnpm pack:core "$PACKS"
pnpm --filter @tntfx/jai-theme pack --pack-destination "$PACKS"
```

Start with an empty directory outside the workspace, copy this example and the Python client, then install those exact tarballs. Set `JAI_SOURCE` to the absolute repository path and `PACKS` to the artifact directory created above:

```sh
WORK="$(mktemp -d)"
cp -R "$JAI_SOURCE/examples/hello-core/." "$WORK/"
cp "$JAI_SOURCE/examples/core-wire.py" "$WORK/core-wire.py"
cd "$WORK"
```

Install the artifacts from the same directory:

```sh
cat > pnpm-workspace.yaml <<YAML
overrides:
  "@tntfx/jai-core-client": "file:$PACKS/tntfx-jai-core-client-0.1.0.tgz"
  "@tntfx/jai-core": "file:$PACKS/tntfx-jai-core-0.1.0.tgz"
YAML
pnpm add "$PACKS/tntfx-jai-core-0.1.0.tgz" "$PACKS/tntfx-jai-core-client-0.1.0.tgz" "$PACKS/tntfx-jai-core-fixture-0.1.0.tgz"
pnpm start "$(mktemp -d)"
```

The command starts the fixture, connects the SDK, creates a chat, streams a model reply and reads the saved messages. It closes Core, starts it again with the same independent profile and verifies the transcript. Disconnection during `send` is an unknown result; the client does not resend the operation. Use an explicit status read after reconnect. To send a real model message through `jai-core`, configure an allowed provider in its own independent profile.

For the Python wire example, use the same installed fixture and a second temporary profile:

```sh
python3 "$PWD/core-wire.py" "$PWD/node_modules/.bin/jai-core-fixture" "$(mktemp -d)"
```

The raw wire example uses JSON-RPC 2.0 requests with positional `params` and receives `core.change` notifications on stdout. It does not require the JavaScript SDK. It exercises a short scripted transcript. Clients handling large chats follow `core.getChatPage(chatId, cursor)` and reconcile subsequent stream offsets. The cursor has `revision`, `index`, `offset`, `headerOffset` and `metadataOffset` (offsets use UTF-16 units). Concatenate and parse `headerFragment` as JSON. For each message concatenate and parse its `metadataFragment`, then append the text in `entries` using `messageId`, `offset` and `done`. `next` is null when finished. Oversized summaries and layouts return `{pagedValue:true, method}`. Read `core.getValuePage(method, cursor)` and concatenate its JSON `fragment` values until `next` is null. A revision change requires restarting that read. Oversized change events are invalidations: reread the chat or layout rather than applying missing fields.

The Python client checks the negotiated Core 1.0 version and sequence. If a read loses its connection or misses an event, it closes Core and reports `RESYNC_REQUIRED`. If a submitted mutation loses its result, it closes Core and reports `OUTCOME_UNKNOWN`. The closed client rejects further requests; construct a new client, read the persisted conversation and make any new action explicitly. The focused regression runs from the source checkout with `python3 -B examples/test-core-wire.py`.
