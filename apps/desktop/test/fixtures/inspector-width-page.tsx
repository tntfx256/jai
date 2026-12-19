// The page of inspector-width-electron.test.mjs, bundled the way the renderer is: the real MacFrame, laid out with the app's stylesheet,
// and the real per-chat width (useChatInspectorWidth) as JaiApp wires it. The scenario resizes, closes, reopens and switches chats as a
// person does, and reads the docked inspector's width from the layout.
import { useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { MacFrame, type MacFrameHandle } from "../../renderer/src/mac/MacFrame";
import { useChatInspectorWidth } from "../../renderer/src/mac/inspectorWidths";

declare global {
  interface Window {
    __widths: {
      run(): Promise<unknown>;
      wide(): Promise<unknown>;
      close(): Promise<unknown>;
      reopen(): Promise<unknown>;
      keys(): Promise<unknown>;
      read(): Promise<unknown>;
    };
  }
}

type Control = {
  chat(id: string): void;
  open(value: boolean): void;
  pane(width?: number): void;
  tick(): void;
};
let control: Control | null = null;
let frameHandle: { current: MacFrameHandle | null } | null = null;
const frame = new Proxy({} as MacFrameHandle, {
  get: (_target, key) =>
    (frameHandle!.current as unknown as Record<string, unknown>)[key as string],
});

function Page() {
  const frameRef = useRef<MacFrameHandle | null>(null);
  frameHandle = frameRef;
  const [chat, setChat] = useState("a");
  const [open, setOpen] = useState(true);
  const [paneWidth, setPaneWidth] = useState<number | undefined>(undefined);
  // The app renders again for many reasons while a person drags (a chat's summary, a job): each move here renders it again.
  const [, setTick] = useState(0);
  control = {
    chat: setChat,
    open: setOpen,
    pane: setPaneWidth,
    tick: () => setTick((value) => value + 1),
  };
  const widths = useChatInspectorWidth({ chatId: chat, open, paneWidth, frame: frameRef });
  return (
    <MacFrame
      title={chat}
      sidebar={<div>chats</div>}
      collapsedToolbar={null}
      frameRef={frameRef}
      inspector={<div className="inspector-body">inspector</div>}
      inspectorOpen={open}
      onInspectorOpenChange={setOpen}
      inspectorSize={widths.width}
      onInspectorResize={widths.onResize}
    >
      <div>chat {chat}</div>
    </MacFrame>
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const frames = () =>
  new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
const dock = () => document.querySelector<HTMLElement>(".ws-inspector-dock");
const width = () => Math.round(dock()?.getBoundingClientRect().width ?? 0);
const settle = async () => {
  await frames();
  await sleep(60);
  await frames();
};
/** Drags the divider by `dx` pixels, as a person does with the pointer. */
async function drag(dx: number) {
  const handle = document.querySelector<HTMLElement>(".ws-inspector-divider")!;
  const box = handle.getBoundingClientRect();
  const x = box.left + box.width / 2,
    y = box.top + box.height / 2;
  const at = (type: string, cx: number) =>
    handle.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        clientX: cx,
        clientY: y,
        pointerId: 1,
        isPrimary: true,
        buttons: type === "pointerup" ? 0 : 1,
      }),
    );
  at("pointerdown", x);
  for (let step = 1; step <= 5; step++) {
    control!.tick();
    document.dispatchEvent(
      new PointerEvent("pointermove", {
        bubbles: true,
        clientX: x + (dx * step) / 5,
        clientY: y,
        pointerId: 1,
        buttons: 1,
      }),
    );
    await frames();
  }
  document.dispatchEvent(
    new PointerEvent("pointerup", { bubbles: true, clientX: x + dx, clientY: y, pointerId: 1 }),
  );
  await settle();
}

async function run() {
  const steps: Record<string, unknown> = {};
  await settle();
  steps.first = width();
  // Chat a: dragged wider, then closed and opened again.
  await drag(-120);
  steps.dragged = width();
  control!.open(false);
  await settle();
  steps.closed = width();
  const card = document.querySelector<HTMLElement>(".ws-card")!;
  const chatPanel = card.querySelector<HTMLElement>("[data-panel]")!;
  steps.closedGap = Math.round(card.clientWidth - chatPanel.getBoundingClientRect().width);
  control!.open(true);
  await settle();
  steps.reopened = width();
  // Chat b has no width of its own: the default. It is given one.
  control!.chat("b");
  await settle();
  steps.b = width();
  await drag(-40);
  steps.bDragged = width();
  // Back to a: its own width.
  control!.chat("a");
  await settle();
  steps.backToA = width();
  // A chat switched to while the inspector is closed opens at its own width.
  control!.open(false);
  await settle();
  control!.chat("b");
  await settle();
  control!.open(true);
  await settle();
  steps.bReopened = width();
  // A chat with none, on a pane with a width of its own (the Browser's): that width.
  control!.pane(420);
  control!.chat("c");
  await settle();
  steps.c = width();
  steps.stored = localStorage.getItem("jai-inspector-widths");
  return steps;
}

const stored = () => JSON.parse(localStorage.getItem("jai-inspector-widths") ?? "{}");
/** The sidebar collapsed, chat a dragged very wide, the sidebar back: it squeezes the inspector, which keeps the width it was dragged to. */
async function wide() {
  control!.pane(undefined);
  control!.chat("a");
  await settle();
  frame!.toggleSidebar();
  await settle();
  await drag(-500);
  const dragged = width();
  const storedDragged = stored().a;
  frame!.toggleSidebar();
  await settle();
  return { dragged, storedDragged, squeezed: width(), storedAfter: stored().a };
}
async function close() {
  control!.open(false);
  await settle();
  return { stored: stored().a };
}
async function reopen() {
  control!.open(true);
  await settle();
  return { width: width(), stored: stored().a };
}
/** Three presses of ← on the focused divider: the width shown is the width kept. */
async function keys() {
  const handle = document.querySelector<HTMLElement>(".ws-inspector-divider")!;
  handle.focus();
  for (let press = 0; press < 3; press++) {
    handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    await frames();
  }
  await settle();
  await settle();
  const keyed = { width: width(), stored: stored().a };
  // One more press, and a switch to chat b in the same task: the press is chat a's, and b's width is never kept as a's.
  handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
  control!.chat("b");
  await settle();
  await settle();
  const b = width();
  control!.chat("a");
  await settle();
  await settle();
  return { ...keyed, b, pressedThenSwitched: { width: width(), stored: stored().a } };
}
async function read() {
  await settle();
  return { width: width(), stored: stored().a };
}
window.__widths = { run, wide, close, reopen, keys, read };
createRoot(document.getElementById("root")!).render(<Page />);
