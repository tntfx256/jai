/**
 * The device sizes a Browser tab can be drawn as (docs/browser-device-plan.md): the presets, how one is fitted into the pane, and what
 * the page's debugger is told to set and to clear one. No Electron and no DOM: the main process and the pane both use it.
 *
 * A preset is Chromium in that device's shape, not its browser. Its numbers are what the device's own browser reported:
 * - iPhone 18 Pro, iPhone 18 Pro Max and iPad (A16): Safari in the iOS 27.2 simulators, 2026-12-13, one tab open. Safari on iOS keeps
 *   `screen` the same when turned; an iPad's Safari says it is a Mac.
 * - Pixel 10: Playwright 1.65.2's device list (screen and viewport). Its user agent is Chrome's reduced Android one, with this engine's
 *   own major version.
 * Safe-area insets are not set. No Safari has `navigator.userAgentData`, so what an iPhone or iPad preset says there is chosen, not measured.
 */

/** The least and the most a page is laid out at, in either direction. */
export const MIN_SIDE = 100;
export const MAX_SIDE = 8192;

type Size = { width: number; height: number };
/** What the page's viewport and `screen` are, one way up. */
type Way = Size & { screen: Size };
type Agent = {
  /** `{chrome}` stands for the engine's major version. */
  userAgent: string;
  platform: string;
  /** What `navigator.userAgentData` says. A real Safari has none; Chromium cannot be made to have none. */
  metadata: { platform: string; platformVersion: string; model: string; mobile: boolean };
};
export type DeviceGroup = "Phones" | "Tablets" | "Computers";
export type DevicePreset = {
  name: string;
  group: DeviceGroup;
  portrait: Way | Size;
  /** Only where it was measured: without it the device cannot be turned. */
  landscape?: Way;
  /** The device's pixel ratio, its touch screen and its user agent. A computer size has none of them: only the size changes. */
  handheld?: Agent & { ratio: number };
};

const iphone = {
  userAgent:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Mobile/15E148 Safari/604.1",
  platform: "iPhone",
  metadata: { platform: "iOS", platformVersion: "27.2", model: "iPhone", mobile: true },
  ratio: 3,
};

export const DEVICES = {
  "iphone-18-pro": {
    name: "iPhone 18 Pro",
    group: "Phones",
    portrait: { width: 402, height: 714, screen: { width: 402, height: 874 } },
    landscape: { width: 874, height: 338, screen: { width: 402, height: 874 } },
    handheld: iphone,
  },
  "iphone-18-pro-max": {
    name: "iPhone 18 Pro Max",
    group: "Phones",
    portrait: { width: 440, height: 796, screen: { width: 440, height: 956 } },
    landscape: { width: 956, height: 376, screen: { width: 440, height: 956 } },
    handheld: iphone,
  },
  "pixel-10": {
    name: "Pixel 10",
    group: "Phones",
    portrait: { width: 360, height: 732, screen: { width: 360, height: 808 } },
    landscape: { width: 756, height: 308, screen: { width: 808, height: 360 } },
    handheld: {
      userAgent:
        "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/{chrome}.0.0.0 Mobile Safari/537.36",
      platform: "Linux armv81",
      metadata: { platform: "Android", platformVersion: "16.0.0", model: "Pixel 10", mobile: true },
      ratio: 3,
    },
  },
  ipad: {
    name: "iPad",
    group: "Tablets",
    portrait: { width: 820, height: 1094, screen: { width: 820, height: 1180 } },
    landscape: { width: 1180, height: 734, screen: { width: 820, height: 1180 } },
    handheld: {
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.2 Safari/605.1.15",
      platform: "MacIntel",
      metadata: { platform: "macOS", platformVersion: "", model: "", mobile: false },
      ratio: 2,
    },
  },
  laptop: { name: "Laptop", group: "Computers", portrait: { width: 1440, height: 900 } },
  desktop: { name: "Desktop", group: "Computers", portrait: { width: 1920, height: 1080 } },
} satisfies Record<string, DevicePreset>;

export type DeviceId = keyof typeof DEVICES;
/** What a tab is set to: a preset, one way up, or a size of one's own. */
export type DeviceChoice =
  | { id: DeviceId; landscape?: boolean }
  | { width: number; height: number };

const preset = (id: DeviceId): DevicePreset => DEVICES[id];
const isSide = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= MIN_SIDE && (value as number) <= MAX_SIDE;

/** A choice from outside the module (the app's page, an agent's call): exactly what is allowed, or nothing. */
export function parseDevice(value: unknown): DeviceChoice | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { id, landscape, width, height } = value as Record<string, unknown>;
  if (id !== undefined) {
    if (width !== undefined || height !== undefined) return null;
    if (typeof id !== "string" || !Object.hasOwn(DEVICES, id)) return null;
    if (landscape !== undefined && typeof landscape !== "boolean") return null;
    if (landscape && !preset(id as DeviceId).landscape) return null;
    return { id: id as DeviceId, ...(landscape ? { landscape: true } : {}) };
  }
  if (landscape !== undefined || !isSide(width) || !isSide(height)) return null;
  return { width, height };
}

/** The choice turned a quarter: a preset to its other measured way up, a size of one's own with its two numbers swapped. */
export function rotateDevice(choice: DeviceChoice): DeviceChoice {
  if (!("id" in choice)) return { width: choice.height, height: choice.width };
  if (!preset(choice.id).landscape) return choice;
  return choice.landscape ? { id: choice.id } : { id: choice.id, landscape: true };
}

