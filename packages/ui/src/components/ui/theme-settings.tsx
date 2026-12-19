import * as React from "react";
import {
  colorRoles,
  installTheme,
  parseTheme,
  removeTheme,
  resolveTheme,
  selectTheme,
  themeInstallStatus,
  THEME_MAX_BYTES,
  type ResolvedTheme,
  type Theme,
  type ThemeStore,
} from "@tntfx/jai-theme";
import { Check, ChevronDown, Plus } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@jai/ui/components/ui/alert";
import { Button } from "@jai/ui/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@jai/ui/components/ui/collapsible";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@jai/ui/components/ui/dialog";
import { Input } from "@jai/ui/components/ui/input";
import { cn } from "@jai/ui/lib/utils";
type Snapshot = { store: ThemeStore; recovered: boolean };
type Preview = { theme: Theme; action: "install" | "select" | "replace"; previous?: Theme };
type Failure = { title: string; message: string; choosingFile?: boolean };
const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

function Selected() {
  return (
    <span className="flex shrink-0 items-center gap-1 text-sm">
      <Check size={14} aria-hidden="true" />
      Selected
    </span>
  );
}

function PaletteSample({ label, resolved }: { label: string; resolved: ResolvedTheme }) {
  const { colors } = resolved;
  return (
    <div
      className="flex min-w-0 flex-col gap-2 rounded-lg border p-3"
      style={{ backgroundColor: colors.card, color: colors.text }}
    >
      <span className="text-xs" style={{ color: colors.secondaryText }}>
        {label}
      </span>
      <strong className="text-sm">Today’s reading</strong>
      <p className="m-0 text-sm" style={{ color: colors.mutedText }}>
        Here is your reading plan.
      </p>
      <span
        className="self-start rounded-md px-3 py-1 text-sm font-medium"
        style={{ backgroundColor: colors.accent, color: colors.onAccent }}
      >
        Send
      </span>
    </div>
  );
}

