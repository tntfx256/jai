import { DatabaseBackupError } from "./database-backup.ts";

/** installed-core.ts wraps a start error together with a cleanup error: the start error is the first. */
function firstError(error: unknown): unknown {
  return error instanceof AggregateError && error.errors.length
    ? firstError(error.errors[0])
    : error;
}

function size(bytes: number): string {
  const megabytes = Math.max(1, Math.ceil(bytes / 1e6));
  return megabytes < 1000 ? `${megabytes} MB` : `${(Math.ceil(bytes / 1e8) / 10).toFixed(1)} GB`;
}

/** What the person is told. Only a failure that happens before anything is written may say the chats are untouched. */
export function describeStartFailure(error: unknown): { message: string; detail: string } {
  const cause = firstError(error);
  if (cause instanceof DatabaseBackupError)
    return cause.kind === "space"
      ? {
          message: "Not enough space to back up your chats",
          detail: `JAI needs about ${size(cause.needed)} free to back up your chats before updating them. Nothing was changed. Free some space and open JAI again.`,
        }
      : {
          message: "JAI could not back up your chats",
          detail:
            "JAI could not back up your chats, so it did not update them. Nothing was changed.",
        };
  const text = cause instanceof Error ? cause.message : String(cause);
  const newer = /written by a newer JAI \(schema (\d+)\)/.exec(text);
  if (newer)
    return {
      message: "Your chats are from a newer JAI",
      detail: `A newer JAI last opened this data folder (schema ${newer[1]}). Update JAI to open it. Your chats were not deleted.`,
    };
  if (text.startsWith("Close the app using this profile"))
    return {
      message: "JAI's data folder is already in use",
      detail:
        "Quit the other copy of JAI that is using it, then open JAI again. Your chats were not deleted.",
    };
  if (text.startsWith("Profile trust root mismatch"))
    return {
      message: "This data folder belongs to another JAI build",
      detail:
        "It was set up with a different Marketplace key than this JAI trusts. Open it with the JAI that set it up.",
    };
  if (/^Unsafe installed (Core )?profile/.test(text))
    return {
      message: "JAI cannot use its data folder",
      detail:
        "The data folder must be a real folder, not a link, that only your account can open (mode 700). Correct this and open JAI again. Your chats were not deleted.",
    };
  return {
    message: "JAI could not start",
    detail:
      "Something went wrong while JAI was starting. Copy Details gets the error for a report.",
  };
}

/** The text for a report: no stack, and nothing from the profile beyond what the error itself says. */
export function startFailureDetails(error: unknown, version: string): string {
  const cause = firstError(error);
  const what = cause instanceof Error ? `${cause.name}: ${cause.message}` : `Error: ${cause}`;
  return `JAI ${version}\n${what}`;
}

interface StartFailureHost {
  /** A hidden test run has nobody to answer a box. */
  suppressed: boolean;
  /** A quit has begun: the window closes under a start that is still loading it, which rejects the start. That is no failure. */
  quitting: boolean;
  /** Brings JAI to the front, so the box is not left behind another app. */
  focus(): void;
  version: string;
  dataFolder: string;
  showMessageBox(options: {
    type: "error";
    message: string;
    detail: string;
    buttons: string[];
    defaultId: number;
    cancelId: number;
    noLink: boolean;
  }): Promise<{ response: number }>;
  openPath(folder: string): Promise<unknown>;
  writeClipboard(text: string): void;
}

/** Says why JAI cannot start, until the person chooses Quit. The caller quits. */
export async function showStartFailure(error: unknown, host: StartFailureHost): Promise<void> {
  if (host.suppressed || host.quitting) return;
  const options = {
    type: "error" as const,
    ...describeStartFailure(error),
    buttons: ["Quit", "Show Data Folder", "Copy Details"],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  host.focus();
  for (;;) {
    const { response } = await host.showMessageBox(options);
    if (response === 1) await host.openPath(host.dataFolder);
    else if (response === 2) host.writeClipboard(startFailureDetails(error, host.version));
    else return;
  }
}
