import type { ReactNode } from "react";
import {
  CalendarDays,
  KeyRound,
  Laptop,
  MessagesSquare,
  SquarePen,
  TriangleAlert,
} from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@jai/ui/components/ui/alert";
import { Button } from "@jai/ui/components/ui/button";
import { Skeleton } from "@jai/ui/components/ui/skeleton";
import {
  Body,
  ChatRow,
  Composer,
  EmptyState,
  FolderHeader,
  Group,
  MacStatus,
  NewChatButton,
  Row,
  Screen,
  SearchField,
  TabBar,
  TopBar,
  type Link,
  type Platform,
  type Tab,
} from "./parts";
import { ToolChoice } from "./tool-choice";

/**
 * The phone's screens, made of its parts. The app (apps/mobile) gives them real data and handlers; the design boards
 * (apps/desktop/renderer/src/phone) give them invented data and none, so a board and its screen are the same component.
 */

export type ChatListEntry = {
  id: string;
  title: string;
  preview: string;
  when: string;
  state?: "working" | "unread";
};
/** A run of chats in one group: the chats outside any folder (no `folder`), or one folder's, under its name. */
export type ChatListSection = { folder?: string; chats: ChatListEntry[] };

const ADD_MODEL_LABEL = "Add a model";

/** The Chats tab. `first`: no model and no chats; `empty`: a model and no chats; `list`: the chats. */
export function ChatsScreen({
  platform,
  link = "none",
  macName,
  mode = "list",
  sections = [],
  search,
  onSearch,
  onOpen,
  onNew,
  onAddModel,
  onTab,
}: {
  platform: Platform;
  link?: Link;
  macName?: string;
  mode?: "first" | "empty" | "list";
  sections?: ChatListSection[];
  search?: string;
  onSearch?: (value: string) => void;
  onOpen?: (id: string) => void;
  onNew?: () => void;
  onAddModel?: () => void;
  onTab?: (tab: Tab) => void;
}) {
  const shown = sections.filter((section) => section.chats.length > 0);
  return (
    <Screen>
      <TopBar
        platform={platform}
        title="Chats"
        large
        trailing={
          <>
            <MacStatus name={macName} link={link} compact />
            <NewChatButton onClick={onNew} />
          </>
        }
      />
      <Body className="gap-0">
        {mode === "first" && (
          <EmptyState
            icon={<KeyRound aria-hidden />}
            title="Add a model to start"
            action={
              <Button className="mt-2 h-12 w-full rounded-2xl" onClick={onAddModel}>
                <KeyRound /> {ADD_MODEL_LABEL}
              </Button>
            }
          >
            Sign in to ChatGPT, or paste an OpenRouter or OrcaRouter key. Have a Mac? Linking it
            comes in a later version.
          </EmptyState>
        )}
        {mode === "empty" && (
          <EmptyState
            icon={<MessagesSquare aria-hidden />}
            title="No chats yet"
            action={
              <Button className="mt-2 h-12 w-full rounded-2xl" onClick={onNew}>
                <SquarePen /> New chat
              </Button>
            }
          >
            Ask anything. Your chats stay on this phone.
          </EmptyState>
        )}
        {mode === "list" && (
          <>
            <SearchField value={search} onChange={onSearch} />
            {shown.length === 0 && (
              <p className="m-0 px-8 pt-6 text-center text-base text-muted-foreground">
                {search?.trim() ? `No chat matches “${search.trim()}”.` : "No chats yet."}
              </p>
            )}
            {shown.map((section, index) => (
              <div key={section.folder ?? ""} className={index > 0 ? "mt-3" : undefined}>
                <Group>
                  {section.folder !== undefined && (
                    <FolderHeader name={section.folder} count={section.chats.length} />
                  )}
                  {section.chats.map((chat) => (
                    <ChatRow
                      key={chat.id}
                      title={chat.title}
                      preview={chat.preview}
                      when={chat.when}
                      state={chat.state}
                      onOpen={onOpen ? () => onOpen(chat.id) : undefined}
                    />
                  ))}
                </Group>
              </div>
            ))}
          </>
        )}
      </Body>
      <TabBar platform={platform} active="chats" onSelect={onTab} />
    </Screen>
  );
}

