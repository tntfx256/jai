import { FileText, Globe, Image, Terminal, Workflow, Wrench, type LucideIcon } from "lucide-react";

export type ToolInfo = {
  /** Calls of one category share a group header ("2 Web"). A tool with no category is counted under its own name. */
  category: string | null;
  label: string;
  Icon: LucideIcon;
  /** Shows how long the call took. */
  timed: boolean;
  /** The group header says "N <category> actions" (Delegation, Browser): the category alone would not read as a count of things done. */
  actions?: boolean;
  /** What the opened row calls the recorded result, where it is not the tool's answer. */
  resultTitle?: string;
};

/** What each tool is called and drawn as, by the name it is recorded under. A name that is not here is shown as it is, with a wrench. */
const tools: Record<string, (name: string) => ToolInfo> = {
  bash: (name) => ({ category: "Bash", label: name, Icon: Terminal, timed: true }),
  web_search: (name) => ({ category: "Web", label: name, Icon: Globe, timed: true }),
  web_fetch: (name) => ({ category: "Web", label: name, Icon: Globe, timed: true }),
  attachment_read: () => ({
    category: "Attachment",
    label: "Read attachment",
    Icon: FileText,
    timed: true,
  }),
  view_image: () => ({
    category: "Image",
    label: "View image",
    Icon: Image,
    timed: true,
  }),
  agent_start: () => ({
    category: "Delegation",
    label: "Start agent",
    Icon: Workflow,
    timed: false,
    actions: true,
  }),
  agent_message: () => ({
    category: "Delegation",
    label: "Message agent",
    Icon: Workflow,
    timed: false,
    actions: true,
  }),
  // What the history keeps of a browser call is the action and the address it ended on (the engine's `record`), never the page.
  browser: () => ({
    category: "Browser",
    label: "Browser",
    Icon: Globe,
    timed: true,
    actions: true,
    resultTitle: "Record: the action and address, not the page",
  }),
  browser_screenshot: () => ({
    category: "Browser",
    label: "Browser screenshot",
    Icon: Image,
    timed: true,
    actions: true,
    resultTitle: "Record: the address, not the picture",
  }),
};

export function toolInfo(name: string): ToolInfo {
  return Object.hasOwn(tools, name)
    ? tools[name](name)
    : { category: null, label: name, Icon: Wrench, timed: false };
}
