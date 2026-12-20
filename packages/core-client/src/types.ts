/** The levels JAI orders and names; a provider can advertise others, which sort after these. */
export type KnownEffort =
  | "none"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max"
  | "ultra";
/** A reasoning-effort level: a known one, or any name that passes isEffort. */
export type Effort = KnownEffort | (string & {});

/** Media capabilities of a route or an individual effort variant. */
export interface MediaCapabilitySpec {
  supportsImages: boolean;
  supportedImageFormats?: readonly string[];
  supportsPdf: boolean;
}

/** A model offered by one account, as the pickers, the router and the adapters see it. */
export interface Route {
  /** Unique per account and model. */
  id: string;
  provider: string;
  /** The wire name the provider knows the model by. */
  model: string;
  displayName?: string;
  /** The provider's own one line on what the model is for (the ChatGPT catalogue's `description`), shown before its card's line. */
  description?: string;
  /** The account's label. */
  account?: string;
  /** Stable hash of the account (or API key) the route belongs to. */
  identity?: string;
  /** Local account identifier, for clearing state after an account is removed. */
  profileId?: string;
  tier?: string;
  /** 'key' for a route paid by an API key rather than a subscription. */
  billing?: string;
  free?: boolean;
  pricing?: { prompt?: number; completion?: number; request?: number };
  efforts?: Effort[];
  defaultEffort?: Effort;
  /** The effort chosen for this turn. */
  effort?: Effort;
  contextWindow?: number;
  supportsTools?: boolean;
  /** A separately selected agent owns its conversation and executes its own tools. */
  managedSession?: boolean;
  /** Runs only a complete, explicitly selected turn from an ordinary chat. */
  userTurnOnly?: boolean;
  /** Runs only for a turn whose model was picked: an ordinary chat whose user picked it (its follow-up turns included), or an agent its starter put on it. Never Automatic. */
  chatPickOnly?: boolean;
  supportsImages?: boolean;
  supportedImageFormats?: readonly string[];
  supportsPdf?: boolean;
  /** Per-effort media capabilities when effort variants differ (e.g. Antigravity families). */
  effortCapabilities?: Record<string, MediaCapabilitySpec>;
  exhausted?: boolean;
  /** Earlier route IDs mapped to the effort they meant. */
  legacyEfforts?: Record<string, Effort>;
  /** The wire model for each effort, where effort variants are separate models. */
  effortModels?: Record<string, string>;
  /** The exact wire model chosen for this turn, or the one an older route ID named. */
  wireModel?: string;
  /** Explicit picker visibility declared by the provider. */
  pickerVisible?: boolean;
  /** Provider group label supplied by the provider. */
  providerLabel?: string;
}

/** A subscription model with a provider reset time or JAI’s estimated retry time. */
export interface RouteCooldown extends Pick<
  Route,
  | "provider"
  | "model"
  | "account"
  | "identity"
  | "displayName"
  | "contextWindow"
  | "legacyEfforts"
  | "supportsTools"
  | "supportsImages"
  | "supportedImageFormats"
  | "supportsPdf"
  | "effortCapabilities"
> {
  routeId: string;
  resetAt: number;
  estimated: boolean;
}

export type AttachmentKind = "image" | "pdf" | "text";
export type AttachmentStatus = "processing" | "ready" | "error";

/** Renderer-safe metadata for a user attachment (never raw bytes or extracted text). */
export interface AttachmentSummary {
  id: string;
  kind: AttachmentKind;
  filename: string;
  mimeType: string;
  byteSize: number;
  width?: number;
  height?: number;
  pageCount?: number;
  estimatedTokens: number;
  status: AttachmentStatus;
  error?: string;
}

/** One item of a chat's inbox: a report waiting for it, or an agent whose result is not verified. */
export interface InboxItem {
  id: string;
  /** `job`: a background job's end the chat was not woken for yet (index.ts `jobEnded`). */
  kind: "report" | "unverified" | "job";
  /** The chat the report came from, for a report and an unverified result; the job's ID for a job. */
  sourceId?: string;
  title: string;
  detail: string | null;
}

