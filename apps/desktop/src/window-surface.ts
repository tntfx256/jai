export type WindowTheme = "system" | "light" | "dark";
export type WindowSurface = "solid" | "vibrant";

export const isWindowTheme = (value: unknown): value is WindowTheme =>
  value === "system" || value === "light" || value === "dark";

export type DisplaySurface = {
  dark: boolean;
  reduceTransparency: boolean;
  increaseContrast: boolean;
  /** Resolved opaque workspace colors from the validated installed theme. */
  themeGround?: { light: string; dark: string };
};

export const solidWindowColor = (dark: boolean) => (dark ? "#272728" : "#ecebe9");

/** Electron's backgroundMaterial ("mica") requires Windows 11 22H2 (build 22621) or later. */
export const supportsWindowsMica = (osRelease: string): boolean => {
  const [major = 0, , build = 0] = osRelease.split(".").map(Number);
  return (
    Number.isFinite(major) &&
    (major > 10 || (major === 10 && Number.isFinite(build) && build >= 22621))
  );
};

export const supportsWindowSurface = (platform: string, osRelease = ""): boolean =>
  platform === "darwin" || (platform === "win32" && supportsWindowsMica(osRelease));

export const windowSurfaceFor = (
  platform: string,
  display: DisplaySurface,
  osRelease = "",
): WindowSurface =>
  supportsWindowSurface(platform, osRelease) &&
  !display.reduceTransparency &&
  !display.increaseContrast
    ? "vibrant"
    : "solid";

export const windowBackgroundColor = (platform: string, display: DisplaySurface, osRelease = "") =>
  windowSurfaceFor(platform, display, osRelease) === "vibrant"
    ? "#00000000"
    : (!display.increaseContrast && display.themeGround?.[display.dark ? "dark" : "light"]) ||
      solidWindowColor(display.dark);

/** The native window owns the material based solely on OS support and OS accessibility settings. */
export function createWindowSurface({
  platform,
  osRelease = "",
  initial,
  read,
  setBackgroundColor,
  setVibrancy,
  setBackgroundMaterial,
  publish,
}: {
  platform: string;
  osRelease?: string;
  initial?: DisplaySurface;
  read: () => DisplaySurface;
  setBackgroundColor: (color: string) => void;
  setVibrancy: (material: "sidebar" | null) => void;
  setBackgroundMaterial?: (material: "mica" | "none") => void;
  publish: (surface: WindowSurface) => void;
}) {
  const seed = initial ?? read();
  let surface: WindowSurface = windowSurfaceFor(platform, seed, osRelease);
  let background = windowBackgroundColor(platform, seed, osRelease);
  const refresh = () => {
    const display = read();
    const next = windowSurfaceFor(platform, display, osRelease);
    const color = windowBackgroundColor(platform, display, osRelease);
    if (background !== color) setBackgroundColor(color);
    background = color;
    const changed = surface !== next;
    if (changed) {
      if (platform === "darwin") setVibrancy(next === "vibrant" ? "sidebar" : null);
      else if (platform === "win32" && supportsWindowsMica(osRelease))
        setBackgroundMaterial?.(next === "vibrant" ? "mica" : "none");
    }
    surface = next;
    if (changed) publish(next);
  };
  return {
    current: () => surface,
    refresh,
  };
}
