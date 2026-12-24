# Troubleshooting

| Problem                                         | What to do                                                                              |
| ----------------------------------------------- | --------------------------------------------------------------------------------------- |
| You can't send a message                        | Install a provider and Context, then connect the provider                               |
| "OpenRouter rejected this key" (or OrcaRouter)  | Copy the key again from the provider and paste it; a saved key that still works is kept |
| "Reports no credit left or a spending limit"    | Check the balance and limits in your account with the provider                          |
| "Can't reach the Marketplace"                   | Check your connection and retry, or import a downloaded package                         |
| Marketplace information is out of date          | Refresh before you install an update                                                    |
| A plugin needs approval                         | Open **Plugins…** from the **JAI** menu and review it again                             |
| JAI can't see the screen                        | Turn on JAI in System Settings under Screen & System Audio Recording, then reopen JAI   |
| A schedule did not run                          | The Mac must be awake and JAI running. Check the Activity view for a refused permission |
| A ChatGPT schedule is refused                   | Allow ChatGPT Background Work in the Providers menu. Email runs cannot use ChatGPT      |
| An install was interrupted                      | Reopen JAI. It checks and recovers. Do not edit its folders                             |
| "Not enough space to back up your chats"        | Free the space the box names and open JAI again                                         |
| "JAI could not back up your chats"              | Nothing was changed. Press **Copy Details** and report it                               |
| "Your chats are from a newer JAI"               | Update JAI                                                                              |
| "JAI's data folder is already in use"           | Quit the other copy of JAI, then open it again                                          |
| "This data folder belongs to another JAI build" | Open it with the JAI that set it up                                                     |
| "JAI cannot use its data folder"                | The folder must be a real folder, not a link, that only your account can open           |
| "JAI could not start"                           | Press **Copy Details** and report it                                                    |

## Networks that inspect TLS

The packaged app ignores the `NODE_EXTRA_CA_CERTS` and `NODE_OPTIONS` environment variables and removes them from its own environment, so programs it starts don't receive them from JAI either. If your network or proxy re-signs HTTPS with its own certificate, you can't add that certificate through these variables, and JAI's connections that need it may fail. JAI has no setting for an extra certificate.

## A plugin is not working

Open **Plugins…** from the **JAI** menu, then **Manage** on the plugin. JAI says why in general terms, such as "It failed to start" or "A recent call failed or took too long". It shows the plugin's own error text only for a local plugin, one you installed from a file or a folder, under **Developer log**. If it says to restart JAI, do that. Otherwise turn the plugin off, or update it.

## Get help

- **Help → JAI Help** and **Copy Troubleshooting Information** (versions only, no chats or keys).
- Bugs: [GitHub issues](https://github.com/tntfx256/jai/issues). Remove private data from logs first.
- Private or security questions: [jai@tntfx.io](mailto:jai@tntfx.io) and [SECURITY.md](../../../SECURITY.md).
