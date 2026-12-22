# Plugins and packs

In the empty-slate version of JAI, abilities come from plugins that you install. The public Marketplace is **not released yet**.

## Official plugins

| Plugin | What it does |
| --- | --- |
| ChatGPT | Connects your ChatGPT account |
| OpenRouter, OrcaRouter | Use your own API key |
| Context | Keeps long chats within the model's limit. Required to chat |
| Instructions | Reads instruction files from your folders |
| Memory | Learned memories and lessons |
| Skills | Reusable step-by-step guides |
| Files | Reads, edits and searches files |
| Images | Looks at pictures |
| Bash | Runs commands on your Mac |
| Browser | Uses pages in the browser pane |
| Tavily | Searches and reads web pages. Needs a Tavily key |
| Planner | Calendar, todos and email |
| Router | Picks a model for you |
| Logger | Saves local logs of chats |

Claude and Antigravity adapters are not in the public catalog. See [providers](providers.md).

A pack selects its plugins for you. After installing a single plugin, choose **Manage**, then **Use**. Until then JAI does not use it.

## Packs

A pack is a list of exact plugin versions plus some settings. It holds no code and no secrets. Removing a pack keeps plugins that you or another pack also use.

## Review before install

Each install and update shows the package, its publisher, its signing key and the access it asks for. Read it. A plugin runs with your macOS user permissions, so install only what you trust. A verified signature shows where a package came from and that it was not changed. It does not prove the plugin is safe.

## Updates, rollback and removal

- Newer signed versions appear as updates after a twelve-hour waiting period. Nothing updates without your review.
- You can go back to the previous version while its record is valid.
- Turning a plugin off keeps its data.
- Removing a plugin keeps its private data by default, so a reinstall can use it. To remove that data and its protected keys, press **Delete Data…** under **Retained plugin data** on the Installed tab.

## Offline and local plugins

**Import Plugin** installs a verified Marketplace download without a connection. The advanced local import accepts unsigned folders and archives. Those are treated as **Local**: nobody verified them.

## Activity

The **Activity** view lists installs and permission decisions.