export const canRotate = (choice: DeviceChoice) =>
  !("id" in choice) || preset(choice.id).landscape !== undefined;

/** What the page gets for a choice. */
export type DeviceShape = Size & {
  screen?: Size;
  /** 0 is the screen the Mac has. */
  ratio: number;
  handheld: boolean;
  landscape: boolean;
  agent?: Agent;
};

export function deviceShape(choice: DeviceChoice): DeviceShape {
  if (!("id" in choice))
    return {
      width: choice.width,
      height: choice.height,
      ratio: 0,
      handheld: false,
      landscape: choice.width > choice.height,
    };
  const { portrait, landscape, handheld } = preset(choice.id);
  const way: Way | Size = (choice.landscape && landscape) || portrait;
  return {
    ...way,
    ratio: handheld?.ratio ?? 0,
    handheld: handheld !== undefined,
    landscape: way.width > way.height,
    ...(handheld
      ? {
          agent: {
            userAgent: handheld.userAgent,
            platform: handheld.platform,
            metadata: handheld.metadata,
          },
        }
      : {}),
  };
}

/** How much a device is scaled down in the page area: never up, and as far as it takes to show the whole of it. */
export function deviceScale(area: Size, size: Size): number {
  const sides = [area.width, area.height, size.width, size.height];
  // A pane not measured yet, or no size: nothing to scale by.
  if (!sides.every((side) => Number.isFinite(side) && side > 0)) return 1;
  return Math.min(1, area.width / size.width, area.height / size.height);
}

/** Where the view of a device goes in the page area `pane`: centred both ways. */
export function deviceBounds(
  pane: Size & { x: number; y: number },
  size: Size,
): { bounds: Size & { x: number; y: number }; scale: number } {
  // A view's bounds are whole pixels, whatever the pane's are.
  const scale = deviceScale(pane, size);
  const width = Math.min(pane.width, Math.round(size.width * scale));
  const height = Math.min(pane.height, Math.round(size.height * scale));
  return {
    bounds: {
      x: Math.round(pane.x) + Math.floor((pane.width - width) / 2),
      y: Math.round(pane.y) + Math.floor((pane.height - height) / 2),
      width,
      height,
    },
    scale,
  };
}

/**
 * The Device Size menu's rows, in the ⋯ menu and the View menu: the pane's own size, the presets and a size of one's own. `name` is what
 * `pickDevice` takes; the one the tab has is checked.
 */
export function deviceMenu(chosen: DeviceChoice | null | undefined) {
  const current = chosen ? ("id" in chosen ? chosen.id : "custom") : "pane";
  return [
    { name: "pane", label: "Fit Pane" },
    ...Object.entries(DEVICES).map(([name, device]) => ({ name, label: device.name })),
    { name: "custom", label: "Custom…" },
  ].map((row) => ({ ...row, checked: row.name === current }));
}

export type DeviceCommand = [method: string, params: Record<string, unknown>];

/** A device as a page is drawn now: its shape, how much it is scaled down on screen, and the engine's major version. */
export type PageDevice = { shape: DeviceShape; scale: number; chrome: string };
/** What a page is laid out at: a size, and when it is a device's, the device. */
export type PageLayout = Size & { device?: PageDevice };

/** Two layouts that are told to a page the same way have the same key. */
export const layoutKey = (layout: PageLayout | null): string =>
  layout
    ? `${layout.width}x${layout.height}` +
      (layout.device ? ` ${layout.device.scale} ${JSON.stringify(layout.device.shape)}` : "")
    : "";

/**
 * What a page's debugger is told for a device, at `scale` of its size. `chrome` is the engine's major version. A computer size clears
 * the touch and the user agent, so that a change from a phone leaves neither behind.
 */
export function deviceCommands(shape: DeviceShape, scale: number, chrome: string): DeviceCommand[] {
  const { agent } = shape;
  return [
    [
      "Emulation.setDeviceMetricsOverride",
      {
        width: shape.width,
        height: shape.height,
        deviceScaleFactor: shape.ratio,
        mobile: shape.handheld,
        scale,
        ...(shape.screen
          ? { screenWidth: shape.screen.width, screenHeight: shape.screen.height }
          : {}),
        ...(shape.handheld
          ? {
              screenOrientation: shape.landscape
                ? { type: "landscapePrimary", angle: 90 }
                : { type: "portraitPrimary", angle: 0 },
            }
          : {}),
      },
    ],
    [
      "Emulation.setTouchEmulationEnabled",
      shape.handheld ? { enabled: true, maxTouchPoints: 5 } : { enabled: false },
    ],
    [
      "Emulation.setUserAgentOverride",
      agent
        ? {
            userAgent: agent.userAgent.replace("{chrome}", chrome),
            platform: agent.platform,
            userAgentMetadata: { ...agent.metadata, architecture: "" },
          }
        : // An empty user agent gives the engine's own back.
          { userAgent: "" },
    ],
  ];
}

/** Everything `deviceCommands` set, put back. */
export const DEVICE_CLEAR: readonly DeviceCommand[] = [
  ["Emulation.clearDeviceMetricsOverride", {}],
  ["Emulation.setTouchEmulationEnabled", { enabled: false }],
  ["Emulation.setUserAgentOverride", { userAgent: "" }],
];
