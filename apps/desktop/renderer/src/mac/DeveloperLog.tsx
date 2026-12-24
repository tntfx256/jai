import * as React from "react";
import { Action } from "./marketplace-controls";
import type { InstalledPlugin, MarketplaceAPI } from "./marketplace-types";

type Lines = Awaited<ReturnType<NonNullable<MarketplaceAPI["developerLog"]>>>;
const line = ({ at, text }: { at: number; text: string }) =>
  `${new Date(at).toLocaleTimeString("en-GB")} ${text}`;

/** What a local plugin printed, its errors included, for the person who writes it. JAI keeps nothing for a Marketplace plugin. */
export function DeveloperLog({ plugin, api }: { plugin: InstalledPlugin; api: MarketplaceAPI }) {
  const [lines, setLines] = React.useState<Lines>(null);
  const [status, setStatus] = React.useState("");
  const { lineage } = plugin;
  const read = React.useCallback(
    async (clear: boolean) => setLines((await api.developerLog?.({ lineage, clear })) ?? null),
    [api, lineage],
  );
  React.useEffect(() => {
    const look = () => void read(false).catch(() => {});
    look();
    const timer = setInterval(look, 2000);
    return () => clearInterval(timer);
  }, [read]);
  if (!lines) return null;
  const all = lines.map(line).join("\n");
  return (
    <section className="space-y-2" aria-label="Developer log">
      <h3 className="text-sm font-semibold">Developer log</h3>
      <p className="text-[13px] text-muted-foreground">
        What this plugin printed, with its own errors. It can hold keys or private text, so look
        before you share it. JAI forgets it when you quit.
      </p>
      {lines.length > 0 ? (
        <pre
          tabIndex={0}
          aria-label="Developer log lines"
          dir="ltr"
          className="max-h-60 overflow-auto rounded-md bg-muted p-3 font-mono text-xs break-words whitespace-pre-wrap"
        >
          {all}
        </pre>
      ) : (
        <p className="text-sm text-muted-foreground">Nothing printed yet.</p>
      )}
      <div className="flex items-center gap-2">
        <Action
          disabled={!lines.length}
          onClick={() =>
            void navigator.clipboard.writeText(all).then(
              () => setStatus("Copied"),
              () => setStatus("Couldn’t copy the log. Try again."),
            )
          }
        >
          Copy Log
        </Action>
        <Action
          disabled={!lines.length}
          onClick={() =>
            void read(true).then(
              () => setStatus("Cleared"),
              () => setStatus("Couldn’t clear the log. Try again."),
            )
          }
        >
          Clear Log
        </Action>
        <span role="status" className="text-xs">
          {status}
        </span>
      </div>
    </section>
  );
}
