# Your data

JAI keeps your chats on your Mac. It sends prompts, attachments and tool results to the provider you select. Read the [privacy notice](../../../PRIVACY.md).

## Where it is

Under `~/Library/Application Support`. This is the profile folder:

- Official app: `jai-desktop-installed-v1`
- A run from source: `jai-source-<code>`, or `jai-source-<code>-installed` for the installed-plugin mode

## Back up and restore

1. Quit JAI.
2. Copy the whole profile folder to a private place.

Restore it with a compatible version. Keys and account tokens are protected by macOS, so on another Mac you may have to connect accounts again.

## Backups before an update

When a new version of JAI changes how chats are stored, it first copies the chat database to `data/backups/jai-v<number>.sqlite` in the profile folder. If it cannot, it does not start and does not change your chats.

- A backup holds the chats of that day, including ones you delete later. Attachments are not in it.
- JAI never deletes a backup. Remove the files yourself when you no longer need them.

To restore one:

1. Quit JAI.
2. Copy the whole profile folder to a private place.
3. In `data`, remove `jai.sqlite`, `jai.sqlite-wal` and `jai.sqlite-shm`.
4. **Move** the backup to `data/jai.sqlite`. Move it, do not copy it: a copy left in `backups` stops JAI from making a new one at the next update.

## Logs

The optional Logger saves prompts, tool results and provider traffic. Secrets are redacted, but private text can remain. Defaults: 14 days, 64 MB per file, 1 GB in total. To stop: in the empty-slate app, choose **Settings → Plugins**, **Manage** on Logger, then **Turn Off**. In the development version, choose **Settings → Plugins → Logger → None**. **Show Logs in Finder** opens them.

## Delete everything

1. In Settings, sign out of accounts and remove keys.
2. Quit JAI.
3. Move the profile folder to the Trash.

This does not remove access that you granted on the provider's side. Remove that in the provider's own settings.
