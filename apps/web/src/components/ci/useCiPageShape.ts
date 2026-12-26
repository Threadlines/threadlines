/**
 * What the CI page looked like the last time on this device. Its skeleton takes
 * the same room, and the workflows' histories are asked for along with the lists
 * instead of after them.
 */
import * as Schema from "effect/Schema";
import { useEffect } from "react";

import { useLocalStorage } from "../../hooks/useLocalStorage";

const CiPageShape = Schema.Struct({
  /** More than one project, so there is a picker. */
  hasProjects: Schema.Boolean,
  /** Some project's workflows may be started. */
  canStart: Schema.Boolean,
  /** The workflow lines on show, in order. One workflow can have several. */
  lines: Schema.Array(Schema.Struct({ repositoryKey: Schema.String, workflowId: Schema.String })),
  /** Other lines are behind "N more". */
  hasMoreLines: Schema.Boolean,
});
export type CiPageShape = typeof CiPageShape.Type;

export const CI_PAGE_SHAPE_KEY = "threadlines:ci-page-shape:v1";
const FIRST_VISIT: CiPageShape = {
  hasProjects: false,
  canStart: true,
  lines: [],
  hasMoreLines: false,
};

export const useCiPageShape = () => useLocalStorage(CI_PAGE_SHAPE_KEY, FIRST_VISIT, CiPageShape);

/** Keeps `current` for the next visit; null while the page is not all there. */
export function useRememberCiPageShape(
  setShape: (shape: CiPageShape) => void,
  current: CiPageShape | null,
): void {
  const next = current === null ? null : JSON.stringify(current);
  useEffect(() => {
    if (next !== null) setShape(JSON.parse(next) as CiPageShape);
  }, [next, setShape]);
}
