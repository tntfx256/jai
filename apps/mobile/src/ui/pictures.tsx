// A picture's way into a message (docs/mobile-step-3-plan.md, P4c-b): the files the person picks are read here and added to the chat's
// draft through the host (which makes them smaller), the strip is drawn from the chat's own `draftAttachments`, and a sent message's
// pictures are drawn from small copies the host makes (`previewAttachment`'s thumb), kept as object URLs while the chat is open.
import * as React from "react";
import type { AttachmentSummary } from "@jai/plugin-api/contracts";
import { SentPicture } from "@jai/phone-ui/parts";
import { AttachFailed, AttachedItem } from "@jai/phone-ui/picture-parts";
import { ItemGroup } from "@jai/ui/components/ui/item";
import { formatSize } from "./format.ts";
import { errorText } from "./send.ts";
import type { PhoneState } from "./state.ts";

/** A file over this is made smaller by the engine: the strip says so while it works. */
const BIG = 1_000_000;

type Pending = {
  key: number;
  name: string;
  size: number;
  /** `adding` while the host works; `failed` with the engine's sentence. */
  failure?: string;
};

export type Pictures = {
  /** The strip: what is waiting to be sent, and what could not be attached. */
  strip: React.ReactNode | undefined;
  /** The ids that go with the next message: the ones that are ready. */
  ready: string[];
  /** A picture is still being added: Send waits. */
  busy: boolean;
  add(files: FileList | File[]): Promise<void>;
};

/** The chat's draft pictures, the files being added, and the ones that failed. */
export function usePictures(state: PhoneState, chatId: string): Pictures {
  const { bridge, chatStore } = state;
  const chat = state.useLoadedChat(chatId);
  const drafts: AttachmentSummary[] = chat?.draftAttachments ?? [];
  const [pending, setPending] = React.useState<Pending[]>([]);
  // The size of the file a picture came from, when the engine made it smaller (gone after a restart: the strip then says the stored size).
  const [original, setOriginal] = React.useState<ReadonlyMap<string, number>>(new Map());
  const sequence = React.useRef(0);
  const alive = React.useRef(true);
  React.useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  // The draft's pictures as the engine has them now (an add or a remove answers with one picture or none, not the chat).
  const sync = React.useCallback(async () => {
    const next = await bridge.getChat(chatId);
    chatStore.setDraftAttachments(chatId, (next.draftAttachments ?? []) as AttachmentSummary[]);
  }, [bridge, chatStore, chatId]);

  const add = React.useCallback(
    async (files: FileList | File[]) => {
      const list = [...files];
      const entries = list.map((file) => ({ key: ++sequence.current, file }));
      setPending((now) => [
        ...now,
        ...entries.map(({ key, file }) => ({ key, name: file.name || "Photo", size: file.size })),
      ]);
      for (const { key, file } of entries) {
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const summary = await bridge.addAttachmentBytes(chatId, {
            filename: file.name || "Photo.jpg",
            bytes,
            ...(file.type ? { mimeTypeHint: file.type } : {}),
          });
          if (alive.current && summary.byteSize < file.size)
            setOriginal((now) => new Map(now).set(summary.id, file.size));
          // The picture is in the draft now; a failed re-read of it is not a failed add (the engine's event brings the strip up to date).
          await sync().catch(() => {});
          if (alive.current) setPending((now) => now.filter((p) => p.key !== key));
        } catch (e) {
          if (alive.current)
            setPending((now) =>
              now.map((p) => (p.key === key ? { ...p, failure: errorText(e) } : p)),
            );
        }
      }
    },
    [bridge, chatId, sync],
  );
  const remove = async (id: string) => {
    await bridge.removeAttachment(chatId, id).catch(() => {});
    await sync().catch(() => {});
  };

  const images = drafts.filter((a) => a.kind === "image");
  const adding = pending.filter((p) => !p.failure);
  const failed = pending.filter((p) => p.failure);
  const waiting = images.some((a) => a.status !== "ready");
  const strip =
    images.length + pending.length > 0 ? (
      <div className="flex w-full flex-col gap-1">
        {failed.map((p) => (
          <AttachFailed
            key={p.key}
            name={p.name}
            onDismiss={() => setPending((now) => now.filter((q) => q.key !== p.key))}
          >
            {p.failure}
          </AttachFailed>
        ))}
        <ItemGroup className="w-full gap-1" role="list" aria-label="Pictures to send">
          {images.map((a) => (
            <AttachedItem
              key={a.id}
              name={a.filename}
              detail={
                original.has(a.id)
                  ? `${formatSize(original.get(a.id)!)}, made smaller`
                  : formatSize(a.byteSize)
              }
              busy={a.status !== "ready"}
              onRemove={() => void remove(a.id)}
            />
          ))}
          {adding.map((p) => (
            <AttachedItem
              key={p.key}
              name={p.name}
              detail={p.size > BIG ? "Making it smaller…" : formatSize(p.size)}
              busy
            />
          ))}
        </ItemGroup>
      </div>
    ) : undefined;
  return {
    strip,
    ready: images.filter((a) => a.status === "ready").map((a) => a.id),
    busy: adding.length > 0 || waiting,
    add,
  };
}

/* ---------- Sent pictures ---------- */

const thumbs = new Map<string, string>();
/** Chats whose screen was left: a thumb that finishes after that is dropped, not kept. */
const released = new Set<string>();
const loading = new Map<string, Promise<string | undefined>>();

/** Lets go of a chat's thumbs (its screen is left): the object URLs hold the pictures in memory. */
export function releaseThumbs(chatId: string): void {
  released.add(chatId);
  for (const [key, url] of thumbs)
    if (key.startsWith(`${chatId}:`)) {
      URL.revokeObjectURL(url);
      thumbs.delete(key);
    }
}

function useThumb(state: PhoneState, chatId: string, id: string): string | undefined {
  const key = `${chatId}:${id}`;
  // The chat is on screen (again): its thumbs are kept until it is left.
  released.delete(chatId);
  const [url, setUrl] = React.useState<string | undefined>(thumbs.get(key));
  React.useEffect(() => {
    if (thumbs.has(key)) return void setUrl(thumbs.get(key));
    let live = true;
    let started = loading.get(key);
    if (!started) {
      started = state.bridge
        .previewAttachment(chatId, id, "thumb")
        .then((preview) => {
          if (!preview.bytes) return undefined;
          // The chat's screen was left while this loaded: nothing holds the picture.
          if (released.has(chatId)) return undefined;
          const made = URL.createObjectURL(
            new Blob([preview.bytes as BlobPart], { type: preview.mimeType }),
          );
          thumbs.set(key, made);
          return made;
        })
        .catch(() => undefined)
        .finally(() => loading.delete(key));
      loading.set(key, started);
    }
    void started.then((made) => live && setUrl(made));
    return () => {
      live = false;
    };
  }, [state, chatId, id, key]);
  return url;
}

function Thumb({ state, chatId, a }: { state: PhoneState; chatId: string; a: AttachmentSummary }) {
  return <SentPicture name={a.filename} src={useThumb(state, chatId, a.id)} />;
}

/** The pictures of one sent message, or nothing. */
export function sentPictures(
  state: PhoneState,
  chatId: string,
  attachments: readonly AttachmentSummary[] | undefined,
): React.ReactNode | undefined {
  const images = (attachments ?? []).filter((a) => a.kind === "image");
  return images.length ? (
    <>
      {images.map((a) => (
        <Thumb key={a.id} state={state} chatId={chatId} a={a} />
      ))}
    </>
  ) : undefined;
}
