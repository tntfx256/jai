// The page of terminal-pane-main.cjs, bundled the way the renderer is and loaded under the app's CSP. It mounts the real TerminalHost with the
// real registry and xterm against the app's own preload, so every call goes over IPC to the real terminal-ipc, to a real shell. The scenarios
// drive the pane as a person does (clicks, the right-click menu, keys, the pane's width) and read what it draws.
import { useState } from "react";
import { createRoot } from "react-dom/client";
import { TerminalHost } from "../../renderer/src/mac/TerminalHost";
import {
  createTerminalRegistry,
  type TerminalRegistry,
} from "../../renderer/src/mac/terminalRegistry";
import { readTerminalTheme } from "../../renderer/src/mac/terminalTheme";
import { loadChunk, peekChunk } from "../../renderer/src/mac/chunks";

declare global {
  interface Window {
    __term: { run(): Promise<Record<string, unknown>> };
    __setWidth?: (width: number) => void;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(
  read: () => T | null | undefined | false,
  what: string,
  ms = 8000,
): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > end)
      throw new Error(
        `timed out waiting for ${what} | screen: ${screen().slice(-300)} | page: ${document.body.innerText.slice(0, 200).replace(/\n/g, " / ")}`,
      );
    await sleep(25);
  }
}
const screen = () => document.querySelector(".xterm-rows")?.textContent ?? "";

function Harness({ registry }: { registry: TerminalRegistry }) {
  const [width, setWidth] = useState(600);
  window.__setWidth = setWidth;
  return (
    <div className="workspace" style={{ position: "relative", width: 900, height: 600 }}>
      <div className="ws-card" style={{ position: "absolute", inset: 0 }}>
        <div style={{ position: "absolute", top: 4, right: 4, bottom: 4, width }}>
          <section className="ws-inspector-body" data-flush>
            <TerminalHost chatId="chat" registry={registry} />
          </section>
        </div>
      </div>
    </div>
  );
}

const tabs = () => [...document.querySelectorAll<HTMLElement>('[role="tab"]')];
const titles = () =>
  tabs().map(
    (tab) =>
      tab.querySelector(".br-tab-title")?.textContent ?? tab.querySelector("input")?.value ?? "",
  );
const press = (target: Element, key: string) =>
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));

