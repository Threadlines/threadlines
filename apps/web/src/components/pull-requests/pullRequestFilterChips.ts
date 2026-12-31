/**
 * The filters in force on the Pull requests page, as removable chips. Apart
 * from pullRequests.logic.ts, which loads with the app.
 */
import {
  PULL_REQUEST_INVOLVEMENT_WORDS,
  type PullRequestChecksFilter,
  type PullRequestDraftFilter,
  type PullRequestFilters,
  type PullRequestReviewFilter,
  parseNameList,
} from "./pullRequests.logic";

/** One narrowing, as a line of text and the filters without it. */
export interface PullRequestFilterChip {
  readonly id: string;
  readonly label: string;
  readonly next: PullRequestFilters;
}

const DRAFT_CHIP_WORDS: Readonly<Record<Exclude<PullRequestDraftFilter, "any">, string>> = {
  only: "Drafts only",
  hide: "No drafts",
};

const REVIEW_CHIP_WORDS: Readonly<Record<Exclude<PullRequestReviewFilter, "any">, string>> = {
  approved: "Approved",
  "changes-requested": "Changes requested",
  "review-required": "Review required",
  none: "No reviews",
};

const CHECKS_CHIP_WORDS: Readonly<Record<Exclude<PullRequestChecksFilter, "any">, string>> = {
  passing: "Checks passing",
  failing: "Checks failing",
  running: "Checks running",
};

/** The field with one of its names lifted out, respelled as a plain list. */
function withoutNameAt(value: string, index: number): string {
  return parseNameList(value)
    .filter((_, position) => position !== index)
    .join(", ");
}

/**
 * Every narrowing in force, each carrying the filters it would leave behind.
 * The page can then render one row of removable chips without knowing how any
 * single filter is spelled.
 */
export function pullRequestFilterChips(
  filters: PullRequestFilters,
  /** What the chosen project is called; the key stands in until the rows arrive. */
  projectLabel?: string,
): readonly PullRequestFilterChip[] {
  const chips: PullRequestFilterChip[] = [];
  if (filters.involvement !== "all") {
    chips.push({
      id: "involvement",
      label: PULL_REQUEST_INVOLVEMENT_WORDS[filters.involvement],
      next: { ...filters, involvement: "all" },
    });
  }
  const author = filters.author.trim();
  if (author.length > 0) {
    chips.push({ id: "author", label: `Author: ${author}`, next: { ...filters, author: "" } });
  }
  for (const [index, name] of parseNameList(filters.labels).entries()) {
    chips.push({
      id: `label:${name}`,
      label: `Label: ${name}`,
      next: { ...filters, labels: withoutNameAt(filters.labels, index) },
    });
  }
  const project = filters.project.trim();
  if (project.length > 0) {
    chips.push({
      id: "project",
      label: `Project: ${projectLabel ?? project}`,
      next: { ...filters, project: "" },
    });
  }
  if (filters.draft !== "any") {
    chips.push({
      id: "draft",
      label: DRAFT_CHIP_WORDS[filters.draft],
      next: { ...filters, draft: "any" },
    });
  }
  if (filters.review !== "any") {
    chips.push({
      id: "review",
      label: REVIEW_CHIP_WORDS[filters.review],
      next: { ...filters, review: "any" },
    });
  }
  if (filters.checks !== "any") {
    chips.push({
      id: "checks",
      label: CHECKS_CHIP_WORDS[filters.checks],
      next: { ...filters, checks: "any" },
    });
  }
  return chips;
}
