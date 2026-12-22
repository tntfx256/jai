# Troubleshooting

| Problem | What to do |
| --- | --- |
| You can't send a message | Install a provider and Context, then connect the provider |
| "OpenRouter rejected this key" (or OrcaRouter) | Copy the key again from the provider and paste it; a saved key that still works is kept |
| "Reports no credit left or a spending limit" | Check the balance and limits in your account with the provider |
| "Can't reach the Marketplace" | Check your connection and retry, or import a downloaded package |
| Marketplace information is out of date | Refresh before you install an update |
| A plugin needs approval | Open Marketplace and review it again |
| JAI can't see the screen | Turn on JAI in System Settings under Screen & System Audio Recording, then reopen JAI |
| A schedule did not run | The Mac must be awake and JAI running. Check the Activity view for a refused permission |
| A ChatGPT schedule is refused | Allow ChatGPT Background Work in the Providers menu. Email runs cannot use ChatGPT |
| An install was interrupted | Reopen JAI. It checks and recovers. Do not edit its folders |
| Your company network uses its own certificate and JAI cannot connect | Not supported yet: the released app does not read `NODE_EXTRA_CA_CERTS`. [Report it](#get-help) if you need it |

## Get help

- **Help → JAI Help** and **Copy Troubleshooting Information** (versions only, no chats or keys).
- Bugs: [GitHub issues](https://github.com/tntfx256/jai/issues). Remove private data from logs first.
- Private or security questions: [jai@tntfx.io](mailto:jai@tntfx.io) and [SECURITY.md](../../../SECURITY.md).
