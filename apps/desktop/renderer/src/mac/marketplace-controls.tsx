import type { ReactNode } from "react";
import { Package } from "lucide-react";
import { Badge } from "@jai/ui/components/ui/badge";
import { Button } from "@jai/ui/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@jai/ui/components/ui/card";
import type {
  JaiPluginManifest,
  PluginKind,
  SettingDeclaration,
} from "@jai/plugin-api/marketplace";

export function Row({
  title,
  description,
  children,
  row,
  badge,
}: {
  title: string;
  description: ReactNode;
  children?: ReactNode;
  /** The package the row is about, where focus can return to it. */
  row?: string;
  /** The trust label, on a line of its own so it is never read as part of the package's text. */
  badge?: ReactNode;
}) {
  return (
    <div className="flex min-h-[42px] items-center justify-between gap-3 py-1" data-row={row}>
      <div className="min-w-0">
        <div className="text-sm font-medium break-words">{title}</div>
        <div className="mt-0.5 text-[13px] break-words text-muted-foreground">{description}</div>
        {badge && <div className="mt-1">{badge}</div>}
      </div>
      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">{children}</div>
    </div>
  );
}
export function Group({
  title,
  aside,
  children,
}: {
  title: string;
  /** Right of the title. */
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Card className="gap-0 py-0">
      <CardHeader className="flex flex-row items-center justify-between gap-2 px-3 pt-3 pb-0">
        <CardTitle className="text-[15px] font-semibold">{title}</CardTitle>
        {aside}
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
  submit = false,
  label,
}: {
  children: ReactNode;
  onClick?: () => void;
  /** Its accessible name, when the same words are on several buttons. It starts with those words. */
  label?: string;
  /** Sends the form it is in. */
  submit?: boolean;
  disabled?: boolean;
  primary?: boolean;
  destructive?: boolean;
}) {
  return (
    <Button
      type={submit ? "submit" : "button"}
      size="sm"
      variant={destructive ? "destructive" : primary ? "default" : "outline"}
      className={
        primary && !destructive
          ? "bg-[var(--link)] text-[var(--on)] hover:bg-[var(--t-accent)]"
          : undefined
      }
      disabled={disabled}
      onClick={onClick}
      aria-label={label}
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
function publisherLabel(official: boolean, source?: string) {
  if (official) return "By JAI";
  return source && source !== "marketplace" ? "Local · Unverified" : "Unverified publisher";
}
/**
 * The trust label. It follows the host's `official` flag alone and is drawn as a badge holding no package text: a publisher,
 * name or description may say "By JAI", but none of them can draw one.
 */
export function PublisherLabel({ official, source }: { official: boolean; source?: string }) {
  return (
    <Badge
      variant={official ? "secondary" : "outline"}
      data-publisher-label={official ? "official" : "unverified"}
    >
      {publisherLabel(official, source)}
    </Badge>
  );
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
/**
 * What JAI hands to each kind of part, in JAI's words: the kind decides, never what the plugin says of itself. "JAI gives it", since a
 * plugin can take more by itself (AccessNotice). plugin-sees.test.mjs holds the calls behind each sentence. JAI installs no other kind.
 */
export const GIVEN: Record<Exclude<PluginKind, "listener" | "channel" | "ui">, string> = {
  provider:
    "JAI gives it everything the model gets: your messages, files and tool results. It can also get the key or sign-in you connect.",
  context:
    "JAI gives it the whole conversation, with tool results and the text of attached files. It also gets your instructions, saved facts and list of skills.",
  memory:
    "JAI gives it your saved facts and your recent messages. If you turn on Learn from work, it also gets agents’ replies and parts of their tool calls and results.",
  router: "JAI gives it your messages, and the list of your models with their limits.",
  instructions:
    "JAI gives it your instruction files, from your project and your home folder. One made by JAI can also read the files they name, and the settings of Codex, Claude Code and Gemini CLI.",
  skills: "JAI gives it the names and descriptions of your skills, and where they are.",
  logs: "JAI gives it every message, every tool call with its result, and what goes to and comes from the model, its thinking included, but no pictures or PDFs. JAI first hides the keys it recognizes.",
  tool: "JAI gives it what the model asks for, the chat’s folder, and what comes back, such as page text, pictures or command output.",
  organizer:
    "JAI gives it your calendar, to-dos and mail from the accounts you connected, and Apple Reminders if you use it.",
};
const PAYS = { plan: "your plan", key: "your key", free: "nothing" } as const;
/** What a model plugin says about who pays, as its words and never as JAI's finding. */
export const paysLine = ({ model }: Pick<JaiPluginManifest, "model">) =>
  model ? `It says you pay with: ${PAYS[model.pays]}` : null;
/** One declared setting in full: a plugin's title alone can hide what its ID, its default or its choices say. */
function settingWords({
  id,
  type,
  title,
  help,
  choices,
  needed,
  packSettable,
  ...setting
}: SettingDeclaration) {
  const facts = [
    type === "secret" ? "key" : type,
    needed && "needed",
    choices && `one of ${choices.map(({ label, value }) => `${label} (${value})`).join(", ")}`,
    setting.default !== undefined && `default ${setting.default}`,
    packSettable && "a pack may set it",
  ].filter(Boolean);
  return `${title ? `“${title}” (${id})` : id}: ${facts.join("; ")}${help ? `. “${help}”` : ""}`;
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
          <div className="mt-1">
            <PublisherLabel official={official} source={source} />
          </div>
        </div>
      </div>
      <p className="text-xs">{manifest.line}</p>
      <div className="rounded-md bg-muted p-3 text-xs" data-given>
        <strong>What it sees</strong>
        {manifest.kinds.map((kind) => (
          <p key={kind} className="mt-1 text-muted-foreground">
            {GIVEN[kind as keyof typeof GIVEN] ??
              "JAI can’t use this part, so it gives it nothing."}
          </p>
        ))}
      </div>
      <Group title="Declared access">
        {manifest.model && <Row title="Payment" description={paysLine(manifest)} />}
        <Row
          title="Operations"
          description={
            manifest.operations.some(({ id }) => !id.startsWith("secrets."))
              ? manifest.operations
                  .filter(({ id }) => !id.startsWith("secrets.")) // Its own keys. JAI never asks for them.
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
            manifest.settings.length
              ? manifest.settings.map((setting) => (
                  <span key={setting.id} className="mt-1 block first:mt-0" data-setting>
                    {settingWords(setting)}
                  </span>
                ))
              : "None"
          }
        />
        {manifest.signIn && (
          <Row
            title="Sign-in"
            description={`“${manifest.signIn.title}”${manifest.signIn.needed ? ": needed" : ""}${manifest.signIn.help ? `. “${manifest.signIn.help}”` : ""}`}
          />
        )}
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
        sandbox plugins. JAI applies permissions only to actions done through it, and does not
        enforce the network and program lists. The Marketplace checks package signatures and
        authorized publisher keys, rather than verifying real-world identity or auditing code.
      </p>
    </div>
  );
}
