/**
 * What each model JAI offers is for, from its vendor's own pages, and when to use each effort level: the cards Automatic's `cards@1`
 * router chooses by (docs/adr/0001-pluggable-harness.md, Router), and the text JAI shows about a model. Checked on 10 December 2026;
 * a card names its sources, so a later check can see what changed. A provider's own description of a model (the ChatGPT catalogue's)
 * is kept on the route and shown before the card's line.
 *
 * `tier` is how `cards@1` uses a model: `fast` for light questions, `everyday` for most work, `frontier` for work that is stuck,
 * `visual` for images. Claude and Gemini cards serve descriptions only: those models are outside Automatic.
 */
import type { Effort } from "@jai/plugin-api/effort";
import { modelFamily } from "@jai/plugin-api/models";
import type { Route } from "@jai/plugin-api/contracts";

export type ModelTier = "fast" | "everyday" | "frontier" | "visual";

export interface ModelCard {
  /** The family as `modelFamily` names it: `gpt:sol`, `claude:opus`, `gemini:neon`. */
  family: string;
  name: string;
  /** The vendor's own line for it. */
  vendorLine: string;
  bestFor: string;
  notFor?: string;
  tier: ModelTier;
  /** The vendor's default effort, where it states one. */
  defaultEffort?: Effort;
  /** When the vendor says to use each level. */
  effortGuide: Partial<Record<Effort, string>>;
  sources: string[];
  checked: string;
}

const CHECKED = "2026-12-10";
const OPENAI_EFFORTS = {
  low: "Tool use and planning; fast responses with lighter reasoning.",
  medium: "The default: everyday tasks, balancing speed and depth.",
  high: "Hard debugging and complex problems.",
  xhigh: "Deep research and long asynchronous work, only where evals show a gain.",
  max: "The most complex tasks.",
};
const OPENAI = [
  "https://developers.openai.com/api/docs/models",
  "https://developers.openai.com/api/docs/guides/reasoning",
  "https://learn.chatgpt.com/docs/models",
];
const ANTHROPIC = [
  "https://platform.claude.com/docs/en/models/overview",
  "https://platform.claude.com/docs/en/build-with-claude/effort",
  "https://platform.claude.com/docs/en/about-claude/models/choosing-a-model",
];
const GOOGLE = [
  "https://aistudio.google.com/docs/models",
  "https://aistudio.google.com/docs/thinking",
  "https://aistudio.google.com/docs/choosing-a-model",
];
const GEMINI_EFFORTS = {
  low: "Latency- or cost-sensitive chat and volume work.",
  medium: "Interactive coding and latency-sensitive tool calls.",
  high: "The recommended default for hard work.",
  xhigh: "Hard problems where high falls short; can overthink simple extraction.",
};

