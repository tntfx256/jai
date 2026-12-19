import type * as React from "react";
import { Camera, Image as ImageIcon, Loader2, TriangleAlert, X } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@jai/ui/components/ui/alert";
import { Button } from "@jai/ui/components/ui/button";
import { CardContent } from "@jai/ui/components/ui/card";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemMedia,
  ItemTitle,
} from "@jai/ui/components/ui/item";
import { Row } from "./parts";

// The parts of a picture's way into a message the boards draw and the phone's composer is made of (docs/design/phone-app.md, "P4c-b").

/** A picture waiting to be sent: its name, how it stands (its size, "made smaller", "Making it smaller…"), and a way to take it off. */
export function AttachedItem({
  name,
  detail,
  busy,
  onRemove,
}: {
  name: string;
  detail: string;
  /** The picture is being added: a spinner in place of the icon, and nothing to remove yet. */
  busy?: boolean;
  onRemove?: () => void;
}) {
  return (
    <Item variant="outline" size="xs" className="w-auto" role="listitem">
      <ItemMedia variant="icon">
        {busy ? <Loader2 className="animate-spin" aria-hidden /> : <ImageIcon aria-hidden />}
      </ItemMedia>
      <ItemContent>
        <ItemTitle className="text-sm">{name}</ItemTitle>
        <ItemDescription>{detail}</ItemDescription>
      </ItemContent>
      <ItemActions>
        <Button
          variant="ghost"
          size="icon"
          className="size-12"
          aria-label={`Remove ${name}`}
          disabled={busy}
          onClick={onRemove}
        >
          <X />
        </Button>
      </ItemActions>
    </Item>
  );
}

/** What Add opens: a picture from the library, or one taken now. */
export function AddMenuBody({
  onLibrary,
  onCamera,
}: {
  onLibrary?: () => void;
  onCamera?: () => void;
}) {
  return (
    <CardContent>
      <ItemGroup className="gap-0 divide-y divide-border" aria-label="Add a picture">
        <Row
          icon={<ImageIcon className="size-5" />}
          title="Photo library"
          chevron={false}
          wired
          onClick={onLibrary}
        />
        <Row
          icon={<Camera className="size-5" />}
          title="Take a photo"
          chevron={false}
          wired
          onClick={onCamera}
        />
      </ItemGroup>
    </CardContent>
  );
}

/** A picture that could not be attached: its name, and the engine's own sentence (too large, not a picture, a format it does not read). */
export function AttachFailed({
  name,
  children,
  onDismiss,
}: {
  name: string;
  children: React.ReactNode;
  onDismiss?: () => void;
}) {
  return (
    <Alert variant="destructive">
      <TriangleAlert aria-hidden />
      <AlertTitle className="text-base">{name} couldn’t be attached</AlertTitle>
      <AlertDescription>{children}</AlertDescription>
      {onDismiss && (
        <Button variant="ghost" className="mt-1 h-12 w-fit px-3" onClick={onDismiss}>
          OK
        </Button>
      )}
    </Alert>
  );
}
