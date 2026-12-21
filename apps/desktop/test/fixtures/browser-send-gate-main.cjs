// Runs under the real Electron, started by browser-send-gate-electron.test.mjs. The send gate on a real page (browser-site/send-gate.html:
// a mail compose box, a chat box, a document editor, a search form and a contact form), through the real browser manager, CDP session,
// accessibility tree and page checks: what would send asks the gate and is held, the rest goes on without asking. The page's own log
// (`window.sent`) says what was sent. It prints one RESULT line. Never takes the keyboard or shows a window (electron-background.cjs).
const { app } = require("electron");
const path = require("node:path");
const { startSite } = require(path.join(process.env.JAI_FIXTURES, "browser-site-server.cjs"));
const background = require(path.join(process.env.JAI_FIXTURES, "electron-background.cjs"));
const createHarness = require(path.join(process.env.JAI_FIXTURES, "browser-driver-harness.cjs"));

background.background();

/** The number of the element with this role and a name that starts with `name`, in the text of a page. */
function ref(body, role, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`(?<!\\\\)\\[(\\d+) ${role} "${escaped}`).exec(body ?? "");
  if (!match) throw new Error(`no ${role} "${name}" in:\n${body}`);
  return Number(match[1]);
}

let current = "";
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
    const asked = [];
    const held = (request) => {
      asked.push(request);
      return { held: "the user is asked" };
    };
    const allow = (request) => {
      asked.push(request);
      return { allowed: true, approvalId: "fixture" };
    };
    const gated = (gate) => tab.call(new AbortController().signal, gate);
    const sent = () => tab.port.contents().executeJavaScript("window.sent.slice()");
    const step = async (name, run) => {
      current = name;
      const before = asked.length;
      const r = await run();
      result[name] = {
        outcome: r.outcome,
        isError: r.isError === true,
        asked: asked.slice(before),
        sent: await sent(),
      };
    };

    current = "open";
    const page = await gated(held).open({ url: `${site.origin}/send-gate.html` });
    const body = page.body;
    const send = ref(body, "button", "Send");
    const chat = ref(body, "textbox", "Write something");
    const doc = ref(body, "textbox", "Document");
    const search = ref(body, "searchbox", "Search");
    const name = ref(body, "textbox", "Your name");

    await step("mailHeld", () => gated(held).click({ n: send }));
    await step("mailAllowed", () => gated(allow).click({ n: send }));
    await step("chatEnterHeld", () => gated(held).type({ n: chat, text: "hi", submit: true }));
    result.chatValue = await tab.port
      .contents()
      .executeJavaScript("document.getElementById('chat').value");
    await step("chatPressHeld", () => gated(held).press({ key: "Enter" }));
    await step("docEnter", () => gated(held).type({ n: doc, text: "line", submit: true }));
    await step("searchEnter", () => gated(held).type({ n: search, text: "jai", submit: true }));
    await step("contactEnterHeld", () => gated(held).type({ n: name, text: "Ada", submit: true }));
    await tab.port.contents().executeJavaScript("document.getElementById('send').focus()");
    await step("focusedSendHeld", () => gated(held).press({ key: "Enter" }));

    // What the review found: upload on a Send control, Schedule send, a chat in a shadow root, a field whose text begins with a send
    // word, and a search box named for messages.
    const again = (await gated(held).read({})).body;
    const schedule = ref(again, "menuitem", "Schedule send");
    const shadow = ref(again, "textbox", "Type here");
    const subject = ref(again, "textbox", "Subject");
    const msgsearch = ref(again, "textbox", "Search messages");
    await step("uploadHeld", () => gated(held).upload({ n: send, files: [__filename] }));
    await step("scheduleHeld", () => gated(held).click({ n: schedule }));
    await step("shadowEnterHeld", () => gated(held).type({ n: shadow, text: "hi", submit: true }));
    await step("subjectTyped", () => gated(held).type({ n: subject, text: "Send the slides" }));
    await step("subjectClick", () => gated(held).click({ n: subject }));
    await step("searchMessages", () =>
      gated(held).type({ n: msgsearch, text: "invoice", submit: true }),
    );
    // A chat composer marked as a combobox (an @-mention box), with Send beside it: held.
    const composer = ref(again, "combobox", "Write to Ada");
    await step("comboboxHeld", () => gated(held).type({ n: composer, text: "hi", submit: true }));

    tab.release();
  } catch (error) {
    result.error = `while on ${current}: ` + String((error && error.stack) || error);
  }
  site.close();
  console.log("RESULT " + JSON.stringify(result));
  app.exit(0);
});
