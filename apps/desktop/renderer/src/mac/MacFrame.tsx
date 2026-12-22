import { Shown } from "./KeptPanes";
import {
  Activity,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import { usePanelRef } from "react-resizable-panels";
import {
  ResizableHandle,
  ResizablePanel,
  ResizablePanelGroup,
} from "@jai/ui/components/ui/resizable";
import { SidebarProvider } from "@jai/ui/components/ui/sidebar";
import { TooltipProvider } from "@jai/ui/components/ui/tooltip";
import { OVERLAY, isOpen } from "./overlays";
import { SidebarToggle } from "./SidebarToggle";
import { inspectorDocks, inspectorState, inspectorWidth, minChatWidth } from "./inspectorRules";

const sidebarMinWidth = 200;

export type InspectorApi = { open: boolean; show: () => void; toggle: () => void };
export type MacFrameHandle = {
  /** Docked inspector only: sets its width in pixels (the chat keeps its minimum). */ resizeInspector: (
    pixels: number,
  ) => void;
  /** Its width now, or 0 when it is not docked and open. */ inspectorPixels: () => number;
  toggleSidebar: () => void;
  /** Whether the right sidebar is on show, docked or as the narrow layout's sheet. */ inspectorShown: () => boolean;
  /** Shows or hides the right sidebar. False when this chat has none. */ toggleInspector: () => boolean;
  /** Shows the right sidebar, in whichever layout the window is in. */ showInspector: () => void;
};

type FrameProps = {
  title: string;
  /** Before the title: the way back, where the open page has one. */
  titleLead?: ReactNode;
  /** Beside the title: where the open chat works. */
  titleDetail?: ReactNode;
  sidebar: ReactNode;
  children: ReactNode;
  mode?: string;
  active?: string;
  windowRef?: (element: HTMLDivElement | null) => void;
  frameRef?: Ref<MacFrameHandle>;
  collapsedToolbar: ReactNode;
  /** The chat's panes (its agents, the Browser). Inset in the chat's container, to the right of the conversation, or over it when the window is narrow. */
  inspector?: ReactNode;
  /** The saved choice for the docked layout. The narrow layout's sheet has its own short-lived state and never changes it. */
  inspectorOpen?: boolean;
  onInspectorOpenChange?: (open: boolean) => void;
  /** Forces the narrow layout (design preview). Otherwise the sidebar docks only while the chat keeps its minimum width. */
  inspectorOverlay?: boolean;
  /** Design preview only: draws the narrow layout's sheet open. */
  defaultSheetOpen?: boolean;
  /** The right end of the chat's titlebar (PaneActions). */
  inspectorActions?: (api: InspectorApi) => ReactNode;
  /** A layer over the chat and its inspector: the toasts. */
  overlay?: ReactNode;
  /** A layer over the chat column alone: the toasts, while the Browser's page is beside it (a layer over that page would freeze it). */
  chatOverlay?: ReactNode;
  /** The docked inspector's starting width in pixels. Default: the shared width. Design: the Browser pane starts wider than the lists. */
  inspectorSize?: number;
  /** The person resized the docked inspector (its divider, by pointer or keyboard): its width in pixels, once the drag ends. Never called
   * for a width the app or the window sets (a restore, a window or sidebar that squeezes it, its first layout). */
  onInspectorResize?: (pixels: number) => void;
  /** Draws the narrow layout's sheet wide, nearly the chat's full width (the Browser). */
  sheetWide?: boolean;
  /** Design preview only: draws the window as the system draws one that is not frontmost (grey traffic lights). Nothing in the app sets it. */
  inactive?: boolean;
};

export function MacFrame({
  title,
  titleLead,
  titleDetail,
  sidebar,
  children,
  mode,
  active,
  windowRef,
  frameRef,
  collapsedToolbar,
  inspector,
  inspectorOpen = false,
  onInspectorOpenChange,
  inspectorOverlay: forcedOverlay,
  defaultSheetOpen = false,
  inspectorActions,
  overlay,
  chatOverlay,
  inspectorSize = inspectorWidth,
  onInspectorResize,
  sheetWide = false,
  inactive = false,
}: FrameProps) {
  const panelRef = usePanelRef();
  const inspectorPanel = usePanelRef();
  const chatGroup = useRef<HTMLDivElement | null>(null);
  const sidebarRef = useRef<HTMLDivElement>(null);
  const compactRef = useRef<HTMLDivElement>(null);
  const moveFocus = useRef(false);
  const [collapsed, setCollapsed] = useState(false);
  const frameElement = useRef<HTMLDivElement | null>(null);
  const [frameWidth, setFrameWidth] = useState(0);
  const [sidebarPixels, setSidebarPixels] = useState(0);
  const setWindow = useCallback(
    (element: HTMLDivElement | null) => {
      frameElement.current = element;
      windowRef?.(element);
    },
    [windowRef],
  );
  // The chat's room depends on the window and on the sidebar, so watch both.
  useEffect(() => {
    const element = frameElement.current,
      side = sidebarRef.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const measure = () => {
      setFrameWidth(element.clientWidth);
      setSidebarPixels(side?.clientWidth ?? 0);
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    if (side) observer.observe(side);
    measure();
    return () => observer.disconnect();
  }, []);
  const [width] = useState(() => {
    try {
      return Math.max(sidebarMinWidth, Number(localStorage.getItem("jai-sidebar-width")) || 220);
    } catch {
      return 220;
    }
  });
  const docked =
    forcedOverlay === undefined
      ? frameWidth === 0 || inspectorDocks(frameWidth, sidebarPixels)
      : !forcedOverlay;
  const [sheetOpen, setSheetOpen] = useState(defaultSheetOpen);
  const open = Boolean(inspector) && inspectorState(docked, inspectorOpen, sheetOpen);
  const showSheet = Boolean(inspector) && !docked && sheetOpen;
  const sheetRef = useRef<HTMLDivElement>(null);
  const sheetReturn = useRef<HTMLElement | null>(null);
  const show = useCallback(() => {
    if (docked) onInspectorOpenChange?.(true);
    else {
      // Noted now: what the sheet draws may take the keyboard (a shell does) before the sheet's own effect runs.
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && !sheetRef.current?.contains(focused))
        sheetReturn.current = focused;
      setSheetOpen(true);
    }
  }, [docked, onInspectorOpenChange]);
  const hide = useCallback(() => {
    if (docked) onInspectorOpenChange?.(false);
    else setSheetOpen(false);
  }, [docked, onInspectorOpenChange]);
  const toggle = useCallback(() => (open ? hide : show)(), [open, hide, show]);
  // Another chat opening closes the sheet; the saved choice for the docked layout is untouched.
  const lastActive = useRef(active);
  // A show asked for in the same step as the chat change (a pane opened with the chat) must survive the reset below.
  const keepSheet = useRef(false);
  useEffect(() => {
    if (lastActive.current === active) return;
    lastActive.current = active;
    if (keepSheet.current) {
      keepSheet.current = false;
      return;
    }
    setSheetOpen(false);
  }, [active]);
  // The sheet takes focus when it opens and gives it back when it closes. Escape closes it unless a menu inside has it.
  useEffect(() => {
    if (!showSheet) return;
    // Unless what is in it has the keyboard already.
    const focused = document.activeElement;
    if (!sheetRef.current?.contains(focused)) {
      sheetReturn.current = focused instanceof HTMLElement ? focused : null;
      sheetRef.current?.focus({ preventScroll: true });
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isOpen(OVERLAY.dropdownMenu)) return;
      event.preventDefault();
      setSheetOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      const back = sheetReturn.current;
      if (back && document.contains(back)) back.focus({ preventScroll: true });
    };
  }, [showSheet]);
  const inspectorRef = useRef({ available: false, open: false, toggle, show });
  inspectorRef.current = { available: Boolean(inspector), open, toggle, show };
  const toggleSidebar = useCallback(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const expanding = panel.isCollapsed();
    moveFocus.current = Boolean(
      (expanding ? compactRef : sidebarRef).current?.contains(document.activeElement),
    );
    if (expanding) panel.expand();
    else panel.collapse();
  }, [panelRef]);
  useImperativeHandle(
    frameRef,
    () => ({
      resizeInspector(pixels: number) {
        try {
          inspectorPanel.current?.resize(`${Math.round(pixels)}px`);
        } catch {
          /* not docked */
        }
      },
      inspectorPixels() {
        try {
          return Math.round(inspectorPanel.current?.getSize().inPixels ?? 0);
        } catch {
          return 0;
        }
      },
      toggleSidebar,
      inspectorShown() {
        return inspectorRef.current.open;
      },
      toggleInspector() {
        if (!inspectorRef.current.available) return false;
        inspectorRef.current.toggle();
        return true;
      },
      showInspector() {
        keepSheet.current = true;
        setTimeout(() => {
          keepSheet.current = false;
        }, 500);
        inspectorRef.current.show();
      },
    }),
    [toggleSidebar, inspectorPanel],
  );
  useLayoutEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    const target = (collapsed ? compactRef : sidebarRef).current;
    // Focus follows the toggle to its new place, or to the JAI menu when the toggle was not what had it.
    (
      target?.querySelector<HTMLButtonElement>("[data-sidebar-toggle]") ??
      target?.querySelector<HTMLButtonElement>(".ws-brand-menu")
    )?.focus();
  }, [collapsed]);
  return (
    <div
      ref={setWindow}
      className="workspace"
      data-mode={mode}
      data-active={active}
      data-window={inactive ? "inactive" : undefined}
      data-sidebar-collapsed={collapsed}
    >
      <TooltipProvider>
        <SidebarProvider className="h-full min-h-0">
          <ResizablePanelGroup orientation="horizontal">
            <ResizablePanel
              panelRef={panelRef}
              collapsible
              collapsedSize={0}
              defaultSize={width}
              minSize={sidebarMinWidth}
              groupResizeBehavior="preserve-pixel-size"
              onResize={(size, _id, previous) => {
                setCollapsed(size.inPixels === 0);
                if (previous && size.inPixels > 0)
                  try {
                    localStorage.setItem("jai-sidebar-width", String(Math.round(size.inPixels)));
                  } catch {}
              }}
            >
              <div
                ref={sidebarRef}
                className="h-full"
                inert={collapsed || undefined}
                aria-hidden={collapsed || undefined}
              >
                {sidebar}
              </div>
            </ResizablePanel>
            <ResizableHandle className="ws-sidebar-divider" aria-label="Resize chat sidebar" />
            <ResizablePanel minSize={360}>
              <div className="ws-main">
                <header className="ws-toolbar">
                  {collapsed && (
                    <div ref={compactRef} className="ws-compact-toolbar">
                      <div className="ws-traffic" aria-hidden="true">
                        <i />
                        <i />
                        <i />
                      </div>
                      <SidebarToggle open={false} onToggle={toggleSidebar} />
                      {collapsedToolbar}
                    </div>
                  )}
                  <div className="ws-titles">
                    {titleLead}
                    <h1 className="ws-title" dir="auto" title={title}>
                      {title}
                    </h1>
                    {titleDetail}
                  </div>
                  {inspector && inspectorActions?.({ open, show, toggle })}
                </header>
                <div className="ws-card">
                  <ResizablePanelGroup
                    orientation="horizontal"
                    elementRef={chatGroup}
                    onLayoutChanged={(layout, meta) => {
                      if (!meta.isUserInteraction || !onInspectorResize) return;
                      // Worked out from the layout it reports, not read from the panel: it is called before the panel is drawn at its
                      // new width (a key press, a double-click), and a read later could be of the next chat's width.
                      // The inspector is the group's last panel. (A fixed id would make the group keep its size by that id, and a panel
                      // made again would open at the last chat's width, not at its own default.)
                      const panels = Object.keys(layout);
                      const share =
                        panels.length > 1 ? layout[panels[panels.length - 1]] : undefined;
                      const group = chatGroup.current;
                      if (share === undefined || !group) return;
                      let dividers = 0;
                      for (const child of Array.from(group.children))
                        if (child.getAttribute("data-slot") === "resizable-handle")
                          dividers += child.getBoundingClientRect().width;
                      const pixels =
                        (share / 100) * (group.getBoundingClientRect().width - dividers);
                      if (pixels > 0) onInspectorResize(pixels);
                    }}
                  >
                    <ResizablePanel minSize={minChatWidth}>
                      <div className="ws-conversations">
                        {children}
                        {chatOverlay}
                      </div>
                    </ResizablePanel>
                    {/* Kept while closed, hidden: what it holds is there as it was when it opens again. */}
                    {inspector && docked && (
                      <>
                        <ResizableHandle
                          className="ws-inspector-divider"
                          aria-label="Resize right sidebar"
                          hidden={!open}
                        />
                        <ResizablePanel
                          panelRef={inspectorPanel}
                          defaultSize={inspectorSize}
                          minSize={240}
                          groupResizeBehavior="preserve-pixel-size"
                        >
                          <div className="ws-inspector-dock" hidden={!open}>
                            <Activity mode={open ? "visible" : "hidden"}>
                              <Shown value={open}>{inspector}</Shown>
                            </Activity>
                          </div>
                        </ResizablePanel>
                      </>
                    )}
                  </ResizablePanelGroup>
                  {inspector && !docked && (
                    <>
                      {showSheet && (
                        <div className="ws-inspector-scrim" onClick={() => setSheetOpen(false)} />
                      )}
                      <div
                        ref={sheetRef}
                        tabIndex={-1}
                        className="ws-inspector-sheet"
                        data-wide={sheetWide || undefined}
                        role="dialog"
                        aria-label="Right sidebar"
                        hidden={!showSheet}
                      >
                        <Activity mode={showSheet ? "visible" : "hidden"}>
                          <Shown value={showSheet}>{inspector}</Shown>
                        </Activity>
                      </div>
                    </>
                  )}
                  {overlay}
                </div>
              </div>
            </ResizablePanel>
          </ResizablePanelGroup>
        </SidebarProvider>
      </TooltipProvider>
    </div>
  );
}
