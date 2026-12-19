import * as React from "react";
import type { Chat } from "@jai/chat-state/store";
import { workingOf } from "@jai/working-sign/jai-face";
import {
  ChatBar,
  ChatMenu,
  ModelSheetBody,
  MoreButton,
  QuestionCard,
  RenameSheetBody,
  ReplyError,
  TextQuestion,
  Working,
} from "@jai/phone-ui/chat-parts";
import { PhoneMarkdown } from "@jai/phone-ui/markdown";
import {
  Body,
  Composer,
  Reply,
  Screen,
  ToolRow,
  UserBubble,
  type Platform,
} from "@jai/phone-ui/parts";
import { ChatCouldntOpen } from "@jai/phone-ui/parts";
import { Popover, PopoverContent, PopoverTrigger } from "@jai/ui/components/ui/popover";
import { modelChoice, toolText, useRoutes, useStickToEnd, useToolsByMessage } from "../chat.ts";
import { navigation, useNavigation } from "../nav.ts";
import { SheetHost } from "../sheet-host.tsx";
import { AddMenuBody } from "@jai/phone-ui/picture-parts";
import { releaseThumbs, sentPictures, usePictures } from "../pictures.tsx";
import { errorText, takeFirstMessage } from "../send.ts";
import { usePhone, useView } from "../state.ts";
import { useUndo } from "../undo.tsx";

const MAC_NAME = "Mac";

/** The text of a message to show: a reply's words, or the user's. */
const hidden = (entry: { name: string; plannerCard?: unknown; plannerChange?: unknown }) =>
  entry.name === "ask_user" || entry.plannerCard !== undefined || entry.plannerChange !== undefined;

