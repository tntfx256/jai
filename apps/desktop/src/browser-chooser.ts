/**
 * A file chooser the person causes in an agent's tab. No Electron import: the debugger's commands and the sheet come in as functions, so
 * it runs under plain node against stand-ins.
 *
 * The debugger of an agent's tab turns every file chooser into an event (`Page.setInterceptFileChooserDialog`, browser-cdp.ts), so a
 * page can never open a native panel for the agent's click or for a script the agent set off. That also held back the person: nothing
 * opened when they clicked Upload in such a tab. Here the person's own chooser is taken from the event and opened from the main
 * process, as a sheet of the app's window, and the files they choose are put in the input (`DOM.setFileInputFiles`, which fires `input`
 * and `change`). Interception is never switched off, because that cannot be made certain: measured (Electron 45.5, background, the
 * probe `cancel` of the same command), the command sent from `before-mouse-event` reached the page's handler first in 53 to 59 of 60
 * runs, with the page asking on the press or on the release 60 ms later, and sent one turn of the event loop later in none of 60.
 * Opening it from here has no race: the person's press is seen in the main process before the page can have asked (160 of 160, the
 * chooser event 0.3 to 2.4 ms after a press and about 60 ms after a release that came 60 ms later), and the decision is made from the
 * main process's own facts at the moment the event arrives.
 *
 * Whose chooser it is can only be decided, not known. The rule is that the person's press, release or key in this page came no more than
 * `CHOOSER_PERSON_MS` before the event, and that nothing of the agent's can have caused it: no call is running and no input of its is
 * on its way (`idle`), none of its input (a click or a key) was sent, and no call that acts (any but `read`) ended, in the last
 * `AGENT_QUIET_MS`, since a page script that the agent's click set off may open a chooser for as long as that click's user activation
 * lasts (5 s in Blink, `kActivationLifespan`). The tab is the one on show with its
 * page in the pane (not a still of it, as under a dialog of the app's), and the app's window is the active one (`shown`). What the rule
 * cannot rule out: a script the agent set off more than 5 s earlier, firing within a second of a press of the person's, and using
 * that press's own activation. A chooser that fails the rule is passed on, and the session notes it for the agent as before; one that
 * fails it only because of the quiet after the agent's last input (no call is running then) is not passed on: the person is told so
 * (`occupied`), the agent gets no note. While a call runs the agent keeps its note, whoever pressed, and the pane says nothing.
 *
 * The input is held by an object (`DOM.resolveNode` on the event's own session), not by its `backendNodeId`: that number counts the
 * nodes of one process, so when the frame goes to another document (of another site, say) while the sheet is open, the same number is
 * another node, in a page that must not get the person's file. An object made in the old document does not exist in the new one (the
 * command fails: "Cannot find context with specified id", measured), so the input is looked at again by its object after the sheet and
 * only then given the files. Every command has a time limit and ends when its session goes: a frame that dies with a command in
 * flight answers nothing, ever. The sheet is the only thing that is waited for without a limit, and the only thing `open` covers. (The limit
 * also holds after the person has chosen: a page that does not answer for 5 s loses the files, and the person presses again.)
 *
 * Not opened, as before: an input with `webkitdirectory` (Blink asks the probe for it too, and the event does not say it is a folder);
 * an event with no input behind it (the pickers of the File System Access API, `showOpenFilePicker` and the others: Blink raises the
 * same event for them with no node and rejects the page's promise); a second one while the sheet is open.
 */

/** How long after the person's press, release or key a chooser from the page may still be the one they caused. */
export const CHOOSER_PERSON_MS = 1_000;
/** How long after the agent's last input (or the end of a call that acts) a chooser is not the person's: Blink's transient user activation lasts 5 s, and a little more. */
export const AGENT_QUIET_MS = 5_500;
/** How long a DevTools command may take before it counts as unanswered: a frame that died with one in flight never answers. */
export const COMMAND_MS = 5_000;
/** The most of an `accept` attribute the sheet is told of (cut at an entry's end). */
const ACCEPT_CHARS = 1_000;

/** What `Page.fileChooserOpened` says: `mode` follows the input's `multiple`; the node is missing for a picker of the page's script. */
export type ChooserEvent = { mode?: string; backendNodeId?: number };

export interface ChooserOptions {
  now(): number;
  /** No call is running on the tab and none of the agent's input waits for the page. */
  idle(): boolean;
  /** The tab is the one on show with its page in the pane (not a still of it, as under a dialog of the app's), and the app's window is the active one. */
  shown(): boolean;
  /** Changes whenever the tab commits another page. */
  page(): number;
  /** The person pressed where a chooser would have opened, and an agent is at work (or was a moment ago): tell them so, once. */
  occupied(): void;
  /** How long a DevTools command may take (`COMMAND_MS`). For tests. */
  commandMs?: number;
  /** One DevTools command, to the session of the frame the event came from (none: the page's own). */
  send(method: string, params: object, sessionId?: string): Promise<any>;
  /** The sheet: the files the person chose, or null when they did not choose (or there was no window to be a sheet of). */
  chooseFiles(request: { multiple: boolean; accept: string }): Promise<string[] | null>;
}