/** What a chat that has agents has waiting: up to 50 items, how many more there are, and why a wake has not run, if one is due. */
export interface CoordinationInbox {
  items: InboxItem[];
  remaining: number;
  waiting: "running" | "loop" | "pending" | null;
}

/** The question a chat is waiting on the user for. */
export interface OpenDecision {
  id: string;
  question: string;
  options: string[];
  recommended: number;
  /** A schedule card in the agent's message asks this, or a skill card where a question goes: the app draws that card, not a question card. */
  card?: "schedule" | "skill" | "planner";
  /** For a skill card (skill-write.ts): the file or the changes Save writes, and where. */
  skill?: SkillCard;
}

/** A line of a skill card: unchanged, added, removed, or a gap where unchanged lines are left out. */
export type SkillLine = { text: string; change?: "add" | "del" | "gap" };
/** What a skill card shows (skill-write.ts): the whole file for a new skill, the changed lines for an update, and where (home as ~). */
export interface SkillCard {
  kind: "create" | "update";
  name: string;
  place: "shared" | "project";
  path: string;
  lines: SkillLine[];
}

/** A row of `listChats()`: what the sidebar lists of a chat. */
export interface ChatListRow {
  id: string;
  title: string;
  draft: string;
  status: string;
  role: "chat" | "agent";
  parentChatId: string | null;
  workState: string | null;
  preferredRoute: string;
  preferredEffort: string | null;
  folderId: string | null;
  workspacePath: string | null;
  position: number;
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string;
  /** A run's chat (docs/design/schedules.md): its schedule. Run chats stay out of the chat list. */
  scheduleId?: string | null;
  /** The Planner's chat (docs/planner-plan.md, part 2): it stays out of the chat list and is opened from the Planner entry. */
  planner?: boolean;
}

/**
 * What `listChatSummaries()` returns for a chat: its list row, and the fields `getChat()` also returns that the shell shows without a
 * transcript. Each is what `getChat()` returns for the chat at that moment. A summary has no `messages`, `queuedMessages` or
 * `draftAttachments`, and none of `taskClass`, `brief`, `briefContext`, `originMessageId`,
 * `summary` or `compactedThrough`, which `getChat()` returns and `listChats()` does not.
 */
export interface ChatSummary extends ChatListRow {
  outcome: string | null;
  resultSummary: string | null;
  decision: OpenDecision | null;
  inbox: CoordinationInbox;
}

export type QuoteFrom =
  | { type: "message"; who: "assistant" | "user" | "both" }
  | { type: "file"; path: string; lines?: [number, number] };

export type Ref =
  | {
      id: string;
      kind: "chat";
      chatId: string;
      title: string;
      /** Taken by the engine when the message is sent; the window cannot set it. */
      excerpt?: string;
      date?: string;
    }
  | { id: string; kind: "file" | "folder"; path: string }
  | { id: string; kind: "quote"; text: string; comment?: string; from: QuoteFrom }
  | { id: string; kind: "skill"; name: string }
  | {
      id: string;
      /**
       * An event or a todo from the Planner (docs/planner-plan.md, part 4): its key from a read, the day it is on, and its name and when
       * as the chip says them. The name and when are the provider's words: the model gets them as untrusted data.
       */
      kind: "event" | "todo";
      key: string;
      day: string;
      title: string;
      meta: string;
    }
  | {
      id: string;
      kind: "element";
      /**
       * An element the person pointed at on a page in the Browser (docs/design/browser-pane.md, "Point at an Element"): a snapshot taken at
       * the click. Every field comes from the page, so it all reaches the model as untrusted page content. It never holds a form field's
       * value or a password.
       */
      url: string;
      /** What it is, in the app's words: Button, Heading, Link, Text, Image, Field. */
      role: string;
      /** Its name or visible text, shortened, for the chip. */
      label: string;
      /** A short path of tags from the nearest landmark ("main › section.plans › p.price"). */
      path: string;
      /** Its visible text, at most `REF_LIMITS.elementText` characters; a form field's is its name only. */
      text: string;
      /** A form field: named, its value not sent. */
      field?: boolean;
      /** The site had cookies when it was picked: the person may be signed in, and the strip and chip say its text goes to the model. */
      signedIn?: boolean;
    };

