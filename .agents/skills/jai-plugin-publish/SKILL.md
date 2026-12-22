---
name: jai-plugin-publish
description: "Prepare a JAI plugin to share: pack, check and sign it. Use when asked to publish, release, sign or distribute a JAI plugin."
metadata:
  version: "1.0.0"
---

# Publish a plugin

Read [Share it](../../../docs/public/developers/write-a-plugin.md#4-share-it) and [Packs and Marketplace verification](../../../docs/public/developers/plugins.md#packs-and-marketplace-verification).

The public Marketplace is not live and there is no submission process. Do not invent one.

1. Pack the reviewed source. Include the license and required notices; leave out credentials, machine state and vendor executables.
2. Sign the exact packed bytes with the author's own publisher key, on their machine. Never create, read into the chat, copy or commit a private key without their request.
3. Hand over the `.jaiplugin`, its `publisher.sig` and `entry.json`.

Sending or uploading the files anywhere needs the author's yes.
