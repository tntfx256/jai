/**
 * The code that runs inside the page for the actions: each is a function declaration as text, called with `this` set to the node a ref
 * names (`Runtime.callFunctionOn` on an object resolved in the driver's isolated world, so the page's own scripts cannot see or change
 * it). They only look and prepare; the page is clicked and typed into by input events from outside (`Input.*`), which are trusted
 * events like a person's.
 *
 * Everything a function returns is plain data. Strings the page wrote (a tag, an id, a label) come back raw and are quoted by the
 * driver before they reach the model.
 *
 * The leading comment of each function (`jai:...`) is its name: tests that fake the page tell them apart by it.
 */

/**
 * A field's name or id that says it takes a password, with its words apart (`userPwd` is read as `user_pwd`): one a person turned into plain
 * text to look at it is still one.
 */
export const PASSWORD_NAME =
  /passw|pass_?(?:code|phrase)|pswd|pwd\d*(?:[^a-z]|$)|(?:^|[^a-z]|user)(?:pass|psw)\d*(?:$|[^a-z](?:confirm|again|repeat|new|old|\d))/;
/** Whether a field's name or id says it takes a password (PASSWORD_NAME). */
export const saysPassword = (name: string): boolean =>
  PASSWORD_NAME.test(name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase());

/** Whether the element holds a secret: 1a's rule (a password input, a field that says it takes a password, a masked value, a name or id that says password), plus a field styled to mask its text. */
const SECRET = String.raw`
  function secret(el) {
    var type = el.localName === "input" ? String(el.type || "").toLowerCase() : "";
    var autocomplete = String(el.getAttribute("autocomplete") || "").toLowerCase();
    var masking = getComputedStyle(el).webkitTextSecurity;
    var says = function (name) {
      return (
        el.localName === "input" &&
        ${PASSWORD_NAME}.test(String(el.getAttribute(name) || "").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase())
      );
    };
    return (
      says("name") ||
      says("id") ||
      type === "password" ||
      /(^|\s)(current|new)-password(\s|$)/.test(autocomplete) ||
      /^•+$/.test(String(el.value || "")) ||
      (masking !== undefined && masking !== "none")
    );
  }`;

/** The element that has the focus, looking through shadow roots. */
const ACTIVE = String.raw`
  function active(el) {
    var node = el.ownerDocument.activeElement;
    while (node && node.shadowRoot && node.shadowRoot.activeElement) node = node.shadowRoot.activeElement;
    return node;
  }`;

/** The input types whose click opens a native picker. */
const PICKER_TYPES = '["date", "time", "datetime-local", "month", "week"]';

/**
 * What an element must be before it is clicked, wherever it is: there, not a select, an option or a file input, not a colour or date
 * picker, visible, enabled. Returns `{ ok: false, reason }` when it is not; leaves `el` (the element) for what follows.
 */
const CLICK_CHECKS = String.raw`
  var PICKERS = ${PICKER_TYPES};
  var el = this;
  if (!el || el.nodeType !== 1 || !el.isConnected) return { ok: false, reason: "gone" };
  var tag = el.localName;
  var type = tag === "input" ? String(el.type || "").toLowerCase() : "";
  if (tag === "select") return { ok: false, reason: "select" };
  if (tag === "option" || tag === "optgroup") return { ok: false, reason: "option" };
  if (type === "file") {
    var folder = { ok: false, reason: "file" };
    if (el.getAttribute("webkitdirectory") !== null) folder.directory = true;
    return folder;
  }
  // A colour or date-family input opens a native picker when it is clicked.
  if (type === "color" || PICKERS.indexOf(type) >= 0) return { ok: false, reason: "unsupported-input", what: type };
  if (!el.checkVisibility({ checkVisibilityCSS: true })) return { ok: false, reason: "not-visible" };
  if (el.matches(":disabled") || el.getAttribute("aria-disabled") === "true")
    return { ok: false, reason: "disabled" };`;

/**
 * Whether a click on the element that is on top at the point (`hit`) lands on `el`, the element to click (null when `hit` is in
 * another frame than `el`, so it never does). Returns null when it does, else `{ ok: false, reason }`: select, file or
 * unsupported-input (what is on top opens a native panel: a select or picker inside the element, or a card that holds one), or covered
 * (`by` is what covers it, as `tag#id "text"`).
 */
