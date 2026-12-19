// Run by build-tray-icons.mjs under Electron: draws the icons offscreen and writes the PNGs to tray-icons/.
const { app } = require("electron");
const { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// A run never takes the keyboard, shows a window or puts an icon in the Dock (test/electron-background.test.mjs).
const { background, backgroundWindow } = require(
  path.join(__dirname, "../test/fixtures/electron-background.cjs"),
);
background();

const desktop = path.join(__dirname, "..");
const svg = readFileSync(path.join(desktop, "renderer/src/bird.svg"), "utf8");
const bird = /<path\s+d="([^"]+)"/.exec(svg)?.[1];
if (!bird) throw new Error("bird.svg has no path");
const stroke = 72;
const inner = `<path d="${bird}" fill="none" stroke-width="${stroke}" stroke-linecap="round" stroke-linejoin="round"/>`;
const forms = {
  jaiTemplate: (
    px,
  ) => `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="-32 -32 1064 1064">
    <mask id="m" maskUnits="userSpaceOnUse" x="-32" y="-32" width="1064" height="1064">
      <rect x="-32" y="-32" width="1064" height="1064" fill="#fff"/>
      <g transform="translate(500 500) scale(0.72) translate(-500 -500)" stroke="#000">${inner}</g>
    </mask>
    <rect x="-32" y="-32" width="1064" height="1064" rx="260" fill="#000" mask="url(#m)"/></svg>`,
  "jai-ghostTemplate": (px) =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="-44 -44 1088 1088"><g stroke="#000">${inner}</g></svg>`,
};

const scratch = mkdtempSync(path.join(os.tmpdir(), "jai-tray-"));
let win;
async function render(form, px) {
  win ??= backgroundWindow({
    width: 36,
    height: 36,
    useContentSize: true,
    frame: false,
    transparent: true,
    hasShadow: false,
    webPreferences: { offscreen: true },
  });
  win.setContentSize(px, px);
  const html = `<!doctype html><style>html,body{margin:0;background:transparent;overflow:hidden}svg{display:block}</style>${forms[form](px)}`;
  const page = path.join(scratch, `${form}-${px}.html`);
  writeFileSync(page, html);
  await win.loadFile(page);
  await new Promise((r) => setTimeout(r, 400));
  return win.webContents.capturePage({ x: 0, y: 0, width: px, height: px });
}

app
  .whenReady()
  .then(async () => {
    const out = path.join(desktop, "tray-icons");
    mkdirSync(out, { recursive: true });
    for (const form of Object.keys(forms))
      for (const [px, suffix] of [
        [18, ""],
        [36, "@2x"],
      ]) {
        const image = await render(form, px);
        const size = image.getSize();
        const bitmap = image.toBitmap();
        let clear = 0,
          solid = 0;
        for (let i = 3; i < bitmap.length; i += 4)
          if (bitmap[i] === 0) clear++;
          else solid++;
        if (size.width !== px || clear === 0 || solid === 0)
          throw new Error(`${form}${suffix}: ${size.width}px, ${clear} clear, ${solid} drawn`);
        writeFileSync(path.join(out, `${form}${suffix}.png`), image.toPNG());
        console.log(`${form}${suffix}.png ${size.width}x${size.height}, ${solid} drawn pixels`);
      }
    win?.destroy();
    rmSync(scratch, { recursive: true, force: true });
    app.quit();
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