/** The value of an attribute in the flat list `DOM.describeNode` gives (name, value, name, value ...); null when it is not there. */
function attribute(attributes: unknown, name: string): string | null {
  if (!Array.isArray(attributes)) return null;
  for (let i = 0; i + 1 < attributes.length; i += 2)
    if (String(attributes[i]).toLowerCase() === name) return String(attributes[i + 1]);
  return null;
}

/** The part of an `accept` attribute that the sheet is told of: cut at the end of the last whole entry when it is too long. */
function limitAccept(accept: string | null): string {
  const text = accept ?? "";
  if (text.length <= ACCEPT_CHARS) return text;
  const cut = text.slice(0, ACCEPT_CHARS + 1).lastIndexOf(",");
  return cut < 0 ? "" : text.slice(0, cut);
}

export function createChooser(options: ChooserOptions) {
  let personAt = -Infinity;
  let agentAt = -Infinity;
  /** The sheet is on screen. */
  let open = false;
  const limit = options.commandMs ?? COMMAND_MS;
  /** The commands waiting for an answer, by the session they went to ("" is the page's own): a session that goes ends its own. */
  const waiting = new Map<string, Set<(error: Error) => void>>();
  /** The sessions that were detached: nothing is sent to them again (the newest few; a session id is never used twice). */
  const gone = new Set<string>();
  /** Nothing of the agent's is at work, or was a moment ago. */
  const quiet = () => options.idle() && options.now() - agentAt >= AGENT_QUIET_MS;

  /** One DevTools command that ends after its time limit, or when its session goes, whichever comes first. */
  function command(method: string, params: object, sessionId: string | undefined): Promise<any> {
    const key = sessionId ?? "";
    if (gone.has(key)) return Promise.reject(new Error("the frame went away"));
    return new Promise((resolve, reject) => {
      const ends = waiting.get(key) ?? new Set();
      waiting.set(key, ends);
      const end = (error: Error) => {
        clearTimeout(timer);
        ends.delete(end);
        reject(error);
      };
      const timer = setTimeout(() => end(new Error(`${method} was not answered`)), limit);
      (timer as { unref?(): void }).unref?.();
      ends.add(end);
      options.send(method, params, sessionId).then(
        (value) => {
          clearTimeout(timer);
          ends.delete(end);
          resolve(value);
        },
        (error) => {
          clearTimeout(timer);
          ends.delete(end);
          reject(error);
        },
      );
    });
  }

  return {
    /** The person pressed, released or typed in the page. */
    person() {
      personAt = options.now();
    },
    /** The agent's debugger sent input, or a call that acts ended (when it was sent, and again when the page answered). */
    agent() {
      agentAt = options.now();
    },
    /**
     * A frame's session went away: what was asked of it is not answered. Called from inside the event itself, so nothing is sent to that
     * session from here or from what this settles (a command sent to a child session inside its own `Target.detachedFromTarget`, or in
     * a microtask of it, ended the app with SIGBUS: measured by the review for four methods; the next turn of the event loop gets a
     * clean error). What a settled command goes on to do is to refuse or to stop, never to send; and nothing more is sent to the session.
     */
    detached(sessionId: string) {
      gone.add(sessionId);
      if (gone.size > 50) gone.delete(gone.values().next().value as string);
      for (const end of Array.from(waiting.get(sessionId) ?? []))
        end(new Error("the frame went away"));
    },
    /**
     * The page asked for a chooser. Null: not the person's (or not one that can be opened), pass the event on. Otherwise the event is
     * taken, and the promise ends when the person has chosen or cancelled (it never rejects); `refuse` is called if the chooser turns
     * out to be one that is not opened after all (a folder input, a page that could not be described), so the event is passed on then,
     * and with `true` when it is a kind that is never opened (the agent is told so plainly).
     */
    offer(
      event: ChooserEvent,
      sessionId: string | undefined,
      refuse: (plain?: boolean) => void,
    ): Promise<void> | null {
      if (open || event.backendNodeId === undefined) return null;
      if (!(options.now() - personAt <= CHOOSER_PERSON_MS) || !options.shown()) return null;
      if (!quiet()) {
        // A call that runs may well be the one that caused it: the agent keeps its note (a key of the person's within a second must not
        // take it away), and the pane says nothing. Only the quiet after the agent's last input is the pane's to tell.
        if (!options.idle()) return null;
        options.occupied();
        return Promise.resolve();
      }
      const backendNodeId = event.backendNodeId;
      const page = options.page();
      return (async () => {
        try {
          let objectId: string;
          let attributes: unknown;
          try {
            const held = (await command("DOM.resolveNode", { backendNodeId }, sessionId))?.object
              ?.objectId;
            if (typeof held !== "string") return refuse();
            objectId = held;
            attributes = (await command("DOM.describeNode", { objectId }, sessionId))?.node
              ?.attributes;
          } catch {
            return refuse();
          }
          // What was true when the event came may not be now: the node was described meanwhile.
          if (attribute(attributes, "webkitdirectory") !== null) return refuse(true);
          if (open || !options.shown() || options.page() !== page) return refuse();
          // A call that began meanwhile is the agent's (it keeps its note); the quiet after its input is the pane's to tell.
          if (!quiet()) return options.idle() ? options.occupied() : refuse();
          open = true;
          let files: string[] | null;
          try {
            files = await options.chooseFiles({
              multiple: event.mode === "selectMultiple",
              accept: limitAccept(attribute(attributes, "accept")),
            });
          } catch {
            return;
          } finally {
            open = false;
          }
          if (!files?.length || options.page() !== page) return;
          // The same input, in the same document, still a file input: the object says so, or does not exist any more. (The object is
          // never released: it goes with its document, and a command to a frame that is going is the one thing never to send.)
          const again = (await command("DOM.describeNode", { objectId }, sessionId))?.node
            ?.attributes;
          if (attribute(again, "type")?.toLowerCase() !== "file") return;
          if (attribute(again, "webkitdirectory") !== null) return;
          await command("DOM.setFileInputFiles", { files, objectId }, sessionId);
        } catch {
          // The input or its frame is gone, or did not answer in time: the person can press again. Nothing is the agent's to hear.
        }
      })();
    },
  };
}

