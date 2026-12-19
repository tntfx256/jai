// Runs under the real Electron, started by browser-screenshot-electron.test.mjs. The agent driver takes pictures of a real page, through the
// real browser manager and view host: first with the tab in the holder window, which is never shown, then in the pane. It says what
// colour the pictures are at known places, and prints one RESULT line.
const { app, nativeImage } = require("electron");
const path = require("node:path");
const { startSite } = require(path.join(process.env.JAI_FIXTURES, "browser-site-server.cjs"));
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
const createHarness = require(path.join(process.env.JAI_FIXTURES, "browser-driver-harness.cjs"));
background.background();

/** The size of each picture, and the colour at each height asked for (the name of the one that is strong there). */
const look = (pictures, heights) =>
  (pictures ?? []).map((data) => {
    const image = nativeImage.createFromBuffer(Buffer.from(data, "base64"), { scaleFactor: 1 });
    const { width, height } = image.getSize();
    const pixels = image.toBitmap();
    const at = (y) => {
      const i = (y * width + Math.floor(width / 2)) * 4;
      const [blue, green, red] = pixels.subarray(i, i + 3);
      return ["blue", "green", "red"][[blue, green, red].indexOf(Math.max(blue, green, red))];
    };
    return { width, height, at: heights.filter((y) => y < height).map((y) => [y, at(y)]) };
  });

app.whenReady().then(async () => {
  const result = {};
  const site = await startSite();
  try {
    const h = createHarness({
      electron: require("electron"),
      site,
      browser: require("./browser.cjs"),
      driver: require("./driver.cjs"),
      host: require("./host.cjs"),
      background,
    });
    const tab = h.fresh();
    const page = (code) => tab.port.contents().executeJavaScript(code);
    const take = async (request, heights) => {
      await page("window.laidOut = 0");
      const started = Date.now();
      const { pictures, ...said } = await tab.call().screenshot(request);
      return {
        ...said,
        ms: Date.now() - started,
        looks: look(pictures, heights),
        laidOut: await page("window.laidOut"),
        scrollY: await page("scrollY"),
      };
    };
    await tab.call().open({ url: `${site.origin}/picture.html` });
    result.size = await page(
      "({ width: innerWidth, height: innerHeight, ratio: devicePixelRatio })",
    );
    result.hidden = await take({}, [10, 790]);
    result.full = await take({ full: true }, [10, 790, 810, 1590]);
    await page("scrollTo(0, 1900)");
    result.scrolled = await take({}, [10, 90, 110, 790]);

    await h.moveIntoPane(tab, { x: 20, y: 20, width: 500, height: 400 });
    await page("scrollTo(0, 0)");
    await h.wait(200);
    result.shown = await take({}, [10, 390]);
    result.shownFull = await take({ full: true }, [10, 390]);
    await h.moveOutOfPane();
    tab.release();
  } catch (error) {
    result.error = String((error && error.stack) || error);
  }
  site.close();
  console.log("RESULT " + JSON.stringify(result));
  app.exit(0);
});