const JUDGE = String.raw`
  function judge(el, hit) {
    var PICKERS = ${PICKER_TYPES};
    // What is on top may be a select or a picker inside the element (a card that holds one): clicking it opens a native menu.
    if (hit && hit !== el) {
      var under = hit.closest ? hit.closest("select") || hit : hit;
      var underType = under.localName === "input" ? String(under.type || "").toLowerCase() : "";
      if (under.localName === "select") return { ok: false, reason: "select" };
      if (underType === "file") {
        var folderUnder = { ok: false, reason: "file" };
        if (under.getAttribute && under.getAttribute("webkitdirectory") !== null) folderUnder.directory = true;
        return folderUnder;
      }
      if (underType === "color" || PICKERS.indexOf(underType) >= 0)
        return { ok: false, reason: "unsupported-input", what: underType };
    }
    // A checkbox or radio is often hidden behind its label, which is what a person clicks.
    var label = el && el.closest ? el.closest("label") : null;
    // What is on top may be inside the element's own shadow tree (a custom element that is a button): contains() does not look there.
    function within(outer, node) {
      for (var n = node; n; n = n.parentNode || n.host) if (n === outer) return true;
      return false;
    }
    var covered =
      !hit || !el || !(within(el, hit) || el.contains(hit) || (label && (within(label, hit) || label.contains(hit))));
    if (!covered) return null;
    var by = "nothing";
    if (hit) {
      var text = String(hit.textContent || "").replace(/\s+/g, " ").trim().slice(0, 30);
      by = hit.localName + (hit.id ? "#" + hit.id : "") + (text ? ' "' + text + '"' : "");
    }
    return { ok: false, reason: "covered", by: by };
  }`;

/**
 * Before a click on an element of the page's own document: is the element there, visible, enabled and on top? Scrolls it to the middle
 * of the view and returns the point to click, in the page's layout pixels (the page is shown at its own size, so they are the pixels the click is sent at). A select and a
 * file input are refused: clicking either opens a native panel that no one can use here (a file input is given files by an upload).
 * A colour or date-family input is refused too (its click opens a native picker).
 * Returns `{ ok: true, x, y }` or `{ ok: false, reason, by? }` with a reason of gone, select, option, file, unsupported-input (`what`),
 * not-visible, disabled, offscreen or covered (`by` is what covers it, as `tag#id "text"`).
 * An element in a frame is checked with CHECK_CLICK and placed by the driver (the frame's own geometry is the frame's, not the page's).
 */
export const PREPARE_CLICK = String.raw`function (scroll) {
  /*jai:prepareClick*/
  ${JUDGE}
  ${CLICK_CHECKS}
  if (scroll !== false) el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  var rect = null;
  var rects = el.getClientRects();
  for (var i = 0; i < rects.length; i++)
    if (rects[i].width > 0 && rects[i].height > 0) {
      rect = rects[i];
      break;
    }
  if (!rect) return { ok: false, reason: "not-visible" };
  // Only the part of the element that is on screen can be clicked.
  var width = document.documentElement.clientWidth;
  var height = document.documentElement.clientHeight;
  var left = Math.max(rect.left, 0);
  var right = Math.min(rect.right, width);
  var top = Math.max(rect.top, 0);
  var bottom = Math.min(rect.bottom, height);
  if (right <= left || bottom <= top) return { ok: false, reason: "offscreen" };
  var x = (left + right) / 2;
  var y = (top + bottom) / 2;
  var root = el.getRootNode();
  var hit = (root.elementFromPoint ? root : document).elementFromPoint(x, y);
  while (hit && hit.shadowRoot) {
    var inner = hit.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  var verdict = judge(el, hit);
  if (verdict) return verdict;
  return { ok: true, x: x, y: y };
}`;

/**
 * Before a click on an element in a frame: PREPARE_CLICK's checks of the element itself, with no scrolling and no geometry (run in the
 * frame's own world). Returns `{ ok: true }` or `{ ok: false, reason }` with a reason of gone, select, option, file,
 * unsupported-input (`what`), not-visible or disabled.
 */
export const CHECK_CLICK = String.raw`function () {
  /*jai:checkClick*/
  ${CLICK_CHECKS}
  return { ok: true };
}`;

/** The file field an upload to an element means: the element itself, the one its label is for, or the only one inside it. */
const FILE_FIELD = String.raw`
  function fields(el) {
    function isFile(node) {
      return Boolean(node) && node.localName === "input" && String(node.type || "").toLowerCase() === "file";
    }
    if (isFile(el)) return [el];
    var acts = el.closest("a[href], button, input, select, textarea");
    var label = acts ? null : el.closest("label");
    if (label && isFile(label.control)) return [label.control];
    var inside = Array.prototype.slice.call(el.querySelectorAll("input"));
    if (el.shadowRoot) inside = inside.concat(Array.prototype.slice.call(el.shadowRoot.querySelectorAll("input")));
    return inside.filter(isFile);
  }`;

/** How many file fields an upload to the element could mean (see FILE_FIELD), or -1 when the element is not on the page any more. */
export const FILE_FIELDS = String.raw`function () {
  /*jai:fileFields*/
  ${FILE_FIELD}
  if (!this || this.nodeType !== 1 || !this.isConnected) return -1;
  return fields(this).length;
}`;

/** The one file field an upload to the element means, as the node. */
export const FILE_FIELD_OF = String.raw`function () {
  /*jai:fileFieldOf*/
  ${FILE_FIELD}
  var found = fields(this);
  return found.length === 1 ? found[0] : null;
}`;

