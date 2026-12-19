import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";

/** The label of a <details> block: a Lucide chevron that turns down when the block is open, in place of the browser's triangle. */
export function DisclosureSummary({ children }: { children: ReactNode }) {
  return (
    <summary className="ws-disclosure-summary">
      <ChevronRight className="ws-disclosure" size={14} aria-hidden="true" />
      {children}
    </summary>
  );
}
