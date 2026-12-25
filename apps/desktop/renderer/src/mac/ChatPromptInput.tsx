import * as React from "react";
import { ArrowUp, ChevronDown, LoaderCircle, Paperclip, Square } from "lucide-react";
import { modelKey, PICK_AGAIN } from "@jai/plugin-api/models";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupTextarea,
} from "@jai/ui/components/ui/input-group";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@jai/ui/components/ui/dropdown-menu";
import {
  ComposerAttachmentStrip,
  ComposerDropOverlay,
  ComposerNotices,
  type CompatibilityWarning,
  type ComposerAttachment,
  type ValidationNotice,
} from "./AttachmentUI";
import { attachmentsKey, extractClipboardFiles, shouldResetSendGuard } from "./attachmentHelpers";
import type { ComposerAssist } from "./useRefPicker";
import { effortLabel } from "./EffortSelect";
import { modelGroups, modelLabel, type ModelOption } from "./ModelSelect";
import { singleModel, useInstalledCapabilities } from "./InstalledCapabilities";

/**
 * Dictation in the composer (docs/design/voice-mic.md). Every part is optional and drawn by MicButton.tsx; with none given the
 * composer is the one it was.
 */
export type ChatDictation = {
  /** The mic button, in the action row before Send. */
  button: React.ReactNode;
  /** A line above the text (MicNotice). */
  notice?: React.ReactNode;
  /**
   * The characters of `draft` that dictation has not finalized yet, start to end. They are in `draft`, so Send, Stop and the text
   * field see them as text, and they are drawn dimmed and dotted under the field's own text (a textarea cannot style part of its
   * value): an overlay copies the field's font, width and scroll. Finalizing replaces that range with the final words.
   */
  pending?: { start: number; end: number };
  /** The field's hint while the microphone is on or being got ready; the field's name stays `placeholder`. */
  placeholder?: string;
  /** Send was pressed while listening and the last words are being waited for: the field cannot be edited and Send is working. */
  finishing?: boolean;
};

/** The Attach screen button beside Attach files, and a line above the text for what it needs to say (docs/design/fullscreen-overlay.md). */
export type ChatScreen = {
  button: React.ReactNode;
  notice?: React.ReactNode;
  /** The field's hint while a screen picture is in the composer; the field's name stays `placeholder`. */
  placeholder?: string;
};

export type ChatPromptInputProps = {
  chatId?: string;
  draft: string;
  onDraftChange: (value: string) => void;
  onSend: () => void;
  /** ⌘Return: send what is typed now, into the running turn at its next step (docs/design/message-queue.md). */
  onSendNow?: () => void;
  /** The send button's name: "Queue message" where what is sent waits. */
  sendLabel?: string;
  canSend: boolean;
  routes: readonly ModelOption[];
  disabledModel?: string;
  unavailableModel?: string;
  modelValue: string;
  onModelChange: (value: string) => void;
  effortLevels: readonly string[];
  effortValue?: string;
  onEffortChange: (value: string) => void;
  textareaRef?: React.Ref<HTMLTextAreaElement>;
  attachments?: readonly ComposerAttachment[];
  onAttachClick?: () => void;
  attachDisabled?: boolean;
  onRemoveAttachment?: (id: string) => void;
  /** A screen picture in the strip opens large (docs/design/fullscreen-overlay.md). */
  onPreviewAttachment?: (item: ComposerAttachment, trigger: HTMLElement) => void;
  onAddFiles?: (files: readonly File[] | FileList) => void;
  dragOver?: boolean;
  onDropFiles?: (files: FileList) => void;
  compatibilityWarning?: CompatibilityWarning | null;
  validationNotice?: ValidationNotice | null;
  /** The hint and accessible name of the box. */
  placeholder?: string;
  /** Chips for what the message points at (refs), drawn above the text like attached files. */
  references?: React.ReactNode;
  /** Changes when the refs do; empty with none. Refs alone can be sent, and keep Send in Stop's place. */
  referencesKey?: string;
  /** The "@" and "/" lists. */
  assist?: ComposerAssist;
  /**
   * While a reply runs: the send button is Stop as long as nothing is typed or attached. Typing makes it Send again, and what is sent
   * waits for the reply.
   */
  stop?: { onStop: () => void; stopping: boolean };
  /** A mic button and what goes with it. */
  dictation?: ChatDictation;
  /** The Attach screen button and its notice. Absent: no button, nothing changes. */
  screen?: ChatScreen;
};

