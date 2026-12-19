import * as React from "react";
import {
  ImportDialog,
  type ImportChoice,
  type ImportCounts,
  type ImportResult,
  type ImportStep,
} from "./BrowserImportDialog";

/**
 * The Import Cookies sheet as the app runs it: BrowserImportDialog (the design's component, drawn as the boards draw it) with the
 * main process's cookie import behind it (`window.jai.browser.cookies`). It is the state machine between the dialog's steps:
 *
 *   choose (Chrome; "Not installed" when it is not) → profile (skipped with one profile) → [scan] → confirm (the counts) → Import →
 *   guidance (only when the scan says an encrypted cookie is there, so that the key will be asked for) → Import → waiting for macOS →
 *   importing → done
 *
 * and the failures: no cookie file, file in use, Chrome too old, another job running (busy), the Keychain's key not given, the key not
 * decrypting, Import Cancelled, and two neutral states for every other code: the scan or the read of what there is to import from
 * failed (nothing was imported, none began: also an import that could not read the file), and an import failed.
 *
 * Rules it keeps:
 * - **The key is asked for only after the guidance.** `import` is called with whether the guidance was shown for it: from the guidance's
 *   Import it was, from the confirm step's Import (the scan said no key is needed) it was not, and the main process answers
 *   `needs-guidance`, before it asks the Keychain for anything, when the file needs the key after all (Chrome wrote to it in between).
 *   That answer sends the sheet to the guidance. Every other retry after a failure goes back to a scan and the confirm step; the
 *   Keychain's own goes back to the guidance, where Allow (never Always Allow) is said.
 * - **The latest answer wins.** Each call is numbered; an answer that is not the newest, or that arrives after the sheet closed, is dropped.
 * - **One job at a time, here as in the main process.** A scan or an import that this sheet dropped (Back, Close) still runs there; the next
 *   waits for it (`exclusive`), so it is never answered `busy` by the sheet's own earlier job.
 * - **Progress is followed only while this opening has an import running.** The sheet listens while it is open, and acts on an event only
 *   when its own import is in flight.
 * - **Cancel asks the job to stop and waits for its answer.** Escape and a press outside while a job runs are Cancel (the sheet stays
 *   until the job answers, so the macOS prompt's Deny line is read); pressing outside the sheet does nothing then.
 * - The window is given sites, counts and codes, never a cookie's name or value: this file reads the named fields it needs and nothing else.
 */

export type CookieProfile = { id: string; name: string; hasCookies: boolean };
export type CookieSources =
  | {
      ok: true;
      chrome: { profiles: CookieProfile[] } | null;
      safari: null;
      /** False in a run from source: the Browser stores its cookies unencrypted. */
      encrypted: boolean;
    }
  | { ok: false; code: string };
export type CookieScan =
  | {
      ok: true;
      sites: {
        site: string;
        importable: number;
        total: number;
        session: number;
        unreadable: number;
      }[];
      totals: {
        sites: number;
        total: number;
        importable: number;
        session: number;
        unreadable: number;
      };
      /** An import will ask the Keychain for Chrome's key. */
      needsKey: boolean;
    }
  | { ok: false; code: string };
export type CookieSiteResult = {
  site: string;
  imported: number;
  unreadable: number;
  rejected: number;
  expired: number;
  staleLeft: number;
  session: number;
  status: "ok" | "partial" | "none" | "failed";
  /** A `failed` site whose cookies in JAI may differ from before. */
  changed?: boolean;
};
export type CookieImportAnswer =
  | { ok: true; results: CookieSiteResult[]; cancelled: string[] }
  | { ok: false; code: string };
export type CookieProgress =
  | { phase: "keychain" }
  | { phase: "site"; site: string; index: number; total: number };
/** What the preload offers as `window.jai.browser.cookies`. */
export type CookiesAPI = {
  sources(): Promise<CookieSources>;
  scan(source: "chrome", profile: string): Promise<CookieScan>;
  /** `guided`: the Keychain guidance was shown for this import. Without it, a file that needs the key is answered `needs-guidance`. */
  import(source: "chrome", profile: string, guided: boolean): Promise<CookieImportAnswer>;
  /** Asks the running job to stop: a wait for the Keychain at once, an import after the site it is on. */
  cancel(): Promise<unknown>;
  /** Told how far an import has got. Returns what stops the listening. */
  onProgress(callback: (progress: CookieProgress) => void): () => void;
};

