# Your data

JAI keeps your chats on your Mac. It sends prompts, attachments and tool results to the provider you select. Read the [privacy notice](../../../PRIVACY.md).

## Where it is

Under `~/Library/Application Support`. This is the profile folder:

- Official app: `jai-desktop-installed-v1`
- A run from source: `jai-source-<code>`, or `jai-source-<code>-installed` for the installed-plugin mode

Your chats are in `data`. JAI does not encrypt that database. FileVault and a strong login password protect it. What Memory has learned is in the Memory plugin's own folder under `plugins-data`.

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
4. Copy the backup to `data/jai.sqlite`.

## Update notice

The official app asks GitHub once a day whether there is a newer JAI, first about a minute after it starts. GitHub sees your IP address. JAI does not download or install anything.

- **Help → Update Available** opens the release's page on GitHub. JAI also shows one macOS notification for a new version, when its window is not in front.
- To stop, clear **Help → Check for Updates Daily**. Nothing is asked while Ghost Mode is on.
- A run from source and a fork do not check.
- The check does not use the Mac's proxy settings, so behind a proxy it can find nothing.
- The choice is kept in `update-check.json` in the profile folder. If that file is damaged, nothing is checked until you turn the check on again.

## Logs

The optional Logger saves prompts, tool results and provider traffic. Secrets are redacted, but private text can remain. Defaults: 14 days, 64 MB per file, 1 GB in total. To stop: in the empty-slate app, choose **Plugins…** from the **JAI** menu, **Manage** on Logger, then **Turn Off**. In the development version, choose **Plugins… → Other plugins → Logger → None**. The Starter Pack and the Pro Pack both include Logger and select it. In the official app the files are in the `logs` folder inside the Logger's folder under `plugins-data`.

## Delete everything

1. Sign out of Google and Microsoft accounts in **Settings**. In **Plugins…**, sign out of providers and remove their keys.
2. Quit JAI.
3. Move the profile folder to the Trash.

This does not remove access that you granted on the provider's side. Remove that in the provider's own settings.
