/** Whether an element is on screen as far as its ancestors say: a kept pane that is hidden still has its elements in the page. */
export const onScreen = (element: Element) =>
  !element.closest('[hidden], [style*="display: none"]');

/** The first element of the page matching `selector` that is not inside something hidden. */
export const visible = <E extends Element = HTMLElement>(selector: string): E | null =>
  [...document.querySelectorAll<E>(selector)].find(onScreen) ?? null;

/**
 * A ref for where focus goes back to after a dialog closes. A chat's composer that was focused when the dialog opened may be hidden by
 * then (the dialog chose another chat, whose page is kept beside it): focus goes to the composer that is on screen.
 */
export function returnTo(): { current: HTMLElement | null } {
  let element: HTMLElement | null = null;
  return {
    get current() {
      if (element && !onScreen(element) && element.closest(".ws-composer"))
        return visible<HTMLElement>(".ws-composer textarea");
      return element;
    },
    set current(next) {
      element = next;
    },
  };
}
