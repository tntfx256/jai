// Runs under the real Electron, started by browser-actions-electron.test.mjs. The agent driver's actions (click, type, fill, press)
// act on real pages of the local test site through the real browser manager and the real CDP session. It prints one RESULT line.
//
// Never takes the keyboard or shows a window: every window is a background window (electron-background.cjs), the app is never
// activated, and a view "shown in the pane" is moved into a window that is on screen but transparent and never in front.
const { app, session, dialog, BrowserWindow } = require("electron");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { startSite } = require(path.join(process.env.JAI_FIXTURES, "browser-site-server.cjs"));
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
const createHarness = require(path.join(process.env.JAI_FIXTURES, "browser-driver-harness.cjs"));

background.background();
void session;

// JAI_ONLY=form,stale runs only those scenarios: for working on one.
const want = (name) => !process.env.JAI_ONLY || process.env.JAI_ONLY.split(",").includes(name);
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** The number of the element with this role and a name that starts with `name`, in the text of a page. */
function ref(body, role, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?<!\\\\)\\[(\\d+) ${role} "${escaped}`).exec(body ?? "");
  if (!match) throw new Error(`no ${role} "${name}" in:\n${body}`);
  return Number(match[1]);
}

let current = "";
const T0 = Date.now();
app.whenReady().then(async () => {
  const result = { readyMs: Date.now() - T0 };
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
    const open = async (tab, page, origin = site.origin) => {
      current = page;
      return tab.call().open({ url: `${origin}/${page}` });
    };
    const timed = async (promise) => {
      const started = Date.now();
      const value = await promise;
      return { ...value, ms: Date.now() - started };
    };
    const inputSince = (index) =>
      h.commands.slice(index).filter((c) => c.method.startsWith("Input."));
    /** What the page says, read by the fixture itself (not by the driver). */
    const pageValue = (tab, expression) => tab.port.contents().executeJavaScript(expression);

    // 1. A form: typed, chosen, ticked, submitted. Refusals of what cannot be clicked. The covered and the disabled button.
    if (want("form")) {
      const tab = h.fresh();
      const page = await open(tab, "form.html");
      const r = { open: page.status };
      const name = ref(page.body, "textbox", "Name");
      const email = ref(page.body, "textbox", "Email");
      const country = ref(page.body, "combobox", "Country");
      const agree = ref(page.body, "checkbox", "I agree");
      const pro = ref(page.body, "radio", "Pro");
      const message = ref(page.body, "textbox", "Message");
      const send = ref(page.body, "button", "Send");
      const covered = ref(page.body, "button", "Covered button");
      const off = ref(page.body, "button", "Disabled one");
      const password = ref(page.body, "textbox", "Password");

      const before = h.commands.length;
      r.country = await timed(tab.call().click({ n: country }));
      r.countryInput = inputSince(before).length;
      r.covered = await timed(tab.call().click({ n: covered }));
      r.disabled = await timed(tab.call().click({ n: off }));
      r.coveredInput = inputSince(before).length;
      r.password = await timed(tab.call().type({ n: password, text: "hunter2" }));
      r.passwordValue = await pageValue(tab, "document.getElementById('pw').value");

      r.fill = await timed(
        tab.call().fill({
          fields: [
            { n: name, text: "Ada" },
            { n: email, text: "ada@example.com" },
          ],
        }),
      );
      r.select = await timed(tab.call().type({ n: country, text: "turkey" }));
      r.agree = await timed(tab.call().click({ n: agree }));
      r.pro = await timed(tab.call().click({ n: pro }));
      r.message = await timed(tab.call().type({ n: message, text: "Hello there" }));
      r.send = await timed(tab.call().click({ n: send }));
      r.log = await pageValue(tab, "document.getElementById('log').textContent");
      r.clicked = await pageValue(
        tab,
        "JSON.stringify({ agree: document.getElementById('agree').checked, country: document.getElementById('country').value })",
      );

      // fill + submit on a second page of the same kind: Enter in the last field submits the form.
      const second = h.fresh();
      const again = await open(second, "form.html");
      r.submit = await timed(
        second.call().fill({
          fields: [
            { n: ref(again.body, "textbox", "Name"), text: "Grace" },
            { n: ref(again.body, "textbox", "Email"), text: "grace@example.com" },
          ],
          submit: true,
        }),
      );
      r.submitLog = await pageValue(second, "document.getElementById('log').textContent");
      // type + submit
      const third = h.fresh();
      const pageThree = await open(third, "form.html");
      r.typeSubmit = await timed(
        third
          .call()
          .type({ n: ref(pageThree.body, "textbox", "Name"), text: "Linus", submit: true }),
      );
      r.typeSubmitLog = await pageValue(third, "document.getElementById('log').textContent");
      tab.release();
      second.release();
      third.release();
      result.form = r;
    }

    // 2. Lazy list: PageDown grows it, every time.
    if (want("lazy")) {
      const tab = h.fresh();
      const page = await open(tab, "lazy.html");
      const r = { open: page.status, presses: [] };
      const items = () => pageValue(tab, "document.querySelectorAll('li').length");
      r.before = await items();
      for (let i = 0; i < 4; i++) {
        const y = await pageValue(tab, "scrollY");
        const pressed = await timed(tab.call().press({ key: "PageDown" }));
        r.presses.push({
          outcome: pressed.outcome,
          status: pressed.status,
          bodyHead: String(pressed.body).slice(0, 160),
          ms: pressed.ms,
          items: await items(),
          scrolled: (await pageValue(tab, "scrollY")) - y,
        });
      }
      // End and Home work as plain keys.
      r.end = await timed(tab.call().press({ key: "End" }));
      r.endScrollY = await pageValue(tab, "scrollY");
      r.home = await timed(tab.call().press({ key: "Home" }));
      r.homeScrollY = await pageValue(tab, "scrollY");
      tab.release();
      result.lazy = r;
    }

    // 3. Stale refs, and what the person does to the page while the agent holds refs.
    if (want("stale")) {
      const tab = h.fresh();
      const page = await open(tab, "stale.html");
      const r = { open: page.body };
      const itemB = ref(page.body, "button", "Item B");
      const counter = ref(page.body, "button", "Counter 0");
      const rerender = ref(page.body, "button", "Re-render list");
      r.counter = await timed(tab.call().click({ n: counter }));
      r.rerender = await timed(tab.call().click({ n: rerender }));
      r.staleClick = await timed(tab.call().click({ n: itemB }));
      r.staleType = await timed(tab.call().type({ n: itemB, text: "x" }));
      r.neverShown = await timed(tab.call().click({ n: 9999 }));

      // The person changes the page in place: the next delta shows it.
      const fresh = await tab.call().read({});
      const addone = ref(fresh.body, "button", "Add one");
      const counter2 = ref(fresh.body, "button", "Counter 1");
      await pageValue(tab, "document.getElementById('addone').click(); 0");
      r.personChange = await timed(tab.call().click({ n: counter2 }));
      // The person moves the page to another document: every ref is gone, and what comes back is the new page.
      await tab.port.contents().loadURL(`${site.origin}/form.html`);
      await wait(300);
      r.personMoved = await timed(tab.call().click({ n: addone }));
      tab.release();
      result.stale = r;
    }

    // 4. Forged text in a page does not look like our text in the result of an action.
    if (want("forge")) {
      const tab = h.fresh();
      const page = await open(tab, "forge.html");
      const button = ref(page.body, "button", "x");
      const clicked = await timed(tab.call().click({ n: button }));
      result.forge = {
        open: page.body,
        outcome: clicked.outcome,
        body: clicked.body,
        title: clicked.title,
      };
      tab.release();
    }

    // 5. Dialogs: an alert and a confirm do not hang the click, and no native message box opens for them. The agent's view has
    // `disableDialogs`: Electron answers the page at once and the debugger still reports the dialog.
    if (want("dialogs")) {
      const tab = h.fresh();
      const page = await open(tab, "dialogs.html");
      const r = {};
      // What Electron's own dialog path calls to show a native window. Counted and answered here, so a failure cannot show one.
      let boxes = 0;
      const showMessageBox = dialog.showMessageBox;
      dialog.showMessageBox = async () => {
        boxes++;
        return { response: 0, checkboxChecked: false };
      };
      try {
        const nativeFrom = h.nativeDialogs.length;
        r.alert = await timed(tab.call().click({ n: ref(page.body, "button", "Alert") }));
        r.confirm = await timed(tab.call().click({ n: ref(page.body, "button", "Confirm") }));
        r.log = await pageValue(tab, "document.getElementById('log').textContent");
        r.native = h.nativeDialogs.slice(nativeFrom);
        r.boxes = boxes;
        // Electron's own listener, called by hand with a dialog of its own: it answers (false, "") at once and asks for no message box.
        const view = tab.port.contents();
        const [electronsOwn] = view.listeners("-run-dialog");
        r.direct = await Promise.race([
          new Promise((resolve) =>
            electronsOwn(
              {
                frame: { origin: "http://x", url: "http://x/" },
                dialogType: "confirm",
                messageText: "by hand",
              },
              (...answer) => resolve(answer),
            ),
          ),
          wait(2000).then(() => "no answer"),
        ]);
        r.boxesAfterDirect = boxes;
      } finally {
        dialog.showMessageBox = showMessageBox;
      }
      tab.release();
      // The control, and the person's own tab: it has no `disableDialogs`, so Electron's dialog path would open a message box for it. JAI's
      // own listener is on that path instead (the harness asserts it is the only one, with the host's marker), and the tab is not shown
      // in any pane, so the manager answers a page's confirm() quietly: false, at once, with nothing drawn and no message box. The
      // recorder sees the dialog arrive, so "suppressed" on the agent's two means something.
      r.control = { hooks: { ...h.hooks } };
      if (h.hooks.unknown === 0) {
        let controlBoxes = 0;
        const realBox = dialog.showMessageBox;
        dialog.showMessageBox = async () => {
          controlBoxes++;
          return { response: 0, checkboxChecked: false };
        };
        try {
          h.manager.openUrl("person-dialogs", `${site.origin}/blank.html`);
          // The first load of a link from the chat holds a dialog for the pane: wait for it to end, so the dialog has the ordinary rule.
          await h.until(() => {
            const state = h.manager.state("person-dialogs", "user");
            return state?.page === "page" && !state.loading;
          }, 5000);
          const mine = h.manager.viewOf("person-dialogs", "user").webContents;
          const before = h.pageDialogs.length;
          const drawnBefore = h.events.filter((e) => e.type === "dialog").length;
          const asked = Date.now();
          r.control.answer = await Promise.race([
            mine.executeJavaScript("confirm('control: own tab')"),
            wait(3000).then(() => "timeout"),
          ]);
          r.control.ms = Date.now() - asked;
          r.control.reached = h.pageDialogs.slice(before);
          r.control.drawn = h.events.filter((e) => e.type === "dialog").length - drawnBefore;
          r.control.boxes = controlBoxes;
          // After the person's view was made: what the harness found on it.
          r.control.hooksAfter = { ...h.hooks };
          h.manager.close("person-dialogs");
        } finally {
          dialog.showMessageBox = realBox;
        }
      }
      result.dialogs = r;
    }

    // 6. File choosers: a file input is refused; a button that opens a chooser is intercepted, also after a cross-site navigation.
    if (want("files")) {
      const tab = h.fresh();
      const page = await open(tab, "files.html");
      const r = { open: page.body };
      const before = h.commands.length;
      r.fileInput = await timed(tab.call().click({ n: ref(page.body, "button", "Attach a file") }));
      r.fileInputInput = inputSince(before).length;
      r.opener = await timed(tab.call().click({ n: ref(page.body, "button", "Open the chooser") }));
      r.answers = await pageValue(tab, "1 + 1");
      // The page on another site: a new process, and the interception holds there too.
      const cross = await open(tab, "files.html", site.cross);
      r.cross = cross.url;
      r.crossOpener = await timed(
        tab.call().click({ n: ref(cross.body, "button", "Open the chooser") }),
      );
      r.crossAnswers = await pageValue(tab, "1 + 1");
      tab.release();
      result.files = r;
    }

    // 7. window.print(): under Electron 45.5 an unguarded call freezes the renderer and starts the print machinery.
    if (want("print")) {
      const tab = h.fresh();
      const page = await open(tab, "print.html");
      const r = {};
      r.click = await timed(tab.call().click({ n: ref(page.body, "button", "Print this page") }));
      r.log = await pageValue(tab, "document.getElementById('log').textContent");
      r.read = await timed(tab.call().read({}));
      const dataDir = app.getPath("userData");
      const processes = execFileSync("ps", ["-axo", "command"], { encoding: "utf8" })
        .split("\n")
        .filter((line) => line.includes(dataDir) && /printing|PrintBackend|printtool/i.test(line));
      r.printProcesses = processes.length;
      tab.release();
      result.print = r;
    }

    // 8. Typing into a rich-text field, and clearing a field.
    if (want("contenteditable")) {
      const tab = h.fresh();
      const page = await open(tab, "contenteditable.html");
      const r = { open: page.body };
      const notes = ref(page.body, "textbox", "Notes");
      const plain = ref(page.body, "textbox", "Plain notes");
      r.typed = await timed(tab.call().type({ n: notes, text: "Hello rich world" }));
      r.text = await pageValue(tab, "document.getElementById('editor').textContent");
      r.count = await pageValue(tab, "document.getElementById('count').textContent");
      r.plain = await timed(tab.call().type({ n: plain, text: "plain" }));
      r.plainText = await pageValue(tab, "document.getElementById('plain').textContent");
      r.cleared = await timed(tab.call().type({ n: notes, text: "" }));
      r.clearedText = await pageValue(tab, "document.getElementById('editor').textContent");
      tab.release();
      result.contenteditable = r;
    }

    // 8b. A combobox drawn as a div around an input: typing goes to the input inside it, and an option it then offers is chosen with a
    // click. A box with two inputs is refused: which one was meant isn't known.
    if (want("combobox")) {
      const tab = h.fresh();
      const page = await open(tab, "combobox.html");
      const r = { open: page.body };
      const company = ref(page.body, "combobox", "Company");
      const range = ref(page.body, "combobox", "Date range");
      r.typed = await timed(tab.call().type({ n: company, text: "confid" }));
      r.value = await pageValue(tab, "document.getElementById('company-input').value");
      r.focused = await pageValue(tab, "document.activeElement.id");
      r.option = /\[(\d+) option "Confidential client"/.exec(r.typed.body ?? "")?.[1] ?? null;
      if (r.option) {
        r.chose = await timed(tab.call().click({ n: Number(r.option) }));
        r.chosen = await pageValue(tab, "document.getElementById('chosen').textContent");
      }
      r.range = await timed(tab.call().type({ n: range, text: "2026" }));
      const secret = ref(page.body, "combobox", "Secret");
      const show = ref(page.body, "button", "Show it");
      const pick = ref(page.body, "button", "Pick");
      const plan = ref(page.body, "combobox", "Plan");
      r.secretBody = /\[\d+ combobox "Secret"[^\]]*\]/.exec(page.body)?.[0] ?? null;
      r.shown = await timed(tab.call().click({ n: show }));
      r.secret = await timed(tab.call().type({ n: secret, text: "agent-3" }));
      r.secretValue = await pageValue(tab, "document.getElementById('secret').value");
      r.pick = await timed(tab.call().type({ n: pick, text: "sneak" }));
      r.sneakValue = await pageValue(tab, "document.getElementById('sneak').value");
      r.plan = await timed(tab.call().type({ n: plan, text: "Pro" }));
      r.planValue = await pageValue(tab, "document.getElementById('plan-input').value");
      r.rangeValues = await pageValue(
        tab,
        "document.getElementById('from').value + '|' + document.getElementById('to').value",
      );
      tab.release();
      result.combobox = r;
    }

    // 9. Passwords: refused before and after the page's own button turns them into text fields; a plain field is cleared and filled.
    if (want("password")) {
      const tab = h.fresh();
      const page = await open(tab, "password.html");
      const secrets = ["hunter2", "correct horse", "1234", "swordfish"];
      const r = { open: page.body };
      const results = [page];
      const ids = {
        password: ref(page.body, "textbox", "Password"),
        newPassword: ref(page.body, "textbox", "New password"),
        pin: ref(page.body, "textbox", "PIN"),
        recovery: ref(page.body, "textbox", "Recovery code"),
        nick: ref(page.body, "textbox", "Nickname"),
        toggle: ref(page.body, "button", "Show password"),
      };
      r.before = {};
      for (const key of ["password", "newPassword", "pin", "recovery"]) {
        r.before[key] = await timed(tab.call().type({ n: ids[key], text: "typed-by-agent" }));
        results.push(r.before[key]);
      }
      r.toggle = await timed(tab.call().click({ n: ids.toggle }));
      results.push(r.toggle);
      r.shown = await pageValue(
        tab,
        "[...document.querySelectorAll('input')].map((i) => i.type + ':' + i.value).join(' ')",
      );
      r.after = {};
      for (const key of ["password", "recovery"]) {
        r.after[key] = await timed(tab.call().type({ n: ids[key], text: "typed-by-agent" }));
        results.push(r.after[key]);
      }
      r.values = await pageValue(
        tab,
        "[...document.querySelectorAll('input')].map((i) => i.value).join('|')",
      );
      // The nickname is an ordinary field: cleared, then filled.
      r.clear = await timed(tab.call().type({ n: ids.nick, text: "" }));
      r.cleared = await pageValue(tab, "document.getElementById('nick').value");
      r.nick = await timed(tab.call().type({ n: ids.nick, text: "trinity" }));
      r.nickValue = await pageValue(tab, "document.getElementById('nick').value");
      results.push(r.clear, r.nick);
      // A field that became a password after the agent last read the page (the snapshot says nothing): the page-side check refuses it,
      // and it stays refused once the page makes it a text field again.
      await pageValue(tab, "document.getElementById('nick').type = 'password'; 0");
      r.disguised = await timed(tab.call().type({ n: ids.nick, text: "typed-by-agent" }));
      await pageValue(tab, "document.getElementById('nick').type = 'text'; 0");
      r.disguisedAgain = await timed(tab.call().type({ n: ids.nick, text: "typed-by-agent" }));
      r.disguisedValue = await pageValue(tab, "document.getElementById('nick').value");
      results.push(r.disguised, r.disguisedAgain);
      const everything = JSON.stringify(results);
      r.leaked = secrets.filter((s) => everything.includes(s));
      tab.release();
      result.password = r;
    }

    // 10. The focus: a field that moves the focus when it gets it is not typed into.
    if (want("steal")) {
      const tab = h.fresh();
      const page = await open(tab, "steal.html");
      const before = h.commands.length;
      const typed = await timed(
        tab.call().type({ n: ref(page.body, "textbox", "Thief"), text: "abc" }),
      );
      result.steal = {
        typed,
        values: await pageValue(
          tab,
          "document.getElementById('a').value + '|' + document.getElementById('b').value",
        ),
        input: inputSince(before).length,
      };
      tab.release();
    }

    // 11. Stopping: a call stopped while the page settles sends nothing more; one stopped before it starts sends nothing at all.
    if (want("abort")) {
      const tab = h.fresh();
      const page = await open(tab, "late.html");
      const fetchButton = ref(page.body, "button", "Fetch in 1200ms");
      const controller = new AbortController();
      let atAbort = -1;
      setTimeout(() => {
        atAbort = h.commands.length;
        controller.abort();
      }, 700);
      const started = Date.now();
      const outcome = await tab
        .call(controller.signal)
        .click({ n: fetchButton })
        .then(
          () => "returned",
          (error) => String((error && error.name) || error),
        );
      const ms = Date.now() - started;
      await wait(1500);
      const sentAfterAbort = h.commands.length - atAbort;
      const preAborted = new AbortController();
      preAborted.abort();
      const marker = h.commands.length;
      const second = await tab
        .call(preAborted.signal)
        .click({ n: fetchButton })
        .then(
          () => "returned",
          (error) => String((error && error.name) || error),
        );
      result.abort = {
        outcome,
        ms,
        sentAfterAbort,
        atAbort,
        second,
        sentWhenPreAborted: h.commands.length - marker,
      };
      tab.release();
    }

    // 13. Disabled by an ancestor: a fieldset disables its controls and a disabled optgroup its options, without their own flag.
    if (want("disabled")) {
      const tab = h.fresh();
      const page = await open(tab, "disabled.html");
      const before = h.commands.length;
      const r = { open: page.body };
      r.button = await timed(
        tab.call().click({ n: ref(page.body, "button", "Button in fieldset") }),
      );
      r.input = await timed(
        tab.call().type({ n: ref(page.body, "textbox", "In fieldset"), text: "x" }),
      );
      const country = ref(page.body, "combobox", "Country");
      r.peru = await timed(tab.call().type({ n: country, text: "Peru" }));
      r.valueAfterPeru = await pageValue(tab, "document.getElementById('s').value");
      r.austria = await timed(tab.call().type({ n: country, text: "austria" }));
      r.input_events = inputSince(before).length;
      tab.release();
      result.disabled = r;
    }

    // 12. The page shown in a pane, laid out at the pane's size and unscaled: a click lands on the element it was meant for, also while
    // the pane is resized, after the page is hidden again, and in a holder that is larger than 1280x800.
    if (want("scaled")) {
      const tab = h.fresh();
      const page = await open(tab, "grid.html");
      const n = (name) => ref(page.body, "button", name);
      const log = () => pageValue(tab, "document.getElementById('log').textContent");
      const size = () => pageValue(tab, "[innerWidth, innerHeight].join('x')");
      const r = { open: page.status };
      r.defaultViewport = await size();
      const before = h.commands.length;
      await h.moveIntoPane(tab, { x: 600, y: 60, width: 1000, height: 700 });
      r.overridesSent = h.commands
        .slice(before)
        .filter((c) => c.method === "Emulation.setDeviceMetricsOverride")
        .map((c) => c.params);
      r.viewport = await size();
      r.five = await timed(tab.call().click({ n: n("Five") }));
      r.afterFive = await log();
      r.one = await timed(tab.call().click({ n: n("One") }));
      r.nine = await timed(tab.call().click({ n: n("Nine") }));
      r.afterNine = await log();
      // The still of the page on show: the pane's size, with the page in it (not one corner of it).
      await wait(300);
      const still = await h.manager.still(tab.chat, "agent");
      const image = still && require("electron").nativeImage.createFromDataURL(still);
      r.still = image && {
        size: image.getSize(),
        scale: require("electron").screen.getPrimaryDisplay().scaleFactor,
        ...(() => {
          // The page is white with grey buttons and black text: some of the bottom right is not white (the log is at the bottom left; the
          // buttons spread across), and the right edge of the still is the page's background, not a missing part.
          const bitmap = image.toBitmap();
          const { width, height } = image.getSize();
          let dark = 0;
          for (let i = 0; i < bitmap.length; i += 4)
            if (bitmap[i] < 200 && bitmap[i + 1] < 200 && bitmap[i + 2] < 200) dark++;
          return { dark, pixels: width * height };
        })(),
      };
      // The pane is resized while a click is on its way: the click is sent whole, at one point, and the page is laid out at the new size
      // after it.
      const marker = h.commands.length;
      const clicking = tab.call().click({ n: n("Three") });
      const resizing = h.moveIntoPane(tab, { x: 600, y: 60, width: 960, height: 640 });
      await Promise.all([clicking, resizing]);
      r.afterThree = await log();
      r.mouse = h.commands
        .slice(marker)
        .filter((c) => c.method === "Input.dispatchMouseEvent")
        .map((c) => [c.params.type, Math.round(c.params.x), Math.round(c.params.y)]);
      r.overrides = h.commands
        .slice(marker)
        .filter((c) => c.method === "Emulation.setDeviceMetricsOverride")
        .map((c) => [c.params.width, c.params.height, c.params.scale]);
      r.afterResize = await size();
      r.seven = await timed(tab.call().click({ n: n("Seven") }));
      // A ref read before the resize still names its element, and a read of the page still reads it.
      r.read = await timed(tab.call().read({}));
      await h.moveOutOfPane();
      r.hiddenViewport = await size();
      r.eight = await timed(tab.call().click({ n: n("Eight") }));
      r.final = await log();
      // A view larger than 1280x800 in the holder: it paints whole, and its capture is not cut off or white.
      const bigBefore = h.commands.length;
      await h.moveIntoPane(tab, { x: 0, y: 0, width: 1500, height: 900 });
      await h.moveOutOfPane();
      await wait(300);
      const view = h.manager.viewOf(tab.chat, "agent");
      const holderImage = await view.webContents.capturePage();
      const holderSize = holderImage.getSize();
      const holderBitmap = holderImage.toBitmap();
      let darkInLog = 0;
      // The log text is at y 760, below the old 800 row?? no: inside it; the bottom rows of a 900 high page are white, the right part
      // beyond 1280 is white too: what proves it is not clipped is the size of the capture and the page's text at y 760..780.
      for (let y = 755 * (holderSize.height / 900); y < 785 * (holderSize.height / 900); y++)
        for (let x = 0; x < holderSize.width / 2; x++) {
          const at = (Math.floor(y) * holderSize.width + x) * 4;
          if (holderBitmap[at] < 120) darkInLog++;
        }
      r.holder = {
        size: holderSize,
        contentSize: BrowserWindow.getAllWindows()
          .filter((w) => !w.isVisible())
          .map((w) => w.getContentSize()),
        bounds: view.getBounds(),
        darkInLog,
        overridesAfter: h.commands
          .slice(bigBefore)
          .filter((c) => c.method === "Emulation.setDeviceMetricsOverride")
          .map((c) => [c.params.width, c.params.height]),
        viewport: await size(),
      };
      tab.release();
      result.scaled = r;
    }

    // 14. Pop-ups and new windows: a link with target=_blank, window.open, a pop-up from a timer, window.open with no address and a
    // form that POSTs into a new window. The page loads in the agent's tab (or, for the last two, does not), no window or view is
    // made, and the next outcome says what happened to the page in the agent's own words.
    if (want("popups")) {
      const tab = h.fresh();
      const contents = () => tab.port.contents();
      const r = {};
      const windows = () => BrowserWindow.getAllWindows().length;
      const posts = () => site.requests.filter((q) => q.method === "POST").length;
      const first = await open(tab, "popup.html");
      r.page = first.body;
      r.before = { windows: windows(), views: h.manager.liveViews() };
      const eventsFrom = h.events.length;
      const postsBefore = posts();

      // A link to a new tab: the page loads here, with a full snapshot, and the refs of the page it replaced are gone.
      r.blank = await timed(tab.call().click({ n: ref(first.body, "link", "Open in new tab") }));
      r.blankOldRef = await timed(
        tab.call().click({ n: ref(first.body, "button", 'window.open"') }),
      );

      // window.open from a click.
      const second = await open(tab, "popup.html");
      r.winopen = await timed(tab.call().click({ n: ref(second.body, "button", 'window.open"') }));

      // window.open from a timer: after the click returned, so the next call says it.
      const third = await open(tab, "popup.html");
      r.timedClick = await timed(
        tab.call().click({ n: ref(third.body, "button", "window.open in 1.5 seconds") }),
      );
      r.timedUrlAtClick = contents().getURL();
      r.timedLoaded = await h.until(
        () => contents().getURL().endsWith("/grid.html") && !contents().isLoading(),
        8000,
      );
      r.timedRead = await timed(tab.call().read({}));
      r.timedReadAgain = await timed(tab.call().read({}));

      // window.open() with no address: blocked, the page stays and its refs hold. A form that POSTs into a new window: refused.
      const fourth = await open(tab, "popup.html");
      r.fourth = fourth.body;
      r.noAddress = await timed(
        tab.call().click({ n: ref(fourth.body, "button", "window.open with no address") }),
      );
      r.noAddressUrl = contents().getURL();
      r.post = await timed(
        tab.call().click({ n: ref(fourth.body, "button", "Send by POST to a new window") }),
      );
      await wait(800);
      r.postUrl = contents().getURL();
      r.postRead = await timed(tab.call().read({}));
      r.posts = posts() - postsBefore;
      r.after = { windows: windows(), views: h.manager.liveViews() };
      r.paneNotices = h.events
        .slice(eventsFrom)
        .filter((event) => event.type === "notice")
        .map((event) => [event.owner, event.kind, event.text]);
      tab.release();
      result.popups = r;
    }

    // 15. prompt(): Electron does not support it (the page gets an exception). The click returns, the page goes on, and no native window
    // is asked for: the recorder sees no dialog, and `dialog.showMessageBox` (stubbed, as in the dialogs scenario) is never called.
    if (want("prompt")) {
      const tab = h.fresh();
      const page = await open(tab, "dialogs.html");
      const r = {};
      let boxes = 0;
      const showMessageBox = dialog.showMessageBox;
      dialog.showMessageBox = async () => {
        boxes++;
        return { response: 0, checkboxChecked: false };
      };
      try {
        const nativeFrom = h.nativeDialogs.length;
        await pageValue(
          tab,
          "window.__errors = []; addEventListener('error', (e) => window.__errors.push(String(e.message))); 0",
        );
        r.click = await timed(tab.call().click({ n: ref(page.body, "button", "Prompt") }));
        r.log = await pageValue(tab, "document.getElementById('log').textContent");
        r.uncaught = await pageValue(tab, "JSON.stringify(window.__errors)");
        r.native = h.nativeDialogs.slice(nativeFrom);
        r.boxes = boxes;
        r.read = await timed(tab.call().read({}));
        r.alert = await timed(tab.call().click({ n: ref(page.body, "button", "Alert") }));
      } finally {
        dialog.showMessageBox = showMessageBox;
      }
      tab.release();
      result.prompt = r;
    }

    result.scenariosMs = Date.now() - T0 - result.readyMs;
    result.commandsTotal = h.commands.length;
    result.runtimeEnable = h.commands.some((c) => c.method === "Runtime.enable");
  } catch (error) {
    result.error = `while on ${current}: ` + String((error && error.stack) || error);
  }
  site.close();
  console.log("RESULT " + JSON.stringify(result));
  app.exit(0);
});
