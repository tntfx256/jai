import { visible } from "./visible";
import * as React from "react";
import { ImportSheet, type CookiesAPI } from "./BrowserImportSheet";

/**
 * The sheet over the Browser pane, Import Cookies, held above the pane. The pane is made again when a chat is switched and when the
 * window crosses the dock threshold (the inspector is in another place of the tree in each layout), and a sheet that the pane held would be
 * unmounted with it: a person in the middle of an import would lose the sheet (the wait for macOS, the progress) and the import would be
 * cancelled behind their back. So JaiApp mounts this above the frame, and the pane only asks it to open the sheet.
 *
 * It also holds the keyboard. The sheet does not give it back when it closes (`finalFocus` is off), since the element that had it may be
 * gone by then: it is where it was before the sheet opened (the ⋯ button when the menu opened it, the empty page's button), or the pane's
 * ⋯ button when that has gone.
 */

export type BrowserSheets = {
  /** What there is to open: a main process without the import has no such sheet. */
  import: boolean;
  /** `from`: the element that asked, which has the keyboard back when the sheet closes. Left out, the one that has it now. */
  openImport(from?: HTMLElement | null): void;
};

const SheetsContext = React.createContext<BrowserSheets | null>(null);
/** The sheets, or null where none is mounted above (the pane then offers none of what opens one). */
export const useBrowserSheets = () => React.useContext(SheetsContext);

export function BrowserSheetsProvider({
  children,
  onPermissions,
}: {
  children?: React.ReactNode;
  /** Opens Settings at Permissions (the import asks, when macOS keeps Chrome's cookies from JAI). */
  onPermissions?: () => void;
}) {
  // Read once: the preload's bridge hands out a new object on every access.
  const api = React.useMemo(() => window.jai?.browser as { cookies?: CookiesAPI } | undefined, []);
  const cookiesApi = api?.cookies;
  const [importOpen, setImportOpen] = React.useState(false);

  const origin = React.useRef<HTMLElement | null>(null);
  const importOpenRef = React.useRef(importOpen);
  importOpenRef.current = importOpen;
  /** Where the keyboard goes back to, noted when the sheet opens: opened again while it is open, it keeps the first one's. */
  const remember = (from?: HTMLElement | null) => {
    if (importOpenRef.current) return;
    const active = document.activeElement;
    origin.current =
      from ?? (active instanceof HTMLElement && active !== document.body ? active : null);
  };
  const wasOpen = React.useRef(false);
  React.useEffect(() => {
    const was = wasOpen.current;
    wasOpen.current = importOpen;
    if (!was || importOpen) return;
    const back = origin.current;
    origin.current = null;
    // The element that had the keyboard, or the pane's ⋯ button when it has gone. A closing sheet can still hold the page inert for a
    // moment, so the keyboard is given a few frames to take.
    let frame = 0,
      tries = 0;
    const give = () => {
      const target = back?.isConnected ? back : visible('.br-pane button[aria-label="More"]');
      target?.focus();
      if (target && document.activeElement !== target && tries++ < 20)
        frame = requestAnimationFrame(give);
    };
    frame = requestAnimationFrame(give);
    return () => cancelAnimationFrame(frame);
  }, [importOpen]);

  const value = React.useMemo<BrowserSheets>(
    () => ({
      import: Boolean(cookiesApi),
      openImport: (from) => {
        if (!cookiesApi) return;
        remember(from);
        setImportOpen(true);
      },
    }),
    [cookiesApi],
  );

  return (
    <SheetsContext.Provider value={value}>
      {children}
      {cookiesApi && (
        <ImportSheet
          api={cookiesApi}
          open={importOpen}
          onClose={() => setImportOpen(false)}
          onPermissions={onPermissions}
          finalFocus={false}
        />
      )}
    </SheetsContext.Provider>
  );
}
