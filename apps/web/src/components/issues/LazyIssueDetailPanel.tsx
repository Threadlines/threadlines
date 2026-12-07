import { Suspense, lazy } from "react";

import { PullRequestDetailSkeleton } from "../pull-requests/pullRequestPresentation";
import type { IssueDetailPanelProps } from "./IssueDetailPanel";

const IssueDetailPanel = lazy(async () => {
  const module = await import("./IssueDetailPanel");
  return { default: module.IssueDetailPanel };
});

export function LazyIssueDetailPanel(props: IssueDetailPanelProps) {
  return (
    <Suspense
      fallback={
        <PullRequestDetailSkeleton {...(props.onClose ? { onClose: props.onClose } : {})} />
      }
    >
      <IssueDetailPanel {...props} />
    </Suspense>
  );
}
