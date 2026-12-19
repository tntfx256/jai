import { Check, X } from "lucide-react";
import { Button } from "@jai/ui/components/ui/button";
import { Input } from "@jai/ui/components/ui/input";
import { IconAction } from "./IconAction";

/** An API key typed into Settings: a password field with Save and Cancel, used by the provider cards and the tool plugins. */
export function KeyEditor({
  label,
  value,
  onChange,
  onSave,
  onCancel,
  waiting,
  busy,
  maxLength = 1024,
  iconOnly = false,
  field = `${label} API key`,
}: {
  label: string;
  /** The field's accessible name, when `<label> API key` doesn't say it. */
  field?: string;
  value: string;
  onChange: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
  waiting: boolean;
  busy?: string;
  maxLength?: number;
  iconOnly?: boolean;
}) {
  return (
    <form
      className="mt-2 flex items-center gap-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        if (value.trim() && !waiting) onSave();
      }}
    >
      <Input
        type="password"
        autoFocus
        autoComplete="off"
        spellCheck={false}
        maxLength={maxLength}
        aria-label={field}
        placeholder="API key"
        value={value}
        disabled={waiting}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
      {iconOnly ? (
        <>
          <IconAction label={`Save ${label} key`} type="submit" disabled={waiting || !value.trim()}>
            <Check aria-hidden="true" />
          </IconAction>
          <IconAction label="Cancel key entry" type="button" disabled={waiting} onClick={onCancel}>
            <X aria-hidden="true" />
          </IconAction>
        </>
      ) : (
        <>
          <Button size="sm" type="submit" disabled={waiting || !value.trim()}>
            {busy || "Save"}
          </Button>
          <Button size="sm" type="button" variant="ghost" disabled={waiting} onClick={onCancel}>
            Cancel
          </Button>
        </>
      )}
    </form>
  );
}
