# Standalone Memory retrieval

This package takes a query and a list of already authorized search functions. It does not depend on JAI or manage accounts, grant access, index data, or save evidence. Supply search functions in priority order: the first slice searches at most three concurrently, requests up to six hits each, and reports skipped sources or incomplete replies. The limits are acquisition limits, not per-source output quotas or a claim of exhaustive search.

The core ranks by distinct query-word matches (ignoring common English words when other terms are present), then original source rank and input order. It keeps attributed excerpts under a shared 4 KiB serialized UTF-8 cap and reports omissions. One failed source does not erase successful sibling evidence. Cancelling the invocation discards the result; a deadline can return partial evidence. A successful discovery with no sources usable in this invocation is distinct from a discovery or search failure.

`rankEvidence` also supports an experimental one-hop rerank of the **same** candidates, using only explicit links to unique item IDs from the same source. This does not discover new candidates, follow chains, or infer relationships from text. The JAI adapter does not enable graph mode: its host API does not supply graph links. Do not treat invocation-scoped read references as persistent IDs.

## JAI adapter

The installed desktop uses `federatedSearch` alongside the selected Memory slot's local search. In the Plugins dialog, open Memory and choose its search and read sources. The source list comes from the capabilities of the active installed tools. Every source and operation starts disabled. Search permission allows sending the query to the source. Read permission allows fetching a matching result using a short-lived broker reference. The public Web source requires a configured Tavily key.

Grants are tied to the exact installed Memory and source artifacts in the local profile. They survive restart and are removed on explicit revocation or withdrawal of an artifact. A source's key change invalidates its existing access revisions. The broker owns all dispatch, access checks and cancellation. The neutral retrieval package never calls a provider directly.

The alternate fixture implementation `federatedMemorySearch` in the Memory plugin package delegates to the same helper and searches without reading results. The installed desktop keeps Memory's local search behavior and supplements its output with enabled sources. Tool history keeps a label in place of the external evidence. The outer tool's arguments and results are still subject to the host's model, logging and context behavior. Enable sources with that data flow in mind.

## Compare

Run `node --test packages/memory-retrieval/test/comparison.test.mjs` from the repo root. One fixture compares product `memory_search` with flat search on the same synthetic notes. Both found the two expected answers before the distractor and returned no match on the unanswerable query. Separately, a constructed linked-evidence fixture gives flat and one-hop ranking the same candidates and byte budget. The linked arm keeps both required excerpts where flat keeps one. These checks measure evidence retrieval on tiny fixtures, not general search quality, model answer quality, or a production speedup.