/** Why the queue is not sending (the engine's `queuePaused`). */
export type PauseReason = "stopped" | "failed" | "limited" | "timedout" | "question" | "restart";

/** A skill JAI proposes to write, waiting for Save (docs/design/settings-skills.md). */
export type SkillProposal = {
  kind: "create" | "update";
  name: string;
  place: "shared" | "project";
  /** Where it is written, with the home folder as ~. */
  path: string;
  lines: SkillLine[];
};

export type Metrics = {
  /** Model requests the reply took: Automatic reads it to tell a multi-step task (model-catalog.ts, explainTask). */
  modelRequests?: number;
  firstTextMs?: number | null;
  totalMs?: number;
  inputTokens?: number;
  estimatedTokens?: number;
  outputTokens?: number;
  contextWindow?: number;
  compactorCalls?: number;
  sources?: { summary: boolean; retrieved: boolean; role: boolean };
  retrievalBackend?: string;
  knowledgeMs?: number;
  knowledgeOmitted?: Record<string, number>;
  knowledge?: {
    source: string;
    kind: string;
    scope?: string;
    status?: string;
    hash?: string;
    reason?: string;
  }[];
  lessons?: {
    id: string;
    name: string;
    rev: number;
    helpful: number;
    harmful: number;
    explore?: boolean;
  }[];
  memory?: string;
  skills?: string;
  /** The Instructions choice this reply was sent under, its scope, and what of it was sent or skipped (engine metrics). */
  instructions?: string;
  instructionsScope?: "global" | "local";
  instructionsSources?: string[];
  instructionsSkipped?: { source: string; reason: string }[];
  instructionsFallback?: string;
  /** The chat's moved folder stopped counting: the name of the folder it is back in. */
  folderLost?: string;
  /** The ChatGPT account a failed reply ended on: the chat offers another one (OtherAccount). */
  accountEnd?: { provider: string; account: string };
  /** The reply ended in a checkpoint, and the work went on in the next one. */
  continued?: boolean;
  /** Where in the content that checkpoint begins, after what the model said while it worked. */
  checkpointAt?: number;
};
export type DecisionAnswer = {
  question: string;
  options: string[];
  /** A skill card's answer that saved nothing: why. */
  note?: string;
};
export type Message = {
  id: string;
  role: string;
  sender?: string;
  sourceId?: string | null;
  eventLabel?: string;
  /** For a message from an agent: who sent it and, for the report a turn ended with, how it ended. */
  agentNote?: {
    agentId: string;
    title: string;
    kind: "message" | "report";
    status?: string;
    evidence?: string;
  };
  decisionAnswer?: DecisionAnswer;
  content: string;
  status: string;
  route: Route | null;
  routeReason: string | null;
  outputLimit?: { retryRound?: number; stopRound?: number };
  error: string | null;
  metrics?: Metrics | null;
  attachments?: AttachmentSummary[];
  /** A message the user gave to the running turn with Send Now. */
  sentNow?: boolean;
  /** JAI's note that starts the turn after a compaction. */
  continues?: boolean;
  /** What the message points at (docs/design/refs.md). */
  refs?: Ref[];
};
/** A chat as `getChat()` returns it: the whole transcript with it. The shell does not take this type; it takes `ChatSummary`. */
export type Chat = {
  resultSummary?: string | null;
  workspacePath?: string | null;
  id: string;
  title: string;
  lastUsedAt: string;
  draft: string;
  status: string;
  preferredRoute: string;
  preferredEffort: string | null;
  taskClass?: string | null;
  /** The schedule that started this run, as returned by getChat(). */
  scheduleId?: string | null;
  role?: string;
  parentChatId?: string | null;
  folderId?: string | null;
  workState?: string | null;
  outcome?: string | null;
  inbox?: CoordinationInbox;
  queuedMessages?: {
    id: string;
    content: string;
    decisionAnswer?: DecisionAnswer;
    /** A waiting message (docs/design/message-queue.md): waiting its turn, or given to the running turn and not taken yet. */
    state?: "waiting" | "going";
    attachments?: AttachmentSummary[];
    refs?: Ref[];
  }[];
  /** Why the chat's waiting messages are not sent, or null. */
  queuePaused?: PauseReason | null;
  draftAttachments?: AttachmentSummary[];
  draftRefs?: Ref[];
  compactedThrough?: string | null;
  brief?: string | null;
  decision?: {
    id: string;
    question: string;
    options: string[];
    recommended: number;
    /** A schedule card in the agent's message asks it, or a skill card in the question's place: not a question card. */
    card?: "schedule" | "skill" | "planner";
    /** For a skill card: what Save writes, and where. */
    skill?: SkillProposal;
  } | null;
  messages: Message[];
};

