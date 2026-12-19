/**
 * Settings > Prompt (docs/design/settings-prompt.md): the person's own instructions, which of the environment facts go with their
 * messages, and the note as it is sent. The pieces are drawn by the design boards (PromptSettingsPreview.tsx) and, once accepted, by the
 * Settings dialog.
 */
import {
  ENVIRONMENT_FIELDS,
  ENVIRONMENT_TITLES,
  OWN_INSTRUCTIONS_CAP,
  type EnvironmentField,
  type PromptStatus,
} from "@jai/plugin-api/environment";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemGroup,
  ItemTitle,
} from "@jai/ui/components/ui/item";
import { Switch } from "@jai/ui/components/ui/switch";
import { Textarea } from "@jai/ui/components/ui/textarea";

export type PromptField = {
  id: string;
  title: string;
  /** What would be sent now. */
  value: string;
  /** When it goes, shown beside the value and never sent. */
  when?: string;
  on: boolean;
};

export type PromptSettingsProps = {
  instructions: string;
  fields: PromptField[];
  onInstructions?: (text: string) => void;
  onField?: (id: string, on: boolean) => void;
};

/** When a field goes, where that is not on every change. */
const WHEN: Partial<Record<EnvironmentField, string>> = {
  shell: "in chats that run commands",
  time: "once on each new message",
};

/** The rows for what the app says is on and what each field reads now. */
export const promptFields = ({ on, values }: PromptStatus): PromptField[] =>
  ENVIRONMENT_FIELDS.map((id) => ({
    id,
    title: ENVIRONMENT_TITLES[id],
    value: values[id] ?? "",
    ...(WHEN[id] ? { when: WHEN[id] } : {}),
    on: on.includes(id),
  }));

/** The note as a message carries it: its heading, then one line per field that is on. */
export const noteLines = (fields: PromptField[]) => {
  const lines = fields.filter((field) => field.on).map((field) => `${field.title}: ${field.value}`);
  return lines.length ? ["Environment:", ...lines] : lines;
};

export function PromptSettings({
  instructions,
  fields,
  onInstructions,
  onField,
}: PromptSettingsProps) {
  const over = instructions.length > OWN_INSTRUCTIONS_CAP;
  const lines = noteLines(fields);
  return (
    <div className="prompt-settings">
      <section aria-labelledby="prompt-own">
        <h3 id="prompt-own" className="prompt-heading">
          Your instructions
        </h3>
        <p className="prompt-hint">These override instruction files and memory.</p>
        <Textarea
          aria-labelledby="prompt-own"
          aria-invalid={over || undefined}
          className="prompt-text"
          value={instructions}
          placeholder="Nothing is added unless you write it here."
          onChange={(event) => onInstructions?.(event.target.value)}
        />
        <p className="prompt-count" role={over ? "alert" : undefined} data-over={over || undefined}>
          {over ? "Too long to save. " : ""}
          {instructions.length.toLocaleString("en")} / {OWN_INSTRUCTIONS_CAP.toLocaleString("en")}
        </p>
      </section>
      <section aria-labelledby="prompt-env">
        <h3 id="prompt-env" className="prompt-heading">
          Sent with your messages
        </h3>
        <ItemGroup className="gap-1.5">
          {fields.map((field) => (
            <Item key={field.id} variant="outline" size="xs">
              <ItemContent>
                <ItemTitle>{field.title}</ItemTitle>
                <ItemDescription>
                  {field.when ? `${field.value} · ${field.when}` : field.value}
                </ItemDescription>
              </ItemContent>
              <ItemActions>
                <Switch
                  aria-label={field.title}
                  checked={field.on}
                  onCheckedChange={(on) => onField?.(field.id, on)}
                />
              </ItemActions>
            </Item>
          ))}
        </ItemGroup>
      </section>
      <section aria-labelledby="prompt-note">
        <h3 id="prompt-note" className="prompt-heading">
          What the model gets
        </h3>
        <pre className="prompt-note">{lines.length ? lines.join("\n") : "Nothing."}</pre>
        <p className="prompt-hint">
          Claude Code also adds text of its own, which these switches do not reach. Antigravity gets
          neither your instructions nor these facts.
        </p>
      </section>
    </div>
  );
}