function ThemePreview({
  pending,
  busy,
  failure,
  onClose,
  onApply,
  onRefresh,
  touchTarget,
}: {
  pending: Preview | null;
  busy: boolean;
  failure?: Failure;
  onClose: () => void;
  onApply: (allowWarnings: boolean) => void;
  onRefresh?: () => void;
  touchTarget?: string;
}) {
  if (!pending) return null;
  const { theme, action, previous } = pending;
  const light = resolveTheme(theme, "light");
  const dark = resolveTheme(theme, "dark");
  const warnings = [...light.warnings, ...dark.warnings];
  const substitutions = [...light.substitutions, ...dark.substitutions];
  const substitutedRoles = colorRoles.filter(
    (role) => light.substitutedRoles.includes(role) || dark.substitutedRoles.includes(role),
  );
  const title = action === "replace" ? `Replace ${previous?.name ?? theme.name}?` : "Preview Theme";
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="max-h-[calc(100dvh-2rem)] gap-4 overflow-y-auto sm:max-w-lg"
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>Local file · publisher not verified</DialogDescription>
        </DialogHeader>
        <div className="min-w-0">
          <p className="m-0 text-sm font-medium break-words">{theme.name}</p>
          <p className="m-0 text-xs break-words text-muted-foreground">
            {theme.publisher} · {theme.version} · {theme.license}
          </p>
          {previous && (
            <p className="mt-2 mb-0 text-sm break-words">
              Replace {previous.publisher} · {previous.version} with {theme.publisher} ·{" "}
              {theme.version}. Review both previews before replacing the installed theme.
            </p>
          )}
        </div>
        <div className="grid grid-cols-2 gap-2">
          <PaletteSample label="Light" resolved={light} />
          <PaletteSample label="Dark" resolved={dark} />
        </div>
        {warnings.length > 0 && (
          <Alert>
            <AlertTitle>Low contrast</AlertTitle>
            <AlertDescription>
              <ul className="m-0 list-disc space-y-1 pl-4">
                {warnings.map((warning, index) => (
                  <li key={index}>{warning.message}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}
        {substitutions.length > 0 && (
          <Alert>
            <AlertTitle>Protected colors use accessible fallbacks</AlertTitle>
            <AlertDescription>
              {substitutedRoles.length > 0 && (
                <p className="m-0 break-words">Changed roles: {substitutedRoles.join(", ")}.</p>
              )}
              <ul className="m-0 list-disc space-y-1 pl-4">
                {substitutions.map((warning, index) => (
                  <li key={index}>{warning.message}</li>
                ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}
        <Collapsible>
          <CollapsibleTrigger
            render={
              <Button variant="ghost" className={cn("w-full justify-between", touchTarget)} />
            }
          >
            License <ChevronDown aria-hidden="true" />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <pre className="max-h-40 overflow-auto text-xs break-words whitespace-pre-wrap">
              {theme.licenseText}
            </pre>
          </CollapsibleContent>
        </Collapsible>
        {failure && (
          <Alert variant="destructive">
            <AlertTitle>{failure.title}</AlertTitle>
            <AlertDescription>{failure.message}</AlertDescription>
            {onRefresh && (
              <Button
                variant="outline"
                size="sm"
                className={cn("mt-2 justify-self-start", touchTarget)}
                onClick={onRefresh}
              >
                Refresh themes
              </Button>
            )}
          </Alert>
        )}
        <DialogFooter>
          <Button variant="outline" className={touchTarget} disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            className={touchTarget}
            disabled={busy}
            onClick={() => onApply(warnings.length > 0)}
          >
            {busy
              ? "Saving…"
              : warnings.length
                ? "Apply Anyway"
                : action === "replace"
                  ? "Replace Theme"
                  : action === "select"
                    ? "Use Theme"
                    : "Install Theme"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Identical local theme workflow for the desktop settings pane and the phone's appearance sheet. */
export function ThemeSettings({
  snapshot,
  save,
  pickFile,
  devicePicker = false,
  touch = false,
  refresh,
  disabled = false,
  formatError = errorMessage,
}: {
  snapshot: Snapshot;
  save: (store: ThemeStore) => Promise<unknown> | unknown;
  pickFile?: () => Promise<string | null>;
  devicePicker?: boolean;
  touch?: boolean;
  refresh?: () => void;
  disabled?: boolean;
  formatError?: (error: unknown) => string;
}) {
  const { store, recovered } = snapshot;
  const input = React.useRef<HTMLInputElement>(null);
  const busyRef = React.useRef(false);
  const [busy, setBusy] = React.useState(false);
  const [pending, setPending] = React.useState<Preview | null>(null);
  const [failure, setFailure] = React.useState<Failure>();
  const [notice, setNotice] = React.useState("");
  const resetFeedback = () => {
    setFailure(undefined);
    setNotice("");
  };
  const run = async (work: () => Promise<void> | void, title: string, choosingFile = false) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    resetFeedback();
    try {
      await work();
    } catch (error) {
      setFailure({ title, message: formatError(error), choosingFile });
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  const prepare = (text: string) => {
    const theme = parseTheme(text);
    const status = themeInstallStatus(store, theme);
    if (status === "installed") {
      setNotice(`${theme.name} is already installed.`);
      return;
    }
    setPending({
      theme,
      action: status === "replace" ? "replace" : "install",
      previous: store.themes.find((item) => item.id === theme.id),
    });
  };
  const add = () => {
    if (devicePicker) {
      input.current?.click();
      return;
    }
    if (pickFile)
      void run(
        async () => {
          const text = await pickFile();
          if (text !== null) prepare(text);
        },
        "Couldn’t add theme",
        true,
      );
  };
  const use = (theme: Theme) => {
    const warnings =
      resolveTheme(theme, "light").warnings.length + resolveTheme(theme, "dark").warnings.length;
    if (warnings) {
      resetFeedback();
      setPending({ theme, action: "select" });
    } else
      void run(
        () => Promise.resolve(save(selectTheme(store, theme.id))).then(() => undefined),
        "Couldn’t select theme",
      );
  };
  const confirm = (allowWarnings: boolean) => {
    if (!pending) return;
    void run(async () => {
      const { theme, action, previous } = pending;
      if (action === "select" && themeInstallStatus(store, theme) !== "installed")
        throw new Error("Theme changed. Close the preview and choose it again.");
      if (
        action === "replace" &&
        (!previous || themeInstallStatus(store, previous) !== "installed")
      )
        throw new Error("Installed theme changed. Close the preview and choose the file again.");
      const next =
        action === "select"
          ? selectTheme(store, theme.id, { allowWarnings })
          : installTheme(store, theme, { replace: action === "replace", allowWarnings });
      await save(next);
      setPending(null);
    }, "Couldn’t save theme");
  };
  const locked = disabled || busy;
  const touchTarget = touch ? "min-h-12 min-w-12" : undefined;
  return (
    <section aria-label="Theme" className="flex min-w-0 flex-col gap-2 pb-3">
      <h3 className="m-0 text-sm font-medium">Theme</h3>
      {recovered && (
        <p role="status" className="m-0 text-sm text-muted-foreground">
          Theme unavailable. JAI default restored.
        </p>
      )}
      <ul
        className="m-0 max-h-[42dvh] list-none divide-y divide-border overflow-y-auto rounded-lg border p-0"
        aria-label="Installed themes"
      >
        <li className="flex min-h-11 items-center justify-between gap-2 px-3 py-2">
          <span className="text-sm font-medium">JAI Default</span>
          {store.activeId === null ? (
            <Selected />
          ) : (
            <Button
              variant="outline"
              size="sm"
              className={touchTarget}
              aria-label="Use JAI Default"
              disabled={locked}
              onClick={() =>
                void run(async () => {
                  await save(selectTheme(store, null));
                }, "Couldn’t select theme")
              }
            >
              Use
            </Button>
          )}
        </li>
        {store.themes.map((theme) => (
          <li
            key={theme.id}
            className="flex min-h-11 flex-wrap items-center justify-between gap-2 px-3 py-2"
          >
            <div className="min-w-0 flex-1 break-words">
              <p className="m-0 text-sm font-medium">{theme.name}</p>
              <p className="m-0 text-xs text-muted-foreground">
                {theme.publisher} · {theme.version}
              </p>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {store.activeId === theme.id ? (
                <Selected />
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  className={touchTarget}
                  aria-label={`Use ${theme.name}`}
                  disabled={locked}
                  onClick={() => use(theme)}
                >
                  Use
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                className={touchTarget}
                aria-label={`Remove ${theme.name}`}
                disabled={locked}
                onClick={() =>
                  void run(async () => {
                    await save(removeTheme(store, theme.id));
                  }, "Couldn’t remove theme")
                }
              >
                Remove
              </Button>
            </div>
          </li>
        ))}
      </ul>
      {devicePicker && (
        // Android DocumentsUI disables custom .jaitheme files under MIME filters. Let the picker
        // return any local file; the bounded UTF-8 JSON/schema validation below is the authority.
        <Input
          ref={input}
          type="file"
          className="hidden"
          tabIndex={-1}
          aria-label="Theme file"
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file)
              void run(
                async () => {
                  if (file.size > THEME_MAX_BYTES)
                    throw new Error("Theme exceeds the 64 KiB limit.");
                  const bytes = await file.arrayBuffer();
                  if (bytes.byteLength > THEME_MAX_BYTES)
                    throw new Error("Theme exceeds the 64 KiB limit.");
                  let text: string;
                  try {
                    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
                  } catch {
                    throw new Error("Choose a UTF-8 JSON theme file.");
                  }
                  prepare(text);
                },
                "Couldn’t add theme",
                true,
              );
          }}
        />
      )}
      {!pending && failure && (
        <Alert variant="destructive">
          <AlertTitle>{failure.title}</AlertTitle>
          <AlertDescription>{failure.message}</AlertDescription>
          {refresh && !failure.choosingFile && (
            <Button
              size="sm"
              variant="outline"
              className={cn("mt-2 justify-self-start", touchTarget)}
              onClick={() => {
                refresh();
                resetFeedback();
              }}
            >
              Refresh themes
            </Button>
          )}
        </Alert>
      )}
      {notice && (
        <p role="status" className="m-0 text-xs text-muted-foreground">
          {notice}
        </p>
      )}
      <Button
        className={cn("self-start", touchTarget)}
        disabled={locked || (!devicePicker && !pickFile)}
        onClick={add}
      >
        <Plus aria-hidden="true" />
        {failure?.choosingFile ? "Choose Another File…" : "Add Theme…"}
      </Button>
      <ThemePreview
        pending={pending}
        busy={busy}
        failure={failure}
        touchTarget={touchTarget}
        onRefresh={
          refresh
            ? () => {
                setPending(null);
                refresh();
                resetFeedback();
              }
            : undefined
        }
        onClose={() => {
          setPending(null);
          resetFeedback();
        }}
        onApply={confirm}
      />
    </section>
  );
}