/** A `jai:change` event, as far as the store reads it. */
export type ChatEvent = {
  chatId: string;
  type: string;
  chat?: Chat;
  messageId?: string;
  delta?: string;
  offset?: number;
  pending?: boolean;
  removed?: string[];
  draft?: string;
  preferredRoute?: string;
  preferredEffort?: string | null;
};

/** What the store asks of the engine. */
export interface ChatStoreApi {
  listChatSummaries(): Promise<ChatSummary[]>;
  getChat(id: string): Promise<Chat>;
  createChat(): Promise<Chat>;
  setPreferredRoute(id: string, route: string): Promise<void>;
  setPreferredEffort(id: string, effort: string): Promise<void>;
}

/** Renderer-safe metadata for one recorded tool call. */
export interface ToolActivityEntry {
  id: string;
  messageId: string;
  name: string;
  status: "running" | "complete" | "error" | "interrupted";
  startedAt: string;
  finishedAt: string | null;
  /** For a call that started an agent: the agent, read from the call's recorded result. */
  agentId?: string;
  /** For a work_in call: where the chat moved, went back to, or was not allowed to go. */
  folderMove?: { kind: "moved" | "back" | "refused"; folder: string; branch?: string };
  /** For a call that started a background job: the job and the start of its command. */
  jobId?: string;
  jobCommand?: string;
  /** For schedule_create, schedule_change and schedule_delete: the card in the message, and how it ended. */
  scheduleCard?: ScheduleCard;
  /**
   * For a completed calendar_read or todo_read: what to draw a card of. The card is drawn from the Planner's store with these arguments,
   * not from the call's result, which holds ids only (docs/planner-plan.md, part 2).
   */
  plannerCard?: { tool: "calendar_read" | "todo_read"; arguments: Record<string, unknown> };
  /** For a Planner write: the change card in the message, with Undo, or the card that asks first. */
  plannerChange?: { change: PlannerChange; decisionId?: string };
}

/** What one tool call was given and what it recorded, capped for display. Fetched when a call is opened, never with the list. */
export interface ToolDetail {
  input: string;
  result: string | null;
  truncated: boolean;
}

/** The card an agent's schedule_create, schedule_change or schedule_delete leaves in its message (docs/design/schedules.md). */
export interface ScheduleCard {
  proposalId: string;
  /** The card's question, which its buttons answer while it asks. */
  decisionId: string;
  action: "create" | "change" | "delete";
  state: "asking" | "done" | "declined";
  scheduleId: string | null;
  name: string;
  words: string;
  task: string;
  route: string;
  folder: string | null;
  wake: boolean;
  /** Off: the change switches the schedule off. */
  enabled: boolean;
  /** A change: each field it changes, as it was when the card was made and as it will be (docs/design/schedule-chat.md). */
  changes?: { label: string; was: string; now: string }[];
}

/**
 * A change to a calendar event or a todo from the Planner (docs/planner-plan.md, part 4). An event's times are wall times in `zone`;
 * a date is "YYYY-MM-DD" and a time "HH:MM". There is no field for a guest or a recipient: nothing JAI writes invites or tells anyone
 * (guard a).
 */
