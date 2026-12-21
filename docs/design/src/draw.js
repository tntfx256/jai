// The viewer only expands local drawings. A slot contains another drawing or markup,
// never executable expressions, live data or markup supplied by a URL.
function draw(name, stack = []) {
  const source = drawings[name];
  if (!source || stack.includes(name))
    throw Error(`Missing or recursive drawing: ${[...stack, name].join(" → ")}`);
  const frames = [];
  let body = "";
  for (const token of source.split(/({{[^{}]*}})/)) {
    if (!token.startsWith("{{") || token === "{{slot}}") body += token;
    else if (token.startsWith("{{#")) {
      frames.push({ body, part: token.slice(3, -2), slots: [] });
      body = "";
    } else if (token === "{{|}}") {
      frames.at(-1).slots.push(body);
      body = "";
    } else if (token === "{{/}}") {
      const frame = frames.pop();
      frame.slots.push(body);
      const shape = draw(frame.part, [...stack, name]);
      if (shape.split("{{slot}}").length !== frame.slots.length + 1)
        throw Error(`Wrong number of slots in ${name}: ${frame.part}`);
      body = frame.body + shape.replaceAll("{{slot}}", () => frame.slots.shift());
    } else body += draw(token.slice(2, -2), [...stack, name]);
  }
  if (frames.length) throw Error(`Unclosed drawing in ${name}`);
  return body;
}
// eslint-disable-next-line no-unused-vars -- Called by viewer.js in the standalone design build.
function boardHtml(mode) {
  const id = "board/" + mode;
  const dark = document.documentElement.dataset.theme === "dark";
  const body = draw(dark && Object.hasOwn(drawings, id + "-dark") ? id + "-dark" : id);
  if (body.includes("{{slot}}")) throw Error(`Unfilled slot in ${mode}`);
  return '<div class="board-label"></div>' + body;
}
// SVG fragment references are document-wide, even in separate inline drawings.
let nextMask = 0;
// eslint-disable-next-line no-unused-vars -- Called by viewer.js in the standalone design build.
function prepareBoard(element) {
  for (const face of element.querySelectorAll("svg.jf[data-state=write]")) {
    const id = `face-mask-${++nextMask}`;
    face.querySelector("mask").id = id;
    face.querySelector("[mask]").setAttribute("mask", `url(#${id})`);
  }
  if (element.dataset.mode === "workspace") workspaceDemo(element);
  const position = () => {
    for (const node of element.querySelectorAll("[data-top],[data-left]")) {
      if (node.dataset.top) node.scrollTop = Number(node.dataset.top);
      if (node.dataset.left) node.scrollLeft = Number(node.dataset.left);
    }
  };
  position();
  // Some scroll positions depend on final font metrics and the fit scale.
  requestAnimationFrame(position);
  element.addEventListener("submit", (e) => e.preventDefault());
  element.addEventListener("click", (e) => {
    if (e.target.closest("a")) e.preventDefault();
  });
}

// The workspace is a two-chat demo. Drafts stay in the drawing. Nothing is sent.
function workspaceDemo(board) {
  const sessions = board.querySelectorAll("[data-session]");
  const chats = board.querySelectorAll("[data-chat]");
  for (const chat of chats) {
    chat.addEventListener("click", () => {
      for (const row of chats) {
        row.classList.toggle("selected", row === chat);
        row.toggleAttribute("data-active", row === chat);
        row.setAttribute("aria-selected", String(row === chat));
      }
      for (const session of sessions)
        session.hidden = session.dataset.session !== chat.dataset.chat;
      board.querySelector(".ws-title").textContent = chat.querySelector(".cl-title").textContent;
    });
  }
  for (const session of sessions) {
    const draft = session.querySelector("textarea");
    const send = session.querySelector('[aria-label="Send message"]');
    const sync = () => {
      send.disabled = !draft.value.trim();
      send.toggleAttribute("data-disabled", send.disabled);
    };
    draft.addEventListener("input", sync);
    draft.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault();
        send.click();
      }
    });
    send.addEventListener("click", () => {
      const log = session.querySelector('[role="log"]');
      const exchange = document.createElement("div");
      exchange.innerHTML = draw("chat/demo-reply");
      exchange.querySelector(".ws-user").textContent = draft.value;
      log.append(exchange);
      draft.value = "";
      sync();
      const viewport = session.querySelector('[data-slot="message-scroller-viewport"]');
      viewport.scrollTop = viewport.scrollHeight;
    });
  }
}
