# Privacy and data

JAI keeps application data locally and sends prompts, attachments and tool results to the providers selected for a request. Connected mail, calendar and task services receive requests needed for their features. Their own terms and privacy policies apply.

Local tools and plugins run with the user's permissions. Check the workspace, tool permissions and connected services before use. Do not post logs containing tokens, account identifiers, file paths or private conversations. The recovery instructions below describe current source behavior.

ChatGPT credentials are protected by the desktop secure-storage service. Existing accounts need a successful migration before use. Google and Microsoft integrations read user-provided OAuth configuration from the local JAI profile or environment. OAuth client credentials are not placed in the packaged app. The phone build does not embed local OAuth client configuration.

Model connections use ChatGPT or the user’s own OpenRouter or OrcaRouter API key. Keyed requests can incur provider charges. Claude and Antigravity connections are disabled in the preview. See [provider availability](docs/public/providers.md) for details. Desktop ChatGPT background work requires separate session consent, which can be revoked in the Providers menu. An incoming email cannot trigger ChatGPT plan requests, and background work does not switch to billed API keys. Mobile background ChatGPT use remains disabled.

## Local data, logs and recovery

On macOS, JAI's Electron profile is under the user's Application Support directory, or the directory explicitly selected with `--user-data-dir`. The `data` directory contains the chat database, attachments, learned items and tool workspaces. Account configuration and encrypted tokens, browser state, settings and usage records are stored in the profile. The app can read additional files when the user selects a workspace or approves a tool call.

Desktop file logging records detailed chat activity, including prompts, tool results and provider traffic. It applies secret redaction, but the records can contain private text and paths. The default retention is 14 days, with a 64 MB limit per log file and a 1 GB total cap. Choose Settings → Plugins → Logger → None to stop new detailed logs. To erase existing logs, quit the app and remove the profile's `logs` directory. The separate usage log contains route, timing and size information. Do not send either log in a public report without inspecting it.

For a backup, quit JAI and copy the entire profile to a private location. Restore it to the original profile with a compatible build. Account tokens and browser secrets are protected by the operating system and can require the original login Keychain; plan to reconnect accounts when restoring to a different computer or user. Before deleting a profile, sign out or remove connected accounts in Settings, quit JAI, and move the intended profile directory to Trash. Other profiles have their own data. Clearing JAI data does not revoke access granted to a provider in that provider's own settings. On the phone, use the app's Erase Data action to clear its local database and protected credentials.

Legacy account/key import requires an explicit official-app `--jai-import-legacy` launch. The desktop upgrades plaintext ChatGPT account files to encrypted storage atomically and refuses to use them if secure storage is unavailable. Back up the profile before an update. If the update fails, preserve the backup and restore it using the previous compatible application. Final release recovery behavior must be tested on a copied profile before distribution.

For privacy questions, contact [jai@tntfx.io](mailto:jai@tntfx.io).
