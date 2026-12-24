import type { CiRefsResult } from "@threadlines/contracts";

/**
 * The branches and tags to choose from: those in the list whose name holds
 * what was typed, a name typed in full first. The default branch leads and
 * needs no list, so the usual choice never waits for one.
 */
export function ciRefChoices(input: {
  readonly defaultBranch: string;
  readonly typed: string;
  readonly list: CiRefsResult | undefined;
}): { readonly branches: readonly string[]; readonly tags: readonly string[] } {
  const { defaultBranch, list } = input;
  const typed = input.typed.toLowerCase();
  const matching = (names: ReadonlySet<string>) => {
    const found = [...names].filter((name) => name.toLowerCase().includes(typed));
    const isExact = (name: string) => name.toLowerCase() === typed;
    return [...found.filter(isExact), ...found.filter((name) => !isExact(name))];
  };
  const branches = new Set([defaultBranch, ...(list?.branches ?? [])]);
  const tags = new Set(list?.tags ?? []);
  // Where both have a name, the full one says which of them is meant.
  return {
    branches: matching(branches).map((name) =>
      tags.has(name) && name !== defaultBranch ? `refs/heads/${name}` : name,
    ),
    tags: matching(tags).map((name) => (branches.has(name) ? `refs/tags/${name}` : name)),
  };
}
