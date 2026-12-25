import * as React from "react";
import { screenChat } from "./screenChat";
import { canSend } from "@jai/engine/composer";
import { availableEfforts, resolveEffort } from "@jai/plugin-api/effort";
import type { Route } from "@jai/plugin-api/contracts";
import { automaticRouteAdmission, classifyTask } from "@jai/router-plugin/model-catalog";
import {
  cleanRenderer,
  installedEffortDisplay,
  firstModel,
  singleModel,
  useInstalledCapabilities,
} from "./InstalledCapabilities";
import {
  automaticModelRoutes,
  isRemovedPickerModel,
  legacySelectionEffort,
  matchesModelSelection,
  modelKey,
  pickerModelRoutes,
  PICK_AGAIN,
} from "@jai/plugin-api/models";
import {
  automaticCompatibilityWarning,
  cleanIpcErrorMessage,
  mediaNeedsFromSummaries,
  pinnedCompatibilityWarning,
  toComposerAttachment,
  totalPdfPagesFromSummaries,
} from "./attachmentHelpers";
import { chatStore, useDraft, type Chat } from "./chatStore";
import { getDraftRefs, setDraftRefs, useDraftRefs } from "./refStore";
import { useChatThumbs } from "./thumbStore";
import { modelLabel } from "./ModelSelect";
import type { SessionShell } from "./SessionShell";

/**
 * Everything the open chat's composer needs. A chat whose transcript is still being read is given without one (`ready` false): the
 * person can type, and sending waits for the draft's attachments, which only the full copy has.
 */
