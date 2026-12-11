import type { ProjectId, ThreadId } from "@threadlines/contracts";

export interface PeerDestination {
  targetProjectId: ProjectId;
  threadId: ThreadId;
}

// Use an atomic mention so undo, draft history and queue edits keep the address.
// Resolve names locally. Only the two IDs go to the sending agent.
const encodeId = (id: string) =>
  encodeURIComponent(id).replaceAll("(", "%28").replaceAll(")", "%29");
export function peerDestinationToken(destination: PeerDestination) {
  return `@thread_peer_send(targetProjectId=${encodeId(destination.targetProjectId)},threadId=${encodeId(destination.threadId)})`;
}

export const destinationPattern =
  /@thread_peer_send\(targetProjectId=([\w.!~*'%-]+),threadId=([\w.!~*'%-]+)\)/g;

export function parsePeerDestination(token: string): PeerDestination | null {
  if (!token.startsWith("@thread_peer_send(")) return null;
  const match = token.matchAll(destinationPattern).next().value;
  if (!match || match[0] !== token) return null;
  try {
    const destination = {
      targetProjectId: decodeURIComponent(match[1]!) as ProjectId,
      threadId: decodeURIComponent(match[2]!) as ThreadId,
    };
    return peerDestinationToken(destination) === token ? destination : null;
  } catch {
    return null;
  }
}

export function hasPeerDestination(text: string) {
  return (
    text.includes("@thread_peer_send(") &&
    Array.from(text.matchAll(destinationPattern)).some(
      (match) => parsePeerDestination(match[0]) !== null,
    )
  );
}

// Titles and stashed prompts can appear outside the original workspace.
// Keep both the address and the private chat name out of those previews.
export function peerDestinationPreview(text: string, label = "another chat") {
  return text.replace(destinationPattern, (token) => (parsePeerDestination(token) ? label : token));
}
