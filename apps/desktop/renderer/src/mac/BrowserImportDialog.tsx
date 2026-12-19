import { useEffect, useId, useRef, type ReactNode } from "react";
import {
  Check,
  CircleAlert,
  CircleMinus,
  CircleX,
  Cookie,
  KeyRound,
  LoaderCircle,
  ShieldAlert,
  TriangleAlert,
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

/**
 * Import Cookies: bring every site of a Chrome profile (or of Safari) into JAI Browser at once. A sheet over the window.
 * Every step is drawn by `step`; the real sheet (BrowserImportSheet) moves between them as the readers answer. Chrome's order: choose,
 * profile (skipped when there is one), confirm (what will be imported, counted), Import, the Keychain guidance (only when there are
 * encrypted cookies), waiting for macOS, importing, done.
 *
 * The component is controlled and draws what it is given. The boards pass no handlers and no selection, and every cell shows its step as
 * designed; the app passes the handlers (`onSelect`, `onBack`, `onContinue`, `onImport`, `onCancel`, `onRetry`, `onPermissions`, `onClose`).
 */
export type ImportStep =
  | "choose"
  | "profile"
  | "confirm"
  | "keychain"
  | "waiting"
  | "cancelled"
  | "importing"
  | "done"
  | "no-cookies"
  | "in-use"
  | "refused"
  | "decrypt"
  | "too-old"
  | "busy"
  | "stale"
  | "access"
  | "file-failed"
  | "unread"
  | "blocked"
  | "failed";
/** What the scan found, counted, with no key: the sites and cookies that can be imported, and the cookies that can't (and on how many sites). */
export type ImportCounts = {
  sites: number;
  cookies: number;
  blocked?: number;
  blockedSites?: number;
};
/** A browser or a Chrome profile to import from. `folder` tells apart two profiles with the same name. */
export type ImportChoice = {
  /** What `onSelect` is given when this one is chosen. The boards leave it out. */
  id?: string;
  name: string;
  detail?: string;
  folder?: string;
  disabled?: boolean;
};
/**
 * One site in the done step. `ok`: every cookie imported. `partial`: some were not, for the reasons counted. `failed`: nothing was
 * imported, for the reasons counted (or, when no count says, that its cookies had expired, or that importing it failed); the cookies JAI
 * already had for it are unchanged unless `changed` (what it holds is not what it held, or the site threw and what it left is not known).
 */
export type ImportResult = {
  host: string;
  status: "ok" | "partial" | "failed";
  imported: number;
  unreadable?: number;
  rejected?: number;
  /** Cookies that had expired since the scan: said as the reason only when nothing else is (a failed site is never listed for no reason). */
  expired?: number;
  staleLeft?: number;
  changed?: boolean;
};

const count = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, one: string, many = one + "s") => `${count(n)} ${n === 1 ? one : many}`;

/** What can go wrong with an imported session, said before it does and again at the end. */
export function RiskLine() {
  return (
    <p className="br-risk">
      <TriangleAlert size={14} aria-hidden="true" />
      <span>
        Imported sessions may not work. Some sites tie a sign-in to the device, and Google blocks
        sign-ins in embedded browsers.
      </span>
    </p>
  );
}

function Choice({
  id,
  name,
  detail,
  folder,
  disabled,
  checked,
  label,
  onSelect,
}: ImportChoice & { checked?: boolean; label: string; onSelect?: (id: string) => void }) {
  const sub = [folder && `Folder “${folder}”`, detail].filter(Boolean).join(" · ");
  return (
    <label
      className="br-choice"
      data-checked={checked || undefined}
      data-disabled={disabled || undefined}
    >
      {onSelect ? (
        // The app: the sheet holds the choice.
        <input
          type="radio"
          name={label}
          checked={Boolean(checked)}
          disabled={disabled}
          onChange={() => onSelect(id ?? name)}
        />
      ) : (
        <input type="radio" name={label} defaultChecked={checked} disabled={disabled} />
      )}
      <span>
        <strong>{name}</strong>
        {sub && <em>{sub}</em>}
      </span>
    </label>
  );
}

