/** What more than one host's provider needs to answer in the CI page's own shapes. No calls here. */
import type {
  CiRunKind,
  CiStatus,
  CiWorkflowInput,
  CiWorkflowInputType,
} from "@threadlines/contracts";
import { fromYaml } from "@threadlines/shared/schemaYaml";
import {
  type ChangeRequestProviderKind,
  sourceControlHostLabel,
} from "@threadlines/shared/sourceControl";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { HttpClientError } from "effect/http";

import { CiProviderError, type CiProviderErrorReason, rateLimitedText } from "./CiProvider.ts";

/** `v1.2.3`, `1.2`, `desktop-v2.0.0-beta.1`: how release tags and branches are named. */
const VERSION_NAME = /(?:^|[/@_-])v?\d+\.\d+(?:\.\d+)?(?:[-+.][0-9A-Za-z.-]+)?$/u;
const RELEASE_BRANCH = /^(?:releases?|hotfix(?:es)?)[/-]/iu;
const PULL_REQUEST_EVENTS = new Set([
  "pull_request",
  "pull_request_target",
  "pull_request_review",
  "pull_request_review_comment",
]);

/** `event` by GitHub's name, whichever the host. `branch` is a tag's name for a run on a tag. */
export function runKind(event: string, branch: string | null, defaultBranch: string): CiRunKind {
  if (event === "merge_group" || branch?.startsWith("gh-readonly-queue/")) return "merge-queue";
  if (PULL_REQUEST_EVENTS.has(event)) return "pull-request";
  if (event === "release") return "release";
  if (branch === null) return "other";
  if (branch === defaultBranch) return "main";
  return RELEASE_BRANCH.test(branch) || VERSION_NAME.test(branch) ? "release" : "other";
}

export const isFinished = (status: CiStatus): boolean =>
  status !== "queued" && status !== "waiting" && status !== "running";
export const isFailure = (status: CiStatus): boolean =>
  status === "failure" || status === "timed-out";

/** The title without what changes from run to run: versions, dates and numbers. */
export const steadyTitle = (title: string): string =>
  title
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word.length > 0)
    .map((word) => (/\d/.test(word) ? "#" : word))
    .join(" ");