/** New chat: which tools it has, and the message box. With no model the box is off and the card above it says what to do. */
export function NewChatScreen({
  platform,
  macName,
  noModel,
  draft,
  onDraft,
  onSend,
  onModel,
  model,
  error,
  sending,
  onAddModel,
  onBack,
  linked = false,
}: {
  platform: Platform;
  macName?: string;
  noModel?: boolean;
  draft?: string;
  onDraft?: (value: string) => void;
  onSend?: () => void;
  /** Opens the model menu from the chip, which says `model`. */
  onModel?: () => void;
  model?: string;
  /** Why the first message was not sent. */
  error?: string;
  /** The first message is on its way: the chat is being made. */
  sending?: boolean;
  onAddModel?: () => void;
  onBack?: () => void;
  linked?: boolean;
}) {
  return (
    <Screen>
      <TopBar platform={platform} title="New chat" back="Chats" onBack={onBack} />
      <Body className="pb-2">
        <div className="flex flex-col gap-4 pt-6">
          <h2 className="m-0 px-4 text-xl font-semibold">What are we working on?</h2>
          <ToolChoice linked={linked} macName={macName} />
        </div>
      </Body>
      {noModel ? (
        <div className="flex flex-col gap-2 pb-2">
          <Alert className="mx-3 w-auto">
            <AlertTitle className="text-base">No model yet</AlertTitle>
            <AlertDescription>Add one to send a message.</AlertDescription>
            <Button variant="outline" className="mt-2 h-12 w-full rounded-2xl" onClick={onAddModel}>
              <KeyRound /> {ADD_MODEL_LABEL}
            </Button>
          </Alert>
          <Composer placeholder="Add a model to send" noModel />
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {error && (
            <p role="alert" className="m-0 px-4 text-sm text-destructive">
              {error}
            </p>
          )}
          <Composer
            draft={draft}
            model={model}
            onChange={onDraft}
            onSend={sending ? undefined : onSend}
            onModel={onModel}
            addOff="Pictures can be added once the chat has started."
          />
        </div>
      )}
    </Screen>
  );
}

/** Starting: the Chats screen at once, with placeholders where the chats will be and no words (HIG: launching). */
export function StartingScreen({ platform }: { platform: Platform }) {
  return (
    <Screen>
      <TopBar platform={platform} title="Chats" large />
      <Body className="gap-0">
        <div className="mx-4 mt-2 flex flex-col gap-1 rounded-2xl bg-card p-2" aria-hidden>
          {[0, 1, 2, 3, 4].map((i) => (
            <div key={i} className="flex min-h-16 items-center gap-3 px-3 py-2">
              <Skeleton className="size-2.5 rounded-full" />
              <div className="flex flex-1 flex-col gap-2">
                <Skeleton className="h-4 w-2/5" />
                <Skeleton className="h-3 w-4/5" />
              </div>
            </div>
          ))}
        </div>
      </Body>
      <TabBar platform={platform} active="chats" />
    </Screen>
  );
}

/** The engine did not start: the reason in plain words, and Try again. No tab bar: there is nothing behind it to open. */
export function CouldntStartScreen({ onRetry, reason }: { onRetry?: () => void; reason?: string }) {
  return (
    <Screen>
      <Body className="gap-0">
        <EmptyState
          icon={<TriangleAlert aria-hidden />}
          title="JAI couldn’t start"
          action={
            <Button className="mt-2 h-12 w-full rounded-2xl" onClick={onRetry}>
              Try again
            </Button>
          }
        >
          {reason ??
            "JAI couldn’t open its data on this phone. Close JAI and open it again, or try again here."}
        </EmptyState>
      </Body>
    </Screen>
  );
}

