import { CiInsightSpan } from "@threadlines/contracts";
import * as Schema from "effect/Schema";

import { useLocalStorage } from "../../hooks/useLocalStorage";

const CiInsightsChoice = Schema.Struct({
  span: CiInsightSpan,
  /** The repository picked the last time, by its key. The page can show only one. */
  repositoryKey: Schema.NullOr(Schema.String),
});
type CiInsightsChoice = typeof CiInsightsChoice.Type;

const AT_FIRST: CiInsightsChoice = { span: 30, repositoryKey: null };

export const CI_INSIGHTS_CHOICE_KEY = "threadlines:ci-insights:v1";

export const useCiInsightsChoice = () =>
  useLocalStorage(CI_INSIGHTS_CHOICE_KEY, AT_FIRST, CiInsightsChoice);
