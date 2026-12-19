import { NativeSelect, NativeSelectOption } from "@jai/ui/components/ui/native-select";

export function effortLabel(level: string) {
  if (level === "xhigh") return "Extra high";
  if (level === "none") return "Off";
  return level.charAt(0).toUpperCase() + level.slice(1);
}

export function EffortSelect({
  levels,
  value,
  onChange,
}: {
  levels: string[];
  value?: string;
  onChange: (level: string) => void;
}) {
  return (
    <NativeSelect
      aria-label="Effort"
      title="Reasoning effort"
      value={value ?? ""}
      disabled={levels.length === 0}
      onChange={(event) => onChange(event.currentTarget.value)}
    >
      {levels.length === 0 && <NativeSelectOption value="">Default effort</NativeSelectOption>}
      {levels.map((level) => (
        <NativeSelectOption key={level} value={level}>
          {effortLabel(level)}
        </NativeSelectOption>
      ))}
    </NativeSelect>
  );
}
