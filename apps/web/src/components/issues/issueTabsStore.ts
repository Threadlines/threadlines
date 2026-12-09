/**
 * The issues the Issues page has open at once, as a strip of tabs beside the
 * list. Mirrors `pullRequestTabsStore.ts` and clears any environment's tabs
 * immediately on source control auth eviction so private issue tabs never
 * linger after an account switch or sign-out.
 */
import type {
  EnvironmentId,
  IssueProviderKind,
  IssueState,
  IssueStateReason,
} from "@threadlines/contracts";
import { canonicalSourceControlHost } from "@threadlines/shared/sourceControl";
import { create } from "zustand";

export interface IssueTabStatus {
  readonly state: IssueState;
  readonly stateReason: IssueStateReason | null;
}

export interface IssueTab extends IssueTabStatus {
  readonly id: string;
  readonly environmentId: EnvironmentId;
  readonly provider: IssueProviderKind;
  readonly host: string;
  readonly container: string;
  readonly number: number;
  readonly displayKey?: string;
  readonly account?: string;
}

export type IssueTabTarget = Omit<IssueTab, "id" | keyof IssueTabStatus> & Partial<IssueTabStatus>;

export function issueTabId(target: IssueTabTarget): string {
  const host = canonicalSourceControlHost(target.host) ?? target.host.trim().toLowerCase();
  const account = target.account?.trim().toLowerCase() ?? "";
  return `${target.environmentId}:${target.provider}:${host}:${account}:${target.container.trim().toLowerCase()}:${target.number}`;
}

interface IssueTabsState {
  readonly tabs: readonly IssueTab[];
  readonly activeId: string | null;
  readonly open: (target: IssueTabTarget) => IssueTab;
  readonly close: (id: string) => IssueTab | null;
  readonly markStatus: (statusById: ReadonlyMap<string, IssueTabStatus>) => void;
  readonly clearForEnvironment: (environmentId: EnvironmentId | null | undefined) => void;
}

export const useIssueTabsStore = create<IssueTabsState>((set, get) => ({
  tabs: [],
  activeId: null,
  open: (target) => {
    const id = issueTabId(target);
    const { tabs, activeId } = get();
    const existing = tabs.find((tab) => tab.id === id);
    if (existing) {
      if (activeId !== id) {
        set({ activeId: id });
      }
      return existing;
    }
    const host = canonicalSourceControlHost(target.host) ?? target.host.trim().toLowerCase();
    const tab: IssueTab = {
      id,
      environmentId: target.environmentId,
      provider: target.provider,
      host,
      container: target.container,
      number: target.number,
      ...(target.displayKey ? { displayKey: target.displayKey } : {}),
      ...(target.account ? { account: target.account } : {}),
      state: target.state ?? "open",
      stateReason: target.stateReason ?? null,
    };
    set({ tabs: [...tabs, tab], activeId: id });
    return tab;
  },
  close: (id) => {
    const { tabs, activeId } = get();
    const index = tabs.findIndex((tab) => tab.id === id);
    const active = tabs.find((tab) => tab.id === activeId) ?? null;
    if (index < 0) {
      return active;
    }
    const remaining = tabs.filter((tab) => tab.id !== id);
    const next =
      id === activeId
        ? (remaining[index] ?? remaining[remaining.length - 1] ?? null)
        : (remaining.find((tab) => tab.id === activeId) ?? null);
    set({ tabs: remaining, activeId: next?.id ?? null });
    return next;
  },
  markStatus: (statusById) => {
    const { tabs } = get();
    let changed = false;
    const next = tabs.map((tab) => {
      const status = statusById.get(tab.id);
      if (!status || (status.state === tab.state && status.stateReason === tab.stateReason)) {
        return tab;
      }
      changed = true;
      return { ...tab, ...status };
    });
    if (changed) {
      set({ tabs: next });
    }
  },
  clearForEnvironment: (environmentId) => {
    if (!environmentId) {
      set({ tabs: [], activeId: null });
      return;
    }
    const { tabs, activeId } = get();
    const remaining = tabs.filter((tab) => tab.environmentId !== environmentId);
    if (remaining.length === tabs.length) return;
    const activeStillPresent = remaining.some((tab) => tab.id === activeId);
    set({
      tabs: remaining,
      activeId: activeStillPresent ? activeId : (remaining[remaining.length - 1]?.id ?? null),
    });
  },
}));

export function resetIssueTabsForTests(): void {
  useIssueTabsStore.setState({ tabs: [], activeId: null });
}