/** Kinds of file by MIME type, for a sheet that filters by extension. A type that is not here adds nothing. */
const MIME_EXTENSIONS = new Map<string, string[]>(
  Object.entries({
    "image/*": ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "heic", "tiff", "avif"],
    "audio/*": ["mp3", "wav", "m4a", "aac", "flac", "ogg"],
    "video/*": ["mp4", "mov", "m4v", "webm", "avi", "mkv"],
    "image/png": ["png"],
    "image/jpeg": ["jpg", "jpeg"],
    "image/gif": ["gif"],
    "image/webp": ["webp"],
    "image/svg+xml": ["svg"],
    "application/pdf": ["pdf"],
    "application/json": ["json"],
    "application/zip": ["zip"],
    "text/plain": ["txt"],
    "text/csv": ["csv"],
    "text/html": ["html", "htm"],
    "application/msword": ["doc"],
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ["docx"],
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ["xlsx"],
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": ["pptx"],
  }),
);

/**
 * The sheet's filters for an `accept` attribute: what it names, then every file (as Chrome's own panel does, the person may choose
 * another kind; the page decides what to do with it). Extensions are taken as written when they are plain, MIME types through the
 * table above; nothing else reaches the panel. When nothing is known there is no filter at all.
 */
export function acceptFilters(accept: string): { name: string; extensions: string[] }[] {
  const extensions: string[] = [];
  for (const raw of accept.split(",")) {
    const token = raw.trim().toLowerCase();
    const found = token.startsWith(".")
      ? /^\.[a-z0-9]{1,10}$/.test(token)
        ? [token.slice(1)]
        : []
      : (MIME_EXTENSIONS.get(token) ?? []);
    for (const extension of found) if (!extensions.includes(extension)) extensions.push(extension);
  }
  return extensions.length
    ? [
        { name: "Accepted files", extensions },
        { name: "All files", extensions: ["*"] },
      ]
    : [];
}

/** The part of Electron's `dialog` the sheet uses. */
export interface DialogLike {
  showOpenDialog(
    window: unknown,
    options: { properties: string[]; filters?: { name: string; extensions: string[] }[] },
  ): Promise<{ canceled: boolean; filePaths: string[] }>;
}

/**
 * The sheet: files only (never a folder), several when the input takes several, filtered by what it accepts, and a sheet of the app's
 * window, which comes first in the call. With no window (or a closed one) there is nothing to be a sheet of, and nothing opens.
 */
export async function openFilesSheet(
  dialog: DialogLike,
  window: { isDestroyed(): boolean } | null | undefined,
  request: { multiple: boolean; accept: string },
): Promise<string[] | null> {
  if (!window || window.isDestroyed()) return null;
  const filters = acceptFilters(request.accept);
  const result = await dialog.showOpenDialog(window, {
    properties: request.multiple ? ["openFile", "multiSelections"] : ["openFile"],
    ...(filters.length ? { filters } : {}),
  });
  return result.canceled || result.filePaths.length === 0 ? null : result.filePaths;
}