window.__term = {
  async run() {
    const out: Record<string, unknown> = {};
    document.documentElement.dataset.theme = "light";
    out.coldChunks = ["pdf", "codemirror", "xterm"].map(
      (name) => !peekChunk(name as "pdf" | "codemirror" | "xterm"),
    );
    const made: { registry?: TerminalRegistry } = {};
    made.registry = createTerminalRegistry(
      window.jai,
      async (element) =>
        (await loadChunk("xterm")).xtermViewFactory(readTerminalTheme, (href) =>
          made.registry?.openLink(href),
        )(element),
      readTerminalTheme,
    );
    const registry = made.registry;
    createRoot(document.getElementById("root")!).render(<Harness registry={registry} />);
    await until(() => document.querySelector(".xterm-rows"), "the first shell's screen");
    const [pdf, cm] = await Promise.all([loadChunk("pdf"), loadChunk("codemirror")]);
    out.loadedChunks =
      typeof pdf.getDocument === "function" &&
      typeof cm.EditorView === "function" &&
      Boolean(peekChunk("xterm"));
    const activeId = () => registry.get("chat").active!;
    const typeIn = (data: string) => window.jai.termWrite(activeId(), data);
    let n = 0;
    /** A command, then its end: the marker's number is made by the shell, so it is in the screen only once the command has run. */
    const sh = async (command: string, ms?: number): Promise<string> => {
      const nonce = 1000 + ++n * 7;
      await typeIn(`${command}; echo "<<$((${nonce}+1))>>"\r`);
      await until(() => screen().includes(`<<${nonce + 1}>>`), `the end of ${command}`, ms);
      return screen();
    };
    const pids: number[] = [];
    const pidOf = async () => {
      const text = await sh("echo PID=$$");
      const found = [...text.matchAll(/PID=(\d+)/g)].map((m) => Number(m[1])).at(-1)!;
      pids.push(found);
      return found;
    };
    const firstElement = document.querySelector(".tm-screen-host");

    // T1: a new shell is in the chat's folder; a chat with no folder gets the home folder.
    out.pwdText = (await sh("pwd")).slice(-300);
    const homeChat = await window.jai.termOpen("nofolder", { cols: 80, rows: 24 });
    out.homeFolder = homeChat.ok ? [homeChat.folder, homeChat.fellBack] : homeChat;
    if (homeChat.ok) await window.jai.termClose(homeChat.id);
    out.firstPid = await pidOf();

    // T2: the pane's width becomes the shell's columns.
    const columns = async () =>
      Number(
        /C=(\d+)/.exec(
          await sh("echo C=$(stty size | cut -d' ' -f2)").then(
            (t) => [...t.matchAll(/C=\d+/g)].at(-1)![0],
          ),
        )![1],
      );
    const wide = await columns();
    window.__setWidth?.(380);
    await sleep(400);
    const narrow = await columns();
    out.columns = { wide, narrow, narrower: narrow < wide };
    window.__setWidth?.(600);
    await sleep(300);

    // T3: a second shell; the first keeps its screen, its element and its place across a switch.
    (document.querySelector('[aria-label="New Terminal"]') as HTMLElement).click();
    await until(() => tabs().length === 2, "a second tab");
    await until(
      () => document.querySelector(".tm-screen-host") !== firstElement && screen().length >= 0,
      "the second screen",
    );
    out.secondPid = await pidOf();
    const second = activeId();
    tabs()[0].click();
    await until(() => screen().includes("PID="), "the first shell's screen back");
    out.keptScreen = document.querySelector(".tm-screen-host") === firstElement;
    out.keptText = screen().includes(`PID=${out.firstPid}`);
    tabs()[1].click();
    await until(() => activeId() === second, "the second tab on show");

    // Rename from the right-click menu; the shell's own title does not replace a name; an empty name gives the title back.
    const contextMenu = (tab: Element) =>
      tab.dispatchEvent(
        new MouseEvent("contextmenu", {
          bubbles: true,
          cancelable: true,
          clientX: 50,
          clientY: 50,
          button: 2,
        }),
      );
    const menuItem = async (label: string) => {
      const item = await until(
        () =>
          [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
            (i) => i.textContent === label,
          ),
        `the menu item ${label}`,
      );
      item.click();
    };
    contextMenu(tabs()[1]);
    out.menuItems = await until(() => {
      const items = [...document.querySelectorAll('[role="menuitem"]')].map((i) => i.textContent);
      return items.length ? items : null;
    }, "the right-click menu");
    await menuItem("Rename");
    const field = await until(
      () => document.querySelector<HTMLInputElement>(".br-tab-rename"),
      "the name field",
    );
    out.fieldSelected = field.selectionStart === 0 && field.selectionEnd === field.value.length;
    field.value = "tests";
    press(field, "Enter");
    await until(() => titles()[1] === "tests", "the name in the tab");
    await typeIn("printf '\\033]0;from-shell\\007'\r");
    await sleep(400);
    out.nameKept = titles()[1];
    contextMenu(tabs()[1]);
    await menuItem("Rename");
    const again = await until(
      () => document.querySelector<HTMLInputElement>(".br-tab-rename"),
      "the field again",
    );
    again.value = "";
    press(again, "Enter");
    await until(() => titles()[1] === "from-shell", "the shell's own title back");
    out.titleBack = titles()[1];
    tabs()[1].focus();
    press(tabs()[1], "F2");
    const f2 = await until(
      () => document.querySelector<HTMLInputElement>(".br-tab-rename"),
      "the field by F2",
    );
    f2.value = "ignored";
    press(f2, "Escape");
    await until(() => !document.querySelector(".br-tab-rename"), "Escape to leave the field");
    out.escapeKept = titles()[1];

    // T6: a flood of output does not stall the page: the longest gap between timer ticks while 30 MB scroll by.
    let last = performance.now();
    let longest = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      longest = Math.max(longest, now - last);
      last = now;
    }, 16);
    const started = performance.now();
    await sh("yes | head -c 30000000 > /dev/null; yes 'flood line' | head -c 30000000", 30_000);
    clearInterval(timer);
    out.flood = {
      longestStallMs: Math.round(longest),
      ms: Math.round(performance.now() - started),
    };
    await sh("echo STILL_THERE");

    // The colours are the app's: the screen's background is the pane's card, and follows the theme.
    const probe = (name: string) => {
      const span = document.createElement("span");
      span.style.color = `var(${name})`;
      document.body.append(span);
      const colour = getComputedStyle(span).color;
      span.remove();
      return colour;
    };
    const bg = () =>
      getComputedStyle(document.querySelector(".xterm-scrollable-element")!).backgroundColor;
    out.light = { screen: bg(), card: probe("--card") };
    document.documentElement.dataset.theme = "dark";
    await until(
      () => bg() !== (out.light as { screen: string }).screen,
      "the screen to follow the theme",
    );
    out.dark = { screen: bg(), card: probe("--card") };
    document.documentElement.dataset.theme = "light";

    // Close from the menu: its shell is gone; the other stays.
    out.beforeClose = tabs().length;
    contextMenu(tabs()[1]);
    await menuItem("Close Terminal");
    await until(() => tabs().length === 1, "the tab to close");
    out.afterClose = tabs().length;

    // A shell that exits says its code, and Restart brings it back in the same tab.
    await typeIn("exit 3\r");
    const banner = await until(
      () => document.querySelector(".tm-ended")?.textContent,
      "the exit banner",
    );
    out.banner = banner;
    (
      [...document.querySelectorAll(".tm-ended button")].find(
        (b) => b.textContent === "Restart",
      ) as HTMLElement
    ).click();
    await until(() => !document.querySelector(".tm-ended"), "Restart");
    out.afterRestart = (await sh("echo AGAIN_$((20+1))")).includes("AGAIN_21");
    out.restartedSameTab = tabs().length === 1;
    out.pids = pids;
    return out;
  },
};
