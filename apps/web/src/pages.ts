import type { ReleaseDownload } from "./release-download.ts";
import { declaredNames, type CatalogEntry, type PluginKind } from "@jai/plugin-api/marketplace";
import {
  artifactPath,
  continuityProofPath,
  metadataPath,
  publisherProofPath,
} from "@jai/plugin-api/marketplace-paths";
import { installLink } from "@jai/plugin-api/marketplace-links";
import type { Listing } from "./catalog.ts";

/** All manifest, signature identity and query-derived values are text, never markup. */
export function escapeHtml(value: unknown): string {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (character) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!,
  );
}
const e = escapeHtml;
const MARKET = "/marketplace/";
const CONTACT = "mailto:jai@tntfx.io";
const GROUPS: ReadonlyArray<{
  id: string;
  label: string;
  line: string;
  kinds: readonly PluginKind[];
}> = [
  { id: "models", label: "Models", line: "Providers that offer models", kinds: ["provider"] },
  { id: "context", label: "Context", line: "What JAI sends each turn", kinds: ["context"] },
  { id: "memory", label: "Memory", line: "What JAI remembers between chats", kinds: ["memory"] },
  {
    id: "planner",
    label: "Planner",
    line: "Mail, calendar, to-dos and reminders",
    kinds: ["organizer"],
  },
  { id: "tools", label: "Tools", line: "Web, files, images, browser and shell", kinds: ["tool"] },
  { id: "instructions", label: "Instructions", line: "Rules and guides", kinds: ["instructions"] },
  { id: "logs", label: "Logs", line: "A record of each reply", kinds: ["logs"] },
  { id: "skills", label: "Skills", line: "How-to files", kinds: ["skills"] },
  { id: "router", label: "Router", line: "Automatic model selection", kinds: ["router"] },
  {
    id: "other",
    label: "Other plugins",
    line: "Other declared capabilities",
    kinds: ["listener", "channel", "ui"],
  },
];
const NAV = [
  ["/", "Home"],
  [MARKET, "Marketplace"],
  ["/download/", "Download"],
  ["/docs/plugins/", "Docs"],
  ["/terms/", "Terms"],
  ["/privacy/", "Privacy"],
] as const;
const label = (item: Listing) => (item.kind === "pack" ? item.pack.label : item.manifest.label);
const line = (item: Listing) => (item.kind === "pack" ? item.pack.line : item.manifest.line);
const groupsFor = (item: Listing) =>
  item.kind === "pack"
    ? ["packs"]
    : GROUPS.filter((g) => g.kinds.some((kind) => item.manifest.kinds.includes(kind))).map(
        (g) => g.id,
      );
const urlFor = (entry: CatalogEntry) =>
  `${MARKET}${entry.kind === "pack" ? "packs/" : ""}${entry.id}/`;
const publisherUrl = (entry: CatalogEntry) =>
  `${MARKET}publishers/${encodeURIComponent(entry.identity.publisherId)}/`;
// A group or a publisher page is "By JAI" only when every listing in it is.
const byJai = (items: readonly Listing[]) =>
  items.length > 0 && items.every((item) => item.official);
const publisherLabel = (items: readonly Listing[]) =>
  byJai(items) ? "By JAI" : "Unverified publisher";
const badge = (items: readonly Listing[]) => `<span class="badge">${publisherLabel(items)}</span>`;
const BY_JAI_MEANS = "Made and signed by the JAI project. This does not mean the code was audited.";
const whatMeans = '<a href="/docs/plugins/#publisher-identity">What this means</a>';
const link = (href: string, title: string, className = "") =>
  `<a${className ? ` class="${e(className)}"` : ""} href="${e(href)}">${e(title)}</a>`;
