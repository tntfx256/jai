import type { ReactNode } from "react";
import { Package } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@jai/ui/components/ui/card";
import type { JaiPluginManifest } from "@jai/plugin-api/marketplace";

export function Row({
  title,
  description,
  children,
  row,
}: {
  title: string;
  description: ReactNode;
  children?: ReactNode;
  /** The package the row is about, where focus can return to it. */
  row?: string;
}) {
  return (
    <div className="flex min-h-[42px] items-center justify-between gap-3 py-1" data-row={row}>
      <div className="min-w-0">
        <div className="text-sm font-medium break-words">{title}</div>
        <div className="mt-0.5 text-[13px] break-words text-muted-foreground">{description}</div>
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">{children}</div>
    </div>
  );
}
export function Group({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Card className="gap-0 py-0">
      <CardHeader className="gap-0 px-3 pt-3 pb-0">
        <CardTitle className="text-[15px] font-semibold">{title}</CardTitle>
      </CardHeader>
      <CardContent className="divide-y divide-border px-3 py-1">{children}</CardContent>
    </Card>
  );
}
export function Action({
  children,
  onClick,
  disabled = false,
  primary = false,
  destructive = false,
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  primary?: boolean;
  destructive?: boolean;
}) {
  return (
    <Button
      type="button"
      size="sm"
      variant={destructive ? "destructive" : primary ? "default" : "outline"}
      className={
        primary && !destructive
          ? "bg-[var(--link)] text-[var(--on)] hover:bg-[var(--t-accent)]"
          : undefined
      }
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}
export function sourceLabel(source: string) {
  return source === "marketplace"
    ? "Marketplace"
    : source === "local-link"
      ? "Linked folder"
      : "Local copy";
}
/** The publisher line under a package. It follows the host's `official` flag alone. */
export function publisherLabel(official: boolean, source?: string) {
  if (official) return "By JAI";
  return source && source !== "marketplace" ? "Local · Unverified" : "Unverified publisher";
}
export function Notice({
  title,
  children,
  warning = false,
}: {
  title: string;
  children: ReactNode;
  warning?: boolean;
}) {
  return (
    <div role={warning ? "alert" : "status"} className="rounded-md bg-muted p-3 text-xs">
      <strong>{title}</strong>
      <div className="mt-1 text-muted-foreground">{children}</div>
    </div>
  );
}
export function Manifest({
  manifest,
  hash,
  source,
  official,
}: {
  manifest: JaiPluginManifest;
  hash?: string;
  source?: string;
  official: boolean;
}) {
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Package size={18} aria-hidden="true" />
        <div className="min-w-0">
          <div className="font-medium">{manifest.label}</div>
          <div className="text-xs break-words text-muted-foreground">
            {manifest.publisher} · {manifest.id} · {manifest.version}
            {source ? ` · ${sourceLabel(source)}` : ""}
          </div>
          <div className="text-xs text-muted-foreground">{publisherLabel(official, source)}</div>
        </div>
      </div>
      <p className="text-xs">{manifest.line}</p>
      <Group title="Declared access">
        <Row
          title="Operations"
          description={
            manifest.operations.length
              ? manifest.operations
                  .map(
                    (operation) =>
                      `${operation.id} (${operation.effect}, ${operation.default}${Object.entries(
                        operation.overrides,
                      )
                        .map(([mode, decision]) => `, ${mode}: ${decision}`)
                        .join("")})`,
                  )
                  .join(" · ")
              : "None"
          }
        />
        <Row title="Network" description={manifest.hosts.join(", ") || "None"} />
        <Row title="Programs" description={manifest.programs.join(", ") || "None"} />
        <Row
          title="Settings"
          description={
            manifest.settings.map((setting) => `${setting.id} (${setting.type})`).join(", ") ||
            "None"
          }
        />
        <Row
          title="Choices"
          description={
            manifest.choices.map((choice) => `${choice.kind} · ${choice.tag}`).join(", ") || "None"
          }
        />
        {hash && (
          <Row title="Package SHA-256" description={<span className="break-all">{hash}</span>} />
        )}
      </Group>
    </div>
  );
}
export function AccessNotice() {
  return (
    <div className="rounded-md bg-muted p-3 text-xs">
      <strong>Runs with your access</strong>
      <p className="mt-1 text-muted-foreground">
        Plugin code can read or change files and use the network with your Mac account. JAI does not
        sandbox plugins. The declarations describe access through JAI. The Marketplace checks
        package signatures and authorized publisher keys, rather than verifying real-world identity
        or auditing code.
      </p>
    </div>
  );
}
