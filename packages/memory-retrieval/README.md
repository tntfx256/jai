# Standalone Memory retrieval

This package takes a query and a list of already authorized search functions. It does not depend on JAI or manage accounts, grant access, index data, or save evidence. Supply search functions in priority order: the first slice searches at most three concurrently, requests up to six hits each, and reports skipped sources or incomplete replies. The limits are acquisition limits, not per-source output quotas or a claim of exhaustive search.

The core ranks by distinct query-word matches (ignoring common English words when other terms are present), then original source rank and input order. It keeps attributed excerpts under a shared 4 KiB serialized UTF-8 cap and reports omissions. One failed source does not erase successful sibling evidence. Cancelling the invocation discards the result; a deadline can return partial evidence. A successful discovery with no sources usable in this invocation is distinct from a discovery or search failure.

`rankEvidence` also supports an experimental one-hop rerank of the **same** candidates, using only explicit links to unique item IDs from the same source. This does not discover new candidates, follow chains, or infer relationships from text. The JAI adapter does not enable graph mode: its host API does not supply graph links. Do not treat invocation-scoped read references as persistent IDs.

## JAI adapter

`federatedMemorySearch` in `packages/plugins/memory/src/federated-search.ts` is an alternate implementation of `memory_search`, not a new model tool. A fixture or equipped host can select it with the existing tool registry. JAI's existing/default Memory implementation stays unchanged. The adapter uses only invocation-scoped host discovery and search, with no direct calls to source systems and no read grants needed. The retrieval deadline stops waiting locally. JAI’s broker enforces its own deadline and cancels managed work when the outer invocation closes; its public API has no per-search cancellation signal.

No shipped profile, settings, live adapters or source grants are added. The outer tool's arguments and results are subject to the host's existing model, logging and context behavior; the fixed `record` field substitutes a label in tool history but is not a no-retention guarantee. Review live-source egress and retention before enabling this with real data.

## Compare

Run `node --test packages/memory-retrieval/test/comparison.test.mjs` from the repo root. One fixture compares product `memory_search` with flat search on the same synthetic notes. Both found the two expected answers before the distractor and returned no match on the unanswerable query. Separately, a constructed linked-evidence fixture gives flat and one-hop ranking the same candidates and byte budget. The linked arm keeps both required excerpts where flat keeps one. These checks measure evidence retrieval on tiny fixtures, not general search quality, model answer quality, or a production speedup.
