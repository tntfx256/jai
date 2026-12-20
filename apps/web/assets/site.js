/* Client-only navigation, search and copy. No requests, storage, analytics or accounts. */
const colorScheme = matchMedia("(prefers-color-scheme: dark)");
function theme() {
  document.documentElement.dataset.theme = colorScheme.matches ? "dark" : "light";
}
theme();
colorScheme.addEventListener("change", theme);

const search = document.querySelector("#search");
if (search) {
  const browse = document.querySelector("#browse");
  const results = document.querySelector("#results");
  const rows = Array.from(document.querySelectorAll("#result-list [data-result]"));
  const count = document.querySelector("#result-count");
  const empty = document.querySelector("#no-results");
  const categoryLinks = document.querySelector("#category-links");
  const query = new URLSearchParams(location.search);
  let group = query.get("group") || "";
  const supported = new Set(rows.flatMap((row) => row.dataset.groups.split(" ")));
  if (!supported.has(group)) group = "";
  search.value = (query.get("q") || "").slice(0, 256);
  function updateUrl() {
    const parameters = new URLSearchParams();
    if (group) parameters.set("group", group);
    if (search.value.trim()) parameters.set("q", search.value.trim());
    history.replaceState(null, "", location.pathname + (parameters.size ? `?${parameters}` : ""));
  }
  function render() {
    const words = search.value.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    const filtered = Boolean(group || words.length);
    browse.hidden = filtered;
    results.hidden = !filtered;
    categoryLinks.hidden = !group;
    let visible = 0;
    for (const row of rows) {
      const matches =
        (!group || row.dataset.groups.split(" ").includes(group)) &&
        words.every((word) => row.dataset.search.toLocaleLowerCase().includes(word));
      row.hidden = !matches;
      if (matches) visible++;
    }
    count.textContent = `${visible} ${visible === 1 ? "result" : "results"}`;
    empty.hidden = visible !== 0;
  }
  search.addEventListener("input", () => {
    updateUrl();
    render();
  });
  search.form.addEventListener("submit", (event) => {
    event.preventDefault();
    updateUrl();
    render();
  });
  render();
}

// A narrow Mac window can still open JAI. Mobile devices lack the released desktop app.
const mobileDevice =
  /Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
  (/Mac/i.test(navigator.platform) && navigator.maxTouchPoints > 1);
if (mobileDevice)
  for (const install of document.querySelectorAll(".install-link")) {
    install.hidden = true;
    for (const hint of install.parentElement.querySelectorAll(".mobile-install"))
      hint.hidden = false;
  }
for (const button of document.querySelectorAll(".copy-hash"))
  button.addEventListener("click", async () => {
    const input = button.previousElementSibling?.querySelector(".hash");
    if (!input) return;
    try {
      await navigator.clipboard.writeText(input.value);
      button.textContent = "Copied";
    } catch {
      input.focus();
      input.select();
      button.textContent = "Copy selected text";
    }
  });
