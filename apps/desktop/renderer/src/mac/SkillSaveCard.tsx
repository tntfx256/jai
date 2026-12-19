import { Button } from "@jai/ui/components/ui/button";

/**
 * A skill JAI proposes to write, waiting for Save (docs/design/settings-skills.md). It sits where a question does. What it shows is
 * what Save writes: the whole file for a new skill, the changed lines for an update. The engine draws it from the stored proposal
 * (packages/engine/src/skill-write.ts); the design boards draw it too.
 */

import type { SkillLine, SkillProposal } from "@jai/chat-state/types";

export type { SkillLine, SkillProposal };

/** The lines shown before "Show all": the card has no scroll of its own, so the rest opens in the chat's. */
const preview = 12;

export const skillQuestion = ({ kind, name }: Pick<SkillProposal, "kind" | "name">) =>
  kind === "create" ? `Save the new skill “${name}”?` : `Update the skill “${name}”?`;

const marks = { add: "+", del: "−", gap: "⋯" };
const spoken = { add: "added", del: "removed", gap: "unchanged lines left out" };

export function SkillSaveCard({
  proposal,
  expanded,
  busy,
  saving = busy,
  look,
  onSave,
  onDontSave,
  onToggle,
}: {
  proposal: SkillProposal;
  expanded?: boolean;
  /** An answer is on its way: both buttons are off. */
  busy?: boolean;
  /** The answer on its way is Save (the boards draw it with busy alone). */
  saving?: boolean;
  /** Design boards only: draw a button as hovered or focused. */
  look?: "hover" | "focus";
  onSave?: () => void;
  onDontSave?: () => void;
  onToggle?: () => void;
}) {
  const { kind, place, path, lines } = proposal;
  const shown = expanded ? lines : lines.slice(0, preview);
  return (
    <div className="ws-decision ss-card" role="group" aria-label="Save a skill">
      <p>
        <strong>{skillQuestion(proposal)}</strong>
      </p>
      <p className="ss-where">
        <code>{path}</code>
        <span>
          {place === "shared"
            ? "Shared: every chat uses it, and so do other tools that read ~/.agents/skills."
            : "Used by chats in this checkout."}
        </span>
      </p>
      <div
        className="ss-body"
        role="region"
        aria-label={kind === "create" ? "The new file" : "The changes"}
      >
        {shown.map((line, index) => (
          <div key={index} className="ss-line" data-change={line.change}>
            <span aria-hidden="true">{line.change ? marks[line.change] : ""}</span>
            <span>
              {line.change && <span className="sr-only">{spoken[line.change]}: </span>}
              {line.text}
            </span>
          </div>
        ))}
      </div>
      {lines.length > preview && (
        <Button variant="ghost" size="sm" aria-expanded={Boolean(expanded)} onClick={onToggle}>
          {expanded ? "Show less" : `Show all ${lines.length} lines`}
        </Button>
      )}
      <div className="ss-actions">
        <Button
          variant="outline"
          disabled={busy}
          className={look === "focus" ? "border-ring ring-3 ring-ring/30" : undefined}
          onClick={onDontSave}
        >
          Don’t Save
        </Button>
        {/* Neither button is filled: a filled one reads as what Return does, and Return must not save. */}
        <Button
          variant="outline"
          disabled={busy}
          className={look === "hover" ? "bg-muted text-foreground" : undefined}
          onClick={onSave}
        >
          {saving ? "Saving…" : "Save"}
        </Button>
      </div>
    </div>
  );
}