/** A name out of an address, such as "My%20Platform". One that isn't encoded stays as it is. */
export function decodeUrlPart(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** The page names a ref in full only where a branch and a tag share a name. */
export function splitRef(ref: string): {
  readonly kind: "heads" | "tags" | null;
  readonly name: string;
} {
  const full = /^refs\/(heads|tags)\/(.+)$/u.exec(ref);
  return full === null
    ? { kind: null, name: ref }
    : { kind: full[1] === "tags" ? "tags" : "heads", name: full[2]! };
}

/** The first text with something in it, for a name that may not be missing. */
export const firstText = (...values: ReadonlyArray<string | null | undefined>): string =>
  values.find((value) => value !== null && value !== undefined && value.trim() !== "")?.trim() ??
  "Untitled";

export const decodeYaml = Schema.decodeUnknownOption(fromYaml(Schema.Unknown));

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const scalarText = (value: unknown): string =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean"
    ? String(value)
    : "";

const INPUT_TYPES: ReadonlySet<string> = new Set<CiWorkflowInputType>([
  "string",
  "number",
  "boolean",
  "choice",
  "environment",
]);

/**
 * The inputs of a workflow's `workflow_dispatch` trigger, in file order; null
 * when it can't be started by hand or the file doesn't parse.
 */
export function parseDispatchInputs(
  file: string,
  environments: ReadonlyArray<string>,
): ReadonlyArray<CiWorkflowInput> | null {
  const workflow = Option.getOrNull(decodeYaml(file));
  if (!isRecord(workflow)) return null;
  const triggers = workflow["on"];
  if (triggers === "workflow_dispatch") return [];
  if (Array.isArray(triggers)) return triggers.includes("workflow_dispatch") ? [] : null;
  if (!isRecord(triggers) || !("workflow_dispatch" in triggers)) return null;
  const dispatch = triggers["workflow_dispatch"];
  const inputs = isRecord(dispatch) ? dispatch["inputs"] : null;
  if (!isRecord(inputs)) return [];
  return Object.entries(inputs).flatMap(([name, value]): ReadonlyArray<CiWorkflowInput> => {
    if (name.trim() === "") return [];
    const input = isRecord(value) ? value : {};
    const declared = scalarText(input["type"]);
    const type = (INPUT_TYPES.has(declared) ? declared : "string") as CiWorkflowInputType;
    const options =
      type === "environment"
        ? environments
        : type === "choice" && Array.isArray(input["options"])
          ? input["options"].map(scalarText)
          : [];
    const description = scalarText(input["description"]).trim();
    const declaredDefault = scalarText(input["default"]);
    return [
      {
        name: name.trim(),
        description: description === "" ? null : description,
        type,
        required: input["required"] === true || input["required"] === "true",
        defaultValue:
          type === "boolean"
            ? String(declaredDefault === "true")
            : // GitHub preselects the first option of a choice that names no default.
              type === "choice" && declaredDefault === ""
              ? (options[0] ?? "")
              : declaredDefault,
        options,
      },
    ];
  });
}

const MESSAGE_MAX_LENGTH = 1_000;

const TOOLS: Partial<Record<ChangeRequestProviderKind, string>> = {
  github: "GitHub CLI (gh)",
  gitlab: "GitLab CLI (glab)",
  "azure-devops": "Azure CLI (az)",
};

/** How a call ended when the host didn't say: no answer in time, or no connection was ever made. */
export type CiSilence = "timed-out" | "unreachable";

/**
 * A failed call in words for the screen: the host's own answer, or a sentence of
 * ours. What a tool or the process runner prints otherwise can name the command
 * and local folders, so a provider passes only what it knows the host said.
 */
export function hostFailure(input: {
  readonly operation: string;
  readonly kind: ChangeRequestProviderKind;
  readonly host: string;
  readonly reason: CiProviderErrorReason;
  readonly answer?: string | null;
  readonly silence?: CiSilence | null;
}): CiProviderError {
  const { operation, kind, host, reason } = input;
  const name = sourceControlHostLabel(kind, host);
  const answer = input.answer?.trim() ?? "";
  const detail = (() => {
    if (reason === "missing-tool") {
      return kind === "azure-devops"
        ? "This computer needs the Azure CLI (az) and its azure-devops extension. Install what's missing and try again."
        : `${TOOLS[kind] ?? name} isn't installed on this computer. Install it and try again.`;
    }
    if (reason === "unauthenticated") {
      return `This computer isn't signed in to ${name}. Sign in under Source Control settings.`;
    }
    if (reason === "rate-limited") return rateLimitedText(kind, host);
    if (answer !== "") return answer.slice(0, MESSAGE_MAX_LENGTH);
    if (reason === "not-found") {
      return `Couldn't find that on ${name}. Check your access and try again.`;
    }
    if (reason === "forbidden") {
      return `Your ${name} account isn't allowed to do that.`;
    }
    if (input.silence === "unreachable") {
      return `This computer can't reach ${name}. Check its connection and try again.`;
    }
    const tool = TOOLS[kind]?.replace(/ \(.*$/u, "");
    const what =
      input.silence === "timed-out"
        ? `${name} didn't answer in time`
        : tool === undefined
          ? `The request to ${name} failed`
          : `The ${tool} stopped before ${name} answered`;
    // A write may have worked, so trying again blindly could start it twice.
    if (operation === "dispatch") {
      return `${what}, so the workflow may have started. Check the run list before trying again.`;
    }
    return operation === "runAction"
      ? `${what}, so this may have worked. Check the run before trying again.`
      : `${what}. Try again.`;
  })();
  return new CiProviderError({ operation, reason, detail });
}

/** The connection was never made, so a write can't have arrived. */
const NEVER_CONNECTED = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);
const causeCode = (cause: unknown): string => {
  const code = (value: unknown) =>
    typeof value === "object" && value !== null && "code" in value ? String(value.code) : "";
  return cause instanceof Error ? code(cause) || code(cause.cause) : "";
};

/** For a host asked over HTTP. A write that lost its connection may still have worked. */
export function httpSilence(
  error: { readonly status?: number | undefined; readonly cause?: unknown },
  isWrite: boolean,
): CiSilence | null {
  // The host's front door gave up waiting; what is behind it may still have done the work.
  if (isWrite && error.status !== undefined && error.status >= 500) return "timed-out";
  if (!HttpClientError.isHttpClientError(error.cause)) return null;
  const { reason } = error.cause;
  if (reason._tag !== "TransportError") return isWrite ? "timed-out" : null;
  return isWrite && !NEVER_CONNECTED.has(causeCode(reason.cause)) ? "timed-out" : "unreachable";
}

/** For an answer whose shape is not the one we know. What exactly was wrong goes to the log. */
export const unreadableAnswer = (
  operation: string,
  kind: ChangeRequestProviderKind,
  host: string,
): CiProviderError =>
  new CiProviderError({
    operation,
    reason: "failed",
    detail: `${sourceControlHostLabel(kind, host)} sent an answer Threadlines can't read. Try again.`,
  });