export function ChatScreen({ platform, chatId }: { platform: Platform; chatId: string }) {
  const state = usePhone();
  const { bridge, chatStore, client } = state;
  const { model, data, refresh } = useView();
  const undo = useUndo();
  const page = useNavigation();
  const summary = state.useChatSummary(chatId);
  const chat = state.useLoadedChat(chatId);
  const failure = state.useLoadFailure(chatId);
  const draft = state.useDraft(chatId) ?? "";
  const tools = useToolsByMessage(state, chatId);
  const routes = useRoutes(state);
  const pictures = usePictures(state, chatId);
  const libraryInput = React.useRef<HTMLInputElement>(null);
  const cameraInput = React.useRef<HTMLInputElement>(null);
  // A chat that is left lets go of its pictures' small copies.
  React.useEffect(() => () => releaseThumbs(chatId), [chatId]);
  const [sending, setSending] = React.useState(false);
  const [stopping, setStopping] = React.useState(false);
  const [error, setError] = React.useState<string>();
  const acked = React.useRef(false);
  const saveTimer = React.useRef<ReturnType<typeof setTimeout>>(undefined);

  // The open chat is on screen: its copy is read and never evicted; leaving unpins it.
  React.useEffect(() => {
    chatStore.setPinned([chatId]);
    chatStore.loadChat(chatId).catch(() => {});
    bridge.markChatUsed(chatId).catch(() => {});
    return () => chatStore.setPinned([]);
  }, [bridge, chatStore, chatId]);
  // An event for this chat that the engine took the message: a failed send afterwards is not a draft to put back.
  React.useEffect(
    () =>
      client.onChange((change) => {
        if (
          change.kind === "chat" &&
          change.event.chatId === chatId &&
          (change.event.type === "started" || change.event.type === "queued")
        )
          acked.current = true;
      }),
    [client, chatId],
  );
  // A chat that is gone (deleted from elsewhere) goes back to the list; one we delete ourselves goes back in `remove`.
  React.useEffect(() => {
    if (data.phase === "ready" && !summary && !chat && !chatStore.isPendingDelete(chatId))
      navigation.back();
  }, [data.phase, summary, chat, chatStore, chatId]);

  const running = chat?.status === "running" || sending;
  const last = chat?.messages.at(-1);
  const replyId = last?.role === "assistant" && last.status === "streaming" ? last.id : undefined;
  React.useEffect(() => {
    if (chat?.status !== "running") setStopping(false);
  }, [chat?.status]);

  const send = React.useCallback(
    async (text: string, route: string, attachmentIds: string[] = []) => {
      setError(undefined);
      setSending(true);
      acked.current = false;
      // A draft save still waiting would write the sent text back as the draft once the engine has cleared it.
      clearTimeout(saveTimer.current);
      saveTimer.current = undefined;
      chatStore.discardDraftEdit(chatId);
      chatStore.setDraft(chatId, "");
      try {
        const target = route || "automatic";
        if (attachmentIds.length) await bridge.send(chatId, text, target, { attachmentIds });
        else await bridge.send(chatId, text, target);
      } catch (e) {
        const message = errorText(e);
        // The user's own Stop ends the send with the reply's words: the message was taken, and it is not an error.
        if (message === "Stopped.") return;
        if (!acked.current && !chatStore.getDraft(chatId)) chatStore.setDraft(chatId, text);
        const loaded = chatStore.getChat(chatId);
        // The reply carries the same sentence when the provider failed: one line, not two.
        if (loaded?.messages.at(-1)?.error !== message) setError(message);
      } finally {
        setSending(false);
        // A send that failed before the engine took it leaves the pictures in the draft, and a sent one clears them.
        if (attachmentIds.length)
          void bridge
            .getChat(chatId)
            .then((next) =>
              chatStore.setDraftAttachments(chatId, (next.draftAttachments ?? []) as never),
            )
            .catch(() => {});
      }
    },
    [bridge, chatStore, chatId],
  );
  // The first message of a chat that was just made.
  React.useEffect(() => {
    const first = takeFirstMessage(chatId);
    if (first) void send(first.text, first.route);
  }, [chatId, send]);

  const onDraft = (text: string) => {
    chatStore.editDraft(chatId, text);
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      saveTimer.current = undefined;
      void bridge
        .saveDraft(chatId, text)
        .then(() => chatStore.draftSaved(chatId, text))
        .catch(() => {});
    }, 500);
  };
  React.useEffect(
    () => () => {
      if (saveTimer.current) {
        clearTimeout(saveTimer.current);
        const text = chatStore.getDraft(chatId) ?? "";
        void bridge
          .saveDraft(chatId, text)
          .then(() => chatStore.draftSaved(chatId, text))
          .catch(() => {});
      }
    },
    [bridge, chatStore, chatId],
  );

  const decision = chat?.decision ?? null;
  const [answering, setAnswering] = React.useState(false);
  React.useEffect(() => setAnswering(false), [decision?.id]);
  const answer = (index: number) => {
    if (!decision) return;
    setAnswering(true);
    bridge.answerDecision(decision.id, index).catch((e) => {
      setAnswering(false);
      setError(errorText(e));
    });
  };

  const messages = chat?.messages ?? [];
  const working = chat ? workingOf(chat, tools) : null;
  const follow = useStickToEnd(
    `${messages.length}:${last?.content.length ?? 0}:${working?.words}:${decision?.id}`,
  );

  if (failure !== undefined && !chat)
    return (
      <Screen>
        <ChatBar
          platform={platform}
          title={summary?.title || "Chat"}
          macName={MAC_NAME}
          onBack={navigation.back}
          more={null}
        />
        <Body>
          <ChatCouldntOpen onRetry={() => void chatStore.loadChat(chatId).catch(() => {})} />
        </Body>
      </Screen>
    );

  const title = (summary?.title ?? chat?.title ?? "").trim() || "New chat";
  const choice = modelChoice(
    routes ?? [],
    chat?.preferredRoute ?? summary?.preferredRoute ?? "automatic",
  );
  const noModel = model === "none";
  const stop = () => {
    if (!replyId) return;
    setStopping(true);
    bridge.stopReply(chatId, replyId).catch((e) => {
      setStopping(false);
      setError(errorText(e));
    });
  };

  const remove = async () => {
    await navigation.closeSheet();
    chatStore.markPendingDelete(chatId);
    // The chat leaves at once: the engine's call waits for a running turn to stop, and the transcript is already gone from the store.
    navigation.back();
    bridge.scheduleChatDelete(chatId).then(
      (result) => undo.show({ id: chatId, until: Date.parse(result.undoUntil) }),
      (error) => {
        // Not deleted after all: the chat comes back to the list.
        console.warn("The chat could not be deleted", error);
        chatStore.clearPendingDelete(chatId);
        bridge
          .getChat(chatId)
          .then((restored) => {
            chatStore.addChat(restored as unknown as Chat);
            refresh();
          })
          .catch(() => {});
      },
    );
  };

  return (
    <Screen>
      <ChatBar
        platform={platform}
        title={title}
        macName={MAC_NAME}
        onBack={navigation.back}
        more={
          <Popover
            open={page.sheet === "menu"}
            onOpenChange={(open) =>
              open ? navigation.openSheet("menu") : void navigation.closeSheet()
            }
          >
            <PopoverTrigger render={<MoreButton />} />
            <PopoverContent
              align="end"
              className="w-56 gap-0 border-0 bg-transparent p-0 shadow-none ring-0"
            >
              <ChatMenu
                onRename={async () => {
                  await navigation.closeSheet();
                  navigation.openSheet("rename");
                }}
                onDelete={() => void remove()}
              />
            </PopoverContent>
          </Popover>
        }
      />
      <Body bodyRef={follow.ref} onScroll={follow.onScroll}>
        <div className="mt-auto flex flex-col gap-3 pb-2">
          {messages.map((message) => (
            <Message
              key={message.id}
              message={message}
              tools={tools.get(message.id)}
              pictures={sentPictures(state, chatId, message.attachments)}
            />
          ))}
          {(chat?.queuedMessages ?? []).map((queued) => (
            <UserBubble key={queued.id}>{queued.content}</UserBubble>
          ))}
          {working && <Working state={working.state} words={working.words} n={working.n} />}
          {decision &&
            (decision.card || decision.options.length === 0 ? (
              <TextQuestion question={decision.question} />
            ) : (
              <QuestionCard
                question={decision.question}
                options={decision.options}
                recommended={decision.recommended}
                answering={answering}
                onAnswer={answer}
              />
            ))}
          {error && <ReplyError>{error}</ReplyError>}
        </div>
      </Body>
      <input
        ref={libraryInput}
        type="file"
        accept="image/*"
        multiple
        hidden
        aria-hidden
        tabIndex={-1}
        onChange={(event) => {
          const picked = event.target.files ? [...event.target.files] : [];
          event.target.value = "";
          if (picked.length) void pictures.add(picked);
        }}
      />
      <input
        ref={cameraInput}
        type="file"
        accept="image/*"
        capture="environment"
        hidden
        aria-hidden
        tabIndex={-1}
        onChange={(event) => {
          const picked = event.target.files ? [...event.target.files] : [];
          event.target.value = "";
          if (picked.length) void pictures.add(picked);
        }}
      />
      <Composer
        attached={pictures.strip}
        hasPictures={pictures.ready.length > 0}
        pictureBusy={pictures.busy}
        onAdd={() => navigation.openSheet("add")}
        draft={draft}
        placeholder={decision ? "Answer, or ask something else" : "Message"}
        model={routes ? choice.chip : "Automatic"}
        noModel={noModel}
        running={running}
        stopping={stopping}
        stopOff={running && !replyId}
        onChange={onDraft}
        onSend={() => {
          const text = draft.trim();
          if ((text || pictures.ready.length) && !running && !pictures.busy)
            void send(text, chat?.preferredRoute ?? "automatic", pictures.ready);
        }}
        onStop={stop}
        onModel={() => navigation.openSheet("model")}
      />
      <SheetHost open={page.sheet === "add"} label="Add a picture">
        <AddMenuBody
          // The chooser opens inside the tap (a file input needs the person's own gesture), and the sheet closes behind it.
          onLibrary={() => {
            libraryInput.current?.click();
            void navigation.closeSheet();
          }}
          onCamera={() => {
            cameraInput.current?.click();
            void navigation.closeSheet();
          }}
        />
      </SheetHost>
      <SheetHost open={page.sheet === "model"} label="Model">
        <ModelSheetBody
          rows={choice.rows}
          onPick={async (key) => {
            await navigation.closeSheet();
            chatStore.setPreferredRoute(chatId, key).catch((e) => setError(errorText(e)));
          }}
        />
      </SheetHost>
      <SheetHost open={page.sheet === "rename"} label="Rename chat">
        <RenameBody
          title={title}
          onCancel={() => void navigation.closeSheet()}
          onSave={async (name) => {
            const renamed = await bridge.renameChat(chatId, name);
            chatStore.applyChat(renamed as unknown as Chat);
            await navigation.closeSheet();
          }}
        />
      </SheetHost>
    </Screen>
  );
}

