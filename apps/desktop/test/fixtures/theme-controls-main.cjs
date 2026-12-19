const { app } = require("electron");
const path = require("node:path");
const { background, backgroundWindow } = require(
  path.join(process.env.JAI_FIXTURES, "electron-background.cjs"),
);
background();
app.whenReady().then(async () => {
  const result = { cases: [] };
  const window = backgroundWindow(
    { width: 700, height: 500, webPreferences: { backgroundThrottling: false } },
    { onScreen: false },
  );
  const web = window.webContents;
  const evaluate = (source) => web.executeJavaScript(source);
  try {
    await window.loadFile(path.join(process.env.JAI_THEME_PAGE, "index.html"));
    await evaluate(`new Promise((resolve, reject) => {
      const deadline = Date.now() + 5000;
      const check = () => document.querySelector('.cm-gutters') ? resolve() : Date.now() > deadline ? reject(new Error('Editor gutter unavailable')) : setTimeout(check, 25);
      check();
    })`);
    web.debugger.attach("1.3");
    await web.debugger.sendCommand("DOM.enable");
    await web.debugger.sendCommand("CSS.enable");
    const doc = await web.debugger.sendCommand("DOM.getDocument");
    const { nodeId } = await web.debugger.sendCommand("DOM.querySelector", {
      nodeId: doc.root.nodeId,
      selector: "#danger",
    });
    const pseudo = (states) =>
      web.debugger.sendCommand("CSS.forcePseudoState", { nodeId, forcedPseudoClasses: states });
    for (const [mode, custom] of [
      ["light", false],
      ["dark", false],
      ["dark", true],
    ]) {
      await evaluate(`applyPalette(${JSON.stringify(mode)},${custom},false)`);
      await pseudo([]);
      const normal = await evaluate('colors("danger")');
      await pseudo(["hover"]);
      const hover = await evaluate('colors("danger")');
      await pseudo(["focus-visible"]);
      const focus = await evaluate('colors("danger")');
      result.cases.push({
        mode,
        custom,
        normal,
        hover,
        focus,
        mic: await evaluate('colors("mic")'),
        gutter: await evaluate('colors("gutter")'),
        editorGutter: await evaluate('colors("editorGutter")'),
      });
    }
    await pseudo([]);
    await evaluate(
      'document.getElementById("root").tabIndex=-1; document.getElementById("root").focus()',
    );
    await web.debugger.sendCommand("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "Tab",
      code: "Tab",
      windowsVirtualKeyCode: 9,
    });
    await web.debugger.sendCommand("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "Tab",
      code: "Tab",
      windowsVirtualKeyCode: 9,
    });
    result.keyboard = await evaluate(
      '({active:document.activeElement?.id,focus:colors("danger")})',
    );
    await web.debugger.sendCommand("Emulation.setEmulatedMedia", {
      features: [{ name: "forced-colors", value: "active" }],
    });
    await evaluate(
      "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))",
    );
    result.accessible = await evaluate(
      "({themeId:document.documentElement.dataset.themeId??null})",
    );
    await web.debugger.sendCommand("Emulation.setEmulatedMedia", {
      features: [{ name: "forced-colors", value: "none" }],
    });
    await evaluate(
      "new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))",
    );
    result.restored = await evaluate("({themeId:document.documentElement.dataset.themeId??null})");
  } catch (error) {
    result.error = String(error?.stack || error);
  }
  window.destroy();
  console.log("RESULT " + JSON.stringify(result));
  app.exit(result.error ? 1 : 0);
});
