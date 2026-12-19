import * as React from "react";
import { Button } from "@jai/ui/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@jai/ui/components/ui/tooltip";

/** An icon button with its name as a tooltip, as the account cards in Settings use it (Providers and Accounts). */
export function IconAction({
  label,
  children,
  className,
  ...props
}: React.ComponentProps<typeof Button> & { label: string }) {
  // A button kept focusable while off (focusableWhenDisabled) isn't natively disabled, so it fades here, as a disabled one does.
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            {...props}
            size="icon-sm"
            variant="ghost"
            aria-label={label}
            className={["aria-disabled:opacity-50", className].filter(Boolean).join(" ")}
          />
        }
      >
        {children}
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
