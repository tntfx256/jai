import * as React from "react";
import {
  AlertCircle,
  AlertTriangle,
  FileCode2,
  FileText,
  LoaderCircle,
  Paperclip,
  X,
} from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@jai/ui/components/ui/dialog";
import { cn } from "@jai/ui/lib/utils";

export type AttachmentKind = "image" | "pdf" | "text";
export type AttachmentStatus = "processing" | "ready" | "error";

export type ComposerAttachment = {
  id: string;
  kind: AttachmentKind;
  name: string;
  sizeLabel: string;
  meta?: string;
  thumbnailUrl?: string;
  status: AttachmentStatus;
  error?: string;
  /** A picture of the screen (docs/design/fullscreen-overlay.md): shown wide and whole, with its label, so the person sees what will be sent. */
  source?: "screen";
  /** What the chip says under a screen picture ("Screen · 14:02"). Default: `name`. */
  label?: string;
};

export type TranscriptAttachment = {
  id: string;
  kind: AttachmentKind;
  name: string;
  sizeLabel: string;
  meta?: string;
  thumbnailUrl?: string;
  previewText?: string;
  dimensions?: string;
  pageCount?: number;
  excerptNote?: string;
};

export type CompatibilityWarning = {
  message: string;
  actionLabel?: string;
  onAction?: () => void;
  blocksSend?: boolean;
};

export type ValidationNotice = {
  message: string;
  onDismiss?: () => void;
};

function isCodeFileName(name: string): boolean {
  return /\.(ts|tsx|js|jsx|mjs|cjs|py|rs|go|swift|json|css|html|svg|sh|yaml|yml|toml|sql)$/i.test(
    name,
  );
}

function FileTypeIcon({ kind, name }: { kind: AttachmentKind; name: string }) {
  if (kind === "text" && isCodeFileName(name)) return <FileCode2 size={16} aria-hidden="true" />;
  return <FileText size={16} aria-hidden="true" />;
}

