import type { ReactNode } from "react";
import { Check, Loader2, TriangleAlert } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@jai/ui/components/ui/alert";
import { Button } from "@jai/ui/components/ui/button";
import {
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@jai/ui/components/ui/card";
import { Input } from "@jai/ui/components/ui/input";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@jai/ui/components/ui/item";
import { cn } from "@jai/ui/lib/utils";

// The parts of Settings and Providers the boards draw and the phone's screens are made of (docs/design/phone-app.md, "P4c"): each takes its
// data and its handlers as props; the boards pass fixed values and no handlers.

export type ProviderState =
  | "Connected"
  | "Not signed in"
  | "No key"
  | "Key saved"
  | "Needs consent"
  | "Unavailable"
  | "Checking…";

/** One provider on the Providers page: its name, how it stands, and what can be done (sign in, add a key, replace, remove). */
export function ProviderRow({
  name,
  state,
  detail,
  action,
}: {
  name: string;
  state: ProviderState;
  detail?: string;
  action?: ReactNode;
}) {
  return (
    <div role="listitem">
      <Item size="sm" className="min-h-12 rounded-none border-0 py-2">
        <ItemContent className="gap-0">
          <ItemTitle className="text-base">{name}</ItemTitle>
          <ItemDescription className="flex items-center gap-1.5">
            <span
              aria-hidden
              className={cn(
                "size-1.5 rounded-full",
                state === "Connected" || state === "Key saved"
                  ? "bg-emerald-500"
                  : "bg-muted-foreground/50",
              )}
            />
            {state}
            {detail ? ` · ${detail}` : ""}
          </ItemDescription>
        </ItemContent>
        {action && <ItemActions>{action}</ItemActions>}
      </Item>
    </div>
  );
}

/** A text button in a provider row. */
export function RowAction({
  children,
  onClick,
  destructive,
  disabled,
}: {
  children: ReactNode;
  onClick?: () => void;
  destructive?: boolean;
  disabled?: boolean;
}) {
  return (
    <Button
      variant="ghost"
      className={cn("h-12 rounded-full px-3", destructive && "text-destructive")}
      onClick={onClick}
      disabled={disabled}
    >
      {children}
    </Button>
  );
}

/** The key sheet: a key is typed, checked (the engine's own sentence when it is not accepted) and saved. */
export function KeySheetBody({
  provider,
  state = "empty",
  value,
  onChange,
  note = "Paste a key. It stays in this phone’s secure storage.",
  message = `${provider} didn’t accept that key.`,
  onCancel,
  onSave,
}: {
  provider: string;
  state?: "empty" | "saving" | "refused";
  /** The live sheet's text; without it this is a board, whose field is filled for every state but empty. */
  value?: string;
  onChange?: (value: string) => void;
  note?: string;
  /** What was wrong, in the engine's words: rejected, unreachable, no credits. */
  message?: string;
  onCancel?: () => void;
  onSave?: () => void;
}) {
  const shown = value ?? (state === "empty" ? "" : "sk-or-v1-9d2c41aa7e");
  return (
    <>
      <CardHeader>
        <CardTitle className="text-lg">{provider} key</CardTitle>
        <CardDescription>{note}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        <Input
          aria-label={`${provider} key`}
          type="password"
          value={shown}
          placeholder="Key"
          readOnly={!onChange}
          onChange={(event) => onChange?.(event.target.value)}
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          aria-invalid={state === "refused"}
          className="h-12 rounded-2xl font-mono"
        />
        {state === "refused" && (
          <p role="alert" className="m-0 text-sm text-destructive">
            {message}
          </p>
        )}
      </CardContent>
      <CardFooter className="gap-2">
        <Button variant="outline" className="h-12 flex-1 rounded-2xl" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          className="h-12 flex-1 rounded-2xl"
          disabled={shown.trim() === "" || state === "saving"}
          onClick={onSave}
        >
          {state === "saving" ? (
            <>
              <Loader2 className="animate-spin" /> Checking…
            </>
          ) : (
            "Save"
          )}
        </Button>
      </CardFooter>
    </>
  );
}

/** A sign-out or a key removal: what goes, and what stays. */
export function ConfirmSheetBody({
  title,
  text,
  confirm,
  onCancel,
  onConfirm,
  error,
  busy,
}: {
  title: string;
  text: string;
  confirm: string;
  onCancel?: () => void;
  onConfirm?: () => void;
  error?: string;
  busy?: boolean;
}) {
  return (
    <>
      <CardHeader>
        <CardTitle className="text-lg">{title}</CardTitle>
        <CardDescription>{text}</CardDescription>
      </CardHeader>
      {error && (
        <CardContent>
          <p role="alert" className="m-0 text-sm text-destructive">
            {error}
          </p>
        </CardContent>
      )}
      <CardFooter className="gap-2">
        <Button variant="outline" className="h-12 flex-1 rounded-2xl" onClick={onCancel}>
          Cancel
        </Button>
        <Button
          variant="destructive"
          className="h-12 flex-1 rounded-2xl"
          disabled={busy}
          onClick={onConfirm}
        >
          {confirm}
        </Button>
      </CardFooter>
    </>
  );
}

/** A setting with a few fixed values: Instructions, Memory, Appearance. */
export function ChoiceSheetBody({
  title,
  options,
  selected,
  onPick,
}: {
  title: string;
  options: { name: string; detail?: string }[];
  selected: string;
  onPick?: (name: string) => void;
}) {
  return (
    <>
      <CardHeader>
        <CardTitle className="text-lg">{title}</CardTitle>
      </CardHeader>
      <CardContent>
        <ItemGroup className="gap-0 divide-y divide-border" role="radiogroup" aria-label={title}>
          {options.map((o) => (
            <Item
              key={o.name}
              size="sm"
              className="min-h-12 rounded-none border-0 text-left"
              render={
                <button
                  type="button"
                  role="radio"
                  aria-checked={o.name === selected}
                  onClick={() => onPick?.(o.name)}
                />
              }
            >
              <ItemContent className="gap-0">
                <ItemTitle className="text-base font-normal">{o.name}</ItemTitle>
                {o.detail && <ItemDescription>{o.detail}</ItemDescription>}
              </ItemContent>
              {o.name === selected && (
                <ItemActions>
                  <Check aria-label="Selected" className="size-5 text-primary" />
                </ItemActions>
              )}
            </Item>
          ))}
        </ItemGroup>
      </CardContent>
    </>
  );
}

/** Erase all data on this phone: asked, running, refused while a reply runs, and done. */
export function EraseSheetBody({
  state = "ask",
  onCancel,
  onErase,
  error,
}: {
  state?: "ask" | "running" | "done" | "refused" | "partial";
  onCancel?: () => void;
  onErase?: () => void;
  /** A refusal that is not the reply: what the erase said. */
  error?: string;
}) {
  return (
    <>
      <CardHeader>
        <CardTitle className="text-lg">
          {state === "done"
            ? "This phone is erased"
            : state === "partial"
              ? "Chat data erased"
              : "Erase all data on this phone?"}
        </CardTitle>
        <CardDescription>
          {state === "done"
            ? "JAI starts again as new."
            : state === "partial"
              ? "Chats, accounts and keys were erased. Could not clear local themes. Retry to finish erasing this phone."
              : "The chats, accounts, keys and themes stored on this phone are deleted. This can’t be undone."}
        </CardDescription>
      </CardHeader>
      {(state === "refused" || error) && (
        <CardContent>
          <p role="alert" className="m-0 text-sm text-destructive">
            {error ?? "A reply is still running. Stop it first, then erase."}
          </p>
        </CardContent>
      )}
      {state !== "done" && (
        <CardFooter className="gap-2">
          <Button
            variant="outline"
            className="h-12 flex-1 rounded-2xl"
            disabled={state === "running"}
            onClick={onCancel}
          >
            {state === "partial" ? "Close" : "Cancel"}
          </Button>
          <Button
            variant="destructive"
            className="h-12 flex-1 rounded-2xl"
            disabled={state === "running"}
            onClick={onErase}
          >
            {state === "running" ? (
              <>
                <Loader2 className="animate-spin" /> Erasing…
              </>
            ) : state === "partial" ? (
              "Retry local themes"
            ) : (
              "Erase"
            )}
          </Button>
        </CardFooter>
      )}
    </>
  );
}

/** "Finish in the browser": a ChatGPT sign-in is waiting for its page, and Cancel ends it. */
export function SigningIn({
  onCancel,
  provider = "ChatGPT",
}: {
  onCancel?: () => void;
  /** Whose page is open: ChatGPT, Google or Outlook. */
  provider?: string;
}) {
  return (
    <>
      <Alert>
        <Loader2 className="animate-spin" aria-hidden />
        <AlertTitle className="text-base">Finish in the browser</AlertTitle>
        <AlertDescription>
          Sign in to {provider} there. JAI comes back here when you’re done.
        </AlertDescription>
      </Alert>
      <Button variant="ghost" className="mt-2 h-12 w-full rounded-2xl" onClick={onCancel}>
        Cancel
      </Button>
    </>
  );
}

/** A sign-in that did not finish: nothing was saved. */
export function SignInFailed({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Alert variant="destructive">
      <TriangleAlert aria-hidden />
      <AlertTitle className="text-base">{title}</AlertTitle>
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}
