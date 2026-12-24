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

A new JAI is empty: no plugins, accounts or chats. It opens on **Build your JAI**, the guide. It shows the parts JAI is built from. A model and context are needed. JAI runs without the others:

| Part    | What it is                                                                                        | Needed |
| ------- | ------------------------------------------------------------------------------------------------- | ------ |
| Model   | The brain. It thinks, and decides what to do next.                                                | Yes    |
| Context | The desk. What the brain has in front of it right now.                                            | Yes    |
| Tools   | The hands. They read files, search the web and run commands.                                      | No     |
| Memory  | What to know. JAI saves facts you tell it, such as "We use pnpm, not npm", and uses them later.   | No     |
| Skills  | How to do a job. A skill is a file with the steps, and JAI follows them.                         | No     |

1. Under **Model**, install ChatGPT, OpenRouter or OrcaRouter. Then press **Connect…** to sign in or paste your API key.
2. Under **Context**, install **Context**. If it says "Installed, not in use", press **Use Context**.
3. Press **Start**.
4. Add tools, Memory or Skills now or later. Memory and Skills do nothing until you press **Use Memory** or **Use Skills**.

The guide stays in the sidebar until you have a chat.

You can add more at any time from the **JAI** menu, **Plugins…**, which holds providers and every other plugin. A pack selects its plugins for you. If you install Memory, Skills, Instructions, Logger or Router on its own, choose **Manage**, then **Use**, or JAI does not use it.

- **Starter Pack**, for everyday chat and planning: Context, Instructions, Logger, Memory, Tavily (web search), Planner and Skills.
- **Pro Pack**, for chat with tools and routing: the Starter Pack plus Files, Images, Browser, Bash and Router.

Every installation shows a review first: what the package is, who published it and what access it asks for. Neither pack includes a provider.

## 3. Send your first message

1. **Start** opened a chat. Press **⌘N** for another.
2. Pick a model below the message box. With one provider connected on a subscription, a new chat starts on its first model. **Automatic** needs the Router plugin when more than one model is available.
3. Choose a **Working folder** if JAI should work on your files. Without one, commands run in a private folder that JAI keeps for that chat.
4. Type in **Message JAI** and press **Enter**.

## Costs

JAI sells no model usage. A ChatGPT connection uses your ChatGPT account. API keys are billed by their provider.
