# Plugins and packs

In the empty-slate version of JAI, abilities come from plugins that you install. The public Marketplace is **not released yet**.

## Official plugins

| Plugin | What it does |
| --- | --- |
| ChatGPT | Connects your ChatGPT account |
| OpenRouter, OrcaRouter | Use your own API key |
| Context | Keeps long chats within the model's limit. Required to chat |
| Instructions | Reads instruction files from your folders |
| Memory | Saves facts you tell JAI and finds them again |
| Skills | Follows files with the steps for a job |
| Files | Reads, edits and searches files |
| Images | Looks at pictures |
| Bash | Runs commands on your Mac |
| Browser | Uses pages in the browser pane |
| Tavily | Searches and reads web pages. Needs a Tavily key |
| Planner | Calendar, todos and email |
| Router | Picks a model for you |
| Logger | Saves local logs of chats |

Claude and Antigravity adapters are not in the public catalog. See [providers](providers.md).

A pack selects its plugins for you. If you install Memory, Skills, Instructions, Logger or Router on its own, choose **Manage**, then **Use**. Until then JAI does not use it. The other plugins work once they are installed and, for a model, connected. If JAI says **Needs a key** or **Needs a setting** beside a plugin, choose **Manage** and fill it in under **Settings**. **Needs a sign-in** means the same for an account. Before a plugin opens the browser, JAI shows its name and the site. A plugin you sign in with can use that account until you sign out.

## By JAI and Unverified publisher

JAI shows **By JAI** on a package from the Marketplace that was signed with the JAI project's own publisher key. The app decides this from the publisher ID, lineage and key that it has pinned, never from the publisher's name. **By JAI** says who made and signed the package. It does not mean the code was audited or is safe, and the plugin still runs with your access.

- Every other Marketplace package shows **Unverified publisher**.
- A copy you import as **Local** shows **Local · Unverified**, even when its files match a package by JAI.
- A personal list is shown as **Local · Unverified**, though each plugin in it keeps its own label.
- A withdrawn package loses the label.
- The label depends on the keys your version of JAI knows. After JAI changes its publisher key, an older app can show **Unverified publisher** in the Marketplace list, and keeps **By JAI** on an installed or reviewed package only when the old key signed the change to the new one.
- A revoked key no longer counts. If the old key is revoked, a package that had **By JAI** only through that change loses the label.
- Names that start with `jai/` are JAI's own. JAI does not install or run such a plugin when it can't confirm that JAI signed it. If yours came from the Marketplace and stopped for this reason, update JAI.

## Packs

A pack is a list of exact plugin versions plus some settings. It holds no code and no secrets. Removing a pack keeps plugins that you or another pack also use.

## Review before install

Each install and update shows the package, its publisher, its signing key and the access it asks for. **What it sees** says in one sentence what JAI gives to that kind of plugin: a Logger, for example, gets every message and every tool result. Read it. A model plugin may also say **It says you pay with: your plan**, **your key** or **nothing**. Those are the plugin's own words, which JAI does not check. A plugin runs with your macOS user permissions, so install only what you trust. The network hosts and programs a plugin lists are its author's statement. JAI does not enforce them, and a plugin can reach your files and the network on its own. A verified signature shows where a package came from and that it was not changed. It does not prove the plugin is safe.

## Updates, rollback and removal

- Newer signed versions appear as updates after a twelve-hour waiting period. Nothing updates without your review.
- You can go back to the previous version while its record is valid.
- Turning a plugin off keeps its data.
- Removing a plugin keeps its private data by default, so a reinstall can use it. To remove that data and its protected keys, press **Delete Data…** under **Retained plugin data** on the Installed tab.
- When you install a model plugin again, your saved model picks stay if it comes from the same publisher in the Marketplace. From another publisher, from a file, or signed with a new key, it may be someone else's plugin: your chats and schedules that used it ask you to choose a model again. A chat on Automatic stays on Automatic.

## Offline and local plugins

**Import Plugin** installs a verified Marketplace download without a connection. The advanced local import accepts unsigned folders and archives, but not one with a name that starts with `jai/`. Those are treated as **Local**: nobody verified them.

## Activity

The **Activity** view lists installs and permission decisions.
