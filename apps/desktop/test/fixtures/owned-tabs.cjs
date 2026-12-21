// The browser manager's tabs have ids, and anyone may use any of them. Most of the manager's tests are about one tab of a chat that the person
// opened ("user") and one that the chat's agent opened ("agent"): this gives them the manager by those names, over the real one's ids. It
// changes nothing of what the manager does: each call names the tab's id, and each event says whose the tab is by who opened it. What is
// about several tabs, ids and agents sharing a tab is tested on the manager itself (browser-tabs.test.mjs).

const loadable = (url) => {
  try {
    const { protocol, username, password } = new URL(url);
    return (protocol === "http:" || protocol === "https:") && !username && !password;
  } catch {
    return false;
  }
};

/**
 * `owned(real)`: the manager by owner. `event(e)`: one of the manager's events, said by owner, or null for one that has no such saying (a tab
 * the person opened that has no page yet). `rootOf` is the manager's own `rootChatId`.
 */
function ownedTabs(rootOf = (chatId) => chatId) {
  let real;
  let quiet = false;
  /** Each chat's tab that the person opened, and who opened each tab ever seen (one that is closed is still said by owner). */
  const person = new Map();
  const openers = new Map();
  const opener = (tabId) => {
    if (!openers.has(tabId)) openers.set(tabId, real ? real.openerOf(tabId) : null);
    return openers.get(tabId);
  };
  const idOf = (chatId, owner = "user") => {
    if (owner === "agent") return real.ownTab(chatId);
    const id = person.get(chatId) ?? null;
    if (id !== null && real.state(chatId, id)) return id;
    // One that was made through the app's own calls (the IPC), and not through this.
    const made = real.tabs().find((tab) => tab.chatId === chatId && opener(tab.tabId) === null);
    return made ? made.tabId : null;
  };
  const rootFor = (chatId, owner = "user") => (owner === "agent" ? rootOf(chatId) : chatId);
  const whose = (chatId, tabId) => {
    const by = opener(tabId);
    return by === null ? { chatId, owner: "user" } : { chatId: by, owner: "agent" };
  };
  const state = (tab) => {
    if (!tab) return null;
    const { chatId, tabId, agent, opened, ...rest } = tab;
    const own = whose(chatId, tabId);
    return {
      ...own,
      opened,
      ...(own.owner === "agent"
        ? {
            rootChatId: chatId,
            busy: agent?.busy ?? false,
            stopped: agent?.stopped ?? false,
            ...(agent?.action ? { action: agent.action } : {}),
          }
        : {}),
      ...rest,
    };
  };
  const event = (e) => {
    if (e.type === "state") {
      if (quiet) return null;
      return { type: "state", tab: state(e.tab) };
    }
    const { tabId, chatId, ...rest } = e;
    const own = whose(chatId, tabId);
    if (e.type !== "closed") return { ...rest, ...own };
    return {
      type: "state",
      tab: {
        ...own,
        url: "",
        title: "",
        loading: false,
        canGoBack: false,
        canGoForward: false,
        security: "secure",
        page: "empty",
      },
    };
  };
  /** The pane's last word, by owner: sent again when the tab it means is made. */
  let viewport = null;
  let sent = null;
  const show = (next) => {
    const { owner, ...rest } = next;
    sent = next.chatId === null ? null : idOf(next.chatId, owner);
    real.setViewport({
      ...rest,
      chatId: next.chatId === null ? null : rootFor(next.chatId, owner),
      tabId: sent,
    });
  };
  const resync = () => {
    if (viewport && viewport.chatId !== null && idOf(viewport.chatId, viewport.owner) !== sent)
      show(viewport);
  };
  const plain = (result) => {
    if (!result || typeof result !== "object") return result;
    const { tabId: _tabId, ...rest } = result;
    return rest;
  };
  const onTab =
    (name, none) =>
    (chatId, owner = "user") => {
      const id = idOf(chatId, owner);
      return id === null ? none : real[name](rootFor(chatId, owner), id);
    };
  const owned = (manager) => {
    real = manager;
    const byOwner = {
      openUrl(chatId, url, owner = "user") {
        if (!loadable(url)) return plain(real.openUrl(rootFor(chatId, owner), url));
        let id = idOf(chatId, owner);
        if (id === null) {
          if (owner === "agent") {
            real.agentPort(chatId);
            id = real.ownTab(chatId);
          } else {
            quiet = true;
            id = real.newTab(chatId).tabId;
            quiet = false;
            person.set(chatId, id);
          }
          resync();
        }
        return plain(real.load(id, url, owner === "user"));
      },
      go(chatId, text, owner = "user") {
        const id = idOf(chatId, owner);
        if (owner === "agent" && id === null) return { ok: false, reason: "closed" };
        const result = real.go(rootFor(chatId, owner), text, id);
        if (id === null && result.tabId) {
          person.set(chatId, result.tabId);
          resync();
        }
        return plain(result);
      },
      back: onTab("back"),
      forward: onTab("forward"),
      reload: onTab("reload"),
      stop: onTab("stop"),
      dismiss: onTab("dismiss"),
      close: onTab("close"),
      still: async (chatId, owner) => onTab("still", null)(chatId, owner),
      address: onTab("address", null),
      state: (chatId, owner) => state(onTab("state", null)(chatId, owner)),
      shown: () => state(real.shown()),
      agentTabs: () =>
        real
          .tabs()
          .filter((tab) => opener(tab.tabId) !== null)
          .map(state),
      answerDialog: (chatId, ...answer) => {
        const id = idOf(chatId);
        return id !== null && real.answerDialog(chatId, id, ...answer);
      },
      answerDialogQuietly: (chatId, ...answer) => {
        const id = idOf(chatId);
        return id !== null && real.answerDialogQuietly(chatId, id, ...answer);
      },
      setViewport(next) {
        viewport = next;
        show(next);
      },
      hideViews() {
        viewport = null;
        real.hideViews();
      },
      viewOf: (chatId, owner) => {
        const id = idOf(chatId, owner);
        return id === null ? null : real.viewOf(id);
      },
      agentPort(chatId) {
        const port = real.agentPort(chatId);
        resync();
        return port;
      },
      agent(chatId, signal, sendGate, validateSendApproval) {
        const api = real.agent(chatId, signal, sendGate, validateSendApproval);
        return Object.fromEntries(
          Object.entries(api).map(([name, run]) => [
            name,
            (...args) => {
              const result = run(...args);
              resync();
              // Which tab a result is of is the header's (browser-tabs.test.mjs): the rest is what it says.
              return Promise.resolve(result).then((value) => {
                if (!value || typeof value !== "object") return value;
                const { tab: _tab, ...said } = value;
                return said;
              });
            },
          ]),
        );
      },
      /** The manager itself, by ids. */
      real: manager,
    };
    return new Proxy(byOwner, {
      get: (target, name) => (name in target ? target[name] : manager[name]),
      has: (target, name) => name in target || name in manager,
    });
  };
  return { owned, event };
}

module.exports = { ownedTabs };
