import { useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@jai/ui/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@jai/ui/components/ui/context-menu";
import { LinkRouteContext } from "./LinkMenu";
import { MAX_SHELLS, type TerminalRegistry } from "./terminalRegistry";
import { readTerminalTheme } from "./terminalTheme";
import { SHELLS_FULL, ShellEnded, ShellFailed, TerminalPane } from "./TerminalPane";

const endedText = (ended: { code: number | null; signal: string | null }) =>
  ended.code !== null ? `Exited with code ${ended.code}` : `Ended by ${ended.signal ?? "a signal"}`;

/**
 * The Terminal pane of a chat: its shells as tabs, and the screen of the one on show. The shells and their screens live in the registry, which
 * outlives this pane; here the screen is moved into the body and fitted, and the tabs, the right-click menu (Rename, Close Terminal) and the
 * notices are drawn. A chat with no shell opens one, in the chat's folder or the home folder (the main process decides which).
 */
export function TerminalHost({
  chatId,
  registry,
  takesFocus = true,
}: {
  chatId: string;
  registry: TerminalRegistry;
  /** False when choosing the chat brought the pane back: typing meant for the chat must not run in a shell. */
  takesFocus?: boolean;
}) {
  const state = useSyncExternalStore(registry.subscribe, () => registry.get(chatId));
  const screens = useRef<HTMLDivElement>(null);
  const [renaming, setRenaming] = useState<string | undefined>();
  const route = useContext(LinkRouteContext);

  // Web links in the output open where the app opens them.
  useEffect(() => registry.setLinkOpener(route.open), [registry, route.open]);

  // The colours are the app's, and follow the theme: read now, and whenever the theme attribute changes.
  useEffect(() => {
    const apply = () => registry.setTheme(readTerminalTheme());
    apply();
    const watch = new MutationObserver(apply);
    watch.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-theme-revision", "class"],
    });
    return () => watch.disconnect();
  }, [registry]);

  // A chat with no shell opens one (until the person closes the last on purpose, or one could not start).
  useEffect(() => {
    if (state.tabs.length === 0 && !state.idle && !state.notice) void registry.open(chatId);
  }, [registry, chatId, state.tabs.length, state.idle, state.notice]);

  // The screen on show is moved into the body, fitted, and refitted when the body changes size (a frame later, not inside the observer).
  const active = state.active;
  // Once the person goes to another shell in this pane, the one on show takes the keyboard however the pane came to be.
  const first = useRef<string | null>(null);
  const moved = useRef(false);
  const openShell = () => {
    moved.current = true;
    void registry.open(chatId);
  };
  // A hidden pane shown again is one come back to: its shell takes the keyboard only if `takesFocus` says so.
  useEffect(
    () => () => {
      first.current = null;
      moved.current = false;
    },
    [],
  );
  useEffect(() => {
    const body = screens.current;
    if (!body || !active) return;
    first.current ??= active;
    if (first.current !== active) moved.current = true;
    registry.attach(active, body, takesFocus || moved.current);
    let frame = 0;
    const watch = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => registry.refit(active));
    });
    watch.observe(body);
    return () => {
      cancelAnimationFrame(frame);
      watch.disconnect();
      registry.detach(body);
    };
  }, [registry, active, takesFocus]);

  const ended = state.tabs.find((tab) => tab.id === active)?.ended ?? null;
  const full = state.tabs.length >= MAX_SHELLS;

  let body;
  if (state.tabs.length === 0) {
    body = state.notice ? (
      <ShellFailed why={state.notice} onRetry={openShell} />
    ) : state.idle ? (
      <div className="tm-failed">
        <strong>No terminals</strong>
        <p>Open one to run commands in this chat's folder.</p>
        <Button type="button" size="sm" variant="secondary" onClick={openShell}>
          New Terminal
        </Button>
      </div>
    ) : (
      <p className="fp-note fp-empty-note">Starting…</p>
    );
  } else {
    body = (
      <>
        {/* Its own node: the shells are taken out of it by hand, which must not empty a message drawn in its place. */}
        <div key="screens" className="tm-screens" ref={screens} />
        {state.notice && <p className="tm-notice">{state.notice}</p>}
        {ended && (
          <ShellEnded
            what={endedText(ended)}
            onRestart={() => active && void registry.restart(active)}
          />
        )}
      </>
    );
  }

  return (
    <TerminalPane
      tabs={state.tabs.map((tab) => ({ id: tab.id, title: tab.title }))}
      active={active ?? ""}
      newTab={{ onNew: openShell, off: full ? SHELLS_FULL : undefined }}
      onSelect={(id) => registry.select(chatId, id)}
      onClose={(id) => void registry.close(chatId, id)}
      renaming={renaming}
      onStartRename={setRenaming}
      onRename={(id, name) => {
        setRenaming(undefined);
        if (name !== undefined) registry.rename(id, name);
        registry.focus(id);
      }}
      wrapTab={(tab, node) => (
        <ContextMenu>
          <ContextMenuTrigger render={node} />
          <ContextMenuContent aria-label="Terminal">
            <ContextMenuItem onClick={() => setRenaming(tab.id)}>Rename</ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem onClick={() => void registry.close(chatId, tab.id)}>
              Close Terminal
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      )}
    >
      {body}
    </TerminalPane>
  );
}
