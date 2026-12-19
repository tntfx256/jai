import { DisclosureSummary } from "./Disclosure";
import { ChatMarkdown } from "./ChatTranscript";

/**
 * A reply that went on in a fresh turn (the engine's `metrics.continued`), in two: what the model said while it worked, and the
 * checkpoint it ended with, which begins at `at` (`metrics.checkpointAt`). Without a place the whole reply is the checkpoint.
 */
export function splitCheckpoint(content: string, at = 0): { said: string; checkpoint: string } {
  return {
    said: content.slice(0, at).trim(),
    checkpoint: content
      .slice(at)
      .replace(/^\s*[#*_]*Checkpoint[*_]*:[*_]*\s*/i, "")
      .trim(),
  };
}

/** One quiet line where the conversation was compacted and the work went on. It opens to show what the model wrote down for itself. */
export function Compacted({
  checkpoint,
  defaultOpen = false,
}: {
  checkpoint: string;
  /** Design preview only. */ defaultOpen?: boolean;
}) {
  return (
    <details className="ws-compacted" open={defaultOpen || undefined}>
      <DisclosureSummary>Compacted the conversation</DisclosureSummary>
      <div className="ws-notice-body">
        <ChatMarkdown content={checkpoint} />
      </div>
    </details>
  );
}