function safeSource(value: string | undefined): string | undefined {
  if (!value) return;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password) return url.href;
  } catch {}
}
function heading(title: string, description = ""): string {
  return `<header class="heading"><h1>${e(title)}</h1>${description ? `<p>${e(description)}</p>` : ""}</header>`;
}
function card(title: string, content: string, attrs = ""): string {
  return `<section class="card"${attrs ? ` ${attrs}` : ""}><h2>${e(title)}</h2><div class="card-content">${content}</div></section>`;
}
function row(title: string, description = "", action = "", extra = ""): string {
  return `<div class="row"${extra ? ` ${extra}` : ""}><div class="row-copy"><strong>${e(title)}</strong>${description ? `<p>${e(description)}</p>` : ""}</div>${action ? `<div class="row-actions">${action}</div>` : ""}</div>`;
}
function notice(title: string, copy: string): string {
  return `<div class="notice"><strong>${e(title)}</strong><p>${e(copy)}</p></div>`;
}
function nav(current: string): string {
  return NAV.map(
    ([path, title]) =>
      `<a href="${path}"${path === current ? ' aria-current="page"' : ""}>${e(title)}</a>`,
  ).join("");
}
function layout(title: string, body: string, current: string, mode: "fixture" | "release"): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark"><title>${e(title)} · JAI</title>${mode === "fixture" ? '<meta name="robots" content="noindex,nofollow">' : ""}<link rel="icon" href="/assets/bird.svg" type="image/svg+xml"><link rel="stylesheet" href="/assets/site.css"><script src="/assets/site.js" defer></script></head><body><a class="skip" href="#main">Skip to content</a><div class="site"><aside class="sidebar"><a class="brand" href="/"><img src="/assets/bird.svg" alt="" width="22" height="22"> JAI</a><nav aria-label="Website">${nav(current)}</nav></aside><header class="mobile-header"><a class="brand" href="/"><img src="/assets/bird.svg" alt="" width="22" height="22"> JAI</a><span>${e(title)}</span></header><main id="main" tabindex="-1">${body}</main><nav class="mobile-nav" aria-label="Website">${nav(current)}</nav></div></body></html>`;
}
function groupById(listings: readonly Listing[]): Listing[][] {
  const groups = new Map<string, Listing[]>();
  for (const item of listings) {
    const key = `${item.kind}:${item.entry.id}`;
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  return [...groups.values()];
}
function resultRow(group: readonly Listing[]): string {
  const item = group[0]!;
  const entry = item.entry;
  const search = group
    .map((result) =>
      [
        label(result),
        line(result),
        result.entry.id,
        result.entry.version,
        result.entry.publisher,
        ...groupsFor(result),
      ].join(" "),
    )
    .join(" ");
  const sections = [...new Set(group.flatMap(groupsFor))].join(" ");
  return row(
    label(item),
    `${item.kind === "pack" ? `${item.pack.members.length} plugins · ` : ""}${line(item)} · ${entry.publisher} · ${publisherLabel(group)}`,
    link(urlFor(entry), item.kind === "pack" ? "View Pack" : "View"),
    `data-result data-groups="${e(sections)}" data-search="${e(search)}"`,
  );
}
function marketplace(listings: readonly Listing[]): string {
  const groups = groupById(listings);
  const packs = groups.filter((group) => group[0]!.kind === "pack");
  const availableGroups = GROUPS.filter((group) =>
    listings.some((item) => groupsFor(item).includes(group.id)),
  );
  return `${heading("Marketplace", "Find plugins and packs for JAI.")}<form role="search" class="search"><label for="search" class="sr-only">Search plugins and packs</label><input id="search" type="search" name="q" placeholder="Search plugins and packs" autocomplete="off"><button class="button" type="submit">Search</button></form><nav id="category-links" aria-label="Browse categories" class="actions" hidden><a href="/marketplace/">All plugins and packs</a></nav><div id="browse">${packs.length ? card("Packs", packs.map(resultRow).join("")) : ""}${card("Browse", availableGroups.map((group) => row(group.label, group.line, link(`${MARKET}?group=${group.id}`, "Browse"))).join(""))}</div><section class="card" id="results" aria-labelledby="result-count"><h2 id="result-count" aria-live="polite">All plugins and packs</h2><div id="result-list" class="card-content">${groups.map(resultRow).join("")}</div><div id="no-results" hidden>${notice("No matching plugins", "Try another name.")}<a class="button" href="/marketplace/">Clear Search</a></div></section>`;
}
const platform = (item: Listing, members: readonly Listing[]): string =>
  item.kind === "plugin"
    ? item.manifest.where === "mac"
      ? "Mac"
      : "Mac and mobile"
    : members.some((member) => member.kind === "plugin" && member.manifest.where === "mac")
      ? "Mac"
      : "Mac and mobile";
function memberList(
  item: Extract<Listing, { kind: "pack" }>,
  listings: readonly Listing[],
): Listing[] {
  return item.pack.members.map((pin) => {
    const member = listings.find(
      (candidate) =>
        candidate.kind === "plugin" &&
        candidate.entry.id === pin.id &&
        candidate.entry.version === pin.version &&
        candidate.entry.sha256 === pin.sha256,
    );
    if (!member) throw new Error("Missing verified pack member");
    return member;
  });
}
function downloadActions(item: Listing, where: string, showInstall: boolean): string {
  const entry = item.entry;
  return `<div class="actions">${showInstall ? `<a class="button primary install-link" data-platform="${e(where)}" href="${e(installLink(entry))}">Install in JAI</a><span class="mobile-install" hidden>Install from JAI on your Mac.</span><button type="button" class="button primary mobile-install" disabled hidden>Install in JAI</button>` : ""}<a class="button" href="${e(artifactPath(entry))}" download>Download ${item.kind === "pack" ? "Pack" : "Plugin"}</a></div>`;
}
const fileLink = (href: string, title: string) => `<a href="${e(href)}" download>${e(title)}</a>`;
function packageCard(item: Listing, members: readonly Listing[]): string {
  const entry = item.entry;
  const source =
    item.kind === "plugin"
      ? safeSource(item.standard.repository ?? item.standard.homepage)
      : undefined;
  return card(
    "Package",
    [
      row("Version", entry.version),
      row(
        "Publisher",
        `${entry.publisher} · ${entry.identity.publisherId}`,
        link(publisherUrl(entry), "View publisher"),
      ),
      row("Source", `Marketplace · ${platform(item, members)}`),
      ...(item.kind === "plugin"
        ? [
            row("JAI API compatibility", item.manifest.apiVersion),
            row("License", item.standard.license || "See package license"),
            ...(source
              ? [
                  row(
                    "Source details",
                    "",
                    `<a href="${e(source)}" rel="noreferrer">View source</a>`,
                  ),
                ]
              : []),
          ]
        : []),
      row("Signing identity", `${entry.identity.policy} · ${entry.identity.lineageId}`),
      row("Signing key", entry.identity.keyId),
      row("Manifest SHA-256", entry.manifestSha256),
      `<p>To install offline, download the archive and all of the signed files below${item.kind === "pack" ? ", plus each member archive and its signature" : ""}. In JAI, choose Import Plugin and select those files together before the signed metadata expires.</p>`,
      `<label class="hash-field">SHA-256<input class="hash" readonly value="${e(entry.sha256)}"></label><button type="button" class="button copy-hash">Copy SHA-256</button><div class="actions evidence">${fileLink(publisherProofPath(entry), "Publisher signature")}${continuityProofPath(entry) ? fileLink(continuityProofPath(entry)!, "Continuity proof") : ""}${fileLink(metadataPath("index", "json"), "Signed catalog")}${fileLink(metadataPath("index", "sig"), "Catalog signature")}${fileLink(metadataPath("delegation", "json"), "Delegation")}${fileLink(metadataPath("delegation", "sig"), "Delegation signature")}${fileLink(metadataPath("revocations", "json"), "Revocations")}${fileLink(metadataPath("revocations", "sig"), "Revocation signature")}</div>`,
    ].join(""),
  );
}
function declarations(item: Extract<Listing, { kind: "plugin" }>): string {
  const m = item.manifest;
  const names = declaredNames(m);
  return card(
    "Declared access",
    [
      row("Kinds", m.kinds.join(", ")),
      row("Operations", m.operations.length ? "" : "None declared"),
      ...m.operations.map((operation) =>
        row(
          operation.id,
          `${operation.effect} · default ${operation.default}${Object.entries(operation.overrides)
            .map(([mode, decision]) => ` · ${mode}: ${decision}`)
            .join("")}`,
        ),
      ),
      row("Network", m.hosts.join(", ") || "None declared"),
      row("Programs", m.programs.join(", ") || "None declared"),
      row("Settings", m.settings.length ? "" : "None declared"),
      ...m.settings.map((setting) =>
        row(
          setting.title ?? setting.id,
          `${setting.type === "secret" ? "key" : setting.type}${setting.packSettable ? " · pack-settable" : ""}`,
        ),
      ),
      ...(m.signIn ? [row("Sign-in", m.signIn.title)] : []),
      ...(m.choices.length
        ? [row("Choices", m.choices.map((choice) => `${choice.kind}: ${choice.tag}`).join(", "))]
        : []),
      ...(names.providers.length ? [row("Routes", names.providers.join(", "))] : []),
      ...(m.things.length ? [row("Capabilities", m.things.join(", "))] : []),
      ...(names.account ? [row("Account prefix", names.account)] : []),
      ...(m.migrations.length ? [row("Data migrations", m.migrations.join(", "))] : []),
    ].join(""),
  );
}
function packContents(
  item: Extract<Listing, { kind: "pack" }>,
  members: readonly Listing[],
): string {
  return (
    notice(
      "Providers are connected separately",
      "Connect a provider from Marketplace. Packs do not add provider credentials or a paid search key.",
    ) +
    card(
      "What it sets up",
      item.pack.choices
        .map((choice) => row(choice.kind, `${choice.member} · ${choice.tag}`))
        .join("") +
        item.pack.settings
          .map((setting) => row(setting.setting, `${setting.member} · ${setting.value}`))
          .join("") || row("Plugins", "The exact members below"),
    ) +
    card(
      `${members.length} exact members`,
      members
        .map((member) =>
          row(
            label(member),
            `${member.entry.id} · ${member.entry.version} · ${member.entry.publisher} · ${line(member)} · ${publisherLabel([member])} · SHA-256 ${member.entry.sha256}`,
            `<span class="actions evidence">${fileLink(artifactPath(member.entry), "Download exact version")}${fileLink(publisherProofPath(member.entry), "Publisher signature")}${continuityProofPath(member.entry) ? fileLink(continuityProofPath(member.entry)!, "Continuity proof") : ""}</span>`,
          ),
        )
        .join(""),
    )
  );
}
function detail(group: readonly Listing[], listings: readonly Listing[]): string {
  const first = group[0]!;
  const groupLink = GROUPS.find((g) => groupsFor(first).includes(g.id));
  const top = `<div><a href="${MARKET}">Marketplace</a>${groupLink ? ` › ${link(`${MARKET}?group=${groupLink.id}`, groupLink.label)}` : ""}</div>${heading(label(first), `${first.entry.publisher} · ${first.entry.id}${first.kind === "pack" ? ` · ${first.pack.members.length} plugins` : ""}`)}<div class="actions">${badge(group)} ${whatMeans}</div>${byJai(group) ? `<p>${e(BY_JAI_MEANS)}</p>` : ""}<p class="description">${e(line(first))}</p>`;
  return (
    top +
    (group.length > 1
      ? `<div class="actions"><a class="button primary install-link" href="${e(installLink(first.entry))}">Install in JAI</a><span class="mobile-install" hidden>Install from JAI on your Mac.</span><button class="button primary mobile-install" disabled hidden>Install in JAI</button><p>JAI opens the install confirmation and shows the selected version. Exact downloads are below.</p></div>`
      : "") +
    group
      .map((item) => {
        const members = item.kind === "pack" ? memberList(item, listings) : [];
        return `<section class="version" aria-label="Version ${e(item.entry.version)}">${group.length > 1 ? `<h2>Version ${e(item.entry.version)}</h2>` : ""}${downloadActions(item, platform(item, members), group.length === 1)}${notice("Runs with your access", "Plugin code can read or change files and use the network with your device account. JAI applies permissions only to actions done through it, and does not enforce the network and program lists. Plugins run without an OS sandbox.")}${item.kind === "plugin" ? declarations(item) : packContents(item, members)}${packageCard(item, members)}</section>`;
      })
      .join("") +
    link(CONTACT, "Contact the Marketplace")
  );
}
function publisher(entries: readonly Listing[]): string {
  const first = entries[0]!;
  return `<a href="${MARKET}">Marketplace</a>${heading(first.entry.publisher, `Publisher · ${first.entry.identity.publisherId}`)}<div>${badge(entries)}</div>${byJai(entries) ? notice("By JAI", BY_JAI_MEANS) : notice("Publisher identity has not been verified", "Signed packages verify file integrity and registered signing key ownership.")}${card("Plugins and packs", groupById(entries).map(resultRow).join(""))}${link(CONTACT, "Contact the Marketplace")}`;
}
const home = `${heading("What is JAI?")}<section class="home-transcript" aria-label="About JAI"><p class="question">What is JAI?</p><div class="reply"><p>JAI is an open-source AI harness, pluggable in five slots: Context, Memory, Router, Skills and Logger. Today, model providers and tools come from JAI’s own plugins.</p><p>Use JAI’s interface, customize it with themes, or build your own on JAI Core. Plugins run in the Mac app, not in apps built on Core. Your chats stay on your device.</p><div class="actions">${link(MARKET, "Explore Marketplace", "button primary")}${link("/download/", "Get JAI", "button")}</div></div></section>${card("Learn about JAI", [row("Which models can I use?", "", link(`${MARKET}?group=models`, "Models")), row("How do plugins work?", "", link("/docs/plugins/", "Plugin guide")), row("Is my data private?", "", link("/privacy/", "Privacy"))].join(""))}`;
const terms = `${heading("Terms", "Draft for review before publication.")}${card("Marketplace packages", "<p>Plugins run on your device. Review the publisher, version, declared access and package information before installation.</p>")}${card("Support and reporting", `<p>Report concerns or ask about a withdrawn package through the Marketplace contact.</p>${link(CONTACT, "Contact the Marketplace")}`)}${card("Licenses", "<p>Each package lists its license and source details where available. Its own license applies.</p>")}`;
const privacy = `${heading("Privacy", "Draft for review before publication.")}${card("Marketplace requests", "<p>This static site runs its search in your browser and has no account, analytics or tracking features. The hosting service receives ordinary web requests, including IP addresses and download requests.</p>")}${card("On your device", "<p>JAI keeps chats, settings and plugin state in your local profile. The services you connect receive data required by your requests and have their own privacy policies.</p>")}${card("Contact", link(CONTACT, "Privacy questions"))}`;
const docs = `${heading("Plugin guide")}${card("Installing plugins", `<p>Browse ${link(MARKET, "Marketplace")}, review a package, and open its confirmation sheet in JAI. You can also download the exact archive, matching publisher signatures, signed catalog, delegation and revocation files. Select them together with Import Plugin in JAI while the metadata is current.</p>`)}<section class="card" id="publisher-identity"><h2>Publisher identity</h2><p><strong>By JAI</strong>: made and signed by the JAI project. The package is signed with the publisher key this website pins for JAI. This does not mean the code was audited.</p><p><strong>Unverified publisher</strong>: the package signature establishes integrity and the catalogued signing identity, but the publisher's real-world identity has not been verified.</p><p>Review the access declarations and code before installing any plugin.</p></section>${card("Local access", "<p>Plugins run in separate processes with your operating-system permissions. User approval controls JAI-mediated actions. Local plugins have the access of your account.</p>")}${card("Package verification", "<p>Each package page exposes its version, SHA-256 digest and signed metadata. JAI checks the signed catalog, artifact digest, publisher proof and revocations before installation.</p>")}`;
function downloadPage(release?: ReleaseDownload): string {
  const content = release
    ? `<p>Developer preview ${e(release.version)} · Apple silicon macOS · ${Math.ceil(release.size / (1024 * 1024))} MB</p><div class="actions">${link(release.url, "Download JAI for Mac", "button primary")}${link(release.checksumUrl, "SHA-256 checksum")}</div><label class="hash-field">SHA-256<input class="hash" readonly value="${e(release.sha256)}"></label><button type="button" class="button copy-hash">Copy SHA-256</button><p>Open the downloaded ZIP and move JAI to Applications. The phone app is in development.</p>`
    : "<p>The first public release is being prepared. Download will be available when it is ready.</p><p>Apple silicon macOS is the first supported desktop platform. The phone app is in development.</p>";
  return `${heading("Download")}${card("JAI for Mac", content)}${card("After you open it", `<p>Open Marketplace to connect a provider and install Context. Choose a pack or individual plugins to add other capabilities.</p>${link(MARKET, "Explore Marketplace", "button")}`)}`;
}
export function renderPages(
  listings: readonly Listing[],
  mode: "fixture" | "release",
  release?: ReleaseDownload,
): ReadonlyMap<string, string> {
  const pages = new Map<string, string>();
  const add = (path: string, title: string, body: string, current = path) => {
    if (pages.has(path)) throw new Error(`Duplicate site path ${path}`);
    pages.set(path, layout(title, body, current, mode));
  };
  add("/", "Home", home);
  add("/terms/", "Terms", terms);
  add("/privacy/", "Privacy", privacy);
  add("/docs/plugins/", "Docs", docs);
  add("/download/", "Download", downloadPage(release));
  add(MARKET, "Marketplace", marketplace(listings));
  for (const group of groupById(listings))
    add(urlFor(group[0]!.entry), label(group[0]!), detail(group, listings), MARKET);
  const publishers = new Map<string, Listing[]>();
  for (const item of listings) {
    const id = item.entry.identity.publisherId;
    const group = publishers.get(id) ?? [];
    group.push(item);
    publishers.set(id, group);
  }
  for (const group of publishers.values())
    add(publisherUrl(group[0]!.entry), group[0]!.entry.publisher, publisher(group), MARKET);
  return pages;
}
