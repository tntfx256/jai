/** The router slot's contract. */

/** How `cards@1` (Router) sees a turn: the row of its table that matched, the tier and effort it gives, and why, in one line. */
export type TurnProfile = "stuck" | "hard" | "work" | "visual" | "light" | "general";

export interface RoutePlan {
  profile: TurnProfile;
  tier: "fast" | "everyday" | "frontier" | "visual";
  effort: "low" | "medium" | "high" | "xhigh";
  why: string;
}

import type { Route, RouteQuota } from "./contracts.ts";

/** What the engine passes to a router slot's `route` (selectRoute in @jai/router-plugin/select) to choose a route for a turn. */
export interface RouterInput {
  routes: Route[];
  savedRoutes?: Route[];
  preferred?: string;
  chat?: any;
  effort?: string;
  taskClass?: string;
  defaults?: { quick?: string; reasoning?: string };
  quotaFor?: (route: Route) => any;
  inFlightFor?: (route: Route) => number;
  /** Serializable quota map keyed by `route.id` for out-of-process routers. */
  quotaMap?: Readonly<Record<string, RouteQuota>>;
  /** Serializable in-flight count map keyed by `route.id` for out-of-process routers. */
  inFlightMap?: Readonly<Record<string, number>>;
  maxRunsPerAccount?: number;
  /** cards@1's plan for the turn (model-catalog.ts `planTurn`); absent under keywords@1. */
  plan?: RoutePlan;
  /** Every subscription is limited: Automatic chooses among the API-key routers' routes, as it does among subscriptions. */
  keys?: boolean;
}

export type RouterChoice = { route: Route; reason?: string };

/** A message of the chat, as far as a router reads it. */
export interface TurnMessage {
  role: string;
  content: string;
  sender?: string | null;
  status?: string;
  metrics?: {
    modelRequests?: number;
    endCause?: string;
    /** The reply ended at its context budget; the next turn continues it. */
    checkpoint?: boolean;
    /** What the router recorded for the reply (`RouterSlot.record`). */
    routePlan?: { profile?: TurnProfile; tier?: RoutePlan["tier"]; effort?: RoutePlan["effort"] };
    routeWhy?: unknown;
  } | null;
  /** An answer on a question card (getChat); `picked` when an option was clicked: words the model wrote, not the user's. */
  decisionAnswer?: unknown;
}

/** Facts the engine has about a turn, beyond its messages. */
export interface TurnFacts {
  /** A folder is attached to the chat (it works in a checkout or a folder). */
  folder?: boolean;
  /** The turn carries an image. */
  image?: boolean;
  /** The turn is an agent's. */
  agent?: boolean;
  /** An agent's brief and acceptance check: its request when no one has typed to it. */
  brief?: string;
}

/** What `RouterSlot.plan` is given: the chat as the turn found it, without the reply being written. */
export interface RouteTurn {
  messages: readonly TurnMessage[];
  /** Read only when the plan is made anew: a checkpoint continuation keeps the plan before it, and reads none of these. */
  facts?(): TurnFacts;
  /** Serializable snapshot of `facts()` for out-of-process routers. */
  factsData?: TurnFacts;
}

/** What a pass may choose from: the models of the day, the older ones kept only as a saved default, and the effort they run at. */
export interface Admission {
  current: Route[];
  saved: Route[];
  effort: string | undefined;
}

/** What `RouterSlot.admit` is told besides the routes. */
export interface AdmitFacts {
  chat: { messages?: readonly TurnMessage[]; text?: string };
  taskClass?: string;
  /** The saved default models, one for a quick request and one for a reasoning request. */
  defaults: { quick?: string | null; reasoning?: string | null };
  /** The admission that starts each pass gives the saved default a place; the ones that narrow to one model after a failure do not. */
  useDefault: boolean;
  /** The effort the chat asks for. */
  requested?: string;
  /** Every subscription is limited: the API-key routes are admitted instead of the subscriptions'. */
  keys: boolean;
}

/**
 * A router choice, as the core sees it: what it plans once for a turn, and the questions the engine asks on every pass of the failover
 * loop. The plan is plain data (`RoutePlan`, or null for none) that the engine hands back with each question, so a slot keeps no state.
 * The questions are synchronous and pure. They read no storage and call no model. A slot admits only routes it was given, and an effort
 * only a route offers. `route` is the pick itself: the one question that may take time (it is asynchronous), asked once per pass.
 */
export interface RouterSlot {
  id: string;
  version: number;
  /** Once per turn, Automatic only: the plan for the turn, or null for none. */
  plan(turn: RouteTurn): RoutePlan | null | Promise<RoutePlan | null>;
  /** The routes a pass may choose from, and the effort they run at. */
  admit(
    plan: RoutePlan | null,
    current: Route[],
    saved: Route[],
    facts: AdmitFacts,
  ): Admission | Promise<Admission>;
  /** The effort a route runs at, when `requested` is the effort the pass asks for. */
  effortFor(
    route: Pick<Route, "efforts" | "defaultEffort">,
    plan: RoutePlan | null,
    requested: string | undefined,
  ): string | undefined | Promise<string | undefined>;
  /** Whether a route of the model the turn is on can take the next try, when `admitted` is the effort the pass admitted. */
  keepsModel(
    route: Pick<Route, "efforts" | "defaultEffort">,
    plan: RoutePlan | null,
    admitted: string | undefined,
  ): boolean | Promise<boolean>;
  /** The effort a cooled-down account is checked at, when `requested` is the chat's effort. */
  turnEffort(
    plan: RoutePlan | null,
    requested: string | undefined,
  ): string | undefined | Promise<string | undefined>;
  /**
   * The pick, on every pass: the route and the reason for it, from the routes the pass may choose from. For Automatic it chooses among
   * them (by `plan`, when there is one); for a pinned model it places the account. It gives a route of `input.routes` or
   * `input.savedRoutes`, or throws: the engine refuses any other.
   */
  route(input: RouterInput): RouterChoice | Promise<RouterChoice>;
  /** What the reply's metrics keep of the plan, or null for none. */
  record(
    plan: RoutePlan | null,
  ):
    | { plan: Pick<RoutePlan, "profile" | "tier" | "effort">; why: string }
    | null
    | Promise<{ plan: Pick<RoutePlan, "profile" | "tier" | "effort">; why: string } | null>;
}