/**
 * The one field inside the element that takes text, as the node, for an element that doesn't take text itself but says it does: a
 * `combobox`, `searchbox`, `textbox` or `spinbutton` drawn as a `div` around an `input` (ARIA 1.1's combobox, many component
 * libraries). Searched in the element and its open shadow roots. Only a field a person could type into counts: an `input` of a text type,
 * a `textarea` or an editable element, shown (not transparent, hidden, of no size, `aria-hidden` or inert), enabled and not
 * read-only. Null for an element of another role, one marked disabled, and when there is no such field or more than one (which one was
 * meant isn't known).
 */
export const TEXT_FIELD_OF = String.raw`function () {
  /*jai:textFieldOf*/
  var TEXT = ["", "text", "search", "email", "url", "tel", "number"];
  var ROLES = ["combobox", "searchbox", "textbox", "spinbutton"];
  var root = this;
  if (!root || root.nodeType !== 1 || !root.isConnected) return null;
  if (ROLES.indexOf(String(root.getAttribute("role") || "").trim().toLowerCase()) < 0) return null;
  if (root.getAttribute("aria-disabled") === "true") return null;
  function hiddenUpTo(el) {
    for (var x = el; x && x !== root; x = x.parentElement || (x.getRootNode() && x.getRootNode().host)) {
      if (x.getAttribute && (x.getAttribute("aria-hidden") === "true" || x.hasAttribute("inert"))) return true;
    }
    return false;
  }
  function takesText(el) {
    var tag = el.localName;
    var type = tag === "input" ? String(el.type || "").toLowerCase() : "";
    var editable = tag === "textarea" || (tag === "input" && TEXT.indexOf(type) >= 0) || el.isContentEditable;
    if (!editable) return false;
    if (el.readOnly || el.matches(":disabled") || el.getAttribute("aria-disabled") === "true") return false;
    if (!el.checkVisibility({ checkVisibilityCSS: true, opacityProperty: true, visibilityProperty: true })) return false;
    var box = el.getBoundingClientRect();
    if (box.width < 1 || box.height < 1) return false;
    return !hiddenUpTo(el);
  }
  var found = [];
  function walk(node) {
    for (var el = node.firstElementChild; el && found.length < 2; el = el.nextElementSibling) {
      if (takesText(el)) found.push(el);
      else {
        if (el.shadowRoot) walk(el.shadowRoot);
        walk(el);
      }
    }
  }
  if (root.shadowRoot) walk(root.shadowRoot);
  walk(root);
  return found.length === 1 ? found[0] : null;
}`;

/** The file field that lies over the element where a click on it would go, as the node; null when none does. */
export const FILE_FIELD_OVER = String.raw`function () {
  /*jai:fileFieldOver*/
  var el = this;
  var rect = el.getBoundingClientRect();
  var left = Math.max(rect.left, 0);
  var right = Math.min(rect.right, document.documentElement.clientWidth);
  var top = Math.max(rect.top, 0);
  var bottom = Math.min(rect.bottom, document.documentElement.clientHeight);
  if (right <= left || bottom <= top) return null;
  var hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
  while (hit && hit.shadowRoot) {
    var inner = hit.shadowRoot.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    if (!inner || inner === hit) break;
    hit = inner;
  }
  return hit && hit.localName === "input" && String(hit.type || "").toLowerCase() === "file" ? hit : null;
}`;

/** What a file field is, before files are put in it. It may be in no document (a page's script makes one and clicks it). */
export const FILE_FIELD_STATE = String.raw`function () {
  /*jai:fileFieldState*/
  var el = this;
  return {
    file: Boolean(el) && el.localName === "input" && String(el.type || "").toLowerCase() === "file",
    directory: el.getAttribute("webkitdirectory") !== null,
    disabled: el.matches(":disabled"),
    multiple: Boolean(el.multiple),
  };
}`;

/** The names of the files a file field holds (the first 21 of them). */
export const FILE_FIELD_NAMES = String.raw`function () {
  /*jai:fileFieldNames*/
  return Array.prototype.slice.call(this.files || [], 0, 21).map(function (file) {
    return String(file.name);
  });
}`;

/**
 * Whether a click at a point lands on the element to click, as seen from the element at that point (`this`, which may be in any frame
 * of the page). Argument: the element to click when `this` is in its frame (an object handle), else none. Returns `{ ok: true }` or
 * what PREPARE_CLICK returns for an element it cannot click: select, file, unsupported-input (`what`) or covered (`by`).
 */
export const JUDGE_HIT = String.raw`function (target) {
  /*jai:judgeHit*/
  ${JUDGE}
  return judge(target || null, this) || { ok: true };
}`;

/**
 * Captures evidence that Chromium actually routed the agent's move to this element. DOM hit tests
 * alone do not observe the compositor's input routing. The CDP move carries a unique timestamp
 * in the future, so physical input cannot serve as its receipt before that time.
 */
