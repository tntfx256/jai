# Make a theme

A JAI theme is a local JSON file containing color overrides. You can share the file with other users or use it in a compatible frontend. The file does not run code or grant tool permissions. JAI's existing System, Light and Dark appearance preference determines which palette is used.

## Create and install

1. Copy [Forest](../../../examples/themes/forest.jaitheme) or [Ocean](../../../examples/themes/ocean.jaitheme). Save it with a `.jaitheme` extension.
2. Choose your own `id`, with a lowercase publisher and theme name separated by `/`. Set `name`, `publisher`, `version`, `license` and the full `licenseText` for your theme. Keep `schemaVersion` at `1.0`.
3. Edit the `colors.light` and `colors.dark` overrides. Colors are six-digit hexadecimal RGB values, for example `#166534`. You may omit either palette or any role to inherit the built-in color.
4. Validate the file using the CLI below. Correct invalid fields and review any contrast warnings.
5. In Settings, open Appearance, choose Add theme, select the file and review the two palettes. Install after confirming the preview. Select the built-in theme to return to the original colors at any time.

The publisher name is self-declared. Local import does not establish publisher identity. Installing a changed file with an existing ID asks you to confirm replacement. Removing the active theme restores the built-in theme without changing System, Light or Dark. JAI keeps local themes and the selected ID in one app-private `themes.json` document (a file on desktop and one WebView storage record on mobile). A damaged store falls back to the built-in theme. Color files do not change the database, tools, models or accounts.

## Validate with `jai-theme`

For contributors building from source, pack the theme package locally with Node.js 26.15.1 and pnpm 12.10.1:

```sh
mkdir -p /absolute/path/to/artifacts
pnpm --filter @tntfx/jai-theme pack --pack-destination /absolute/path/to/artifacts
```

In an empty project directory, install the resulting tarball and validate your edited copy of the example:

```sh
pnpm add /absolute/path/to/artifacts/tntfx-jai-theme-1.0.0.tgz
cp /absolute/path/to/jai/examples/themes/forest.jaitheme ./forest.jaitheme
pnpm exec jai-theme validate ./forest.jaitheme
```

For a quick check, set `colors.dark.accent` to `bad-color` and run the validator. It exits with an error. Change the value back to a six-digit hex color such as `#86efac` and validate again.

The validator accepts structurally valid themes and prints any protected color substitutions and aesthetic contrast warnings. An invalid theme exits with a nonzero status and prints the field or issue to fix. You can associate the exported [`schema.json`](../../../packages/theme/schema.json) with `.jaitheme` files in a JSON editor. The runtime additionally checks file size, duplicate keys, metadata and contrast. The schema is versioned independently of a theme's descriptive `version`.

The maximum file size is 64 KiB. A theme contains only the defined metadata and color roles. URLs, stylesheets, scripts, image/font assets and dependencies are outside the format.

## Color roles

These are the complete 1.0 role names. Use these names in `colors.light` and `colors.dark`, rather than CSS custom property names.

| Roles | Purpose |
| --- | --- |
| `page`, `ground`, `card`, `inset`, `raised` | Main layered surfaces |
| `phonePage`, `phoneCard`, `phoneCardSecondary` | Phone surfaces |
| `hover`, `selection`, `divider`, `border` | Interactive fills and boundaries |
| `text`, `secondaryText`, `mutedText` | Main, secondary and subdued foregrounds |
| `accent`, `onAccent`, `link` | Selected controls, labels on solid accent fills, links and accent focus |
| `syntaxOrange`, `syntaxAccent`, `syntaxGreen`, `syntaxRed`, `syntaxMuted` | Syntax and supporting text colors |
| `gitAdded`, `gitModified`, `gitDeleted`, `gitRenamed`, `gitUntracked`, `gitIgnored`, `gitConflicted` | File and Git status colors |
| `terminalBlack`, `terminalRed`, `terminalGreen`, `terminalYellow`, `terminalBlue`, `terminalMagenta`, `terminalCyan`, `terminalWhite` | ANSI terminal standard colors |
| `terminalBrightBlack`, `terminalBrightRed`, `terminalBrightGreen`, `terminalBrightYellow`, `terminalBrightBlue`, `terminalBrightMagenta`, `terminalBrightCyan`, `terminalBrightWhite` | ANSI terminal bright colors |
| `statusOrange`, `statusGreen`, `statusRed`, `statusPurple`, `statusTeal` | Status and interaction colors |

A local theme's preview reports a failing foreground/background pair, its contrast ratio and the required ratio. Critical control roles use accessible built-in fallbacks when the requested combination cannot satisfy fixed surface contrast rules. Text, secondary control text, the accent focus indication, accent button labels, and red, green and orange status colors have protected pairings. Low-contrast aesthetic colors may be installed after explicit confirmation. Increased contrast follows the system color preference. Reduced transparency makes the native desktop surface solid. Its backing uses the installed theme’s resolved ground color when custom colors are active. Native vibrancy follows operating-system accessibility settings. Wallpaper, window material, fonts, layout, animation and icons are outside the theme format.

## Use themes in another frontend

Install the same packed package in your frontend project. The browser-compatible entry point has no dependencies on React, Electron, Core or Node.js.

```ts
import { parseTheme, resolveTheme } from "@tntfx/jai-theme";

const theme = parseTheme(themeFileText);
const preview = resolveTheme(theme, "dark");
console.log(preview.colors.accent, preview.warnings, preview.substitutions);
```

Map `preview.colors` to your own components. `themeCssVariables` documents the official JAI token mapping, and `preview.substitutedRoles` names the requested overrides replaced by safe fallbacks. `preview.cssVariables` contains only the allowlisted properties changed by an import or protected fallback. `builtInPalette(mode)` provides the complete default palette. Some built-in defaults include alpha and are intended for the corresponding opaque surfaces.

A compatible frontend declares which roles its components support. Unused roles remain unused, and a frontend retains its accessible defaults where mappings are unavailable. Native and system accessibility behavior belongs to the host. Protect required controls with an opaque backing on variable vibrancy surfaces. Never interpret theme metadata as HTML or executable styling.

Keep membership and selection in one store. Use `parseThemeStore(text)` to load it, and `installTheme`, `selectTheme` or `removeTheme` to produce the next value. Use `themeInstallStatus` to distinguish new, identical and replacement imports, and show `resolveTheme` previews for both modes. `allowWarnings` confirms aesthetic contrast warnings only. `serializeThemeStore(next)` creates the bounded JSON document. Persist it atomically and activate the new selection only after the write succeeds. `parseThemeStore` returns `recovered: true` with a fresh built-in selection for invalid storage. For first launch without a file, pass `null`.
