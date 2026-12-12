/** The inbox's Title A to Z and project lists use the same natural order. */
export const compareNames = new Intl.Collator(undefined, {
  sensitivity: "base",
  numeric: true,
}).compare;

/** Sort the choices without changing the order used to pick a default. */
export function sortByName<T extends { readonly name: string }>(items: readonly T[]): T[] {
  return items.toSorted((left, right) => compareNames(left.name, right.name));
}
