/** The logger slot's contract: what a logger is given and what it gives back. */
/** The File logger's caps. Each has a few fixed values, chosen in Settings > Plugins. */
export interface LogCaps {
  /** Days of files kept, today included. */
  keepDays: number;
  /**
   * The largest a day's file grows. Wire traffic (requests and responses, nearly all of a file's size) stops at seven eighths of
   * it, so the last eighth still records the day's events, failures among them; past the cap nothing more is recorded that day.
   */
  fileMB: number;
  /** All files together: the oldest days are removed first. */
  totalMB: number;
}

/** What the engine knows of the reply a log is opened for. */
export interface TurnInfo {
  chatId: string;
  title: string;
  replyId: string;
}

/** Where a logger writes, and the caps a file logger keeps. */
export interface LogEnv {
  /** The logs folder; null when the host gave none, so `file@1` records nothing. */
  root: string | null;
  caps: LogCaps;
}

/** One reply's log. The engine stamps each event with the reply, round, attempt and purpose. */
export interface TurnLog {
  write(kind: string, fields?: Record<string, unknown>): void;
  /** Ends the log. A file logger keeps its day file open while another reply of the chat still writes to it. */
  close(): void;
  /** The day files this reply wrote to: two when it crossed midnight. */
  readonly paths: readonly string[];
}

export interface Logger {
  id: string;
  version: number;
  /** Opens a reply's log, or null when this logger records nothing. */
  open(turn: TurnInfo, env: LogEnv): TurnLog | null;
}
