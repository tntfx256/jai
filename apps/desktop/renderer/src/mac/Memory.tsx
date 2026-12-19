import { useId } from "react";
import { NativeSelectOption } from "@jai/ui/components/ui/native-select";
import { Switch } from "@jai/ui/components/ui/switch";
import { Hl, PluginPicker, PluginRow, slotStatus } from "./PluginsPane";

/**
 * Settings > Plugins: Memory, which memory system a chat runs with (packages/plugins/memory/src/memory.ts, docs/design/settings-memory.md).
 * Drawn by the Settings dialog and by the design boards.
 */

export type MemoryChoice = { tag: string; label: string; hint: string };

/** The systems the engine has, by the tag a reply's route details record. Learned 4 builds on Learned 1, not on 2 or 3. */
export const memoryChoices: MemoryChoice[] = [
  { tag: "none@1", label: "None", hint: "Nothing is recalled or saved, memory files included." },
  {
    tag: "learned@1",
    label: "Learned 1",
    hint: "Recalls up to three memories that best share words with your last messages.",
  },
  {
    tag: "learned@2",
    label: "Learned 2",
    hint: "Like 1, with lessons written for similar tasks, not for one file.",
  },
  {
    tag: "learned@3",
    label: "Learned 3",
    hint: "Like 2, with fewer, closer lessons and better-ranked recall and search.",
  },
  {
    tag: "learned@4",
    label: "Learned 4",
    hint: "Like 1, but a shared memory is recalled only when the chat names it.",
  },
];

/** The lessons playbook of a Learned memory (docs/learning-memory-plan.md, section 4): two switches, both off by default. */
export type LessonKey = "learnFromWork" | "useLessons";
export const lessonSwitches: { key: LessonKey; title: string; hint: string }[] = [
  {
    key: "learnFromWork",
    title: "Learn from work",
    hint: "After an agent’s turn with tools, sends the same model one more request at its lowest effort (the brief, the reply, a short trace and the lessons it saw); its answer adds, edits or rates lessons.",
  },
  {
    key: "useLessons",
    title: "Use lessons",
    hint: "Adds up to 2,000 characters of matching lessons to each request.",
  },
];

export type MemoryRowState = {
  /** The system in use; null while it loads. */
  value: string | null;
  /** The app's default, marked in the list. */
  defaultTag: string;
  /** The tags the engine has; the list offers only these. All of them when not said (the design boards). */
  available?: string[];
  /** Set by `--jai-memory` for this launch, as the switch names it: the choice is shown and can't be changed here. */
  launchSwitch?: string;
  /** A saved choice this version doesn't have; the default is used instead. */
  unknownSaved?: string;
  error?: string;
  /** The lessons switches, shown under a Learned memory only; null while they load. */
  lessons?: Record<LessonKey, boolean> | null;
  lessonsError?: string;
  /** Design boards only: draw the select as hovered or focused. */
  look?: "hover" | "focus";
};

/** What the line says about the lessons: nothing under None or while they load. */
const lessonsStatus = ({ value, lessons }: MemoryRowState) =>
  value === "none@1" || !lessons
    ? undefined
    : lessons.learnFromWork || lessons.useLessons
      ? "Lessons on"
      : "Lessons off";

export function MemoryRow({
  state,
  onChange,
  onLesson,
}: {
  state: MemoryRowState;
  onChange?: (tag: string) => void;
  onLesson?: (key: LessonKey, on: boolean) => void;
}) {
  const { value, defaultTag, available, launchSwitch, unknownSaved, error, look } = state;
  const { lessons, lessonsError } = state;
  const hintId = useId();
  const choice = memoryChoices.find((c) => c.tag === value);
  const hint = value === null ? (error ? "" : "Checking…") : (choice?.hint ?? "");
  const showLessons = lessons !== undefined && value !== null && value !== "none@1";
  return (
    <PluginRow
      id="memory"
      name="Memory"
      status={slotStatus(state, lessonsStatus(state))}
      attention={!!(error || lessonsError || launchSwitch || unknownSaved)}
      choice={choice?.label}
      labels={showLessons ? ["Lessons", ...lessonSwitches.map((s) => s.title)] : []}
      hints={[hint, ...(showLessons ? lessonSwitches.map((s) => s.hint) : [])]}
      picker={
        <PluginPicker
          name="Memory"
          value={value ?? ""}
          disabled={value === null || !!launchSwitch}
          look={look}
          onChange={onChange}
        >
          {value === null && <NativeSelectOption value="" />}
          {memoryChoices
            .filter((c) => !available || available.includes(c.tag))
            .map((c) => (
              <NativeSelectOption key={c.tag} value={c.tag}>
                {c.tag === defaultTag ? `${c.label} (default)` : c.label}
              </NativeSelectOption>
            ))}
        </PluginPicker>
      }
    >
      {error && (
        <p role="alert" className="py-1 text-sm text-destructive">
          {error}
        </p>
      )}
      <p className="pb-3 text-xs text-muted-foreground">
        <Hl hint>{hint}</Hl>
      </p>
      {launchSwitch ? (
        <p className="pb-2 text-xs text-muted-foreground" role="status">
          Set by <code>--jai-memory={launchSwitch}</code> for this launch.
        </p>
      ) : unknownSaved ? (
        <p className="pb-2 text-xs text-muted-foreground" role="status">
          {`The saved memory ${unknownSaved} isn’t in this version, so JAI uses ${
            memoryChoices.find((c) => c.tag === defaultTag)?.label ?? defaultTag
          }.`}
        </p>
      ) : null}
      {/* A Learned memory's lessons, indented under it as File's options are under Logger; None has none. They are saved settings,
          not the switch, so --jai-memory leaves them editable. */}
      {showLessons && (
        <div className="pl-4" role="group" aria-label="Lessons">
          <p className="pt-1 text-xs font-medium text-muted-foreground">
            <Hl>Lessons</Hl>
          </p>
          {lessonsError && (
            <p role="alert" className="py-1 text-xs text-destructive">
              {lessonsError}
            </p>
          )}
          {/* Not a <label>: in the tests' DOM (happy-dom) a label around Base UI's switch and its hidden checkbox toggled it twice
              per click. As in macOS's own settings, the text beside a switch doesn't toggle it. */}
          {lessonSwitches.map(({ key, title, hint }) => (
            <div key={key} className="flex items-center justify-between gap-4 py-2">
              <span className="min-w-0">
                <span className="block text-sm">
                  <Hl>{title}</Hl>
                </span>
                <span id={`${hintId}-${key}`} className="block text-xs text-muted-foreground">
                  <Hl hint>{hint}</Hl>
                </span>
              </span>
              <Switch
                size="sm"
                aria-label={title}
                aria-describedby={`${hintId}-${key}`}
                checked={Boolean(lessons?.[key])}
                disabled={lessons === null}
                onCheckedChange={(on) => onLesson?.(key, on)}
              />
            </div>
          ))}
          <p className="pb-1 text-xs text-muted-foreground">
            Both off by default: in JAI’s test, lessons didn’t raise scores and cost about a quarter
            more tokens.
          </p>
        </div>
      )}
      <p className="pb-2 text-xs text-muted-foreground">
        Applies from each chat’s next message, agents’ too. Switching deletes nothing; the Learned
        versions share what is saved.
      </p>
    </PluginRow>
  );
}
