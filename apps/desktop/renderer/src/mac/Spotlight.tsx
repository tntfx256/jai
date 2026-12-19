import * as React from "react";
import { FolderPlus, MessageSquare, Plus } from "lucide-react";
import {
  Command,
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandSeparator,
  CommandShortcut,
} from "@jai/ui/components/ui/command";
import type { CreationKind } from "./JaiMenu";

type SpotlightProps = {
  open: boolean;
  onClose: () => void;
  chats: ReadonlyArray<{ id: string; title: string }>;
  onSelectChat: (id: string) => void;
  onCreate: (kind: CreationKind) => void;
  container?: HTMLElement | null;
  finalFocus?: React.RefObject<HTMLElement | null> | false;
  preview?: boolean;
};

const creationActions = [
  { kind: "chat", title: "New chat", shortcut: "Cmd+N", icon: Plus },
  { kind: "folder", title: "New folder", shortcut: "Cmd+Shift+N", icon: FolderPlus },
] as const;

export function Spotlight({
  open,
  onClose,
  chats,
  onSelectChat,
  onCreate,
  container,
  finalFocus,
  preview = false,
}: SpotlightProps) {
  const input = React.useRef<HTMLInputElement>(null);
  const handingOff = React.useRef(false);

  React.useEffect(() => {
    if (open) handingOff.current = false;
  }, [open]);

  return (
    <CommandDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
      title="Spotlight"
      description="Find a chat or create a chat or folder."
      container={container}
      modal={!preview}
      initialFocus={preview ? false : input}
      finalFocus={() =>
        handingOff.current || preview || finalFocus === false
          ? false
          : (finalFocus?.current ?? true)
      }
      className="top-[min(16%,7rem)] rounded-[var(--window-radius)]! bg-[var(--ground)] sm:max-w-lg"
    >
      <SpotlightResults
        open={open}
        input={input}
        chats={chats}
        onSelectChat={(id) => {
          onClose();
          onSelectChat(id);
        }}
        onCreate={(kind) => {
          handingOff.current = true;
          onClose();
          onCreate(kind);
        }}
      />
    </CommandDialog>
  );
}

function SpotlightResults({
  open,
  input,
  chats,
  onSelectChat,
  onCreate,
}: Pick<SpotlightProps, "open" | "chats" | "onSelectChat" | "onCreate"> & {
  input: React.RefObject<HTMLInputElement | null>;
}) {
  const [query, setQuery] = React.useState("");
  React.useEffect(() => {
    if (open) setQuery("");
  }, [open]);

  const words = query.trim().toLowerCase().split(/\s+/);
  const matches = (title: string) => {
    const normalized = title.toLowerCase();
    return words.every((word) => normalized.includes(word));
  };
  const matchingChats = chats.filter((chat) => matches(chat.title));
  const matchingActions = creationActions.filter((action) => matches(action.title));

  return (
    <Command
      label="Search chats and actions"
      shouldFilter={false}
      className="rounded-[var(--surface-radius)]"
    >
      <CommandInput
        ref={input}
        value={query}
        onValueChange={setQuery}
        placeholder="Search chats and actions…"
      />
      <CommandList>
        <CommandEmpty>No results.</CommandEmpty>
        {matchingChats.length > 0 && (
          <CommandGroup heading="Chats">
            {matchingChats.map((chat) => (
              <CommandItem
                key={chat.id}
                value={`chat:${chat.id}`}
                className="in-data-[slot=dialog-content]:rounded-[var(--panel-radius)]"
                onSelect={() => onSelectChat(chat.id)}
              >
                <MessageSquare aria-hidden="true" />
                <span className="truncate">{chat.title}</span>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
        {matchingChats.length > 0 && matchingActions.length > 0 && (
          <CommandSeparator alwaysRender />
        )}
        {matchingActions.length > 0 && (
          <CommandGroup aria-label="Actions">
            {matchingActions.map(({ kind, title, shortcut, icon: Icon }) => (
              <CommandItem
                key={kind}
                value={`action:${kind}`}
                className="in-data-[slot=dialog-content]:rounded-[var(--panel-radius)]"
                onSelect={() => onCreate(kind)}
              >
                <Icon aria-hidden="true" />
                {title}
                <CommandShortcut>{shortcut}</CommandShortcut>
              </CommandItem>
            ))}
          </CommandGroup>
        )}
      </CommandList>
    </Command>
  );
}