/** The Planner tab before any account is connected: what it will hold, and the one way to get there. */
export function PlannerEmptyScreen({
  platform,
  onConnect,
  onTab,
}: {
  platform: Platform;
  onConnect?: () => void;
  onTab?: (tab: Tab) => void;
}) {
  return (
    <Screen>
      <TopBar platform={platform} title="Today" large />
      <Body className="gap-0">
        <EmptyState
          icon={<CalendarDays aria-hidden />}
          title="Your day shows here"
          action={
            <Button className="mt-2 h-12 w-full rounded-2xl" onClick={onConnect}>
              Connect an account
            </Button>
          }
        >
          Connect a Google or Outlook account to see your events and to-dos.
        </EmptyState>
      </Body>
      <TabBar platform={platform} active="planner" onSelect={onTab} />
    </Screen>
  );
}

/** Settings on a phone with no Mac: the Mac row says so; Google and Microsoft are not connected; Erase is the last row. */
/** What the live Settings tab shows of each row; a row left out is not drawn (the boards give them all). */
export type SettingsDetails = {
  mac?: string;
  providers?: string;
  accounts?: string;
  model?: string;
  instructions?: string;
  memory?: string;
  appearance?: string;
};

/** What a tap on each live row does; a row left out here has no action and shows no chevron. */
export type SettingsActions = {
  providers?: () => void;
  accounts?: () => void;
  model?: () => void;
  instructions?: () => void;
  memory?: () => void;
  appearance?: () => void;
  erase?: () => void;
};

const BOARD_DETAILS: Required<SettingsDetails> = {
  mac: "No Mac. Linking comes in a later version.",
  providers: "No model yet",
  accounts: "Not connected",
  model: "Automatic",
  instructions: "JAI",
  memory: "On",
  appearance: "System",
};

export function SettingsAloneScreen({
  platform,
  overlay,
  details,
  actions,
  onTab,
}: {
  platform: Platform;
  /** A sheet held over the screen (the boards draw the erase sheet). */
  overlay?: ReactNode;
  /** The live screen's values; without it this is the board, with every row. */
  details?: SettingsDetails;
  actions?: SettingsActions;
  onTab?: (tab: Tab) => void;
}) {
  const live = details !== undefined;
  const d = details ?? BOARD_DETAILS;
  return (
    <Screen>
      <TopBar platform={platform} title="Settings" large />
      <Body className="gap-1">
        {d.mac !== undefined && (
          <Group>
            <Row
              icon={<Laptop className="size-5" />}
              title="Mac"
              detail={d.mac}
              chevron={false}
              wired={live}
            />
          </Group>
        )}
        {(d.providers !== undefined || d.accounts !== undefined) && (
          <Group title="Accounts">
            {d.providers !== undefined && (
              <Row
                title="Providers"
                detail={d.providers}
                wired={live}
                onClick={actions?.providers}
              />
            )}
            {d.accounts !== undefined && (
              <Row
                title="Google and Microsoft"
                detail={d.accounts}
                wired={live}
                onClick={actions?.accounts}
              />
            )}
          </Group>
        )}
        {(d.model !== undefined || d.instructions !== undefined || d.memory !== undefined) && (
          <Group title="Chats">
            {d.model !== undefined && (
              <Row title="Model" detail={d.model} wired={live} onClick={actions?.model} />
            )}
            {d.instructions !== undefined && (
              <Row
                title="Instructions"
                detail={d.instructions}
                wired={live}
                onClick={actions?.instructions}
              />
            )}
            {d.memory !== undefined && (
              <Row title="Memory" detail={d.memory} wired={live} onClick={actions?.memory} />
            )}
          </Group>
        )}
        {(d.appearance !== undefined || !live || actions?.erase) && (
          <Group title="App">
            {d.appearance !== undefined && (
              <Row
                title="Appearance"
                detail={d.appearance}
                wired={live}
                onClick={actions?.appearance}
              />
            )}
            {(!live || actions?.erase) && (
              <Row
                title="Erase all data on this phone"
                chevron={false}
                destructive
                onClick={actions?.erase}
              />
            )}
          </Group>
        )}
      </Body>
      <TabBar platform={platform} active="settings" onSelect={onTab} />
      {overlay}
    </Screen>
  );
}
