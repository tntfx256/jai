# Write a Logger

A Logger writes down what happens in a chat: each message, each request to the model and its answer, and each tool call. JAI calls it while a reply runs. JAI has one Logger in use at a time.

In the manifest, use `"kinds": ["logs"]` and `"choices": [{ "kind": "logs", "tag": "file@1" }]`. `file@1` is the only interface JAI has for a Logger. The person must choose **Manage**, then **Use**, or JAI never calls it.

What else your plugin can use, such as settings and keys, is on [What every plugin gets](every-plugin.md). A Logger needs no `operations`: writing its own files is not one.

## Methods

Your plugin must have all of these. A log is one `logger.open`, a `logger.write` for each event, then one `logger.close`. `chatId` and `replyId` together name it:

- Most logs are of one reply. JAI can open the same one again after it was closed, for example when the memory learns from the reply. Then add to it.
- When an agent starts, JAI opens a short log in the chat that started it, with the agent's `replyId`, while the agent's own log is open.
- A `replyId` that starts with `loop-check-` or `work-check-` is a check of JAI's own. It has no `start` and no `end`.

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
| `logger.writeError` | `null`                              | `null`, or a text when you can't write                                                |

- `turn` is `{ chatId, title, replyId }`.
- `caps` are the limits: `keepDays` (3, 7, 14, 30 or 90), `fileMB` for one file (16, 64 or 256) and `totalMB` for all of them (256, 1024 or 5120).
- JAI has no screen yet for the limits and the size of an installed Logger. So today the limits of a new profile stay at 14 days, 64 MB and 1024 MB, and JAI does not call `logger.usage`, `logger.overCaps` and `logger.writeError`. Write them anyway: a screen can come.
- One MB is 1024 × 1024 bytes. Days are local dates, and today is the first of `keepDays`.
- `now` is a time in milliseconds, and can be left out. Then use the time now.
- A day file is a path in the `logs` folder of your plugin's own folder: `<chatId>/2026-12-24.jsonl`. Other names are not allowed. JAI lets the person open these files. `chatId` is a safe folder name: letters, digits, `_` and `-`. If you keep your logs elsewhere or send them away, return `[]`.

If a method returns something else than this table says, JAI stops the plugin until JAI starts again.

## Events

`kind` says what happened, and `fields` holds the details. These are the ones you will see most:

| `kind`           | When                                                | Some of `fields`                                                    |
| ---------------- | --------------------------------------------------- | ------------------------------------------------------------------- |
| `start`          | A reply starts                                      | `text`, the person's message, or `wake`; `role`, `memory`, `logger` |
| `route`          | A model is chosen                                   | `provider`, `model`, `effort`, `why`                                |
| `wire`           | A request goes to the model, or an event comes back | `purpose`, `what`, and the content                                  |
| `round`          | One round of the model and its tools is over        | sizes and times                                                     |
| `tool_call`      | The model calls a tool                              | `name`, `arguments`, `callId`                                       |
| `tool_result`    | The tool answered                                   | `name`, `status`, `content`, `callId`                               |
| `steer`          | The model gets more to read while the reply runs    | `messages` from the person, `notes` from JAI                        |
| `compaction`     | The chat is made shorter for the model              | `route`                                                             |
| `attempt_failed` | A model failed and JAI may try another              | `code`, `message`                                                   |
| `agent_turn`     | An agent of this chat starts a reply                | `agentChat`, `title`, `files`                                       |
| `end`            | The reply is over                                   | `status`: `complete`, `stopped` or `failed`; `metrics`              |

There are also `discovery` (a model service did not answer), `context_refused` (the chat was too long for the model), `loop_check`, `work_check`, `reflection_start`, `reflection_output` and `reflection_end` (the memory learns). More can come, so write down a kind or field you don't know instead of failing.

`attempt` is in the `fields` of a reply once a model is chosen, and counts the tries.

JAI hides the keys and tokens it recognizes, and replaces pictures and PDFs with their size and hash. It can't recognize every secret, so treat the rest as private.

## Rules

- **Be quick.** Each call may take 5 seconds; `logger.usage`, `logger.overCaps`, `logger.chatFolder` and `logger.writeError` may take 30. JAI waits for `logger.open` before the reply starts, and for `logger.close` before the next message. It does not wait for `logger.write`, but it keeps only 64 events waiting and drops the rest.
- **Don't fail.** If one `logger.write` throws or is too slow, JAI writes no more to that log.
- **Keep logs apart.** Calls for one log come one at a time and in order, and JAI closes a log before it opens it again. Several logs can be open at once, also in one chat, and their calls mix. Use `chatId` and `replyId` together to tell them apart.
- **Keep the size of a file while you write.** Use `fileMB` from `logger.open`. When a day's file is full, write one line that says so and skip the rest of that day. Most of the size is `wire`, so JAI's own Logger stops those events a little earlier and still has room for errors.
- **Remove old files only in `logger.prune`.** JAI calls it when it starts and about once a day. First remove the days that are older than `keepDays`, then the oldest days until the rest fits `totalMB`. Leave the files of a log that is still open.
- **Forget a deleted chat.** After `logger.removeChat`, don't write for that chat again, also when a log is still open.
- **Work without a needed setting.** If your key is missing, keep the local log and skip only what needs the key.

## Example

This one keeps a short line for each event, with a name from its settings. In the manifest, set `"apiVersion": "^1.1.0"` and:

```json
"settings": [{ "id": "team", "type": "string", "packSettable": false, "title": "Team" }]
```

The entry:

```js
import { appendFileSync, existsSync, mkdirSync, rmSync } from "node:fs";

const yes = () => true;
const method = (run) => ({ args: yes, result: yes, run });
const pad = (number) => String(number).padStart(2, "0");
const dayFile = (chatId) => {
  const now = new Date();
  return `${chatId}/${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.jsonl`;
};
const files = new Map(); // The day files of each open log.
const log = ({ chatId, replyId }) => `${chatId}/${replyId}`;
const deleted = new Set(); // Chats that must not come back.

export const activate = () => ({
  version: 1,
  hostMethods: ["settings.get"],
  methods: {
    "logger.open": method(({ turn }) => {
      files.set(log(turn), new Set());
      return true;
    }),
    "logger.write": method(async ({ chatId, replyId, kind }, { host }) => {
      const { team } = await host.call("settings.get", null);
      if (deleted.has(chatId)) return [];
      // A real Logger also stops when the day's file is as big as `fileMB` allows.
      const file = dayFile(chatId);
      mkdirSync(`logs/${chatId}`, { recursive: true });
      appendFileSync(
        `logs/${file}`,
        JSON.stringify({ at: Date.now(), team, replyId, kind }) + "\n",
      );
      files.get(log({ chatId, replyId }))?.add(file);
      return [file];
    }),
    "logger.close": method((which) => {
      const written = [...(files.get(log(which)) ?? [])];
      files.delete(log(which));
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
