// The first message of a new chat: the page that made the chat hands it to the chat's screen, which sends it like any other (one place
// decides what a failed send does). Taken once; a reload does not send it again.
const first = new Map<string, { text: string; route: string }>();
export const handFirstMessage = (chatId: string, text: string, route = "automatic") =>
  void first.set(chatId, { text, route });
export function takeFirstMessage(chatId: string) {
  const value = first.get(chatId);
  first.delete(chatId);
  return value;
}

/** What a rejected call says. */
export const errorText = (error: unknown): string =>
  String((error as { message?: unknown })?.message ?? error);
