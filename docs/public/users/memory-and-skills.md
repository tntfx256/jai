# Memory, skills and instructions

| Part         | What it is                                         | Who writes it                           | Example                         |
| ------------ | -------------------------------------------------- | --------------------------------------- | ------------------------------- |
| Memory       | Facts JAI finds again when they matter             | JAI, from what you tell it, or you      | "We use pnpm, not npm"          |
| Skills       | The steps for one kind of job, in a file           | You, or JAI writes it and you save it   | "How we write release notes"    |
| Instructions | Rules that go with every message                   | You                                     | "Answer in short sentences"     |

Where you change these depends on your version:

- **Empty-slate app:** **JAI** menu, **Plugins…**, then **Manage** on the plugin. Choose **Use** to select it. **Search and read sources**, below, is here.
- **Development version** (`pnpm start`): **JAI** menu, **Plugins…**, **Other plugins** has the style, scope and lesson settings below.

A change applies from each chat's next message.

## Instructions

JAI reads instruction files and adds them to chats. You choose the style (JAI, Claude Code, Codex or Gemini CLI). The development version also has a scope:

- **Global**: your home files and the chat folder's files.
- **Local**: only the chat folder and its subfolders.

With the JAI style, `~/.agents/AGENTS.md` comes first, then each folder's `AGENTS.md`.

**Settings → Prompt** holds your own instructions. They override instruction files and memory.

## Memory

Memory keeps facts, preferences and decisions you tell JAI. JAI saves them during a chat, and finds them again when they matter. It also reads memory files you write in `.agents/memories`. In the development version, **Learn from work** and **Use lessons** are off by default: in JAI's own test, lessons did not raise scores and added cost.

**Search and read sources** lets you pick which tools Memory can use. Each needs your approval. An enabled search tool receives the search query.

## Skills

A skill is a folder with a `SKILL.md` file that explains how to do one kind of task. JAI finds skills in `~/.agents/skills` (for all chats) and in `.agents/skills` in the chat's project.

When JAI proposes a new or changed skill, a **Save a skill** card shows the file first. Nothing is saved until you press **Save**.
