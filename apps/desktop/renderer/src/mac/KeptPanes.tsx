import {
  Activity,
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  type ReactNode,
} from "react";

/** How many chats' panes stay mounted; the one shown longest ago goes first. */
export const KEPT_GROUPS = 6;

export const Shown = createContext(true);
/** False inside a pane that is kept but not on screen: an id it carries would be a second one in the page. */
export const useShown = () => useContext(Shown);

/**
 * The panes that have been on screen, all still mounted and hidden by React's Activity, so that one comes back as it was left: its state,
 * its scroll and its DOM. Activity runs a hidden pane's effect cleanups and runs the effects again when it is shown.
 *
 * `group` is whose panes they are (a chat); `id` is the one to show. `children` is that pane as it is drawn now, or undefined while it
 * cannot be drawn yet: what it showed before stays. A hidden pane keeps the element it was last given, so nothing redraws it. Panes are
 * drawn in the order first shown and never reordered, as a node that moves loses its scroll.
 */
export function KeptPanes({
  group,
  id,
  children,
  fallback,
  exists,
  limit = KEPT_GROUPS,
  free,
  onKept,
}: {
  group: string;
  id: string;
  children: ReactNode;
  /** Drawn for a pane that has nothing yet. */
  fallback?: ReactNode;
  /** A group that is gone (a deleted chat) gives up its panes. */
  exists?: (group: string) => boolean;
  /** How many groups stay mounted (default `KEPT_GROUPS`). */
  limit?: number;
  /** Groups that are not counted against the limit, and so are not pushed out by the others. */
  free?: (group: string) => boolean;
  /** Told which groups are kept, as they change: what a kept pane reads from a store must not be evicted from it. */
  onKept?: (groups: string[]) => void;
}) {
  const outer = useShown();
  const panes = useRef(new Map<string, { group: string; node: ReactNode }>());
  // The groups, the one shown longest ago first.
  const groups = useRef<string[]>([]);
  const key = `${group}\n${id}`;
  if (children !== undefined) panes.current.set(key, { group, node: children });
  if (groups.current.at(-1) !== group)
    groups.current = [...groups.current.filter((other) => other !== group), group];
  const alive = groups.current.filter((other) => other === group || !exists || exists(other));
  const kept = new Set([
    ...alive.filter((other) => !free?.(other)).slice(-limit),
    ...alive.filter((other) => free?.(other)),
  ]);
  groups.current = groups.current.filter((other) => kept.has(other));
  for (const [other, pane] of panes.current) if (!kept.has(pane.group)) panes.current.delete(other);
  const told = useRef(onKept);
  told.current = onKept;
  const keptKey = [...kept].join("\n");
  useLayoutEffect(() => {
    told.current?.([...kept]);
    // Changes with the set, which keptKey stands for.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keptKey]);
  return (
    <>
      {[...panes.current].map(([other, pane]) => (
        <Activity key={other} mode={other === key ? "visible" : "hidden"}>
          <Shown value={outer && other === key}>{pane.node}</Shown>
        </Activity>
      ))}
      {!panes.current.has(key) && fallback}
    </>
  );
}
