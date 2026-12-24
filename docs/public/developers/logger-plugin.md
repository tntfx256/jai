# Write a Logger

A Logger writes down what happens in a chat: each message, each request to the model and its answer, and each tool call. JAI calls it while a reply runs. JAI has one Logger in use at a time.

In the manifest, use `"kinds": ["logs"]` and `"choices": [{ "kind": "logs", "tag": "file@1" }]`. `file@1` is the only interface JAI has for a Logger. The person must choose **Manage**, then **Use**, or JAI never calls it.

What else your plugin can use, such as settings and keys, is on [What every plugin gets](every-plugin.md). A Logger needs no `operations`: writing its own files is not one.

## Methods

Your plugin must have all of these. For each reply JAI calls `logger.open` once, `logger.write` for each event, then `logger.close`.

| Method              | Arguments                           | Return                                                                                |
| ------------------- | ----------------------------------- | ------------------------------------------------------------------------------------- |
| `logger.open`       | `{ turn, caps }`                    | `true`                                                                                |
| `logger.write`      | `{ chatId, replyId, kind, fields }` | the day files you wrote to, or `[]`                                                   |
| `logger.close`      | `{ chatId, replyId }`               | the day files of this reply, or `[]`                                                  |
| `logger.usage`      | `null`                              | `{ bytes, days }`: the size of your log files, and how many different dates they have |
| `logger.overCaps`   | `{ caps, now }`                     | `{ files, bytes, days }`: what `logger.prune` would remove                            |
| `logger.prune`      | `{ caps, now }`                     | `{ files, bytes }`: what you removed                                                  |
| `logger.chatFolder` | `{ chatId }`                        | the `chatId` if you have a folder for it, else `null`                                 |
| `logger.removeChat` | `{ chatId }`                        | `null`. The person deleted the chat, so delete its logs                               |
| `logger.writeError` | `null`                              | `null`, or a text when you can't write. JAI then says that the logs are unavailable   |

- `turn` is `{ chatId, title, replyId }`.
- `caps` is what the person allows: `keepDays` (3, 7, 14, 30 or 90), `fileMB` for one file (16, 64 or 256) and `totalMB` for all of them (256, 1024 or 5120).
- One MB is 1024 × 1024 bytes. Days are local dates, and today is the first of `keepDays`.
- `now` is a time in milliseconds, and can be left out. Then use the time now.
- A day file is a path in the `logs` folder of your plugin's own folder: `<chatId>/2026-12-24.jsonl`. Other names are refused. JAI lets the person open these files. `chatId` is a safe folder name: letters, digits, `_` and `-`. If you keep your logs elsewhere or send them away, return `[]`.

## Events

`kind` says what happened, and `fields` holds the details. New kinds and fields can come, so write down what you don't know instead of failing.

| `kind`           | When                                                | Some of `fields`                                                    |
| ---------------- | --------------------------------------------------- | ------------------------------------------------------------------- |
| `start`          | A reply starts                                      | `text`, the person's message, or `wake`; `role`, `memory`, `logger` |
| `route`          | A model is chosen                                   | `provider`, `model`, `effort`, `why`                                |
| `wire`           | A request goes to the model, or an event comes back | `purpose`, `what`, and the content                                  |
| `round`          | One round of the model and its tools is over        | sizes and times                                                     |
| `steer`          | The person writes while the reply runs              | `messages`, `notes`                                                 |
| `compaction`     | The chat is made shorter for the model              | `route`                                                             |
| `attempt_failed` | A model failed and JAI may try another              | `code`, `message`                                                   |
| `agent_turn`     | An agent of this chat starts a reply                | `agentChat`, `title`, `files`                                       |
| `end`            | The reply is over                                   | `status`: `complete`, `stopped` or `failed`; `metrics`              |

`attempt` is in `fields` once a model is chosen, and counts the tries.

JAI hides the keys and tokens it recognizes, and replaces pictures and PDFs with their size and hash. It can't recognize every secret, so treat the rest as private.

## Rules

- **Be quick.** Each call may take 5 seconds; `logger.usage`, `logger.overCaps`, `logger.chatFolder` and `logger.writeError` may take 30. JAI does not wait for your log before it shows the reply, but it keeps only 64 events waiting and drops the rest.
- **Don't fail.** If one `logger.write` throws or is too slow, JAI stops writing to you until the next reply.
- **Keep replies apart.** Calls for one reply come one at a time and in order. Two replies can run at once, also in one chat, and their calls mix. `replyId` tells them apart.
- **Keep the size of a file while you write.** Use `fileMB` from `logger.open`. When a day's file is full, write one line that says so and skip the rest of that day. Most of the size is `wire`, so JAI's own Logger stops those events a little earlier and still has room for errors.
- **Remove old files only in `logger.prune`.** JAI calls it when it starts, about once a day, and when the person lowers a limit. First remove the days that are older than `keepDays`, then the oldest days until the rest fits `totalMB`. Leave the files of a reply that is still open.
- **Forget a deleted chat.** After `logger.removeChat`, don't write for that chat again, also when a reply is still open.
- **Work without a needed setting.** If your key is missing, keep the local log and skip only what needs the key.

## Example

This one keeps a short line for each event, with a name from its settings:

```js
import { appendFileSync, existsSync, mkdirSync, rmSync } from "node:fs";

const yes = () => true;
const method = (run) => ({ args: yes, result: yes, run });
const pad = (number) => String(number).padStart(2, "0");
const dayFile = (chatId) => {
  const now = new Date();
  return `${chatId}/${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.jsonl`;
};
const files = new Map(); // Each reply's day files.
const deleted = new Set(); // Chats that must not come back.

export const activate = () => ({
  version: 1,
  hostMethods: ["settings.get"],
  methods: {
    "logger.open": method(({ turn }) => {
      files.set(turn.replyId, new Set());
      return true;
    }),
    "logger.write": method(async ({ chatId, replyId, kind }, { host }) => {
      const { team } = await host.call("settings.get", null);
      if (deleted.has(chatId)) return [];
      const file = dayFile(chatId);
      mkdirSync(`logs/${chatId}`, { recursive: true });
      appendFileSync(
        `logs/${file}`,
        JSON.stringify({ at: Date.now(), team, replyId, kind }) + "\n",
      );
      files.get(replyId)?.add(file);
      return [file];
    }),
    "logger.close": method(({ replyId }) => {
      const written = [...(files.get(replyId) ?? [])];
      files.delete(replyId);
      return written;
    }),
    "logger.removeChat": method(({ chatId }) => {
      deleted.add(chatId);
      rmSync(`logs/${chatId}`, { recursive: true, force: true });
      return null;
    }),
    "logger.chatFolder": method(({ chatId }) => (existsSync(`logs/${chatId}`) ? chatId : null)),
    "logger.writeError": method(() => null),
    // A real Logger counts and removes its files here.
    "logger.usage": method(() => ({ bytes: 0, days: 0 })),
    "logger.overCaps": method(() => ({ files: 0, bytes: 0, days: 0 })),
    "logger.prune": method(() => ({ files: 0, bytes: 0 })),
  },
});
```