export const ARM_MOVE = String.raw`function (stamp, x, y) {
  /*jai:armMove*/
  var el = this;
  if (!el || el.nodeType !== 1 || !el.isConnected) return false;
  var key = Symbol.for("jai.moveProbe");
  var probes = globalThis[key] || (globalThis[key] = new WeakMap());
  var old = probes.get(el);
  if (old && old.stamp > stamp) return false;
  if (old) old.stop();
  var win = el.ownerDocument.defaultView;
  var root = el.getRootNode();
  var places = root && root !== el.ownerDocument ? [win, root] : [win];
  var labels = el.labels ? Array.prototype.slice.call(el.labels) : [];
  var around = el.closest ? el.closest("label") : null;
  if (around && labels.indexOf(around) < 0) labels.push(around);
  var timer;
  var state = {
    stamp: stamp,
    received: false,
    ambiguous: false,
    stop: function () {
      win.clearTimeout(timer);
      for (var i = 0; i < places.length; i++) {
        places[i].removeEventListener("pointermove", on, true);
        places[i].removeEventListener("mousemove", on, true);
      }
      if (probes.get(el) === state) probes.delete(el);
    },
  };
  function on(event) {
    if (!event.isTrusted) return;
    // A closed shadow root conceals its path outside the root; its own listener checks it.
    var path = event.composedPath();
    if (root !== el.ownerDocument && event.currentTarget === win && root.host &&
        path.indexOf(root.host) >= 0 && path.indexOf(el) < 0) return;
    state.why = state.why || [];
    state.why.push([event.type, "now", Math.round(win.performance.timeOrigin + win.performance.now() - stamp),
      "evt", +(win.performance.timeOrigin + event.timeStamp - stamp).toFixed(2), "wall", Date.now() - stamp,
      "dx", event.clientX - x, "dy", event.clientY - y, "b", event.buttons].join(" "));
    if (win.performance.timeOrigin + win.performance.now() >= stamp - 10 ||
        Math.abs(win.performance.timeOrigin + event.timeStamp - stamp) > 2 ||
        Math.abs(event.clientX - x) > 1 || Math.abs(event.clientY - y) > 1 ||
        event.buttons !== 0) {
      state.ambiguous = true;
      return;
    }
    if (path.indexOf(el) >= 0 || labels.some(function (label) { return path.indexOf(label) >= 0; }))
      state.received = true;
    else state.ambiguous = true;
  }
  for (var i = 0; i < places.length; i++) {
    places[i].addEventListener("pointermove", on, true);
    places[i].addEventListener("mousemove", on, true);
  }
  probes.set(el, state);
  // A cancelled call may not send any more CDP commands. Expire its capture listener in its world.
  timer = win.setTimeout(state.stop, 1000);
  return true;
}`;

/** Read the one move probe and optionally dispose it. An absent probe never proves routing. */
export const MOVE_RECEIVED = String.raw`function (stamp, consume) {
  /*jai:moveReceived*/
  var probes = globalThis[Symbol.for("jai.moveProbe")];
  var state = probes && probes.get(this);
  if (!state || state.stamp !== stamp) return { received: false, ambiguous: true };
  var result = { received: state.received, ambiguous: state.ambiguous, why: (state.why || []).slice(0, 3) };
  if (consume) state.stop();
  return result;
}`;

/**
 * Before a click is sent: listens, in this isolated world (the page's own scripts cannot see it), for the real press of a pointer on
 * the element or on a label of it, and remembers whether one came. Only a trusted event (one the browser made from input, not one a
 * script dispatched) counts. The listeners are in the capture phase, on the element's window and on its root node when that is a
 * shadow root. What a listener sees in `composedPath()` depends on where it is: a closed shadow root hides its inside from every
 * listener outside it (the window's sees only the host), so the root's listener is what hears a control inside a closed root (and a
 * label of it, which is in the same tree), and the window's is what a handler of the page between would not hide. A second arming of
 * the same element replaces the first.
 * Returns true when it is armed, false when the element is not on the page any more.
 */
