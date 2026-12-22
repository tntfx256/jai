# Benchmarking

```sh
pnpm bench
```

This is a deterministic benchmark of JAI's engine. A scripted model answers through the real engine, tool loop and tools, and no provider is called. It shows how many requests each task takes, how large they are and how much of each repeats an earlier one.

**It does not load installed plugins.** It measures the code in `packages/`, so use it for a change you make there. There is no benchmark for a packaged plugin yet.

| Column | Meaning |
|---|---|
| `turns`, `replies`, `failed` | User turns, replies produced and replies that failed |
| `modelRequests`, `compactionRequests` | Requests to the model, and requests to summarise history |
| `toolCalls` | Tool calls made |
| `requestChars` | Total size of all requests; lower is cheaper |
| `freshChars` | The part a provider's prompt cache could not serve; lower is better |
| `repeatedShare` | Share of request text that repeated an earlier request; higher is better |
| `firstRequestChars`, `largestRequestChars`, `compactionChars` | Size of the first, the largest and the summarising requests |
| `ms` | Wall time on your machine; it varies between runs |

To compare a change, save both runs and diff them:

```sh
pnpm --filter @jai/engine bench --json /absolute/path/before.json
pnpm --filter @jai/engine bench --json /absolute/path/after.json
```

Name tasks to run only those (`pnpm --filter @jai/engine bench tools-3x3 long-30`). `--select read_file=<id>@<version>` picks a built-in implementation for `read_file`, `search_files`, `find_paths`, `edit_file` or `skill_read`. The tasks are defined in [`tasks.mjs`](../../../packages/engine/bench/tasks.mjs).
