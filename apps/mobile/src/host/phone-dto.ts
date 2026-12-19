/** Portable, structured-clone-safe DTOs for phone-only host operations. */
export type IssueKind = "signed-out" | "offline" | "not-saved" | "failed" | "no-access";
export type Issue = {
  account: string;
  provider: "google" | "microsoft" | "apple";
  kind: IssueKind;
  message: string;
};

export type CardEvent = {
  key: string;
  title: string;
  /** The first day of the window it is on, and the days it covers there. */
  day: string;
  days: number;
  /** Minutes after midnight on that first day, absent for an all-day event. */
  start?: number;
  end?: number;
  /** A timed event that goes past its first day: its last day in the window, and when it ends on it. */
  last?: string;
  lastEnd?: number;
  calendar: string;
  account: string;
  place: string;
  recurring: boolean;
  hasOthers: boolean;
  organizer: boolean;
  response: "none" | "accepted" | "tentative" | "declined" | "organizer";
  /** Why JAI doesn't change it, or null (guard b). */
  locked: null | "others" | "organizer" | "calendar" | "special";
};
export type CardTodo = {
  todoAccount?: string;
  overdueKey?: string;
  doneRevision?: number;
  key: string;
  title: string;
  due: string;
  list: string;
  account: string;
  done: boolean;
  shared: boolean;
  group: "overdue" | "range" | "none";
  /** Why JAI doesn't change it, beyond `shared`: it is from Apple Reminders. */
  readOnly?: "reminders";
  /** More than one: the overdue copies of a repeating todo this row stands for; its key and due are the earliest's. */
  copies?: number;
  /** The task itself says it repeats (Microsoft): without it, copies are only taken to be so for being alike. */
  repeats?: boolean;
  /** For such a row, the latest copy's due: what a short list of overdue todos is ordered by. */
  latest?: string;
  /** How many later copies still to come this row stands in front of (the Todos pane only). */
  later?: number;
};
export type CardData = {
  kind: "day" | "span" | "event" | "todos";
  from: string;
  to: string;
  zone: string;
  today: string;
  /** No account is connected for it. */
  none: boolean;
  /** A todos card or pane with nowhere to add to (only Apple Reminders is connected). */
  noList?: boolean;
  offline: boolean;
  asOf: number;
  issues: Issue[];
  calendars: {
    id: string;
    name: string;
    account: string;
    provider: "google" | "microsoft";
    readOnly: boolean;
  }[];
  events: CardEvent[];
  todos: CardTodo[];
  todoSources?: string[];
  /** Open todo IDs hidden behind the visible overdue group rows. */
  hiddenTodoCopies?: { key: string; overdueKey: string; doneRevision?: number }[];
  /** For an event card: the event is not in the window any more, and the read was whole. */
  gone?: boolean;
  /** For an event card: the key asked for. */
  event?: string;
};

export type EditableEvent = {
  key: string;
  title: string;
  place: string;
  notes: string;
  /** Set when the notes can't be edited here: where they are edited. */
  notesLocked?: string;
  allDay: boolean;
  date: string;
  lastDate: string;
  start: string;
  end: string;
  account: string;
  calendar: string;
  calendarId: string;
  recurring: boolean;
};
export type WriteChoice = {
  /** A calendar's id, which its own colour is kept under. */
  id?: string;
  account: string;
  provider: "google" | "microsoft";
  name: string;
  primary: boolean;
  /** What a form picks before the person does: the main calendar or list of the account a nameless call would take. */
  preselect?: true;
  /** It is the default: more than one account could have been picked. */
  byDefault?: true;
};
export type WriteChoices = {
  calendars: WriteChoice[];
  lists: WriteChoice[];
  /** Why nothing is preselected: the default can't be offered, and no other is picked in its place. */
  unavailable?: { calendar?: string; tasks?: string };
};

export type PhoneProvider = "google" | "microsoft";
export interface PhoneAccount {
  id: string;
  provider: PhoneProvider;
  address: string;
  state: "connected" | "reconnect";
  blocks: { calendar: boolean; tasks: boolean; mail: boolean };
  missing: string[];
}
export interface PhoneAccountsOverview {
  accounts: PhoneAccount[];
  clients: Record<PhoneProvider, string | null>;
  legacy: string | null;
  defaults: {
    google: string | null;
    microsoft: string | null;
    provider: PhoneProvider | null;
    successor: Partial<Record<PhoneProvider, string>>;
  };
}
export interface PhoneAccountSignIn {
  id: string;
  address: string;
  kept: boolean;
  missing: string[];
  lacked: string[];
}
export interface PhoneToolFamily {
  family: string;
  name: string;
  defaultKey: string | null;
  value: string | null;
  uses: string[];
  jobs: number;
  unknownSaved?: string;
  fixed?: string[];
  choices: {
    key: string;
    label: string;
    line: string;
    settings: {
      id: string;
      kind: "secret";
      label: string;
      state: "set" | "missing" | "unreadable";
    }[];
  }[];
}
