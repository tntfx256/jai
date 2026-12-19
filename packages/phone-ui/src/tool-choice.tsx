import { Check, Laptop } from "lucide-react";
import { Card } from "@jai/ui/components/ui/card";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@jai/ui/components/ui/item";
import { Switch } from "@jai/ui/components/ui/switch";
import { cn } from "@jai/ui/lib/utils";

/** New chat's choice of tools: this phone, and the Mac (off, with its reason, when no Mac is linked). */
export function ToolChoice({ linked, macName = "Mac" }: { linked: boolean; macName?: string }) {
  return (
    <Card size="sm" className="mx-4 gap-0 py-0">
      <ItemGroup className="gap-0 divide-y divide-border">
        <Item role="listitem" size="sm" className="rounded-none border-0">
          <ItemMedia variant="icon">
            <Check className="text-primary" aria-hidden />
          </ItemMedia>
          <ItemContent>
            <ItemTitle className="text-base">This phone</ItemTitle>
            <ItemDescription>Calendar, web, files you add. No shell.</ItemDescription>
          </ItemContent>
        </Item>
        <Item role="listitem" size="sm" className="rounded-none border-0">
          <ItemMedia variant="icon">
            <Laptop className={linked ? "text-primary" : undefined} aria-hidden />
          </ItemMedia>
          <ItemContent>
            <ItemTitle className={cn("text-base", !linked && "text-muted-foreground")}>
              {macName}
            </ItemTitle>
            <ItemDescription>
              {linked
                ? "Shell, files and folders on the Mac."
                : "Off. It runs again when the Mac is on."}
            </ItemDescription>
          </ItemContent>
          <ItemActions>
            <Switch checked={linked} disabled={!linked} aria-label={`Use ${macName}`} />
          </ItemActions>
        </Item>
      </ItemGroup>
    </Card>
  );
}
