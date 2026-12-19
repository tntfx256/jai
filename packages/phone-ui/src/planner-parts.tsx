import type { ReactNode } from "react";
import { CloudOff, TriangleAlert } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@jai/ui/components/ui/alert";
import { Button } from "@jai/ui/components/ui/button";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemMedia,
  ItemTitle,
} from "@jai/ui/components/ui/item";
import { Skeleton } from "@jai/ui/components/ui/skeleton";
import { cn } from "@jai/ui/lib/utils";
import { Body, Group, Row, Screen, TabBar, TopBar, type Platform, type Tab } from "./parts";

// The Planner tab's Today (docs/design/phone-app.md, "P5"): the day's events and to-dos from the connected accounts, read only. Each part takes
// its data as props; the boards pass fixed values.

export type PlannerEvent = {
  key: string;
  title: string;
  /** "Google · Work": the account's provider and its calendar. */
  where: string;
  time: string;
  /** The calendar's colour as a Tailwind background class. */
  tone: string;
};
export type PlannerTodo = { key: string; title: string; where: string };

/** What the tab shows above the day: offline (with when it was last read, or that nothing was), or an account that needs connecting again. */
export function PlannerNotice({
  kind,
  title,
  children,
  onAction,
  action,
}: {
  kind: "offline" | "reconnect";
  title: string;
  children?: ReactNode;
  onAction?: () => void;
  action?: string;
}) {
  return (
    <Alert className="mx-4 w-auto" variant={kind === "reconnect" ? "destructive" : "default"}>
      {kind === "offline" ? <CloudOff aria-hidden /> : <TriangleAlert aria-hidden />}
      <AlertTitle className="text-base">{title}</AlertTitle>
      {children && <AlertDescription>{children}</AlertDescription>}
      {action && (
        <Button variant="ghost" className="mt-1 h-12 w-fit px-3" onClick={onAction}>
          {action}
        </Button>
      )}
    </Alert>
  );
}

function EventRow({ event }: { event: PlannerEvent }) {
  return (
    <div role="listitem">
      <Item size="sm" className="min-h-14 rounded-none border-0 py-2">
        <ItemMedia>
          <span aria-hidden className={cn("h-10 w-1 rounded-full", event.tone)} />
        </ItemMedia>
        <ItemContent>
          <ItemTitle className="text-base">{event.title}</ItemTitle>
          <ItemDescription>{event.where}</ItemDescription>
        </ItemContent>
        <ItemActions className="text-sm text-muted-foreground">{event.time}</ItemActions>
      </Item>
    </div>
  );
}

/** Today: the date, the events, the to-dos. `loading` draws placeholders where they will be; `events` empty says the day is free. */
export function PlannerScreen({
  platform,
  date,
  events,
  todos,
  loading,
  notice,
  nothingRead,
  onTab,
}: {
  platform: Platform;
  date: string;
  events: PlannerEvent[];
  todos: PlannerTodo[];
  loading?: boolean;
  notice?: ReactNode;
  /** Offline with nothing read yet (after a restart the cache is empty): the day cannot be drawn. */
  nothingRead?: boolean;
  onTab?: (tab: Tab) => void;
}) {
  return (
    <Screen>
      <TopBar platform={platform} title="Today" large />
      <Body className="gap-1">
        <p className="m-0 px-5 pb-1 text-sm text-muted-foreground">{date}</p>
        {notice}
        {loading ? (
          <div className="mx-4 flex flex-col gap-2 rounded-xl bg-card p-3" aria-hidden>
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-12 w-full rounded-xl" />
            ))}
          </div>
        ) : nothingRead ? (
          <p className="m-0 px-5 py-6 text-center text-sm text-muted-foreground">
            Nothing read yet. Today shows here once the phone is online.
          </p>
        ) : (
          <>
            <Group>
              {events.length ? (
                events.map((event) => <EventRow key={event.key} event={event} />)
              ) : (
                <Row
                  title="Nothing on today"
                  detail="Your calendars have no events."
                  chevron={false}
                />
              )}
            </Group>
            {todos.length > 0 && (
              <Group title="To do">
                {todos.map((todo) => (
                  <Row key={todo.key} title={todo.title} detail={todo.where} chevron={false} />
                ))}
              </Group>
            )}
          </>
        )}
      </Body>
      <TabBar platform={platform} active="planner" onSelect={onTab} />
    </Screen>
  );
}