export const ARM_CLICK = String.raw`function (stamp) {
  /*jai:armClick*/
  var el = this;
  if (!el || el.nodeType !== 1 || !el.isConnected) return false;
  var key = Symbol.for("jai.clickProbe");
  var probes = globalThis[key] || (globalThis[key] = new WeakMap());
  var old = probes.get(el);
  if (old && old.stamp > stamp) return false;
  if (old) old.stop();
  var win = el.ownerDocument.defaultView;
  var labels = el.labels ? Array.prototype.slice.call(el.labels) : [];
  var around = el.closest ? el.closest("label") : null;
  if (around && labels.indexOf(around) < 0) labels.push(around);
  var places = [win];
  var root = el.getRootNode ? el.getRootNode() : null;
  if (root && root !== el.ownerDocument && places.indexOf(root) < 0) places.push(root);
  var timer;
  var state = {
    stamp: stamp,
    received: false,
    stop: function () {
      win.clearTimeout(timer);
      for (var i = 0; i < places.length; i++) {
        places[i].removeEventListener("pointerdown", on, true);
        places[i].removeEventListener("mousedown", on, true);
      }
      if (probes.get(el) === state) probes.delete(el);
    },
  };
  function on(event) {
    if (!event.isTrusted) return;
    var path = event.composedPath();
    if (path.indexOf(el) >= 0) state.received = true;
    for (var i = 0; i < labels.length; i++) if (path.indexOf(labels[i]) >= 0) state.received = true;
  }
  for (var i = 0; i < places.length; i++) {
    places[i].addEventListener("pointerdown", on, true);
    places[i].addEventListener("mousedown", on, true);
  }
  probes.set(el, state);
  timer = win.setTimeout(state.stop, 3000);
  return true;
}`;

/**
 * After a click was sent: did the element (or a label of it) get the press? Stops listening. Returns `{ received }`.
 */
export const CLICK_RECEIVED = String.raw`function (stamp) {
  /*jai:clickReceived*/
  var probes = globalThis[Symbol.for("jai.clickProbe")];
  var state = probes && probes.get(this);
  if (!state || state.stamp !== stamp) return { received: false };
  state.stop();
  probes.delete(this);
  return { received: state.received };
}`;

/**
 * Before typing: is the element a field that takes text, not a secret, visible, enabled and editable? Focuses it, selects what it
 * holds (the typed text replaces it), and checks that the deep active element IS this node (a page can move focus in its own
 * handlers). A select takes no typing: its option is chosen here by label (or value), with the input and change events a person's
 * choice fires. Argument: the text.
 * Returns `{ ok: true, kind: "text" }`, `{ ok: true, kind: "select", chosen }` or `{ ok: false, reason }` with a reason of gone,
 * password, unsupported-input (`what`), not-typeable (`what`), not-visible, disabled, readonly, focus-moved or no-option (`options`, `total`).
 */
export const PREPARE_TYPE = String.raw`function (text) {
  /*jai:prepareType*/
  ${SECRET}
  ${ACTIVE}
  var el = this;
  if (!el || el.nodeType !== 1 || !el.isConnected) return { ok: false, reason: "gone" };
  if (secret(el)) return { ok: false, reason: "password" };
  var tag = el.localName;
  var type = tag === "input" ? String(el.type || "").toLowerCase() : "";
  var TEXT = ["", "text", "search", "email", "url", "tel", "number"];
  if (tag === "input" && ["date", "time", "datetime-local", "month", "week", "color", "range"].indexOf(type) >= 0)
    return { ok: false, reason: "unsupported-input", what: type };
  var editable = tag === "textarea" || (tag === "input" && TEXT.indexOf(type) >= 0) || el.isContentEditable;
  if (tag !== "select" && !editable)
    return { ok: false, reason: "not-typeable", what: tag + (type ? "[type=" + type + "]" : "") };
  if (!el.checkVisibility({ checkVisibilityCSS: true })) return { ok: false, reason: "not-visible" };
  if (el.matches(":disabled") || el.getAttribute("aria-disabled") === "true")
    return { ok: false, reason: "disabled" };
  if (tag === "select") {
    var wanted = String(text).trim().toLowerCase();
    var options = Array.prototype.slice.call(el.options);
    var found = null;
    for (var i = 0; i < options.length && !found; i++)
      if (String(options[i].label || options[i].text).trim().toLowerCase() === wanted) found = options[i];
    for (var j = 0; j < options.length && !found; j++)
      if (String(options[j].value).toLowerCase() === wanted) found = options[j];
    if (!found)
      return {
        ok: false,
        reason: "no-option",
        total: options.length,
        options: options.slice(0, 12).map(function (o) { return String(o.label || o.text).trim().slice(0, 40); }),
      };
    // An option in a disabled optgroup has no disabled property of its own; :disabled knows.
    if (found.matches(":disabled")) return { ok: false, reason: "disabled" };
    el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    if (el.multiple) for (var k = 0; k < options.length; k++) options[k].selected = options[k] === found;
    else el.selectedIndex = found.index;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: true, kind: "select", chosen: String(found.label || found.text).trim().slice(0, 60) };
  }
  if (el.readOnly) return { ok: false, reason: "readonly" };
  el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
  el.focus();
  if (tag === "textarea" || tag === "input") el.select();
  else {
    var range = document.createRange();
    range.selectNodeContents(el);
    var selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  }
  if (active(el) !== el) return { ok: false, reason: "focus-moved" };
  return { ok: true, kind: "text" };
}`;

/**
 * After typing: what the field holds, and whether it still has the focus. A secret is never read.
 * Returns `{ secret: true }` or `{ active, value }` (the value cut to 200 characters).
 */
