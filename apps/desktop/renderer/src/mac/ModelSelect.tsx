import * as React from "react";
import {
  NativeSelect,
  NativeSelectOptGroup,
  NativeSelectOption,
} from "@jai/ui/components/ui/native-select";
import { modelGroups, modelKey, modelLabel, type ModelOption } from "@jai/plugin-api/models";

export { modelGroups, modelLabel, providerLabel, type ModelOption } from "@jai/plugin-api/models";

export function ModelSelect({
  routes,
  disabledModel,
  children,
  ...props
}: React.ComponentProps<typeof NativeSelect> & {
  routes: readonly ModelOption[];
  disabledModel?: string;
}) {
  const groups = React.useMemo(() => modelGroups(routes), [routes]);

  return (
    <NativeSelect {...props}>
      {children}
      {groups
        .filter((group) => group.models.length)
        .map((group) => (
          <NativeSelectOptGroup key={group.id} label={group.label}>
            {group.models.map((route) => {
              const key = modelKey(route);
              return (
                <NativeSelectOption key={key} value={key} disabled={key === disabledModel}>
                  {modelLabel(route)}
                </NativeSelectOption>
              );
            })}
          </NativeSelectOptGroup>
        ))}
    </NativeSelect>
  );
}