export const MODEL_CARDS: readonly ModelCard[] = Object.freeze([
  {
    family: "gpt:astra",
    name: "GPT Astra",
    vendorLine: "Most capable model for complex coding and professional work.",
    bestFor: "The toughest projects and the most demanding work.",
    notFor:
      "Everyday work: Sol comes within half a point of it on FrontierCode 2.0 at about a fifth of the cost (vendor-reported).",
    tier: "frontier",
    effortGuide: OPENAI_EFFORTS,
    sources: [...OPENAI, "https://openai.com/index/introducing-gpt-6-2-astra-sol/"],
    checked: CHECKED,
  },
  {
    family: "gpt:sol",
    name: "GPT Sol",
    vendorLine: "Fast, go-to model for coding and everyday work.",
    bestFor: "Everyday coding, agents at scale, general work.",
    tier: "everyday",
    effortGuide: OPENAI_EFFORTS,
    sources: [...OPENAI, "https://openai.com/index/introducing-gpt-6-2-astra-sol/"],
    checked: CHECKED,
  },
  {
    family: "gpt:terra",
    name: "GPT Terra",
    vendorLine: "Efficient model that excels at visual understanding and computer use.",
    bestFor: "Images, screenshots, computer use, writing.",
    notFor: "Hard coding and long agent work: Sol and Astra are positioned for those.",
    tier: "visual",
    effortGuide: OPENAI_EFFORTS,
    sources: OPENAI,
    checked: CHECKED,
  },
  {
    family: "gpt:luna",
    name: "GPT Luna",
    vendorLine: "Fast and affordable model for easier tasks.",
    bestFor: "High-volume, focused, easy tasks and short questions.",
    notFor: "Multi-step work in a repository.",
    tier: "fast",
    defaultEffort: "medium",
    effortGuide: OPENAI_EFFORTS,
    sources: OPENAI,
    checked: CHECKED,
  },
  {
    family: "claude:fable",
    name: "Claude Fable",
    vendorLine: "For demanding reasoning and long-horizon agentic work.",
    bestFor: "The hardest reasoning and long agentic runs.",
    tier: "frontier",
    defaultEffort: "high",
    effortGuide: {
      low: "Subagents and quick tasks.",
      medium: "Interactive coding and everyday knowledge work.",
      high: "The default; start here.",
      xhigh: "The hardest long-running work, where a gain is measured.",
      max: "Slow; often a small gain.",
    },
    sources: [
      ...ANTHROPIC,
      "https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-fable-5-2",
    ],
    checked: CHECKED,
  },
  {
    family: "claude:opus",
    name: "Claude Opus",
    vendorLine: "For long-running agentic coding and knowledge work.",
    bestFor: "Long agentic coding and knowledge work.",
    tier: "frontier",
    defaultEffort: "medium",
    effortGuide: {
      low: "Close to medium on several coding evals (vendor-reported).",
      medium: "The default; start here.",
      high: "Harder problems.",
      xhigh: "Only for measured gains.",
      max: "Only for measured gains.",
    },
    sources: [
      ...ANTHROPIC,
      "https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-5",
    ],
    checked: CHECKED,
  },
  {
    family: "claude:sonnet",
    name: "Claude Sonnet",
    vendorLine: "The best combination of speed and intelligence.",
    bestFor: "Everyday coding and agents.",
    notFor: "The hardest long-horizon work, which the vendor gives to Opus.",
    tier: "everyday",
    defaultEffort: "high",
    effortGuide: {
      low: "Chat; may skip verification in agent work.",
      medium: "Well-specified agentic coding, and chat.",
      high: "The default; harder agentic work.",
    },
    sources: [
      ...ANTHROPIC,
      "https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-sonnet-5-5",
    ],
    checked: CHECKED,
  },
  {
    family: "claude:haiku",
    name: "Claude Haiku",
    vendorLine:
      "For high-volume, latency-sensitive tasks such as classification, extraction, and routing.",
    bestFor: "Fast, simple, high-volume tasks.",
    tier: "fast",
    defaultEffort: "medium",
    effortGuide: {
      low: "Chat, short tool tasks and simple volume; may skip a check in long agent prompts.",
      medium: "The default, agentic coding included.",
      high: "Knowledge work and strict instruction following.",
    },
    sources: [
      ...ANTHROPIC,
      "https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-haiku-5-5",
    ],
    checked: CHECKED,
  },
  {
    family: "gemini:carbon",
    name: "Gemini Carbon",
    vendorLine: "Our strongest reasoning model, built for complex software engineering.",
    bestFor: "Multi-hour runs, deep research, security audits.",
    notFor: "Interactive work: it is the slowest tier.",
    tier: "frontier",
    defaultEffort: "medium",
    effortGuide: GEMINI_EFFORTS,
    sources: GOOGLE,
    checked: CHECKED,
  },
  {
    family: "gemini:argon",
    name: "Gemini Argon",
    vendorLine:
      "Top-tier reasoning for hard multi-step work; deprecated, requests move to Carbon from 15 December 2026.",
    bestFor: "Nothing new: use Carbon.",
    tier: "frontier",
    defaultEffort: "medium",
    effortGuide: GEMINI_EFFORTS,
    sources: GOOGLE,
    checked: CHECKED,
  },
  {
    family: "gemini:neon",
    name: "Gemini Neon",
    vendorLine: "Frontier-level intelligence with fast end-to-end task completion.",
    bestFor: "Interactive multi-file refactors and repository debugging.",
    tier: "everyday",
    defaultEffort: "high",
    effortGuide: GEMINI_EFFORTS,
    sources: [
      ...GOOGLE,
      "https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-neon/",
    ],
    checked: CHECKED,
  },
  {
    family: "gemini:hydrogen",
    name: "Gemini Hydrogen",
    vendorLine: "Cutting-edge intelligence with speed and efficiency for everyday coding.",
    bestFor: "Routine edits, tests, worker subagents.",
    notFor: "Deep architecture work and subtle bugs, which the vendor gives to Carbon.",
    tier: "fast",
    defaultEffort: "high",
    effortGuide: GEMINI_EFFORTS,
    sources: [
      ...GOOGLE,
      "https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-hydrogen/",
    ],
    checked: CHECKED,
  },
  {
    family: "gemini:flash",
    name: "Gemini Flash",
    vendorLine: "Previous-generation Flash model; the vendor recommends Hydrogen instead.",
    bestFor: "Engineering and agent work on a budget.",
    tier: "fast",
    defaultEffort: "medium",
    effortGuide: GEMINI_EFFORTS,
    sources: GOOGLE,
    checked: CHECKED,
  },
]);

const byFamily = new Map(MODEL_CARDS.map((card) => [card.family, card]));

/** The card of a route's model, or undefined when JAI has none (a keyed router's free model, an unknown name). */
export function modelCard(route: Route): ModelCard | undefined {
  const family = modelFamily(route);
  return family ? byFamily.get(family) : undefined;
}