export interface PlannerEventFields {
  title?: string;
  place?: string;
  notes?: string;
  allDay?: boolean;
  /** The first day. */
  date?: string;
  /** The last day, inclusive. */
  lastDate?: string;
  start?: string;
  end?: string;
}
export interface PlannerTodoFields {
  title?: string;
  /** "" for no date. */
  due?: string;
  notes?: string;
  done?: boolean;
}
export type PlannerAnswer = "accept" | "tentative" | "decline";
export type PlannerOp =
  | {
      op: "event.create";
      account?: string;
      /** For a call that names a provider and no account: that provider's default takes it. */
      provider?: "google" | "microsoft";
      calendar?: string;
      fields: PlannerEventFields;
    }
  | { op: "event.change"; key: string; fields: PlannerEventFields }
  | { op: "event.delete"; key: string }
  | { op: "event.answer"; key: string; answer: PlannerAnswer }
  | {
      op: "todo.create";
      account?: string;
      provider?: "google" | "microsoft";
      list?: string;
      fields: PlannerTodoFields;
    }
  /** `all`: every overdue copy of the repeating todo this one is alike, found by the host when it writes; with `fields.done` only. */
  | { op: "todo.change"; key: string; fields: PlannerTodoFields; all?: boolean }
  | { op: "todo.delete"; key: string; all?: boolean }
  | {
      op: "email.draft";
      account?: string;
      /** For an address connected at both. */
      provider?: "google" | "microsoft";
      fields: PlannerDraftFields;
    }
  | { op: "email.mark"; key: string; fields: { read?: boolean; flagged?: boolean } }
  | { op: "email.move"; key: string; folder: string }
  | { op: "email.trash"; key: string };

/** A new draft, as the tool takes it. Nothing sends it. */
export interface PlannerDraftFields {
  to?: string;
  cc?: string;
  bcc?: string;
  subject?: string;
  body?: string;
}

/** What a change to mail holds of it, before and after. */
export interface PlannerEmailFields extends PlannerDraftFields {
  read?: boolean;
  flagged?: boolean;
  folder?: string;
}

/** How a change stands: asked on a card, being sent, made, not made, or undone. */
export type PlannerChangeState =
  | "asking"
  | "sending"
  | "done"
  | "refused"
  | "failed"
  | "declined"
  | "undone"
  | "undo-failed";

/** What was (or would be) changed, kept in the chat so its card draws and Undo works after a reload. */
export interface PlannerChange {
  v: 1;
  action: "create" | "change" | "complete" | "delete" | "answer";
  kind: "event" | "todo" | "email";
  provider: "google" | "microsoft";
  account: string;
  /** The calendar or list: the provider's id and its name. */
  container: string;
  containerName: string;
  /** It is the account's main calendar or list, which the card doesn't name. */
  containerMain?: boolean;
  /** No account was named and more than one could have taken it: the default did. */
  byDefault?: boolean;
  /** Not made because the account is signed out: the card offers to sign in. */
  signIn?: boolean;
  /** The provider's id of the item; "" before it exists. */
  id: string;
  /** The key the reads give the item. */
  key: string;
  title: string;
  /** The day the item is on, for opening it. */
  day: string;
  zone: string;
  /** The fields that changed as they were, or everything of a deleted item. */
  before?: PlannerEventFields & PlannerTodoFields & PlannerEmailFields;
  /** The fields that changed as they are now, or everything of a new item. */
  after?: PlannerEventFields & PlannerTodoFields & PlannerEmailFields;
  /**
   * What Undo of a change to mail needs: the labels added and removed (Gmail), the folder ids it left and went to (Outlook), and a
   * mark of a new draft's content.
   */
  mail?: { added?: string[]; removed?: string[]; from?: string; to?: string; seen?: string };
  /** The format of `notes` when it isn't plain text. */
  notesType?: "html";
  answer?: PlannerAnswer;
  /**
   * The overdue copies of a repeating todo, changed as one: each one's provider id and due day (and its title, where it isn't
   * `before`'s). After a change, those it was made to; asked about, those found; after an Undo that failed for some, those left.
   */
  copies?: { id: string; due: string; title?: string }[];
  /** How many copies there were to change, when not all of them were. */
  of?: number;
  /** The version the change left (or, for a card, the version it was asked about). */
  etag?: string;
  state: PlannerChangeState;
  /** Why it was refused or failed, or why Undo didn't work. */
  reason?: string;
  undoable: boolean;
}
