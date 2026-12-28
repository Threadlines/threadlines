/**
 * What an agent that can't reach its model says in the chat. The agents pass
 * on their HTTP client's own words ("ECONNREFUSED: Unable to connect. Is the
 * computer able to access the url?"), which don't tell the user what to do.
 */
import { PROVIDER_DISPLAY_NAMES, type ProviderRuntimeEvent } from "@threadlines/contracts";

const CONNECTION_FAILURE =
  /\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ENETUNREACH|ENETDOWN|EHOSTUNREACH|ETIMEDOUT|ConnectionRefused|FailedToOpenSocket)\b|\bgetaddrinfo\b|\bdns error\b|\bunable to connect\b|\bfetch failed\b|\berror sending request for url\b|\bnetwork is unreachable\b|^connection error\.?$/i;

/** The model's answer stopped in the middle. */
const CUT_SHORT =
  /\bstream (?:ended|closed|disconnected)\b|\bwithout finish_reason\b|\bsocket hang up\b/i;

export function isConnectionFailure(message: string | undefined): boolean {
  return message !== undefined && CONNECTION_FAILURE.test(message);
}

export function noConnectionRetryMessage(agent: string, when = ""): string {
  return `${agent} can't reach its model. Check your internet connection. Trying again${when}.`;
}

/** The chat's line for a model request an agent is about to repeat. */
export function modelRetryMessage(input: {
  readonly agent: string;
  readonly attempt?: number | null | undefined;
  readonly maxAttempts?: number | null | undefined;
  readonly reason?: string | null | undefined;
}): string {
  const { agent, attempt, maxAttempts } = input;
  const attempts = attempt ? ` (attempt ${attempt}${maxAttempts ? ` of ${maxAttempts}` : ""})` : "";
  const reason = input.reason?.trim();
  if (isConnectionFailure(reason)) return noConnectionRetryMessage(agent, attempts);
  if (reason && CUT_SHORT.test(reason)) {
    return `The model's answer was cut off. ${agent} is trying again${attempts}.`;
  }
  return `${agent} is retrying the model request${attempts}${reason ? `: ${reason}` : "."}`;
}

/** The event as the chat gets it: a turn that failed on the connection says so in plain words. */
export function withPlainConnectionFailure(event: ProviderRuntimeEvent): ProviderRuntimeEvent {
  const message = `${PROVIDER_DISPLAY_NAMES[event.provider] ?? "The agent"} couldn't reach its model. Check your internet connection, then try again.`;
  if (event.type === "turn.completed" && isConnectionFailure(event.payload.errorMessage)) {
    return { ...event, payload: { ...event.payload, errorMessage: message } };
  }
  if (event.type === "runtime.error" && isConnectionFailure(event.payload.message)) {
    return { ...event, payload: { ...event.payload, message } };
  }
  return event;
}