type Step = ImportStep;
type Summary = { counts: ImportCounts; needsKey: boolean };
type Progress = { current: string; done: number; total: number };
type Session = {
  step: Step;
  /** Null until `sources` has answered. */
  sources: CookieSources | null;
  /** The choice on the profile step. */
  chosen: string | undefined;
  /** The profile that was scanned or is being imported. */
  profile: CookieProfile | null;
  summary: Summary | null;
  /** What the next button asked for is on its way (a scan). */
  pending: boolean;
  /** An import is in flight. */
  job: boolean;
  cancelling: boolean;
  progress: Progress | null;
  results: ImportResult[];
  cancelled: number;
};
const fresh = (): Session => ({
  step: "choose",
  sources: null,
  chosen: undefined,
  profile: null,
  summary: null,
  pending: false,
  job: false,
  cancelling: false,
  progress: null,
  results: [],
  cancelled: 0,
});

const number = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** The scan as the confirm step counts it: the sites with something to bring in, their cookies, and what can't come. */
function summarize(answer: Extract<CookieScan, { ok: true }>): Summary {
  const sites = Array.isArray(answer.sites) ? answer.sites : [];
  const totals = answer.totals ?? { total: 0, importable: 0 };
  const importable = number(totals.importable);
  return {
    counts: {
      sites: sites.filter((site) => number(site?.importable) > 0).length,
      cookies: importable,
      blocked: Math.max(0, number(totals.total) - importable),
      blockedSites: sites.filter((site) => number(site?.importable) < number(site?.total)).length,
    },
    needsKey: answer.needsKey === true,
  };
}

/** What a failed scan or import says, as the step that says it. `not-installed` is not a step: the choose step shows it. */
const failureStep: Record<string, Step> = {
  "no-cookie-file": "no-cookies",
  "file-in-use": "in-use",
  "too-old": "too-old",
  busy: "busy",
  refused: "refused",
  decrypt: "decrypt",
  cancelled: "cancelled",
  blocked: "blocked",
};

/** The profile on the profile step to start from: the one chosen if it can still be, else the first that has cookies. */
const startingChoice = (profiles: CookieProfile[], chosen: string | undefined) =>
  profiles.find((entry) => entry.id === chosen && entry.hasCookies)?.id ??
  profiles.find((entry) => entry.hasCookies)?.id;

