import * as React from "react";
import type { Chat } from "@jai/chat-state/store";
import { NewChatScreen } from "@jai/phone-ui/screens";
import type { Platform } from "@jai/phone-ui/parts";
import { navigation } from "../nav.ts";
import { errorText, handFirstMessage } from "../send.ts";
import { usePhone, useView } from "../state.ts";

/**
 * New chat: its tools, and the message box. Sending makes the chat, hands it the first message and becomes the chat's page (so Back goes
 * to the list); the chat's screen sends it, as it sends any other. If the chat cannot be made the text stays here with the reason.
 * Whether a model can be used is the Chats tab's answer (held above both), so the two never disagree.
 */
export function NewChat({ platform }: { platform: Platform }) {
  const { bridge, chatStore } = usePhone();
  const { model } = useView();
  const [draft, setDraft] = React.useState("");
  const [error, setError] = React.useState<string>();
  const [sending, setSending] = React.useState(false);
  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;
    setSending(true);
    setError(undefined);
    try {
      const created = await bridge.createChat(undefined);
      chatStore.addChat(created as unknown as Chat);
      if (navigation.get().page === "new-chat") {
        handFirstMessage(created.id, text);
        navigation.replaceWithChat(created.id);
      } else {
        // The person went back while the chat was being made: it keeps their words as its draft, and nothing is sent.
        chatStore.setDraft(created.id, text);
        void bridge.saveDraft(created.id, text).catch(() => {});
      }
    } catch (e) {
      setError(errorText(e));
      setSending(false);
    }
  };
  return (
    <NewChatScreen
      platform={platform}
      noModel={model === "none"}
      draft={draft}
      onDraft={setDraft}
      onSend={() => void send()}
      error={error}
      sending={sending}
      onAddModel={() => navigation.openSettingsPage("providers")}
      onBack={navigation.back}
    />
  );
}
