import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { artifactPath } from "@jai/plugin-api/marketplace-paths";

/** Opt-in product smoke. Use an already installed Playwright driver and browsers; never install or launch a user's browser. */
export async function checkProduct({ origin, paths, entries, evidenceDir, driver }) {
  assert.ok(isAbsolute(evidenceDir), "An absolute evidence directory is required");
  assert.ok(driver && isAbsolute(driver), "Supply the installed playwright-core module entry path");
  await mkdir(evidenceDir, { mode: 0o700, recursive: true });
  const { chromium, webkit, devices } = await import(pathToFileURL(driver).href);
  const { defaultBrowserType: _, ...phone } = devices["iPhone 13"];
  const productPaths = [
    "/marketplace/",
    "/marketplace/jai/context/",
    "/marketplace/publishers/jai/",
  ];
  const context = entries.find((entry) => entry.id === "jai/context");
  const pack = entries.find((entry) => entry.kind === "pack");
  assert.ok(context && pack);
  const report = {
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    engines: [],
  };
  const full = async (page, route, colorScheme, mobile) => {
    const response = await page.goto(origin + route, { waitUntil: "load" });
    assert.equal(response.status(), 200, route);
    assert.equal(new URL(page.url()).pathname, route.split("?")[0]);
    assert.match(response.headers()["content-security-policy"], /font-src 'self'/);
    assert.equal(response.headers()["x-robots-tag"], "noindex, nofollow");
    const layout = await page.evaluate(async () => {
      await document.fonts.ready;
      const clipped = [];
      for (const node of document.querySelectorAll("a, button, input")) {
        if (node.classList.contains("skip")) continue;
        const rectangle = node.getBoundingClientRect();
        if (!rectangle.width || !rectangle.height || getComputedStyle(node).visibility === "hidden")
          continue;
        if (rectangle.left < -1 || rectangle.right > innerWidth + 1)
          clipped.push(node.textContent.trim() || node.id || node.tagName);
        if (
          node.matches("button, .button") &&
          node.clientWidth &&
          node.scrollWidth > node.clientWidth + 1
        )
          clipped.push(`content: ${node.textContent.trim()}`);
      }
      return {
        theme: document.documentElement.dataset.theme,
        viewport: innerWidth,
        scrollWidth: document.documentElement.scrollWidth,
        headings: document.querySelectorAll("main h1").length,
        loadedFonts: [...document.fonts]
          .filter((font) => font.status === "loaded")
          .map((font) => font.family),
        sidebar: getComputedStyle(document.querySelector(".sidebar")).display,
        mobileNav: getComputedStyle(document.querySelector(".mobile-nav")).display,
        clipped,
        violations: window.__marketplaceCsp,
      };
    });
    assert.equal(layout.theme, colorScheme, route);
    assert.equal(layout.headings, 1, route);
    assert.ok(
      layout.loadedFonts.includes("JAI Plex Web"),
      `${route}: self-hosted font did not load`,
    );
    assert.ok(
      layout.scrollWidth <= layout.viewport + 1,
      `${route}: horizontal overflow ${layout.scrollWidth}/${layout.viewport}`,
    );
    assert.deepEqual(layout.clipped, [], `${route}: clipped actions`);
    assert.deepEqual(layout.violations, [], `${route}: CSP violations`);
    assert.equal(layout.sidebar === "none", mobile, route);
    assert.equal(layout.mobileNav !== "none", mobile, route);
    return layout;
  };
  for (const [name, type] of [
    ["webkit", webkit],
    ["chromium", chromium],
  ]) {
    const browser = await type.launch({ headless: true });
    const result = { name, version: browser.version(), contexts: [] };
    report.engines.push(result);
    try {
      for (const [size, colorScheme] of [
        ["desktop", "light"],
        ["mobile", "dark"],
        ["desktop", "dark"],
        ["mobile", "light"],
      ]) {
        const mobile = size === "mobile";
        const options = mobile
          ? { ...phone, deviceScaleFactor: 1 }
          : { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };
        const session = await browser.newContext({
          ...options,
          colorScheme,
          acceptDownloads: true,
        });
        const checked = {
          size,
          colorScheme,
          viewport: options.viewport,
          routes: [],
          interactions: [],
          screenshots: [],
          screenshotToolMessages: [],
        };
        result.contexts.push(checked);
        const errors = [];
        const external = [];
        const fonts = new Set();
        try {
          await session.route("**/*", async (route) => {
            const url = new URL(route.request().url());
            if (url.origin !== origin) {
              external.push(url.href);
              await route.abort();
            } else await route.continue();
          });
          await session.addInitScript(() => {
            window.__marketplaceCsp = [];
            document.addEventListener("securitypolicyviolation", (event) => {
              window.__marketplaceCsp.push(`${event.violatedDirective}: ${event.blockedURI}`);
            });
            // Exercise keyboard activation but keep the native handler and installed JAI untouched.
            document.addEventListener(
              "click",
              (event) => {
                const element = event.target.closest?.("a.install-link");
                if (element?.getAttribute("href")?.startsWith("jai://")) {
                  window.__marketplaceActivatedInstall = {
                    href: element.getAttribute("href"),
                    trusted: event.isTrusted,
                  };
                  event.preventDefault();
                }
              },
              true,
            );
          });
          const page = await session.newPage();
          page.on("console", (message) => {
            if (message.type() === "error") errors.push(message.text());
          });
          page.on("pageerror", (error) => errors.push(error.message));
          page.on("response", (response) => {
            if (response.status() >= 400) errors.push(`${response.status()} ${response.url()}`);
          });
          page.on("request", (request) => {
            if (request.resourceType() === "font") fonts.add(request.url());
          });
          const routes =
            (size === "desktop" && colorScheme === "light") || (mobile && colorScheme === "dark")
              ? paths
              : productPaths;
          const screenshot = async (label) => {
            const filename = `${name}-${size}-${colorScheme}-${label}.png`;
            // WebKit's Playwright screenshot preparation injects a temporary `body {}` stylesheet
            // to synchronize animations. The strict site CSP correctly rejects it. Measure and
            // record that tool-only diagnostic separately, without weakening the site's CSP.
            assert.deepEqual(errors, [], "No product errors before screenshot");
            assert.deepEqual(await page.evaluate(() => window.__marketplaceCsp), []);
            await page.screenshot({
              path: join(evidenceDir, filename),
              animations: "allow",
              caret: "initial",
            });
            await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
            const captureViolations = await page.evaluate(() => window.__marketplaceCsp.splice(0));
            if (name === "webkit" && errors.length) {
              assert.deepEqual(errors, [
                "Refused to apply a stylesheet because its hash, its nonce, or 'unsafe-inline' does not appear in the style-src directive of the Content Security Policy.",
              ]);
              assert.deepEqual(captureViolations, ["style-src-elem: inline"]);
              checked.screenshotToolMessages.push({
                screenshot: filename,
                message: errors.pop(),
                violations: captureViolations,
              });
            } else assert.deepEqual(captureViolations, [], "No product CSP errors at screenshot");
            checked.screenshots.push(filename);
          };
          for (const route of routes) {
            const layout = await full(page, route, colorScheme, mobile);
            checked.routes.push({
              path: route,
              loadedFonts: layout.loadedFonts,
              viewport: layout.viewport,
              scrollWidth: layout.scrollWidth,
            });
            if (productPaths.includes(route))
              await screenshot(
                route === "/marketplace/"
                  ? "browse"
                  : route.includes("publishers")
                    ? "publisher"
                    : "plugin",
              );
            if (route.includes("/packs/") && route.endsWith(`${pack.id}/`))
              await screenshot("pack");
          }
          await full(page, "/marketplace/", colorScheme, mobile);
          const search = page.locator("#search");
          for (
            let i = 0;
            i < 20 && !(await search.evaluate((element) => element === document.activeElement));
            i++
          )
            await page.keyboard.press("Tab");
          assert.equal(
            await search.evaluate((element) => element === document.activeElement),
            true,
            "Tab to Marketplace search",
          );
          assert.equal(
            await search.evaluate(
              (element) =>
                element.matches(":focus-visible") &&
                parseFloat(getComputedStyle(element).outlineWidth) >= 2 &&
                getComputedStyle(element).outlineStyle === "solid",
            ),
            true,
            "Visible keyboard focus",
          );
          await screenshot("keyboard-focus");
          await page.keyboard.type("jai/context");
          await page.keyboard.press("Enter");
          assert.equal(await page.locator("#result-count").textContent(), "1 result");
          assert.equal(new URL(page.url()).searchParams.get("q"), "jai/context");
          assert.equal(await page.locator("#browse").isHidden(), true);
          await screenshot("search-result");
          const view = page.locator("#result-list [data-result]:visible a");
          assert.equal(await view.getAttribute("href"), "/marketplace/jai/context/");
          await view.focus();
          await Promise.all([
            page.waitForURL(origin + "/marketplace/jai/context/"),
            page.keyboard.press("Enter"),
          ]);
          checked.interactions.push("Tab focus, search and Enter opens exact plugin");
          const install = page.locator(".install-link");
          const href = `jai://install/${context.id}`;
          assert.equal(await install.getAttribute("href"), href);
          if (mobile) {
            assert.ok(await install.isHidden());
            assert.ok(await page.locator("button.mobile-install").isDisabled());
            assert.ok(await page.locator("span.mobile-install").isVisible());
          } else {
            await install.focus();
            await page.keyboard.press("Enter");
            assert.deepEqual(await page.evaluate(() => window.__marketplaceActivatedInstall), {
              href,
              trusted: true,
            });
          }
          checked.interactions.push(
            mobile
              ? "Mobile native install disabled"
              : "Trusted keyboard activation captured exact native link before dispatch",
          );
          for (const entry of [context, pack]) {
            const route = `/marketplace/${entry.kind === "pack" ? "packs/" : ""}${entry.id}/`;
            await full(page, route, colorScheme, mobile);
            const locator = page.locator(`a[download][href="${artifactPath(entry)}"]`).first();
            const [download] = await Promise.all([page.waitForEvent("download"), locator.click()]);
            const bytes = await readFile(await download.path());
            assert.equal(createHash("sha256").update(bytes).digest("hex"), entry.sha256);
            await download.delete();
            checked.interactions.push(`Exact ${entry.kind} download SHA-256 verified`);
          }
          await full(page, "/marketplace/", colorScheme, mobile);
          const browse = page.locator('#browse a[href="/marketplace/?group=models"]');
          await browse.focus();
          await Promise.all([
            page.waitForURL(origin + "/marketplace/?group=models"),
            page.keyboard.press("Enter"),
          ]);
          assert.equal(await page.locator("#result-count").textContent(), "3 results");
          await search.focus();
          await page.keyboard.type("does-not-exist");
          assert.equal(await page.locator("#result-count").textContent(), "0 results");
          assert.ok(await page.locator("#no-results").isVisible());
          await page.getByRole("link", { name: "Clear Search" }).click();
          await page.waitForURL(origin + "/marketplace/");
          assert.ok(await page.locator("#browse").isVisible());
          checked.interactions.push("Keyboard category filter, no-results and clear");
          assert.ok(
            fonts.size > 0 && [...fonts].every((url) => url.startsWith(origin + "/assets/fonts/")),
            "Fonts must be self-hosted",
          );
          checked.fontRequests = [...fonts].map((url) => new URL(url).pathname);
        } finally {
          checked.errors = errors;
          checked.externalRequests = external;
          await session.close();
        }
        assert.deepEqual(external, [], "No external network requests");
        assert.deepEqual(errors, [], "No browser errors or failing responses");
      }
    } finally {
      await browser.close();
      await writeFile(
        join(evidenceDir, "product-evidence.json"),
        JSON.stringify(report, null, 2) + "\n",
        { mode: 0o600 },
      );
    }
  }
}
