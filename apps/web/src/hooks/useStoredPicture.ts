import type { EnvironmentId } from "@threadlines/contracts";
import type { StoredPictureRef } from "@threadlines/shared/storedPictures";
import { type QueryClient, useQuery } from "@tanstack/react-query";
import { useState } from "react";

import { environmentRequiresRpcAssetTransport } from "../environments/runtime";
import {
  chatAttachmentPreviewQueryOptions,
  readAttachmentHttpUrl,
} from "../lib/attachmentPreviewQuery";

interface StoredPicture {
  readonly status: "loading" | "ready" | "unavailable";
  /** For an `<img>`: an address on this computer's own connection, else a data URL. */
  readonly src?: string | undefined;
  /** Tells the hook that the `<img>` couldn't draw `src`. */
  readonly onError: () => void;
}

/**
 * A tool step's picture that the server keeps as a file. This computer's own
 * connection draws it straight from the `/attachments` route. A linked
 * computer's is read over the WebSocket, as message attachments are.
 */
export function useStoredPicture(input: {
  readonly environmentId: EnvironmentId;
  readonly picture: Pick<StoredPictureRef, "id"> | undefined;
}): StoredPicture {
  const { environmentId } = input;
  const id = input.picture?.id;
  const overRpc = id !== undefined && environmentRequiresRpcAssetTransport(environmentId);
  const query = useQuery({
    ...chatAttachmentPreviewQueryOptions({ environmentId, attachmentId: id ?? "" }),
    enabled: overRpc,
  });
  // The file that failed, not a flag: a finished step can name another one.
  const [failedId, setFailedId] = useState<string | null>(null);
  const onError = () => setFailedId(id ?? null);

  if (id === undefined || failedId === id) {
    return { status: "unavailable", onError };
  }
  if (overRpc && query.data === undefined) {
    return { status: query.isError ? "unavailable" : "loading", onError };
  }
  const src = overRpc ? query.data : readAttachmentHttpUrl({ environmentId, attachmentId: id });
  return src ? { status: "ready", src, onError } : { status: "unavailable", onError };
}

/**
 * The same picture for the full-screen viewer, fetched when the reader comes
 * to it. Null when it can't be loaded.
 */
export async function loadStoredPicture(input: {
  readonly queryClient: QueryClient;
  readonly environmentId: EnvironmentId;
  readonly picture: Pick<StoredPictureRef, "id">;
}): Promise<string | null> {
  const attachment = { environmentId: input.environmentId, attachmentId: input.picture.id };
  if (environmentRequiresRpcAssetTransport(input.environmentId)) {
    return input.queryClient.fetchQuery(chatAttachmentPreviewQueryOptions(attachment));
  }
  const src = readAttachmentHttpUrl(attachment);
  if (src === null) return null;
  return new Promise((resolve) => {
    const image = new Image();
    image.addEventListener("load", () => resolve(src), { once: true });
    image.addEventListener("error", () => resolve(null), { once: true });
    image.src = src;
  });
}
