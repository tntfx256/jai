import { parsePack, validatePackMembers } from "../../packages/plugin-store/src/pack.ts";

const starter = [
  ["context", "context", "jai@1"],
  ["instructions", "instructions", "jai@1"],
  ["logger", "logs", "file@1"],
  ["memory", "memory", "learned@4"],
  ["web", "tool", "tavily@1"],
  ["planner"],
  ["skills", "skills", "workspace@2"],
];
const pro = [
  ...starter,
  ["files", "tool", "mac-files@1"],
  ["images", "tool", "mac-images@1"],
  ["browser", "tool", "jai-browser@1"],
  ["bash", "tool", "mac-bash@2"],
  ["router", "router", "cards@1"],
];

/** The caller supplies exact catalogue entries for the independently verified plugin artifacts. */
export function officialPacks(listings, version = "1.0.0") {
  const make = (name, label, line, recipe) => {
    const selected = recipe.map(([member]) => {
      const matches = listings.filter(
        ({ entry }) => entry.id === `jai/${member}` && entry.kind === "plugin",
      );
      if (matches.length !== 1) throw new Error(`Expected one exact jai/${member} artifact`);
      return matches[0];
    });
    const pack = {
      format: 1,
      source: "marketplace",
      id: `jai/${name}`,
      version,
      label,
      line,
      members: selected.map(({ entry: { id, version, sha256, identity } }) => ({
        id,
        version,
        sha256,
        identity,
      })),
      choices: recipe.flatMap(([member, kind, tag]) =>
        kind ? [{ member: `jai/${member}`, kind, tag }] : [],
      ),
      settings: [],
    };
    const bytes = Buffer.from(JSON.stringify(pack));
    validatePackMembers(parsePack(bytes), selected);
    return { pack, bytes };
  };
  return [
    make("starter-pack", "Starter Pack", "Everyday chat and planning", starter),
    make("pro-pack", "Pro Pack", "Chat with tools and routing", pro),
  ];
}