export function ComposerAttachmentStrip({
  attachments,
  onRemove,
  onPreview,
  className,
}: {
  attachments: readonly ComposerAttachment[];
  onRemove?: (id: string) => void;
  /** A screen picture opens large, to look at before it is sent. */
  onPreview?: (item: ComposerAttachment, trigger: HTMLElement) => void;
  className?: string;
}) {
  if (!attachments.length) return null;
  return (
    <div className={cn("mm-draft-strip", className)} role="list" aria-label="Attached files">
      {attachments.map((item) => {
        if (item.kind === "image" && item.status !== "error") {
          return (
            <div
              key={item.id}
              role="listitem"
              className="mm-draft-thumb"
              data-status={item.status}
              data-source={item.source}
            >
              {item.thumbnailUrl && item.source === "screen" && onPreview ? (
                <button
                  type="button"
                  className="mm-thumb-open"
                  aria-label={`Look at ${item.label ?? item.name}`}
                  onClick={(event) => onPreview(item, event.currentTarget)}
                >
                  <img src={item.thumbnailUrl} alt="" className="mm-draft-thumb-img" />
                </button>
              ) : item.thumbnailUrl ? (
                <img src={item.thumbnailUrl} alt={item.name} className="mm-draft-thumb-img" />
              ) : item.source === "screen" ? null : (
                <span className="mm-draft-thumb-fallback">{item.name}</span>
              )}
              {item.source === "screen" && (
                <span className="mm-thumb-label">
                  {item.status === "processing" ? "Capturing…" : (item.label ?? item.name)}
                </span>
              )}
              {item.status === "processing" && (
                <span className="mm-thumb-spinner" aria-label={`Processing ${item.name}`}>
                  <LoaderCircle size={14} className="mm-spin" aria-hidden="true" />
                </span>
              )}
              <button
                type="button"
                className="mm-thumb-remove"
                aria-label={`Remove ${item.name}`}
                onClick={() => onRemove?.(item.id)}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          );
        }

        const detail =
          item.status === "error"
            ? item.error || "Couldn’t attach — remove to send."
            : item.status === "processing"
              ? `Extracting text… · ${item.sizeLabel}`
              : [item.meta, item.sizeLabel].filter(Boolean).join(" · ");

        return (
          <div
            key={item.id}
            role="listitem"
            className="mm-draft-chip"
            data-kind={item.kind}
            data-status={item.status}
          >
            <span className="mm-draft-chip-icon" aria-hidden="true">
              {item.status === "processing" ? (
                <LoaderCircle size={15} className="mm-spin" />
              ) : item.status === "error" ? (
                <AlertCircle size={15} />
              ) : (
                <FileTypeIcon kind={item.kind} name={item.name} />
              )}
            </span>
            <span className="mm-draft-chip-body">
              <span className="mm-draft-chip-name" title={item.name}>
                {item.name}
              </span>
              <span className="mm-draft-chip-meta" title={detail}>
                {detail}
              </span>
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="mm-chip-remove"
              aria-label={`Remove ${item.name}`}
              onClick={() => onRemove?.(item.id)}
            >
              <X size={13} aria-hidden="true" />
            </Button>
            {item.status === "processing" && (
              <span className="mm-chip-progress" aria-hidden="true">
                <span className="mm-chip-progress-bar" />
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function ComposerNotices({
  validationNotice,
  compatibilityWarning,
}: {
  validationNotice?: ValidationNotice | null;
  compatibilityWarning?: CompatibilityWarning | null;
}) {
  if (!validationNotice && !compatibilityWarning) return null;
  return (
    <div className="mm-composer-banners">
      {validationNotice && (
        <div className="mm-banner mm-banner-error" role="alert">
          <AlertCircle size={15} className="mm-banner-icon" aria-hidden="true" />
          <p className="mm-banner-text">{validationNotice.message}</p>
          {validationNotice.onDismiss && (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="mm-banner-dismiss"
              aria-label="Dismiss attachment error"
              onClick={validationNotice.onDismiss}
            >
              <X size={13} aria-hidden="true" />
            </Button>
          )}
        </div>
      )}
      {compatibilityWarning && (
        <div className="mm-banner mm-banner-warning" role="status">
          <AlertTriangle size={15} className="mm-banner-icon" aria-hidden="true" />
          <p className="mm-banner-text">{compatibilityWarning.message}</p>
          {compatibilityWarning.actionLabel && compatibilityWarning.onAction && (
            <Button
              type="button"
              variant="outline"
              size="xs"
              className="mm-banner-action"
              onClick={compatibilityWarning.onAction}
            >
              {compatibilityWarning.actionLabel}
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

export function ComposerDropOverlay({ active }: { active: boolean }) {
  if (!active) return null;
  return (
    <div className="mm-drop-overlay" aria-hidden="true">
      <Paperclip size={18} />
      <div className="mm-drop-copy">
        <strong>Drop files to attach</strong>
        <span>Images, PDFs, or UTF-8 text and code</span>
      </div>
    </div>
  );
}

export function TranscriptAttachments({
  attachments,
  onPreview,
  imageOnly = false,
}: {
  attachments: readonly TranscriptAttachment[];
  onPreview?: (attachment: TranscriptAttachment, trigger: HTMLElement) => void;
  imageOnly?: boolean;
}) {
  const images = attachments.filter((item) => item.kind === "image");
  const files = attachments.filter((item) => item.kind !== "image");
  if (!images.length && !files.length) return null;

  const gridCount = images.length >= 4 ? "many" : String(images.length);

  return (
    <div className={cn("mm-transcript-attachments", imageOnly && "mm-transcript-attachments-only")}>
      {images.length > 0 && (
        <div className="mm-media-grid" data-count={gridCount}>
          {images.map((image) => (
            <button
              key={image.id}
              type="button"
              className="mm-media-btn"
              aria-label={`Preview ${image.name}`}
              onClick={(event) => onPreview?.(image, event.currentTarget)}
            >
              {image.thumbnailUrl && (
                <img src={image.thumbnailUrl} alt={image.name} className="mm-media-img" />
              )}
            </button>
          ))}
        </div>
      )}
      {files.length > 0 && (
        <div className="mm-transcript-files">
          {files.map((file) => {
            const meta = [file.meta, file.sizeLabel].filter(Boolean).join(" · ");
            return (
              <button
                key={file.id}
                type="button"
                className="mm-file-chip"
                aria-label={`Preview ${file.name}`}
                onClick={(event) => onPreview?.(file, event.currentTarget)}
              >
                <span className="mm-file-chip-icon" aria-hidden="true">
                  <FileTypeIcon kind={file.kind} name={file.name} />
                </span>
                <span className="mm-file-chip-body">
                  <span className="mm-file-chip-name" title={file.name}>
                    {file.name}
                  </span>
                  {meta && <span className="mm-file-chip-meta">{meta}</span>}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function AttachmentPreviewDialog({
  attachment,
  onClose,
  container,
  finalFocus,
  preview = false,
}: {
  attachment: TranscriptAttachment | null;
  onClose: () => void;
  container?: HTMLElement | null;
  finalFocus?: React.RefObject<HTMLElement | null> | false;
  preview?: boolean;
}) {
  const lastAttachment = React.useRef<TranscriptAttachment | null>(null);
  if (attachment) lastAttachment.current = attachment;
  const current = attachment ?? lastAttachment.current;

  const subtitle = current
    ? current.kind === "image"
      ? [
          current.name.split(".").pop()?.toUpperCase(),
          current.dimensions,
          current.sizeLabel,
          current.meta,
        ]
          .filter(Boolean)
          .join(" · ")
      : current.kind === "pdf"
        ? [
            "PDF",
            current.pageCount ? `${current.pageCount} pages` : undefined,
            current.sizeLabel,
            "Extracted text",
          ]
            .filter(Boolean)
            .join(" · ")
        : ["UTF-8 text", current.meta, current.sizeLabel].filter(Boolean).join(" · ")
    : "";

  return (
    <Dialog
      open={Boolean(attachment)}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      modal={!preview}
    >
      <DialogContent
        className={cn("mm-preview-dialog", current?.kind === "image" && "mm-preview-dialog-image")}
        container={container}
        initialFocus={preview ? false : undefined}
        finalFocus={preview ? false : finalFocus}
      >
        <DialogHeader className="mm-preview-header">
          <DialogTitle className="truncate pr-8">
            {current?.name ?? "Attachment Preview"}
          </DialogTitle>
          <DialogDescription>{subtitle}</DialogDescription>
        </DialogHeader>
        {current?.kind === "image" ? (
          <div className="mm-lightbox-stage">
            {current.thumbnailUrl && (
              <img src={current.thumbnailUrl} alt={current.name} className="mm-lightbox-img" />
            )}
          </div>
        ) : current ? (
          <div className="mm-excerpt-wrap">
            {current.excerptNote && <p className="mm-excerpt-note">{current.excerptNote}</p>}
            <pre className="mm-excerpt-pane">
              <code>{current.previewText ?? ""}</code>
            </pre>
          </div>
        ) : null}
        <DialogFooter>
          <DialogClose render={<Button variant="secondary" />}>Done</DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