export function ImportSheet({
  api,
  open,
  onClose,
  onPermissions,
  finalFocus,
}: {
  api: CookiesAPI;
  open: boolean;
  onClose: () => void;
  /** Opens Settings at Permissions; the sheet closes first. */
  onPermissions?: () => void;
  /** False leaves the keyboard where it is when the sheet closes, for the host to put back. */
  finalFocus?: boolean;
}) {
  const [session, setSession] = React.useState<Session>(fresh);
  const update = React.useCallback(
    (patch: Partial<Session> | ((current: Session) => Partial<Session>)) =>
      setSession((current) => ({
        ...current,
        ...(typeof patch === "function" ? patch(current) : patch),
      })),
    [],
  );
  // A sheet that opens starts from the first step, not from where the last one ended. Reset while rendering, so that the old content is
  // never drawn for a frame.
  const [wasOpen, setWasOpen] = React.useState(false);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setSession(fresh());
  }

  const requests = React.useRef(0);
  const running = React.useRef(false);
  /** What Try Again does after a failure: read what there is to import from, or scan the profile again. */
  const retrying = React.useRef<"sources" | "scan">("scan");
  const sessionRef = React.useRef(session);
  sessionRef.current = session;
  // The scans and imports this sheet asked for, one after the other. The main process runs one job at a time and answers `busy` to a
  // second; a job that Back or Close made this sheet forget still runs there, so the next request waits for it. The promise outlives
  // the sheet's opening (the component stays mounted while the sheet is closed).
  const queue = React.useRef<Promise<unknown>>(Promise.resolve());
  const exclusive = React.useCallback(<T,>(call: () => Promise<T>): Promise<T> => {
    const next = queue.current.then(call);
    queue.current = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }, []);

  /** Reads what there is to import from. Resolves with the answer, or null when it failed or was overtaken by a newer call. */
  const loadSources = React.useCallback(async (): Promise<Extract<
    CookieSources,
    { ok: true }
  > | null> => {
    const mine = ++requests.current;
    retrying.current = "sources";
    let answer: CookieSources;
    try {
      answer = await api.sources();
    } catch {
      answer = { ok: false, code: "failed" };
    }
    if (mine !== requests.current) return null;
    if (answer?.ok !== true) {
      update({ sources: null, step: answer?.code === "blocked" ? "blocked" : "unread" });
      return null;
    }
    update((current) => ({
      sources: answer,
      // A profile that was chosen is kept while it can still be chosen.
      chosen: startingChoice(answer.chrome?.profiles ?? [], current.chosen),
    }));
    return answer;
  }, [api, update]);

  // Open: read what there is to import from. Close: drop what is still on its way, and stop a job that is still running (the sheet's own
  // close asks for Cancel first, so this is only for a host that closes it from outside).
  React.useEffect(() => {
    if (!open) return;
    void loadSources();
    return () => {
      requests.current++;
      if (running.current) {
        running.current = false;
        try {
          void Promise.resolve(api.cancel()).catch(() => {});
        } catch {
          // Nothing more can be done for a job that cannot be asked to stop.
        }
      }
    };
  }, [open, api, loadSources]);

  // Progress, while the sheet is open and only for an import this opening started. The site that is running is not done yet.
  React.useEffect(() => {
    if (!open) return;
    return api.onProgress((progress) => {
      if (!running.current || !progress || typeof progress !== "object") return;
      if (progress.phase === "keychain") update({ step: "waiting" });
      else if (progress.phase === "site" && typeof progress.site === "string")
        update({
          step: "importing",
          progress: {
            current: progress.site,
            done: Math.max(0, number(progress.index) - 1),
            total: number(progress.total),
          },
        });
    });
  }, [open, api, update]);

  /** A scan or an import answered with a code: the step that says it. `from` is the call: a scan that failed began no import. */
  const fail = (code: unknown, from: "scan" | "import") => {
    if (code === "not-installed") {
      // Chrome went away since the list was read: the choose step says so, and still says what the list said about the Browser's cookies.
      update((current) => ({
        sources: {
          ok: true,
          chrome: null,
          safari: null,
          encrypted: current.sources?.ok === true ? current.sources.encrypted : true,
        },
        step: "choose",
      }));
      return;
    }
    if (code === "bad-request") {
      // The profile is not one Chrome lists (any longer): what there is to import from is read again, and the choice made again.
      update({ sources: null, step: "choose", pending: false });
      void loadSources().then((answer) => {
        if ((answer?.chrome?.profiles.length ?? 0) > 1) update({ step: "profile" });
      });
      return;
    }
    if (code === "needs-guidance") {
      // The file needs the key after all: the guidance first, and then the import, which says it was shown.
      update((current) => ({
        summary: current.summary && { ...current.summary, needsKey: true },
        step: "keychain",
      }));
      return;
    }
    // Nothing began when the file could not be read, whichever call said so: that is the state that says "nothing was imported". Any other
    // code an import answers with may have come after some sites were imported.
    update({
      step:
        (typeof code === "string" && failureStep[code]) ||
        (from === "scan" || code === "unreadable" ? "unread" : "failed"),
    });
  };

  const startScan = async (profile: CookieProfile) => {
    const mine = ++requests.current;
    retrying.current = "scan";
    update({ profile, pending: true });
    let answer: CookieScan;
    try {
      answer = await exclusive(() => api.scan("chrome", profile.id));
    } catch {
      answer = { ok: false, code: "failed" };
    }
    if (mine !== requests.current) return;
    update({ pending: false });
    if (answer?.ok === true) update({ summary: summarize(answer), step: "confirm" });
    else fail((answer as { code?: unknown } | undefined)?.code, "scan");
  };

  /** `guided`: the guidance is what the person is looking at, which is the one case the main process may ask the Keychain. */
  const startImport = async (guided: boolean) => {
    const { profile, summary } = sessionRef.current;
    if (!profile || running.current) return;
    const mine = ++requests.current;
    running.current = true;
    retrying.current = "scan";
    // The key is asked for as the import begins, so that is the step when the guidance has been shown for a file that needs it.
    update({
      job: true,
      cancelling: false,
      progress: null,
      step: guided && summary?.needsKey ? "waiting" : "importing",
    });
    let answer: CookieImportAnswer;
    try {
      answer = await exclusive(() => api.import("chrome", profile.id, guided));
    } catch {
      answer = { ok: false, code: "failed" };
    }
    if (mine !== requests.current) return;
    running.current = false;
    update({ job: false, cancelling: false });
    if (answer?.ok === true) {
      const results = (Array.isArray(answer.results) ? answer.results : [])
        // A site with nothing that maps (every cookie expired or left out) is one the confirm step did not count: neither imported nor a
        // problem. A counted site that came back with nothing set is `failed`, and is listed.
        .filter((result) => result?.status !== "none")
        .map((result): ImportResult => ({
          host: text(result.site),
          status: result.status === "ok" || result.status === "partial" ? result.status : "failed",
          imported: number(result.imported),
          unreadable: number(result.unreadable),
          rejected: number(result.rejected),
          expired: number(result.expired),
          staleLeft: number(result.staleLeft),
          changed: result.changed === true,
        }));
      update({
        results,
        cancelled: Array.isArray(answer.cancelled) ? answer.cancelled.length : 0,
        step: "done",
      });
    } else fail((answer as { code?: unknown } | undefined)?.code, "import");
  };

  const cancel = () => {
    // Once is enough: the job answers when it has stopped.
    if (sessionRef.current.cancelling) return;
    update({ cancelling: true });
    try {
      void Promise.resolve(api.cancel()).catch(() => {});
    } catch {
      // The answer of the job decides what the sheet shows.
    }
  };

  const { sources, step, profile, summary } = session;
  const chrome = sources?.ok === true ? sources.chrome : null;
  const profiles = chrome?.profiles ?? [];
  const names = new Map<string, number>();
  for (const entry of profiles) names.set(entry.name, (names.get(entry.name) ?? 0) + 1);
  const profileChoices: ImportChoice[] = profiles.map((entry) => ({
    id: entry.id,
    name: entry.name,
    ...((names.get(entry.name) ?? 0) > 1 ? { folder: entry.id } : {}),
    ...(entry.hasCookies ? {} : { detail: "No cookies in this profile", disabled: true }),
  }));
  const browsers: ImportChoice[] =
    sources?.ok !== true
      ? []
      : profiles.length > 0
        ? [
            {
              id: "chrome",
              name: "Google Chrome",
              detail:
                profiles.length === 1
                  ? `Profile “${profiles[0].name}”`
                  : `${profiles.length} profiles`,
            },
          ]
        : [{ name: "Google Chrome", detail: "Not installed", disabled: true }];

  const onContinue = () => {
    if (step === "choose") {
      if (profiles.length === 0) return;
      if (profiles.length === 1) return pickProfile(profiles[0]);
      update({ chosen: startingChoice(profiles, session.chosen), step: "profile" });
    } else if (step === "profile") {
      const picked = profiles.find((entry) => entry.id === session.chosen && entry.hasCookies);
      if (picked) pickProfile(picked);
    }
  };
  /** A profile with no cookie file is its own state; any other is scanned. */
  const pickProfile = (picked: CookieProfile) => {
    if (picked.hasCookies) void startScan(picked);
    else update({ profile: picked, step: "no-cookies" });
  };
  const onBack = () => {
    // A scan that is on its way when the person goes back is not the answer to anything they are looking at.
    requests.current++;
    if (step === "profile") update({ step: "choose", pending: false });
    else if (step === "confirm")
      update({ step: profiles.length > 1 ? "profile" : "choose", pending: false });
    else if (step === "no-cookies") {
      // "Sign in to a site in that profile, then try again": the profile may have cookies now, so what there is to import from is read
      // again, and Continue then goes by what it says.
      update({ step: profiles.length > 1 ? "profile" : "choose", pending: false });
      void loadSources();
    } else if (step === "keychain") update({ step: "confirm", pending: false });
  };
  const onImport = () => {
    if (step === "confirm") {
      if (!summary || summary.counts.sites === 0) return;
      // The scan said whether the guidance is next. If it says no key is needed and the file needs one by the time it is read, the main
      // process says so (`needs-guidance`) before it asks, and the sheet goes to the guidance then.
      if (summary.needsKey) update({ step: "keychain" });
      else void startImport(false);
    } else if (step === "keychain") void startImport(true);
  };
  const onRetry = () => {
    // The key was not given: back to the guidance, which says to choose Allow, never Always Allow.
    if (step === "refused") return update({ step: "keychain" });
    if (retrying.current === "sources") {
      update({ sources: null, step: "choose" });
      return void loadSources();
    }
    if (profile) void startScan(profile);
  };
  const close = () => {
    // A job that runs is stopped by Cancel, and the sheet waits for its answer. Escape is Cancel then.
    if (running.current) return cancel();
    requests.current++;
    onClose();
  };

  const counts = summary?.counts;
  return (
    <ImportDialog
      open={open}
      step={step}
      from="chrome"
      counts={
        step === "importing" && counts
          ? { ...counts, sites: session.progress?.total ?? counts.sites }
          : counts
      }
      browsers={browsers}
      profiles={profileChoices}
      profile={profile?.name}
      encrypted={sources?.ok === true ? sources.encrypted : true}
      current={session.progress?.current}
      done={session.progress?.done ?? 0}
      results={session.results}
      cancelled={session.cancelled}
      selected={step === "profile" ? session.chosen : chrome ? "chrome" : undefined}
      onSelect={(id) => update({ chosen: id })}
      onBack={onBack}
      onContinue={onContinue}
      onImport={onImport}
      onCancel={cancel}
      onRetry={onRetry}
      onPermissions={() => {
        onClose();
        onPermissions?.();
      }}
      pending={session.pending}
      cancelling={session.cancelling}
      locked={session.job}
      finalFocus={finalFocus}
      onClose={close}
    />
  );
}
