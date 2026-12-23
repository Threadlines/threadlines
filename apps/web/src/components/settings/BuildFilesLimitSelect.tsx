import {
  WORKTREE_BUILD_FILES_LIMIT_GB_OPTIONS,
  WorktreeBuildFilesLimitGb,
} from "@threadlines/contracts/settings";
import * as Schema from "effect/Schema";

import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

const labelOf = (limitGb: number) => (limitGb === 0 ? "No limit" : `${limitGb} GB`);
const isLimit = Schema.is(WorktreeBuildFilesLimitGb);

/** How much packages and build files all worktrees may hold together. */
export function BuildFilesLimitSelect({
  limitGb,
  onChange,
  disabled,
  describedBy,
  className,
}: {
  readonly limitGb: number;
  readonly onChange: (limitGb: number) => void;
  readonly disabled: boolean;
  readonly describedBy?: string;
  readonly className: string;
}) {
  // Someone can have set another size than those offered.
  const options = [...new Set([...WORKTREE_BUILD_FILES_LIMIT_GB_OPTIONS, limitGb])].toSorted(
    (left, right) => left - right,
  );
  return (
    <Select
      value={String(limitGb)}
      onValueChange={(value) => {
        const next = Number(value);
        if (value !== null && isLimit(next)) onChange(next);
      }}
      disabled={disabled}
    >
      <SelectTrigger
        className={className}
        aria-label="Size limit for packages and build files"
        aria-describedby={describedBy}
      >
        <SelectValue>{labelOf(limitGb)}</SelectValue>
      </SelectTrigger>
      <SelectPopup align="end" alignItemWithTrigger={false}>
        {options.map((option) => (
          <SelectItem key={option} value={String(option)}>
            {labelOf(option)}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}
