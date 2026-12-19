import { useRef, useState, type ReactNode } from "react";
import { ChevronRight, type LucideIcon } from "lucide-react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@jai/ui/components/ui/collapsible";

type Props = {
  title: string;
  Icon: LucideIcon;
  /** A line under the title while the card is closed. */
  stat: ReactNode;
  defaultOpen: boolean;
  children: ReactNode;
};

/** A card of text in an inspector pane (what an agent sent the chat): open it shows the text, closed it shows one line of it. A chevron at the end says it opens. */
export function InspectorCard({ title, Icon, stat, defaultOpen, children }: Props) {
  const [open, setOpen] = useState(defaultOpen);
  const section = useRef<HTMLDivElement>(null);
  const change = (next: boolean) => {
    setOpen(next);
    // A card that grows in a scroller that follows its end must not push its own header out of view.
    if (next) requestAnimationFrame(() => section.current?.scrollIntoView?.({ block: "nearest" }));
  };
  return (
    <Collapsible
      ref={section}
      render={<section />}
      className="ws-box"
      open={open}
      onOpenChange={change}
      aria-label={title}
    >
      <header className="ws-box-head">
        <CollapsibleTrigger className="ws-box-toggle">
          <Icon size={14} aria-hidden="true" className="ws-box-icon" />
          <h3 className="ws-box-title">{title}</h3>
          <ChevronRight size={14} aria-hidden="true" className="ws-box-chevron" />
          {!open && <span className="ws-box-stat">{stat}</span>}
        </CollapsibleTrigger>
      </header>
      <CollapsibleContent className="ws-box-body">{children}</CollapsibleContent>
    </Collapsible>
  );
}
