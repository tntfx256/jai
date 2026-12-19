# Retrieval baseline corpus

Invented memories, skills and library documents with labelled queries, copied unchanged from the archived JAI repository (`~/Projects/_archive/jai` at `fad3b30b`, `fixtures/jai-retrieval-baseline`). `corpus.json` holds the labels and each source's SHA-256, and `corpus.sha256` freezes `corpus.json`. Do not edit the labels to improve a score.

`bench/recall-baseline.mjs` reruns the memory queries against the current resolver (Phase 0 of `docs/learning-memory-plan.md`). The archive's Swift and Python embedding probes were not copied.
