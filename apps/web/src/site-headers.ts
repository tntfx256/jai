import { metadataPath } from "@jai/plugin-api/marketplace-paths";

const contentSecurityPolicy = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "connect-src 'self'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join("; ");

/** Static host header rules. Metadata revalidates frequently; signed hash-addressed artifacts are immutable. */
export function siteHeaders(mode: "fixture" | "release"): string {
  const rules = [
    [
      "/*",
      {
        "Content-Security-Policy": contentSecurityPolicy,
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
        ...(mode === "fixture" ? { "X-Robots-Tag": "noindex, nofollow" } : {}),
      },
    ],
    ...(["delegation", "index", "revocations"] as const).flatMap((kind) =>
      (["json", "sig"] as const).map((extension) => [
        metadataPath(kind, extension),
        {
          "Cache-Control": "public, max-age=60, must-revalidate",
          "Content-Type":
            extension === "json" ? "application/json; charset=utf-8" : "application/octet-stream",
        },
      ]),
    ),
    ...["packages", "packs", "proofs"].map((category) => [
      `/store/v1/${category}/*`,
      {
        "Cache-Control": "public, max-age=31536000, immutable",
        "Content-Type": "application/octet-stream",
      },
    ]),
  ] as [string, Record<string, string>][];
  return (
    rules
      .map(([path, headers]) =>
        [path, ...Object.entries(headers).map(([name, value]) => `  ${name}: ${value}`)].join("\n"),
      )
      .join("\n\n") + "\n"
  );
}
export function siteRobots(mode: "fixture" | "release"): string {
  return mode === "fixture" ? "User-agent: *\nDisallow: /\n" : "User-agent: *\nAllow: /\n";
}
