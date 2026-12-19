// How an email starts a schedule (docs/design/schedules.md): by one or more sources. Kept apart from schedules.ts so the window can read it.

/** One way an email starts a schedule: the mailbox it is read in, and what the email must have. */
export type EmailSource = {
  from?: string;
  subject?: string;
  /**
   * The address of the mailbox it reads. A source with none reads the legacy account, the Gmail sign-in JAI had before accounts
   * could be several (recorded once with setLegacyEmailAccount); a schedule's own view shows that address in its place.
   */
  account?: string;
  /**
   * Whose mailbox `account` is: one address can be connected at both. A source with none means Google, as every one saved before
   * Outlook accounts could be read does.
   */
  provider?: "google" | "microsoft";
};

/**
 * One source is the trigger's own fields, as every email schedule was saved before there could be several. Several are `sources`, and
 * the trigger's own fields are then not used.
 */
export type EmailTrigger = { kind: "email"; sources?: EmailSource[] } & EmailSource;

/** The sources of an email trigger, however it was saved. */
export function emailSources(trigger: EmailTrigger): EmailSource[] {
  if (trigger.sources?.length) return trigger.sources;
  const { from, subject, account, provider } = trigger;
  return [{ from, subject, account, provider }];
}

/** An email trigger's most sources. */
export const MAX_EMAIL_SOURCES = 10;
