/** The inbox's Title A to Z and project lists use the same natural order. */
export const compareNames = new Intl.Collator(undefined, {
  sensitivity: "base",
  numeric: true,
}).compare;

function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Sort choices A to Z without changing the order used to pick a default.
 * Tie-break equal names deterministically so activity updates never swap rows.
 */
export function sortByName<
  T extends {
    readonly name: string;
    readonly cwd?: string | undefined;
    readonly environmentId?: string | undefined;
    readonly key?: string | undefined;
    readonly id?: string | undefined;
  },
>(items: readonly T[]): T[] {
  return items.toSorted(
    (left, right) =>
      compareNames(left.name, right.name) ||
      compareCodeUnits(left.name, right.name) ||
      compareCodeUnits(left.cwd ?? "", right.cwd ?? "") ||
      compareCodeUnits(left.environmentId ?? "", right.environmentId ?? "") ||
      compareCodeUnits(left.key ?? left.id ?? "", right.key ?? right.id ?? ""),
  );
}