export const READ_FIELD = String.raw`function () {
  /*jai:readField*/
  ${SECRET}
  ${ACTIVE}
  var el = this;
  if (!el.isConnected) return { active: false, value: "", connected: false };
  if (secret(el)) return { secret: true };
  var value = el.localName === "input" || el.localName === "textarea" ? el.value : el.textContent;
  return { active: active(el) === el, value: String(value).slice(0, 200), connected: true };
}`;

/**
 * The box that scrolls at an element: the element itself when it scrolls vertically, otherwise the nearest box around it that does
 * (looking through slots and shadow roots). A box scrolls vertically when its overflow-y is auto or scroll, it has some height, and it
 * has more to show than it has room for. The page itself is not a box here: the document, `html`, the scrolling element, and `body`
 * while its overflow belongs to the page (the root's overflow-y is visible, so the body's goes to the viewport); the page is scrolled by
 * a press with no `n`. Vertical only: a box that scrolls only sideways is not found.
 * Known limit: a closed shadow root hides its slots (`assignedSlot` is null), so from an element slotted into one, a box inside that
 * root is not seen; the walk goes on from the host.
 * `remembered` is the isolated world's own record of which box was scrolled for an element (the page cannot see it), so that where
 * the box is can be read again after the page changed around it.
 */
const SCROLLER = String.raw`
  function remembered() {
    var key = Symbol.for("jai.scrollBoxes");
    return globalThis[key] || (globalThis[key] = new WeakMap());
  }
  function scroller(el) {
    var doc = el.ownerDocument;
    var bodyIsPage = getComputedStyle(doc.documentElement).overflowY === "visible";
    var node = el;
    while (node && node.nodeType === 1) {
      if (node !== doc.documentElement && node !== doc.scrollingElement && !(node === doc.body && bodyIsPage)) {
        var overflow = getComputedStyle(node).overflowY;
        if ((overflow === "auto" || overflow === "scroll" || overflow === "overlay") && node.clientHeight > 0 && node.scrollHeight > node.clientHeight)
          return node;
      }
      var root = node.getRootNode ? node.getRootNode() : null;
      node = node.assignedSlot || node.parentElement || (root && root.host) || null;
    }
    return null;
  }`;

/**
 * Scrolls the box around an element: a page of it (0.875 of its height) for PageDown or PageUp, to its top or its end for Home or End.
 * Down is always toward larger scroll offsets and up toward smaller ones, in every box: a box that overflows upward (a
 * `flex-direction: column-reverse` chat history, which starts at its bottom) has offsets from -(its extent) at its top to 0 at its
 * bottom, and Home and End are the ends of that range, whichever way it runs.
 * It sends no input: the box is scrolled by the page's own scroll methods, in one step (`behavior: "instant"`, whatever the box's
 * `scroll-behavior` says), and it never scrolls the page. A box that cannot move (it is at its end or its top) stays where it is: the
 * press is not handed on to the box around it. The box is remembered for SCROLL_STATE. Argument: the key.
 * Returns `{ ok: true, self, before, after, scrollHeight, clientHeight }` (`self`: the element is the box; positions in layout pixels)
 * or `{ ok: false, reason }` with a reason of gone, none (nothing scrolls at the element) or key.
 */
export const SCROLL_AT = String.raw`function (key) {
  /*jai:scrollAt*/
  ${SCROLLER}
  var el = this;
  if (!el || el.nodeType !== 1 || !el.isConnected) return { ok: false, reason: "gone" };
  var box = scroller(el);
  if (!box) return { ok: false, reason: "none" };
  var before = box.scrollTop;
  if (key === "PageDown") box.scrollBy({ top: 0.875 * box.clientHeight, behavior: "instant" });
  else if (key === "PageUp") box.scrollBy({ top: -0.875 * box.clientHeight, behavior: "instant" });
  else if (key === "Home") box.scrollTo({ top: -box.scrollHeight, behavior: "instant" });
  else if (key === "End") box.scrollTo({ top: box.scrollHeight, behavior: "instant" });
  else return { ok: false, reason: "key" };
  remembered().set(el, box);
  return {
    ok: true,
    self: box === el,
    before: before,
    after: box.scrollTop,
    scrollHeight: box.scrollHeight,
    clientHeight: box.clientHeight,
  };
}`;

/**
 * Where the box SCROLL_AT scrolled for this element is now (after a lazy list had its time to grow, which may change which box is the
 * nearest one that scrolls), and the range its offset can have: `min` is its top and `max` its bottom. That range is 0 to its extent
 * (what it has beyond its height) in an ordinary box and minus its extent to 0 in one that overflows upward (CSSOM View gives
 * upward overflow non-positive offsets). The box is taken to overflow upward when its offset is negative, or when it is a flex
 * container with `column-reverse` at offset 0 (where it starts); a positive offset says it does not. Known limit: a box that overflows upward by some other
 * means and is at offset 0 is taken for an ordinary one until it has been scrolled. Scrolls nothing.
 * Returns `{ ok: true, self, after, min, max }` or `{ ok: false, reason }` with a reason of gone or none.
 */