/** How long Stop is on show before it takes a press (see pressStop). */
export const STOP_SETTLE_MS = 400;

export function ChatPromptInput({
  chatId,
  draft,
  onDraftChange,
  onSend,
  onSendNow,
  sendLabel = "Send message",
  canSend,
  routes,
  disabledModel,
  unavailableModel,
  modelValue,
  onModelChange,
  effortLevels,
  effortValue,
  onEffortChange,
  textareaRef,
  attachments,
  onAttachClick,
  attachDisabled = false,
  onRemoveAttachment,
  onPreviewAttachment,
  onAddFiles,
  dragOver = false,
  onDropFiles,
  compatibilityWarning,
  validationNotice,
  placeholder = "Message JAI",
  references,
  referencesKey = "",
  assist,
  stop,
  dictation,
  screen,
}: ChatPromptInputProps) {
  const capabilities = useInstalledCapabilities();
  const showAutomatic = capabilities.router || !capabilities.installed;
  const sole = showAutomatic ? undefined : singleModel(routes);
  const needsPick = !showAutomatic && modelValue === "automatic" && !sole;
  const groups = React.useMemo(() => modelGroups(routes), [routes]);
  const selected = groups
    .flatMap((group) => group.models)
    .find((route) => modelKey(route) === modelValue);
  // A pick that no longer holds is not a model to name: the menu asks for one.
  const pickAgain = modelValue === PICK_AGAIN;
  const selectedLabel = pickAgain
    ? "Choose a model"
    : modelValue === "automatic"
      ? showAutomatic
        ? "Automatic"
        : sole
          ? modelLabel(sole)
          : "Choose a model"
      : selected
        ? modelLabel(selected)
        : (unavailableModel ?? "Saved model unavailable");
  const submitted = React.useRef(false);
  const attKey = attachmentsKey(attachments) + referencesKey;
  const hasPendingOrError = Boolean(attachments?.some((item) => item.status !== "ready"));
  const effectiveCanSend =
    canSend &&
    capabilities.requiredReady &&
    !needsPick &&
    !hasPendingOrError &&
    !compatibilityWarning?.blocksSend;
  const previousGuardContext = React.useRef({ chatId, draft, attachmentsKey: attKey });
  const dragDepth = React.useRef(0);
  const showStop = Boolean(stop && !draft.trim() && !attachments?.length && !referencesKey);
  // Send empties the field, and the same button turns into Stop under the pointer or the key: a second click or a held key that
  // was meant for Send must not stop the reply. Stop takes a press only once it has been on show for a moment.
  const stopShownAt = React.useRef(0);
  React.useLayoutEffect(() => {
    if (showStop) stopShownAt.current = performance.now();
  }, [showStop]);
  const pressStop = () => {
    if (stop && performance.now() - stopShownAt.current >= STOP_SETTLE_MS) stop.onStop();
  };
  const [nativeDragOver, setNativeDragOver] = React.useState(false);

  if (
    shouldResetSendGuard(previousGuardContext.current, {
      chatId,
      draft,
      attachmentsKey: attKey,
      canSend: effectiveCanSend,
    })
  ) {
    previousGuardContext.current = { chatId, draft, attachmentsKey: attKey };
    submitted.current = false;
  }

  React.useEffect(() => {
    dragDepth.current = 0;
    setNativeDragOver(false);
  }, [chatId]);

  const showAttach = Boolean(onAttachClick || (attachments && attachments.length > 0));
  const canAcceptFiles = Boolean(onAddFiles || onDropFiles);
  const isDragOver = Boolean(dragOver || nativeDragOver);
  const hasFiles = (dataTransfer: DataTransfer | null | undefined) =>
    Boolean(
      dataTransfer &&
      (Array.from(dataTransfer.types ?? []).includes("Files") || dataTransfer.files?.length > 0),
    );

  // The field, for the overlay that dims the words dictation has not finalized.
  const fieldRef = React.useRef<HTMLTextAreaElement | null>(null);
  const setField = React.useCallback(
    (node: HTMLTextAreaElement | null) => {
      fieldRef.current = node;
      if (typeof textareaRef === "function") textareaRef(node);
      else if (textareaRef)
        (textareaRef as React.RefObject<HTMLTextAreaElement | null>).current = node;
    },
    [textareaRef],
  );
  const pending =
    dictation?.pending && dictation.pending.end > dictation.pending.start
      ? dictation.pending
      : undefined;

  function submit(now = false) {
    if (!effectiveCanSend || submitted.current || dictation?.finishing) return;
    submitted.current = true;
    if (now && onSendNow) onSendNow();
    else onSend();
  }

  return (
    <InputGroup
      className="ws-composer ws-inset-panel"
      data-drag-over={isDragOver || undefined}
      onDragEnter={
        canAcceptFiles
          ? (event) => {
              if (!hasFiles(event.dataTransfer)) return;
              event.preventDefault();
              dragDepth.current += 1;
              setNativeDragOver(true);
            }
          : undefined
      }
      onDragOver={
        canAcceptFiles
          ? (event) => {
              if (!hasFiles(event.dataTransfer)) return;
              event.preventDefault();
              try {
                event.dataTransfer.dropEffect = "copy";
              } catch {
                /* read-only in some environments */
              }
              if (!nativeDragOver) setNativeDragOver(true);
            }
          : undefined
      }
      onDragLeave={
        canAcceptFiles
          ? (event) => {
              if (!hasFiles(event.dataTransfer) && dragDepth.current === 0) return;
              dragDepth.current = Math.max(0, dragDepth.current - 1);
              if (dragDepth.current === 0) setNativeDragOver(false);
            }
          : undefined
      }
      onDrop={
        canAcceptFiles
          ? (event) => {
              event.preventDefault();
              dragDepth.current = 0;
              setNativeDragOver(false);
              if (event.dataTransfer?.files?.length) {
                if (onAddFiles) onAddFiles(Array.from(event.dataTransfer.files));
                else onDropFiles?.(event.dataTransfer.files);
              }
            }
          : undefined
      }
    >
      <ComposerNotices
        validationNotice={validationNotice}
        compatibilityWarning={compatibilityWarning}
      />
      {attachments && attachments.length > 0 && (
        <ComposerAttachmentStrip
          attachments={attachments}
          onRemove={onRemoveAttachment}
          onPreview={onPreviewAttachment}
        />
      )}
      {dictation?.notice}
      {screen?.notice}
      {references}
      <InputGroupTextarea
        ref={dictation ? setField : textareaRef}
        aria-label={placeholder}
        placeholder={dictation?.placeholder ?? screen?.placeholder ?? placeholder}
        readOnly={dictation?.finishing || undefined}
        data-pending={pending ? "" : undefined}
        dir="auto"
        rows={2}
        value={draft}
        aria-controls={assist?.listId}
        aria-expanded={assist ? Boolean(assist.listId) : undefined}
        onChange={(event) => {
          assist?.onCaret(event.currentTarget.value, event.currentTarget.selectionStart ?? -1);
          onDraftChange(event.currentTarget.value);
        }}
        onSelect={(event) =>
          assist?.onCaret(event.currentTarget.value, event.currentTarget.selectionStart ?? -1)
        }
        onBlur={(event) => assist?.onCaret(event.currentTarget.value, -1)}
        onPaste={
          onAddFiles
            ? (event) => {
                const files = extractClipboardFiles(event.clipboardData);
                if (files.length > 0) {
                  event.preventDefault();
                  onAddFiles(files);
                }
              }
            : undefined
        }
        onKeyDown={(event) => {
          if (assist?.onKeyDown(event)) return;
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            if (effectiveCanSend && !event.repeat) submit(event.metaKey);
          }
        }}
      />
      {pending && <DraftOverlay field={fieldRef} value={draft} pending={pending} />}
      <InputGroupAddon align="block-end" className="ws-composer-actions">
        {showAttach && (
          <InputGroupButton
            type="button"
            size="icon-sm"
            variant="ghost"
            className="ws-attach"
            aria-label="Attach files"
            title="Attach files (Images, PDF, UTF-8 text)"
            disabled={attachDisabled}
            onClick={onAttachClick}
          >
            <Paperclip size={16} aria-hidden="true" />
          </InputGroupButton>
        )}
        {screen?.button}
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<InputGroupButton className="ws-model-control ws-model" aria-label="Model" />}
          >
            <span className="truncate">{selectedLabel}</span>
            <ChevronDown size={14} />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            side="top"
            align="start"
            className="w-max max-w-(--available-width) min-w-[min(max(8rem,var(--anchor-width)),var(--available-width))]"
          >
            <DropdownMenuRadioGroup value={modelValue} onValueChange={onModelChange}>
              {showAutomatic && (
                <DropdownMenuRadioItem value="automatic" closeOnClick>
                  Automatic
                </DropdownMenuRadioItem>
              )}
              {unavailableModel && !pickAgain && modelValue !== "automatic" && !selected && (
                <DropdownMenuRadioItem value={modelValue} disabled>
                  <span className="pointer-events-auto truncate" title={unavailableModel}>
                    {unavailableModel}
                  </span>
                </DropdownMenuRadioItem>
              )}
              {groups.map((group) => (
                <DropdownMenuGroup key={group.id}>
                  <DropdownMenuLabel>{group.label}</DropdownMenuLabel>
                  {group.models.map((route) => {
                    const key = modelKey(route);
                    const label = modelLabel(route);
                    return (
                      <DropdownMenuRadioItem
                        key={key}
                        value={key}
                        disabled={key === disabledModel}
                        closeOnClick
                      >
                        <span className="pointer-events-auto truncate" title={label}>
                          {label}
                        </span>
                      </DropdownMenuRadioItem>
                    );
                  })}
                </DropdownMenuGroup>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <InputGroupButton
                aria-label="Effort"
                title="Reasoning effort"
                disabled={effortLevels.length === 0}
              />
            }
          >
            {effortValue ? effortLabel(effortValue) : "Default effort"}
            <ChevronDown size={14} />
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start">
            <DropdownMenuRadioGroup value={effortValue ?? ""} onValueChange={onEffortChange}>
              {effortLevels.map((level) => (
                <DropdownMenuRadioItem key={level} value={level} closeOnClick>
                  {effortLabel(level)}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        {dictation?.button}
        {stop && showStop ? (
          <InputGroupButton
            type="button"
            size="icon-sm"
            variant="default"
            className="ws-send ws-stop"
            aria-label={stop.stopping ? "Stopping…" : "Stop current reply"}
            title={stop.stopping ? "Stopping…" : "Stop"}
            disabled={stop.stopping}
            onClick={pressStop}
          >
            <Square size={11} fill="currentColor" aria-hidden="true" />
          </InputGroupButton>
        ) : (
          <InputGroupButton
            type="button"
            size="icon-sm"
            variant="default"
            className="ws-send"
            aria-label={dictation?.finishing ? "Sending…" : sendLabel}
            title={sendLabel === "Send message" ? undefined : sendLabel}
            disabled={!effectiveCanSend || dictation?.finishing}
            onClick={() => submit()}
          >
            {dictation?.finishing ? (
              <LoaderCircle size={16} className="mm-spin" aria-hidden="true" />
            ) : (
              <ArrowUp size={16} />
            )}
          </InputGroupButton>
        )}
      </InputGroupAddon>
      <ComposerDropOverlay active={isDragOver} />
    </InputGroup>
  );
}

/**
 * The text field's words again, over the field, with the pending range dimmed and dotted: the field's own text is made clear while
 * this shows (`[data-pending]`), so the caret, the selection and the scrolling are the field's. It follows the field's size and scroll.
 */
function DraftOverlay({
  field,
  value,
  pending,
}: {
  field: React.RefObject<HTMLTextAreaElement | null>;
  value: string;
  pending: { start: number; end: number };
}) {
  const overlay = React.useRef<HTMLDivElement>(null);
  const place = React.useCallback(() => {
    const textarea = field.current;
    const layer = overlay.current;
    if (!textarea || !layer) return;
    // The text's width is the field's without its scrollbar, which a Mac may draw in the layout.
    layer.style.width = `${textarea.clientWidth}px`;
    layer.style.height = `${textarea.offsetHeight}px`;
    layer.style.marginTop = `${-textarea.offsetHeight}px`;
    layer.scrollTop = textarea.scrollTop;
  }, [field]);
  React.useLayoutEffect(place);
  React.useEffect(() => {
    const textarea = field.current;
    if (!textarea) return;
    textarea.addEventListener("scroll", place);
    return () => textarea.removeEventListener("scroll", place);
  }, [field, place]);
  const start = Math.min(pending.start, value.length);
  const end = Math.min(pending.end, value.length);
  return (
    <div ref={overlay} className="ws-draft-overlay" aria-hidden="true" dir="auto">
      {value.slice(0, start)}
      <span className="ws-draft-pending">{value.slice(start, end)}</span>
      {value.slice(end)}
      {"\u200b"}
    </div>
  );
}
