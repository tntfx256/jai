/**
 * The chat whose transcript and composer are on screen: the open chat, or on a schedule's page the schedule's own chat in the inspector
 * (docs/design/schedule-chat.md), or none on the list of schedules. Its errors are shown and its notifications are seen; JaiApp tells.
 */
let read: () => string | null = () => null;
export const setScreenChat = (fn: () => string | null) => {
  read = fn;
};
export const screenChat = (): string | null => read();