export const SCROLL_STATE = String.raw`function () {
  /*jai:scrollState*/
  ${SCROLLER}
  var el = this;
  if (!el || el.nodeType !== 1 || !el.isConnected) return { ok: false, reason: "gone" };
  var box = remembered().get(el);
  if (box && !box.isConnected) return { ok: false, reason: "gone" };
  box = box || scroller(el);
  if (!box) return { ok: false, reason: "none" };
  var extent = Math.max(0, box.scrollHeight - box.clientHeight);
  var style = getComputedStyle(box);
  var reversed = (style.display === "flex" || style.display === "inline-flex") && style.flexDirection === "column-reverse";
  var upward = box.scrollTop < 0 || (box.scrollTop === 0 && reversed);
  return { ok: true, self: box === el, after: box.scrollTop, min: upward ? -extent : 0, max: upward ? 0 : extent };
}`;

/**
 * What would send a message or email (the send gate, browser-driver.ts): a control whose name begins with a send word, a message box
 * (a contenteditable, a multiline field, or one named or labelled for a message, reply, chat or comment), and a field whose form's
 * submit control is named for sending. The names read are the ones a person sees or hears: aria-label, the labelled-by text, a
 * button's value, the text inside, title. Page data: the driver only matches it; the user's card never shows it.
 */
const SEND_WORD_SOURCE = String.raw`^\s*((schedule[d]?\s+)?send|gönder|gonder|envoyer|enviar|senden|absenden|invia|inviare|verzenden|versturen|отправить|ارسال(?!\s*شده)|بفرست)(\s|$|[.!…:(\[-])`;
/**
 * A name that begins with a send word (or "Schedule send", which sends later), in the languages the app is used in and the common ones
 * of mail and chat sites. Persian "ارسال شده" is "Sent", a folder, and is not one.
 */
export const SEND_WORD = new RegExp(SEND_WORD_SOURCE, "i");
const SEND_RULES = String.raw`
  var SEND_WORD = new RegExp(${JSON.stringify(SEND_WORD_SOURCE)}, "i");
  var MESSAGE_WORD = /(^|[^a-z])(message|messages|reply|chat|comment|compose|mesaj|yanıt)([^a-z]|$)|پیام|پاسخ/i;
  function textOf(el) {
    if (!el || el.nodeType !== 1) return "";
    var label = el.getAttribute("aria-label");
    if (label && label.trim()) return label.trim();
    var by = el.getAttribute("aria-labelledby");
    if (by) {
      var root = el.getRootNode();
      var parts = by.split(/\s+/).map(function (id) {
        var node = root.getElementById ? root.getElementById(id) : document.getElementById(id);
        return node ? node.textContent : "";
      }).join(" ").trim();
      if (parts) return parts;
    }
    // A button's value is its name; a text field's value is what was typed into it, not a name.
    if (el.localName === "input" && /^(submit|button|reset)$/i.test(el.type) && el.value) return String(el.value).trim();
    var inner = (el.innerText || el.textContent || "").trim();
    if (inner) return inner.slice(0, 80);
    var title = el.getAttribute("title");
    return title ? title.trim() : "";
  }
  var CLICKABLE = "button, a[href], input[type=submit], input[type=button], [role=button], [role=menuitem], [role=link]";
  function sendControl(el) {
    if (!el || el.nodeType !== 1) return null;
    var control = (el.closest && el.closest(CLICKABLE)) || el;
    var names = [textOf(control), control.getAttribute("title"), textOf(el)];
    for (var i = 0; i < names.length; i++) if (names[i] && SEND_WORD.test(names[i])) return names[i].slice(0, 60);
    return null;
  }
  // The controls under a node, looking into the open shadow roots below it too (a Send button drawn by a custom element), up to 200.
  function controlsIn(root) {
    var found = [];
    var walk = function (node, depth) {
      if (!node || depth > 6 || found.length >= 200) return;
      var own = node.querySelectorAll(CLICKABLE);
      for (var i = 0; i < own.length && found.length < 200; i++) found.push(own[i]);
      var all = node.querySelectorAll("*");
      for (var j = 0; j < all.length && j < 2000; j++) if (all[j].shadowRoot) walk(all[j].shadowRoot, depth + 1);
    };
    walk(root, 0);
    return found;
  }
  // A send control beside the element: among the controls of its nearest ancestor that has any (within ten levels, crossing out of a
  // shadow root to its host). A chat's box and its Send button share a container; a document editor's nearest controls are its own
  // (Save, Bold), not a Send further up the page.
  function nearbySend(el) {
    var node = el.parentNode;
    for (var depth = 0; node && depth < 10; depth++) {
      if (node.querySelectorAll) {
        var controls = controlsIn(node);
        if (controls.length) {
          for (var i = 0; i < controls.length; i++) if (sendControl(controls[i])) return true;
          return false;
        }
      }
      // Out of a shadow root to its host (a link has a host too: its address, not an element).
      node = node.nodeType === 11 ? node.host : node.parentNode;
    }
    return false;
  }
  // A message box: a rich or multiline field with a send control beside it (a document editor's Enter is a new line, and is not held),
  // whatever its role or name; or a field named for a message, reply, chat or comment that is not a search box ("Search messages",
  // "Search or start new chat": by its type or role, or a name that begins with the word search, find or filter).
  function messageBox(el) {
    if (!el || el.nodeType !== 1) return false;
    if ((el.isContentEditable || el.localName === "textarea" || el.getAttribute("aria-multiline") === "true") && nearbySend(el))
      return true;
    var role = el.getAttribute("role");
    if ((el.localName === "input" && el.type === "search") || role === "searchbox" || role === "combobox") return false;
    var named = [el.getAttribute("aria-label"), el.getAttribute("placeholder"), el.getAttribute("name"), el.getAttribute("title")];
    for (var k = 0; k < named.length; k++)
      if (named[k] && /^\s*(search|find|filter|ara|جستجو)(\s|$|[^\p{L}])/iu.test(named[k])) return false;
    for (var i = 0; i < named.length; i++) if (named[i] && MESSAGE_WORD.test(named[i])) return true;
    return false;
  }
  function formSends(el) {
    var form = el.form || (el.closest && el.closest("form"));
    if (!form) return null;
    var submits = form.querySelectorAll("button[type=submit], button:not([type]), input[type=submit]");
    for (var i = 0; i < submits.length; i++) {
      var name = sendControl(submits[i]);
      if (name) return name;
    }
    return null;
  }
  // "click": the element is named for sending. "enter": Enter here would send: a send control with the focus, a message box, a field
  // of a form whose submit control is named for sending.
  function sends(el, mode) {
    if (!el || el.nodeType !== 1) return null;
    if (mode === "click") return sendControl(el);
    if (el.closest && el.closest(CLICKABLE)) {
      var own = sendControl(el);
      if (own) return own;
    }
    if (messageBox(el)) return "Enter in a message box";
    return formSends(el);
  }
`;

