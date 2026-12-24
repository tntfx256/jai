# Start from an empty slate

## 1. Get JAI

The signed download is **not released yet**. Until it is, run JAI from source. You need an Apple silicon Mac, Node.js 26.15.1, pnpm 12.10.1 and the Xcode command-line tools.

```sh
git clone https://github.com/tntfx256/jai.git
cd jai
pnpm install --frozen-lockfile
pnpm start
```

The first run downloads Electron, so you need a network connection.

`pnpm start` opens the development version, which has its plugins built in. The empty-slate version described below starts with no plugins and needs a signed Marketplace catalog. To try it today you have to set up a local test catalog, which is a developer task: see [plugin development](../developers/development.md#plugin-packages).

## 2. Set up the empty app

A new installation has no plugins, accounts or chats. It opens on **Get ready to chat**, which lists what a simple chat needs:

1. Install a **provider**: ChatGPT, OpenRouter or OrcaRouter.
2. Press **Connect** on it to sign in or paste your API key.
3. Install **Context**, then press **Use Context**. JAI needs a provider and Context before you can send a message.
4. Press **New Chat**.

You can add more at any time from the **JAI** menu, **Plugins…**, which holds providers and every other plugin. A pack selects its plugins for you. After installing a single plugin, choose **Manage**, then **Use**, or JAI does not use it.

- **Starter Pack**, for everyday chat and planning: Context, Instructions, Logger, Memory, Tavily (web search), Planner and Skills.
- **Pro Pack**, for chat with tools and routing: the Starter Pack plus Files, Images, Browser, Bash and Router.

Every installation shows a review first: what the package is, who published it and what access it asks for. Neither pack includes a provider.

## 3. Send your first message

1. Use your new chat, or press **⌘N** for another.
2. Pick a model below the message box. With one provider connected on a subscription, a new chat starts on its first model. **Automatic** needs the Router plugin when more than one model is available.
3. Choose a **Working folder** if JAI should work on your files. Without one, commands run in a private folder that JAI keeps for that chat.
4. Type in **Message JAI** and press **Enter**.

## Costs

JAI sells no model usage. A ChatGPT connection uses your ChatGPT account. API keys are billed by their provider.