function RenameBody({
  title,
  onCancel,
  onSave,
}: {
  title: string;
  onCancel: () => void;
  onSave: (name: string) => Promise<void>;
}) {
  const [name, setName] = React.useState(title);
  const [error, setError] = React.useState<string>();
  const [saving, setSaving] = React.useState(false);
  const trimmed = name.trim();
  const tooLong = trimmed.length > 200;
  return (
    <RenameSheetBody
      value={name}
      onChange={(value) => {
        setName(value);
        setError(undefined);
      }}
      error={error ?? (tooLong ? "Use 200 characters or fewer." : undefined)}
      saveDisabled={!trimmed || tooLong || saving}
      onCancel={onCancel}
      onSave={() => {
        setSaving(true);
        onSave(trimmed).catch((e) => {
          setSaving(false);
          setError(errorText(e));
        });
      }}
    />
  );
}

/** One message of the transcript: the user's bubble, or a reply with its tool calls above it and how it ended below. */
function Message({
  message,
  tools,
  pictures,
}: {
  message: Chat["messages"][number];
  pictures?: React.ReactNode;
  tools?: { name: string; status: "running" | "complete" | "error" | "interrupted"; id: string }[];
}) {
  if (message.role === "user")
    return message.content.trim() || pictures ? (
      <UserBubble pictures={pictures}>
        {message.content.trim() ? message.content : undefined}
      </UserBubble>
    ) : null;
  if (message.role !== "assistant") return null;
  const calls = (tools ?? []).filter((entry) => !hidden(entry));
  // A reply the user stopped adds nothing (the board); any other ending says what happened.
  const ended =
    (message.status === "error" || message.status === "interrupted") &&
    message.error &&
    message.error !== "Stopped.";
  return (
    <>
      {calls.map((entry) => (
        <ToolRow key={entry.id} text={toolText(entry)} where="phone" />
      ))}
      {message.content.trim() && (
        <Reply>
          <PhoneMarkdown content={message.content} streaming={message.status === "streaming"} />
        </Reply>
      )}
      {ended && <ReplyError>{message.error}</ReplyError>}
    </>
  );
}
