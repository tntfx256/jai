import type { ReactNode } from "react";
import { Check, Ellipsis, Laptop } from "lucide-react";
import { WorkingLine } from "@jai/working-sign/jai-face";
import { Button } from "@jai/ui/components/ui/button";
import {
  Card,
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
import { MacStatus, TopBar, type Platform } from "./parts";

// The parts of a chat the boards draw and the phone's chat screen is made of (docs/design/phone-app.md): each takes its data and its
// handlers as props; the boards pass fixed values and no handlers.

/** The error line under a reply that did not finish: the engine's sentence, in the destructive colour, as the Mac's `role="alert"`. */
export function ReplyError({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="m-0 px-4 text-sm text-destructive">
      {children}
    </p>
  );
}

/** The line at the end of the transcript while the chat works: JAI's face and what it does. */
export function Working({
  state,
  words,
  n,
  still,
}: {
  state: "think" | "write" | "tool" | "tools" | "waits";
  words: string;
  n?: number;
  still?: boolean;
}) {
  return (
    <div className="px-4">
      <WorkingLine state={state} words={words} n={n} still={still} />
    </div>
  );
}

/** The question a chat waits on: a button for each answer, the recommended one marked. */
export function QuestionCard({
  question,
  options,
  recommended = 0,
  answering,
  onAnswer,
}: {
  question: string;
  options: string[];
  recommended?: number;
  /** An answer was given and has not been taken yet. */
  answering?: boolean;
  onAnswer?: (index: number) => void;
}) {
  return (
    <Card size="sm" className="mx-4" role="group" aria-label="Question">
      <CardHeader>
        <CardTitle className="text-base">{question}</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {options.map((option, i) => (
          <Button
            key={`${i}:${option}`}
            variant="outline"
            className="h-12 justify-start rounded-2xl"
            disabled={answering}
            onClick={() => onAnswer?.(i)}
          >
            {option}
            {i === recommended && (
              <em className="font-normal text-muted-foreground not-italic">{" · Recommended"}</em>
            )}
          </Button>
        ))}
      </CardContent>
    </Card>
  );
}

/** A question the phone cannot draw as a card (a schedule, a skill or a Planner proposal): its words, and where to answer. */
export function TextQuestion({ question }: { question: string }) {
  return (
    <Card size="sm" className="mx-4" role="group" aria-label="Question">
      <CardHeader>
        <CardTitle className="text-base">{question}</CardTitle>
        <CardDescription>Answer in the message box.</CardDescription>
      </CardHeader>
    </Card>
  );
}

/** The More button of a chat's header. */
export function MoreButton({
  onClick,
  ...rest
}: { onClick?: () => void } & Record<string, unknown>) {
  return (
    <Button
      variant="ghost"
      size="icon"
      className="size-12"
      aria-label="More"
      aria-haspopup="menu"
      onClick={onClick}
      {...rest}
    >
      <Ellipsis />
    </Button>
  );
}

/** A chat's header: Back, the title, the Mac's state and More (a phone with no Mac says so). */
export function ChatBar({
  platform,
  title,
  macName,
  onBack,
  more,
}: {
  platform: Platform;
  title: string;
  macName: string;
  onBack?: () => void;
  /** The More button, or what holds it (a popover's trigger). */
  more: ReactNode;
}) {
  return (
    <TopBar
      platform={platform}
      title={title}
      back="Chats"
      onBack={onBack}
      trailing={
        <>
          <MacStatus name={macName} link="none" compact />
          {more}
        </>
      }
    />
  );
}

export type ModelRow = {
  /** What is stored when it is chosen (`automatic`, or a model's key). */
  key: string;
  name: string;
  detail: string;
  on?: boolean;
  needsMac?: boolean;
};

/** The model chip's menu: Automatic, then the models the phone can run, then what needs a Mac, dimmed with its reason. */
export function ModelSheetBody({
  rows,
  onPick,
}: {
  rows: ModelRow[];
  onPick?: (key: string) => void;
}) {
  return (
    <>
      <CardHeader>
        <CardTitle className="text-lg">Model</CardTitle>
      </CardHeader>
      <CardContent>
        <ItemGroup className="gap-0 divide-y divide-border" role="radiogroup" aria-label="Model">
          {rows.map((row) => (
            <Item
              key={row.key}
              size="sm"
              className={cn(
                "min-h-14 rounded-none border-0 text-left",
                row.needsMac && "text-muted-foreground",
              )}
              render={
                <button
                  type="button"
                  role="radio"
                  aria-checked={Boolean(row.on)}
                  disabled={row.needsMac}
                  onClick={() => onPick?.(row.key)}
                />
              }
            >
              <ItemContent className="gap-0">
                <ItemTitle className="text-base font-normal">{row.name}</ItemTitle>
                <ItemDescription>{row.detail}</ItemDescription>
              </ItemContent>
              <ItemActions>
                {row.on && <Check className="text-primary" aria-hidden />}
                {row.needsMac && <Laptop className="size-4" aria-hidden />}
              </ItemActions>
            </Item>
          ))}
        </ItemGroup>
      </CardContent>
    </>
  );
}

/** What the More button opens: two actions, Delete in the destructive colour. */
export function ChatMenu({ onRename, onDelete }: { onRename?: () => void; onDelete?: () => void }) {
  return (
    <Card size="sm" className="w-56 gap-0 bg-popover py-1 ring-1 ring-foreground/10">
      <ItemGroup className="gap-0" role="menu" aria-label="Chat">
        <Item
          size="sm"
          className="min-h-12 rounded-none border-0 text-left"
          render={<button type="button" role="menuitem" onClick={onRename} />}
        >
          <ItemContent>
            <ItemTitle className="text-base font-normal">Rename</ItemTitle>
          </ItemContent>
        </Item>
        <Item
          size="sm"
          className="min-h-12 rounded-none border-0 text-left text-destructive"
          render={<button type="button" role="menuitem" onClick={onDelete} />}
        >
          <ItemContent>
            <ItemTitle className="text-base font-normal">Delete</ItemTitle>
          </ItemContent>
        </Item>
      </ItemGroup>
    </Card>
  );
}

/** The rename sheet: the chat's own title in a field, Cancel and Save. */
export function RenameSheetBody({
  value,
  onChange,
  error,
  onCancel,
  onSave,
  saveDisabled,
}: {
  value: string;
  onChange?: (value: string) => void;
  /** Why the name cannot be saved, or what the engine refused. */
  error?: string;
  onCancel?: () => void;
  onSave?: () => void;
  saveDisabled?: boolean;
}) {
  return (
    <>
      <CardHeader>
        <CardTitle className="text-lg">Rename chat</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        <Input
          aria-label="Chat name"
          value={value}
          readOnly={!onChange}
          onChange={(event) => onChange?.(event.target.value)}
          aria-invalid={error ? true : undefined}
          className="h-12 rounded-2xl"
        />
        {error && (
          <p role="alert" className="m-0 text-sm text-destructive">
            {error}
          </p>
        )}
      </CardContent>
      <CardFooter className="gap-2">
        <Button variant="outline" className="h-12 flex-1 rounded-2xl" onClick={onCancel}>
          Cancel
        </Button>
        <Button className="h-12 flex-1 rounded-2xl" disabled={saveDisabled} onClick={onSave}>
          Save
        </Button>
      </CardFooter>
    </>
  );
}

/** After Delete: the chat is gone from the list at once, and this stays for a few seconds with Undo. */
export function DeletedBar({ onUndo }: { onUndo?: () => void }) {
  return (
    <Card size="sm" className="bg-foreground py-0 text-background" role="status">
      <Item size="sm" className="min-h-14 border-0">
        <ItemContent>
          <ItemTitle className="text-base font-normal text-background">Chat deleted</ItemTitle>
        </ItemContent>
        <ItemActions>
          <Button
            variant="ghost"
            className="h-12 rounded-full px-3 text-background"
            onClick={onUndo}
          >
            Undo
          </Button>
        </ItemActions>
      </Item>
    </Card>
  );
}