/** The boards leave `selected` and `onSelect` out and show the first choice that can be chosen; the app holds the choice itself. */
function Choices({
  items,
  label,
  aria,
  selected,
  onSelect,
}: {
  items: ImportChoice[];
  label: string;
  aria: string;
  selected?: string;
  onSelect?: (id: string) => void;
}) {
  const first = items.findIndex((item) => !item.disabled);
  // One group name per sheet, so two sheets on a page (the boards) do not share one radio group.
  const name = `${label}-${useId()}`;
  return (
    <div role="radiogroup" aria-label={aria} className="br-choices">
      {items.map((item, index) => (
        <Choice
          key={item.folder ?? item.id ?? item.name}
          label={name}
          {...item}
          checked={onSelect ? selected !== undefined && selected === item.id : index === first}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
}

/** The confirm step: what Import will bring in, as two numbers, and what it can't, in one line. */
function Summary({ counts }: { counts: ImportCounts }) {
  const { sites, cookies, blocked = 0, blockedSites = 0 } = counts;
  return (
    <div className="br-summary">
      <Cookie size={20} aria-hidden="true" />
      <span>
        <strong>
          {sites ? `${plural(sites, "site")}, ${plural(cookies, "cookie")}` : "Nothing to import"}
        </strong>
        {blocked > 0 && (
          <em>
            {plural(blocked, "cookie")}
            {blockedSites > 0 && ` on ${plural(blockedSites, "site")}`} can’t be imported
          </em>
        )}
      </span>
    </div>
  );
}

/** Done: a count per outcome, then a row only for each site that needs a look (partial or nothing imported), with its reasons. */
function Results({ results, cancelled }: { results: ImportResult[]; cancelled: number }) {
  const of = (status: ImportResult["status"]) => results.filter((r) => r.status === status);
  const ok = of("ok"),
    partial = of("partial"),
    failed = of("failed");
  const cookies = results.reduce((n, r) => n + r.imported, 0);
  const lines = [
    ok.length > 0 && {
      key: "ok",
      Icon: Check,
      text: `${plural(ok.length, "site")} imported`,
      side: plural(cookies, "cookie"),
    },
    partial.length > 0 && {
      key: "partial",
      Icon: CircleAlert,
      text: `${plural(partial.length, "site")} partly imported`,
    },
    failed.length > 0 && {
      key: "failed",
      Icon: CircleX,
      text: `${plural(failed.length, "site")} with nothing imported`,
    },
    cancelled > 0 && {
      key: "cancelled",
      Icon: CircleMinus,
      text: `${plural(cancelled, "site")} not imported: cancelled`,
    },
  ].filter(Boolean) as { key: string; Icon: typeof Check; text: string; side?: string }[];
  const problems = [...partial, ...failed];
  return (
    <>
      {lines.length > 0 && (
        <ul className="br-results" aria-label="Summary">
          {lines.map(({ key, Icon, text, side }) => (
            <li key={key} data-status={key}>
              <Icon size={14} aria-hidden="true" />
              <span className="br-result-name">
                <strong>{text}</strong>
              </span>
              {side && <span className="br-result-count">{side}</span>}
            </li>
          ))}
        </ul>
      )}
      {problems.length > 0 && (
        <section className="br-problems" aria-label="Sites to look at">
          <h4>Sites to look at</h4>
          <ul className="br-results">
            {problems.map((result) => {
              const tried = result.imported + (result.unreadable ?? 0) + (result.rejected ?? 0);
              const why = [
                result.unreadable && `${result.unreadable} couldn’t be read`,
                result.rejected && `${result.rejected} not accepted by JAI Browser`,
                result.staleLeft && `${plural(result.staleLeft, "old cookie")} left`,
              ].filter(Boolean);
              // A failed site is never listed for no reason: when no count says, the cookies had expired since the scan, or the site's
              // import itself failed (it threw).
              if (result.status === "failed" && why.length === 0)
                why.push(
                  result.expired ? `${count(result.expired)} had expired` : "Importing it failed",
                );
              return (
                <li key={result.host} data-status={result.status}>
                  {result.status === "partial" ? (
                    <CircleAlert size={14} aria-hidden="true" />
                  ) : (
                    <CircleX size={14} aria-hidden="true" />
                  )}
                  <span className="br-result-name">
                    <strong>{result.host}</strong>
                    {why.length > 0 && <em>{why.join(" · ")}</em>}
                    {result.status === "failed" && (
                      <em>
                        {result.changed
                          ? "Its cookies in JAI may have changed"
                          : "Its cookies in JAI are unchanged"}
                      </em>
                    )}
                  </span>
                  <span className="br-result-count">
                    {result.status === "failed"
                      ? "Nothing imported"
                      : result.imported === tried
                        ? plural(result.imported, "cookie")
                        : `${count(result.imported)} of ${plural(tried, "cookie")}`}
                  </span>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </>
  );
}

type Props = {
  step: ImportStep;
  from?: "chrome" | "safari";
  container?: HTMLElement | null;
  preview?: boolean;
  /** What the scan counted, for the confirm step and the importing total. */
  counts?: ImportCounts;
  /** Installed browsers to import from, and the Chrome profiles. */
  browsers?: ImportChoice[];
  profiles?: ImportChoice[];
  /** The profile read, named in the confirm step's title (also when the profile step was skipped). */
  profile?: string;
  /** False in a run from source: JAI Browser stores cookies there without encryption, and the choose step says so. */
  encrypted?: boolean;
  /** The site being imported now, and how many are done. */
  current?: string;
  done?: number;
  /** What each site gave, and how many a Cancel left out. */
  results?: ImportResult[];
  cancelled?: number;
  /** The app: whether the sheet is open (the boards' is always). It closes with its exit animation, as every dialog here does. */
  open?: boolean;
  /** The app: which choice of the choose or profile step is the chosen one (`ImportChoice.id`). */
  selected?: string;
  /** The app: a choice was made. Leaving it out is the boards: each cell shows its first choice and nothing changes. */
  onSelect?: (id: string) => void;
  /** The app: what the buttons do. Left out, a button does nothing (the boards). */
  onBack?: () => void;
  onContinue?: () => void;
  onImport?: () => void;
  /** Cancel while waiting for macOS or importing: it asks the job to stop, and the sheet stays until the job answers. */
  onCancel?: () => void;
  /** Try Again, and Scan Again. */
  onRetry?: () => void;
  onPermissions?: () => void;
  /** The app: what the next button asked for is on its way, so it is off until the answer comes (a scan after Continue). */
  pending?: boolean;
  /** The app: Cancel was pressed and the job has not answered yet. */
  cancelling?: boolean;
  /** The app: a job runs (waiting for macOS, importing). Pressing outside the sheet does not dismiss it. */
  locked?: boolean;
  /** The app: false leaves the keyboard where it is when the sheet closes, for the host to put back (a sheet may hand over to another). */
  finalFocus?: boolean;
  onClose?: () => void;
};

function doneTitle(results: ImportResult[], cancelled: number) {
  const all = results.length + cancelled;
  const imported = results.filter((result) => result.status !== "failed").length;
  if (imported === 0) return "Nothing Was Imported";
  return imported === all
    ? `Imported ${plural(imported, "Site")}`
    : `Imported ${count(imported)} of ${plural(all, "Site")}`;
}

function Content({
  step,
  from = "chrome",
  counts = { sites: 0, cookies: 0 },
  browsers = [],
  profiles = [],
  profile,
  encrypted = true,
  current,
  done = 0,
  results = [],
  cancelled = 0,
  selected,
  onSelect,
}: Pick<
  Props,
  | "step"
  | "from"
  | "counts"
  | "browsers"
  | "profiles"
  | "profile"
  | "encrypted"
  | "current"
  | "done"
  | "results"
  | "cancelled"
  | "selected"
  | "onSelect"
>) {
  const browser = from === "chrome" ? "Chrome" : "Safari";
  const source = profile && from === "chrome" ? `Chrome · ${profile}` : browser;
  const title: ReactNode = {
    choose: "Import Cookies",
    profile: "Choose a Chrome Profile",
    confirm: `Import from ${source}`,
    keychain: "Next, macOS Asks for Chrome’s Key",
    waiting: "Waiting for macOS",
    cancelled: "Import Cancelled",
    importing: `Importing ${plural(counts.sites, "Site")}`,
    done: doneTitle(results, cancelled),
    "no-cookies": "No Cookies in This Profile",
    "in-use": "Chrome’s Cookie File Is in Use",
    refused: "JAI Didn’t Get Chrome’s Key",
    decrypt: "Couldn’t Decrypt These Cookies",
    "too-old": "This Chrome Is Too Old",
    busy: "Can’t Import Right Now",
    stale: "The List Is Out of Date",
    access: "JAI Needs Full Disk Access",
    "file-failed": "macOS Blocked That File",
    unread: "Couldn’t Read Chrome’s Cookies",
    blocked: "JAI Needs Full Disk Access",
    failed: "Import Didn’t Finish",
  }[step];
  const description: ReactNode = {
    // Only the browsers that can be chosen are said not to change: Chrome alone in 4a, and Safari too when it is offered (4b).
    choose: `Bring in the sites you’re signed in to, so pages and agents can use them. ${
      browsers.some((choice) => choice.name === "Safari") ? "Chrome and Safari are" : "Chrome is"
    } not changed.`,
    profile: "Each Chrome profile keeps its own sign-ins.",
    confirm: counts.sites
      ? `JAI imports every site with cookies in ${from === "chrome" && profile ? "this profile" : browser}. Cookies JAI already has for these sites are replaced.`
      : `None of the cookies in ${from === "chrome" && profile ? "this profile" : browser} can be imported.`,
    keychain:
      "Chrome encrypts its cookies with a key in your Keychain. To read them, JAI asks macOS for that key.",
    waiting:
      "Answer the macOS prompt about “Chrome Safe Storage”: choose Allow (or Allow Once). Never Always Allow.",
    cancelled: "Nothing was imported.",
    importing: "Nothing in Chrome is changed. Cancel keeps the sites already imported.",
    done: "",
    "no-cookies": `Chrome has no cookie file for ${profile ?? "this profile"}. Sign in to a site in that profile, then try again.`,
    "in-use": "Quit Chrome and try again. Nothing was imported.",
    refused: "Nothing was imported. Try again, and choose Allow (or Allow Once) when macOS asks.",
    decrypt:
      "Chrome’s key didn’t unlock them. Chrome may have changed how it stores cookies. Nothing was imported. You can sign in to the site in the Browser instead.",
    "too-old":
      "It keeps cookies in an older format that JAI doesn’t read. Update Chrome, open it once, then try again. Nothing was imported.",
    busy: "Another import is running. Try again when it has finished.",
    stale:
      "Chrome’s cookies were read a while ago. Scan again to read them as they are now. Nothing was imported.",
    access: "Safari keeps its cookies in a folder macOS protects.",
    "file-failed": "Nothing was imported. Turn on Full Disk Access instead.",
    unread: "Nothing was imported.",
    blocked:
      "macOS keeps Chrome’s cookies from other apps. Turn on Full Disk Access for JAI, reopen JAI, then import again. Nothing was imported.",
    failed: "Something went wrong. Try again.",
  }[step];
  const failure: Partial<Record<ImportStep, string>> = {
    "in-use": "Chrome changed the file while JAI was reading it.",
    refused: "No cookies were read.",
    decrypt: "Decrypting failed for every cookie.",
    "file-failed": "JAI could not open Cookies.binarycookies.",
  };
  const share = counts.sites ? Math.round((done / counts.sites) * 100) : 0;
  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        {description && <DialogDescription>{description}</DialogDescription>}
      </DialogHeader>
      {step === "choose" && (
        <>
          <Choices
            items={browsers}
            label="from"
            aria="Browser"
            selected={selected}
            onSelect={onSelect}
          />
          {!encrypted && (
            <p className="br-warn">
              <ShieldAlert size={14} aria-hidden="true" />
              <span>Cookies are stored unencrypted in a run from source.</span>
            </p>
          )}
          <RiskLine />
        </>
      )}
      {step === "profile" && (
        <Choices
          items={profiles}
          label="profile"
          aria="Chrome profile"
          selected={selected}
          onSelect={onSelect}
        />
      )}
      {step === "confirm" && (
        <>
          <Summary counts={counts} />
          <RiskLine />
        </>
      )}
      {step === "keychain" && (
        <>
          <p className="br-key">
            <KeyRound size={16} aria-hidden="true" />
            <span>
              macOS shows a prompt asking for access to “Chrome Safe Storage”. It comes from the
              security command that JAI runs, so it may not name JAI.
            </span>
          </p>
          <div className="br-allow">
            <strong>Choose Allow (or Allow Once). Never Always Allow.</strong>
            <span>
              Always Allow lets the security command, which agents can run too, read Chrome’s key
              from then on without asking.
            </span>
          </div>
          <p className="br-warn">
            <ShieldAlert size={14} aria-hidden="true" />
            <span>
              Approve only right after you click Import in JAI. If this prompt appears at any other
              time, choose Deny.
            </span>
          </p>
        </>
      )}
      {step === "waiting" && (
        <p className="br-wait">
          <LoaderCircle size={16} className="animate-spin" aria-hidden="true" />
          Waiting for your answer…
        </p>
      )}
      {step === "cancelled" && (
        <p className="br-warn">
          <ShieldAlert size={14} aria-hidden="true" />
          <span>If the macOS prompt is still open, choose Deny.</span>
        </p>
      )}
      {step === "importing" && (
        <div className="br-wait br-progress-box">
          <span className="br-progress-text">
            <span>{current ? `Importing ${current}…` : "Reading cookies…"}</span>
            <span className="br-progress-count">
              {count(done)} of {count(counts.sites)}
            </span>
          </span>
          <span
            className="br-meter"
            role="progressbar"
            aria-label="Sites imported"
            aria-valuemin={0}
            aria-valuemax={counts.sites}
            aria-valuenow={done}
          >
            <span style={{ width: `${share}%` }} />
          </span>
        </div>
      )}
      {step === "done" && (
        <>
          <Results results={results} cancelled={cancelled} />
          {results.some((result) => result.status !== "failed") && (
            <p className="br-next">
              Reload open pages to use them. Agents’ tabs use them from their next page.
            </p>
          )}
          <RiskLine />
        </>
      )}
      {failure[step] && (
        <p className="br-fail" role="alert">
          <CircleX size={16} aria-hidden="true" />
          <span>{failure[step]}</span>
        </p>
      )}
      {step === "access" && (
        <>
          <ol className="br-steps">
            <li>Open System Settings, then Privacy &amp; Security, then Full Disk Access.</li>
            <li>Turn on JAI. macOS may ask you to quit and reopen JAI.</li>
            <li>Come back here and choose Safari again.</li>
          </ol>
          <p className="br-warn">
            <ShieldAlert size={14} aria-hidden="true" />
            <span>
              Full Disk Access lets JAI, and the commands JAI runs for agents, read your files, not
              only Safari’s. Turn it off again whenever you like.
            </span>
          </p>
          <p className="br-next">
            Rather not grant it? Choose Safari’s Cookies.binarycookies file yourself. macOS may
            still block it.
          </p>
        </>
      )}
    </>
  );
}

type Actions = Pick<
  Props,
  | "onBack"
  | "onContinue"
  | "onImport"
  | "onCancel"
  | "onRetry"
  | "onPermissions"
  | "pending"
  | "cancelling"
>;
const footer = (
  step: ImportStep,
  sites: number,
  canChoose: boolean,
  { onBack, onContinue, onImport, onCancel, onRetry, onPermissions, pending, cancelling }: Actions,
): ReactNode => {
  const cancel = (
    <DialogClose render={<Button type="button" variant="ghost" />}>Cancel</DialogClose>
  );
  const back = (
    <Button type="button" variant="ghost" className="sm:mr-auto" onClick={onBack}>
      Back
    </Button>
  );
  switch (step) {
    case "choose":
      return (
        <>
          {cancel}
          <Button type="button" disabled={!canChoose || pending} onClick={onContinue}>
            Continue
          </Button>
        </>
      );
    case "profile":
      return (
        <>
          {back}
          {cancel}
          <Button type="button" disabled={!canChoose || pending} onClick={onContinue}>
            Continue
          </Button>
        </>
      );
    case "confirm":
      return (
        <>
          {back}
          {cancel}
          <Button type="button" disabled={sites === 0 || pending} onClick={onImport}>
            {sites === 0 ? "Import" : `Import ${plural(sites, "Site")}`}
          </Button>
        </>
      );
    case "keychain":
      return (
        <>
          {back}
          {cancel}
          <Button type="button" disabled={pending} onClick={onImport}>
            Import
          </Button>
        </>
      );
    case "waiting":
    case "importing":
      return (
        <Button type="button" variant="ghost" disabled={cancelling} onClick={onCancel}>
          Cancel
        </Button>
      );
    case "cancelled":
    case "decrypt":
      return <DialogClose render={<Button type="button" />}>Close</DialogClose>;
    case "done":
      return <DialogClose render={<Button type="button" />}>Done</DialogClose>;
    case "no-cookies":
      return (
        <>
          {back}
          {cancel}
        </>
      );
    case "in-use":
    case "refused":
    case "too-old":
    case "busy":
    case "unread":
    case "failed":
      return (
        <>
          {cancel}
          <Button type="button" disabled={pending} onClick={onRetry}>
            Try Again
          </Button>
        </>
      );
    case "blocked":
      return (
        <>
          {cancel}
          <Button type="button" variant="outline" disabled={pending} onClick={onRetry}>
            Try Again
          </Button>
          <Button type="button" onClick={onPermissions}>
            Open Permissions
          </Button>
        </>
      );
    case "stale":
      return (
        <>
          {cancel}
          <Button type="button" onClick={onRetry}>
            Scan Again
          </Button>
        </>
      );
    case "access":
      return (
        <>
          {cancel}
          <Button type="button" variant="outline">
            Choose File…
          </Button>
          <Button type="button">Open System Settings</Button>
        </>
      );
    case "file-failed":
      return (
        <>
          {cancel}
          <Button type="button">Open System Settings</Button>
        </>
      );
  }
};

/**
 * A sheet over the window. While it is open the page behind is a still. Escape and Cancel close it; the host returns the focus to the pane
 * (`finalFocus` is the host's, since a sheet may hand over to another).
 */
export function ImportDialog({
  container,
  preview = false,
  open = true,
  locked = false,
  finalFocus,
  onClose,
  onBack,
  onContinue,
  onImport,
  onCancel,
  onRetry,
  onPermissions,
  pending,
  cancelling,
  ...content
}: Props) {
  // The step that was drawn last: when it changes, the keyboard goes to the sheet itself, since the button that had it is gone with its step.
  const popup = useRef<HTMLDivElement | null>(null);
  const drawn = useRef({ open, step: content.step });
  useEffect(() => {
    const before = drawn.current;
    drawn.current = { open, step: content.step };
    // Only a step that changes while the sheet stays open: a sheet that opens has its own first focus.
    if (!open || !before.open || before.step === content.step || preview) return;
    popup.current?.focus();
  }, [open, content.step, preview]);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose?.();
      }}
      modal={!preview}
      disablePointerDismissal={locked}
    >
      <DialogContent
        ref={popup}
        container={container}
        initialFocus={preview ? false : undefined}
        finalFocus={preview ? false : finalFocus}
        showCloseButton={false}
        className="gap-4 sm:max-w-[480px]"
      >
        <Content {...content} />
        <DialogFooter className="br-dialog-footer">
          {footer(
            content.step,
            content.counts?.sites ?? 0,
            content.step === "profile"
              ? !content.onSelect ||
                  (content.selected !== undefined &&
                    (content.profiles ?? []).some((profile) => !profile.disabled))
              : (content.browsers ?? []).some((browser) => !browser.disabled),
            {
              onBack,
              onContinue,
              onImport,
              onCancel,
              onRetry,
              onPermissions,
              pending,
              cancelling,
            },
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
