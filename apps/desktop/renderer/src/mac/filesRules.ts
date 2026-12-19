/** Pure rules of the Files pane's two columns (docs/design/file-explorer.md, "Hiding the tree"), kept apart so they can be tested. */

/** The pane's width from which the tree and the preview sit side by side. */
export const splitMin = 480;
/** The tree is never narrower than this while it shows, and never leaves the preview less than `viewMin`. */
export const treeMin = 150;
export const viewMin = 240;

/** Which columns show, and which one's header starts with the tree's toggle. A narrow pane ignores the hidden choice and has no toggle. */
export function filesColumns(split: boolean, hidden: boolean, preview: boolean) {
  if (!split) return { tree: !preview, view: preview, toggle: null };
  return { tree: !hidden, view: true, toggle: hidden ? ("view" as const) : ("tree" as const) };
}

/** Whether the person hid the tree. It holds across chats and pane tabs until JAI quits, so it is not written down. */
let hidden = false;
export const treeChoice = {
  hidden: () => hidden,
  set: (next: boolean) => {
    hidden = next;
  },
};
