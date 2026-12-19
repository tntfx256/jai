import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import { safeHref } from "./links";
import type { TerminalView, ViewFactory } from "./terminalRegistry";
import { terminalFont, type TerminalTheme } from "./terminalTheme";

/** The screen of a shell: xterm.js, with the app's colours and font, the default renderer, scrollback of 5,000 lines. Web links open through the app's link route. */
export function xtermViewFactory(
  theme: () => TerminalTheme,
  openLink: (href: string) => void,
): ViewFactory {
  return (element): TerminalView => {
    const term = new Terminal({
      theme: theme(),
      fontFamily: terminalFont(),
      fontSize: 12,
      lineHeight: 1.25,
      scrollback: 5000,
      cursorBlink: true,
      macOptionIsMeta: false,
      minimumContrastRatio: 1,
      allowProposedApi: false,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(
      new WebLinksAddon((_event, uri) => {
        const safe = safeHref(uri);
        if (safe) openLink(safe);
      }),
    );
    return {
      open: () => term.open(element),
      write: (data, done) => term.write(data, done),
      onInput: (listener) => void term.onData(listener),
      onTitle: (listener) => void term.onTitleChange(listener),
      fit: () => {
        fit.fit();
        return term.cols > 0 && term.rows > 0 ? { cols: term.cols, rows: term.rows } : null;
      },
      setTheme: (next) => {
        term.options.theme = next;
      },
      focus: () => term.focus(),
      refresh: () => term.refresh(0, Math.max(0, term.rows - 1)),
      dispose: () => term.dispose(),
    };
  };
}
