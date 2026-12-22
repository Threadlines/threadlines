import type { EnvironmentId } from "@threadlines/contracts";
import { queryOptions } from "@tanstack/react-query";
import { ensureEnvironmentApi } from "~/environmentApi";
import {
  environmentRequiresRpcAssetTransport,
  getEnvironmentHttpBaseUrl,
  resolveEnvironmentHttpUrl,
} from "~/environments/runtime";

export const attachmentPreviewQueryKeys = {
  preview: (environmentId: EnvironmentId, attachmentId: string) =>
    ["attachments", "preview", environmentId, attachmentId] as const,
};

/**
 * Fetches stored attachment bytes over the environment's WebSocket RPC and
 * yields a data URL. Saved environments authenticate over that WebSocket, and
 * the browser cannot attach that credential to a cross-origin `/attachments`
 * request, so this is their only preview transport.
 */
export function chatAttachmentPreviewQueryOptions(input: {
  environmentId: EnvironmentId;
  attachmentId: string;
}) {
  return queryOptions({
    queryKey: attachmentPreviewQueryKeys.preview(input.environmentId, input.attachmentId),
    queryFn: async () => {
      const api = ensureEnvironmentApi(input.environmentId);
      const attachment = await api.attachments.read({ attachmentId: input.attachmentId });
      return `data:${attachment.mimeType};base64,${attachment.base64}`;
    },
    // Stored attachments are immutable, so a fetched preview never goes stale.
    staleTime: Number.POSITIVE_INFINITY,
    retry: 1,
  });
}

export function attachmentPreviewRoutePath(attachmentId: string): string {
  return `/attachments/${encodeURIComponent(attachmentId)}`;
}

/**
 * Where an `<img>` on this computer's own connection finds a stored
 * attachment. Null when the environment has no known address, such as a
 * linked computer that was just removed.
 */
export function readAttachmentHttpUrl(input: {
  environmentId: EnvironmentId;
  attachmentId: string;
}): string | null {
  if (getEnvironmentHttpBaseUrl(input.environmentId) === null) return null;
  return resolveEnvironmentHttpUrl({
    environmentId: input.environmentId,
    pathname: attachmentPreviewRoutePath(input.attachmentId),
  });
}

/**
 * Loads a stored attachment's raw bytes: over HTTP against the primary
 * environment's `/attachments` route, or over the WebSocket RPC for saved
 * environments, whose route the browser cannot authenticate against.
 */
export async function loadChatAttachmentBlob(input: {
  environmentId: EnvironmentId;
  attachmentId: string;
}): Promise<Blob> {
  if (environmentRequiresRpcAssetTransport(input.environmentId)) {
    const api = ensureEnvironmentApi(input.environmentId);
    const attachment = await api.attachments.read({ attachmentId: input.attachmentId });
    const binary = atob(attachment.base64);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return new Blob([bytes], { type: attachment.mimeType });
  }
  const url = resolveEnvironmentHttpUrl({
    environmentId: input.environmentId,
    pathname: attachmentPreviewRoutePath(input.attachmentId),
  });
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`The attachment could not be loaded (HTTP ${response.status}).`);
  }
  return response.blob();
}