export function useComposer(chat: Chat | undefined, shell: SessionShell, ready = true) {
  const capabilities = useInstalledCapabilities();
  const installed = cleanRenderer || capabilities.installed;
  const {
    routes,
    cooldowns,
    settings,
    pendingIngests,
    validationErrors,
    acked,
    setError,
    setChatValidationError,
  } = shell;
  const draft = useDraft(chat?.id) ?? chat?.draft ?? "";
  const chatThumbs = useChatThumbs(chat?.id);
  const draftRefs = useDraftRefs(chat?.id, chat?.draftRefs);
  const draftAttachments = chat?.draftAttachments ?? [];
  const hasAttachments = draftAttachments.length > 0;
  const hasPendingIngest = Boolean(chat && (pendingIngests[chat.id] ?? 0) > 0);
  const hasPendingOrErrorAttachment =
    draftAttachments.some((a) => a.status !== "ready") || hasPendingIngest;
  const latestRoutes = React.useMemo<Route[]>(() => pickerModelRoutes(routes), [routes]);
  const stored = chat?.preferredRoute || "automatic";
  // An empty chat with no Router shows a model the person can send on at once. It is stored with the first message.
  const offered =
    installed &&
    !capabilities.router &&
    capabilities.requiredReady &&
    ready &&
    chat &&
    !chat.messages?.length &&
    stored === "automatic" &&
    !singleModel(latestRoutes)
      ? firstModel(latestRoutes)
      : undefined;
  const preferred = offered ? modelKey(offered) : stored;
  // The model is chosen at once and set back when the engine refuses it.
  const setPreferredForChat = React.useCallback(
    (id: string, route: string) => {
      chatStore.setPreferredRoute(id, route).catch((error) => {
        setError(String(error.message || error));
      });
    },
    [setError],
  );
  const pinned = React.useMemo(
    () => routes.find((route) => matchesModelSelection(route, preferred)),
    [routes, preferred],
  );
  const pinnedCandidates = React.useMemo(
    () => (pinned ? routes.filter((route) => modelKey(route) === modelKey(pinned)) : []),
    [routes, pinned],
  );
  const coolingPin = cooldowns.some((route) =>
    matchesModelSelection({ ...route, id: route.routeId }, preferred),
  );
  const olderPin =
    pinned && !latestRoutes.some((route) => modelKey(route) === modelKey(pinned))
      ? pinned
      : undefined;
  const hiddenPin = olderPin && isRemovedPickerModel(olderPin);
  const modelValue = pinned ? modelKey(pinned) : preferred;
  const currentAutomatic = React.useMemo(() => automaticModelRoutes(routes), [routes]);
  const savedAutomatic = React.useMemo(
    () =>
      automaticModelRoutes(routes, [
        settings?.automaticQuick ?? null,
        settings?.automaticReasoning ?? null,
      ]).filter((route) => !currentAutomatic.includes(route)),
    [routes, settings, currentAutomatic],
  );
  const allAutomatic = React.useMemo(
    () => [...currentAutomatic, ...savedAutomatic],
    [currentAutomatic, savedAutomatic],
  );
  const currentTurnNeeds = React.useMemo(
    () => mediaNeedsFromSummaries(draftAttachments),
    [draftAttachments],
  );
  const currentTurnPdfPages = React.useMemo(
    () => totalPdfPagesFromSummaries(draftAttachments),
    [draftAttachments],
  );
  // The class the send will get: the chat so far with the draft as its latest message, as the engine reads it.
  const chatMessages = chat?.messages;
  const kind = React.useMemo(
    () =>
      installed
        ? undefined
        : classifyTask(
            {
              messages: [...(chatMessages ?? []), { role: "user", content: draft, sender: "user" }],
            },
            chat?.taskClass ?? undefined,
          ),
    [chatMessages, draft, chat?.taskClass, installed],
  );
  const automaticDefault =
    kind === undefined
      ? undefined
      : kind === "quick"
        ? settings?.automaticQuick
        : settings?.automaticReasoning;
  // Effort is a chat preference. Attachments affect whether a turn can be sent, not the picker's options.
  const automatic = React.useMemo(
    () =>
      preferred === "automatic"
        ? installed
          ? installedEffortDisplay(
              capabilities.router
                ? allAutomatic
                : singleModel(latestRoutes)
                  ? [singleModel(latestRoutes)!]
                  : [],
              chat?.preferredEffort ?? undefined,
            )
          : automaticRouteAdmission(
              currentAutomatic,
              savedAutomatic,
              automaticDefault,
              chat?.preferredEffort ?? undefined,
            )
        : undefined,
    [
      preferred,
      currentAutomatic,
      savedAutomatic,
      automaticDefault,
      chat?.preferredEffort,
      installed,
      capabilities.router,
      allAutomatic,
      latestRoutes,
    ],
  );
  const effortLevels = React.useMemo(
    () => automatic?.effortLevels ?? availableEfforts(pinnedCandidates),
    [automatic, pinnedCandidates],
  );
  const legacyEffort = React.useMemo(
    () =>
      pinned
        ? routes.map((route) => legacySelectionEffort(route, preferred)).find(Boolean)
        : undefined,
    [pinned, preferred, routes],
  );
  const effort = automatic
    ? (chat?.preferredEffort ?? automatic.effort)
    : resolveEffort(effortLevels, chat?.preferredEffort ?? legacyEffort, pinned?.defaultEffort);
  const setEffort = (level: string) => {
    if (!chat) return;
    const id = chat.id;
    chatStore.setPreferredEffort(id, level).catch((error) => {
      if (screenChat() === id) setError(String(error.message || error));
    });
  };
  const setPreferred = (route: string) => {
    if (chat) setPreferredForChat(chat.id, route);
  };
  const needsPick =
    installed && !capabilities.router && preferred === "automatic" && !singleModel(latestRoutes);
  const compatibilityWarning = React.useMemo(() => {
    if (!chat) return null;
    if (installed && !capabilities.requiredReady)
      return {
        message: !capabilities.modelsConnected
          ? "Connect a provider before sending."
          : !capabilities.contextReady
            ? "Install and activate Context before sending."
            : "Plugin setup is unavailable.",
        actionLabel: "Open Plugins",
        onAction: capabilities.openPlugins,
        blocksSend: true,
      };
    if (preferred === PICK_AGAIN)
      return {
        message: "Choose a model again. The plugin for your saved model was installed again.",
        blocksSend: true,
      };
    if (needsPick) return { message: "Choose a model to continue.", blocksSend: true };
    if (installed && preferred !== "automatic" && !pinned && !coolingPin)
      return {
        message: "The saved model is unavailable. Connect its provider or choose another model.",
        actionLabel: "Open Plugins",
        onAction: capabilities.openPlugins,
        blocksSend: true,
      };
    if (preferred !== "automatic") {
      if (!pinned) return null;
      return pinnedCompatibilityWarning({
        pinnedRoutes: pinnedCandidates,
        modelDisplayName: modelLabel(pinned),
        turnNeeds: currentTurnNeeds,
        turnPdfPages: currentTurnPdfPages,
        onSwitchToAutomatic:
          capabilities.router || !installed
            ? () => setPreferredForChat(chat.id, "automatic")
            : undefined,
        automaticCandidates: allAutomatic,
        cooldowns,
        effort,
      });
    }
    return automaticCompatibilityWarning({
      routes,
      automaticCandidates: allAutomatic,
      cooldowns,
      turnNeeds: currentTurnNeeds,
      turnPdfPages: currentTurnPdfPages,
      effort: automatic?.effort,
    });
  }, [
    chat,
    preferred,
    pinned,
    pinnedCandidates,
    currentTurnNeeds,
    currentTurnPdfPages,
    setPreferredForChat,
    routes,
    allAutomatic,
    cooldowns,
    effort,
    automatic,
    installed,
    capabilities,
    needsPick,
    coolingPin,
  ]);
  const sendReady =
    ready &&
    capabilities.requiredReady &&
    !needsPick &&
    canSend(
      chat,
      draft,
      routes.length > 0,
      hasAttachments,
      hasPendingOrErrorAttachment,
      draftRefs.length > 0,
    );
  const composerAttachments = React.useMemo(
    () =>
      chat ? draftAttachments.map((att) => toComposerAttachment(att, chatThumbs[att.id])) : [],
    [chat, draftAttachments, chatThumbs],
  );
  const validationNotice =
    chat && validationErrors[chat.id]
      ? {
          message: validationErrors[chat.id],
          onDismiss: () => setChatValidationError(chat.id, null),
        }
      : null;
  const updateDraft = (text: string) => {
    if (!chat) return;
    const id = chat.id;
    chatStore.editDraft(id, text);
    window.jai
      .saveDraft(id, text)
      .then(() => chatStore.draftSaved(id, text))
      .catch((e) => setError(String(e.message || e)));
  };
  /** Sends what is typed. `now` (⌘Return) gives it to the running turn at its next step instead of letting it wait. */
  const send = ({ now = false }: { now?: boolean } = {}) => {
    if (!chat || !sendReady || hasPendingIngest || compatibilityWarning?.blocksSend) return;
    const id = chat.id,
      text = draft;
    const snapshotAttachments = draftAttachments;
    const refs = getDraftRefs(id);
    const attachmentIds = snapshotAttachments.map((a) => a.id);
    // The composer empties at once, so a second Enter before the engine answers cannot send the same message again.
    setError("");
    setChatValidationError(id, null);
    acked.current.delete(id);
    chatStore.discardDraftEdit(id);
    chatStore.setDraft(id, "");
    if (snapshotAttachments.length) chatStore.setDraftAttachments(id, []);
    // The engine clears the saved refs as it takes the message.
    if (refs.length) setDraftRefs(id, [], { save: false });
    const deliver = () =>
      window.jai.send(
        id,
        text,
        preferred,
        attachmentIds.length || now || refs.length
          ? {
              ...(attachmentIds.length ? { attachmentIds } : {}),
              ...(now ? { now } : {}),
              ...(refs.length ? { refs } : {}),
            }
          : undefined,
      );
    // A message that waits for its turn runs on the stored model, so the offered one is stored first.
    (offered ? chatStore.setPreferredRoute(id, preferred).then(deliver) : deliver()).catch((e) => {
      // The user's own Stop of the reply ends the send with the reply's words (the transcript says "Stopped."). The message was taken
      // and answered: it is not an error, and not a draft to put back.
      if (cleanIpcErrorMessage(e) === "Stopped.") return;
      if (!acked.current.has(id)) {
        if (!chatStore.getDraft(id)) chatStore.setDraft(id, text);
        if (refs.length && !getDraftRefs(id).length) setDraftRefs(id, refs);
        if (snapshotAttachments.length) {
          chatStore.setDraftAttachments(id, snapshotAttachments, true);
          window.jai
            .getChat(id)
            .then((fresh) => chatStore.applyChat(fresh))
            .catch(() => {});
        }
      }
      // An answer the engine took back puts its refs back in the saved draft; show them again.
      else if (refs.length)
        window.jai
          .getChat(id)
          .then((fresh) => {
            if (fresh.draftRefs?.length && !getDraftRefs(id).length)
              setDraftRefs(id, fresh.draftRefs, { save: false });
          })
          .catch(() => {});
      if (screenChat() === id) setError(cleanIpcErrorMessage(e));
    });
  };
  const pickerRoutes = React.useMemo(
    () => (olderPin && !hiddenPin ? [...latestRoutes, olderPin] : latestRoutes),
    [hiddenPin, latestRoutes, olderPin],
  );
  return {
    draft,
    updateDraft,
    send,
    sendReady,
    draftRefs,
    pickerRoutes,
    olderPin,
    hiddenPin,
    pinned,
    coolingPin,
    preferred,
    modelValue,
    setPreferred,
    effortLevels,
    effort,
    setEffort,
    composerAttachments,
    compatibilityWarning,
    validationNotice,
    hasPendingIngest,
  };
}