/** Whether acting on this element would send (`mode` "click" or "enter"): the name that says so, or null. */
export const SEND_CHECK = String.raw`function (mode) {
  /*jai:sendCheck*/
  ${SEND_RULES}
  return sends(this, mode);
}`;

/**
 * Whether Enter on the focus of the page's own document would send: the name that says so, null, or "frame" when the focus is in a
 * frame, which this document's world cannot read.
 */
export const ACTIVE_SENDS = String.raw`(() => {
  /*jai:activeSends*/
  ${SEND_RULES}
  var node = document.activeElement;
  while (node && node.shadowRoot && node.shadowRoot.activeElement) node = node.shadowRoot.activeElement;
  if (!node || node === document.body || node === document.documentElement) return null;
  if (["iframe", "frame", "object", "embed"].indexOf(node.localName) >= 0) return "frame";
  // A menu or list that keeps the focus on itself and marks its current item: Enter acts on that item.
  var current = node.getAttribute("aria-activedescendant");
  if (current) {
    var root = node.getRootNode();
    var item = root.getElementById ? root.getElementById(current) : document.getElementById(current);
    var itemSends = item ? sends(item, "click") : null;
    if (itemSends) return itemSends;
  }
  return sends(node, "enter");
})()`;

/**
 * Whether the element that has the focus in the page's own document (looking through open shadow roots) is a select list. Arrow keys
 * and Enter on a focused select open its native menu on macOS, so the driver does not send them there. `"frame"` when the focus is in
 * a frame (the document's active element is the element that holds one: an iframe, a frame, an object or an embed): the answer is
 * then in that frame, and is asked for there.
 * Known limit: a closed shadow root hides its active element (`shadowRoot` is null), so a select inside one is not seen; the walk
 * stops at the host.
 */
export const ACTIVE_IS_SELECT = String.raw`(() => {
  var node = document.activeElement;
  while (node && node.shadowRoot && node.shadowRoot.activeElement) node = node.shadowRoot.activeElement;
  if (!node) return false;
  if (["iframe", "frame", "object", "embed"].indexOf(node.localName) >= 0) return "frame";
  return node.localName === "select";
})()`;

/**
 * The element that has the focus in the document (looking through shadow roots), as an object handle (not a value): a frame's own
 * element when the focus is in the frame. The driver follows it from frame to frame through the browser, because a frame from
 * another origin cannot be reached from its parent's world. Open shadow roots only: a closed one hides its active element, and the
 * element returned is then its host.
 */
export const ACTIVE_ELEMENT = String.raw`(() => {
  var node = document.activeElement;
  while (node && node.shadowRoot && node.shadowRoot.activeElement) node = node.shadowRoot.activeElement;
  return node || null;
})()`;
