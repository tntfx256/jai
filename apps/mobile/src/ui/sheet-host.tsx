import * as React from "react";
import { Card } from "@jai/ui/components/ui/card";
import { Sheet, SheetContent } from "@jai/ui/components/ui/sheet";
import { cn } from "@jai/ui/lib/utils";
import { navigation } from "./nav.ts";

/** A sheet from the bottom, open while the history says so; the system's Back or a tap outside closes it. */
export function SheetHost({
  open,
  label,
  children,
  cardClassName,
}: {
  open: boolean;
  label: string;
  children: React.ReactNode;
  cardClassName?: string;
}) {
  return (
    <Sheet open={open} onOpenChange={(next) => !next && void navigation.closeSheet()}>
      <SheetContent
        side="bottom"
        showCloseButton={false}
        aria-label={label}
        style={{ bottom: "var(--kb, 0px)" }}
        className="border-0 bg-transparent shadow-none data-[side=bottom]:border-t-0"
      >
        <Card
          className={cn(
            "gap-3 rounded-t-3xl rounded-b-none pb-[max(1.5rem,var(--safe-area-inset-bottom,env(safe-area-inset-bottom)))]",
            cardClassName,
          )}
        >
          {children}
        </Card>
      </SheetContent>
    </Sheet>
  );
}
