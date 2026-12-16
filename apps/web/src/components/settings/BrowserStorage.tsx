import type { DesktopBridge } from "@threadlines/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { formatBytes } from "../../lib/formatBytes";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export const browserStorageQueryKey = ["previewStorageUsage"] as const;

export function BrowserStorage() {
  const inspect = window.desktopBridge?.previewStorageUsage;
  const clearCaches = window.desktopBridge?.previewClearCaches;
  if (!inspect || !clearCaches) return null;
  return <StorageSection previewStorageUsage={inspect} previewClearCaches={clearCaches} />;
}

function StorageSection({
  previewStorageUsage,
  previewClearCaches,
}: Required<Pick<DesktopBridge, "previewStorageUsage" | "previewClearCaches">>) {
  const client = useQueryClient();
  const storage = useQuery({
    queryKey: browserStorageQueryKey,
    queryFn: () => previewStorageUsage(),
    networkMode: "always",
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const clear = useMutation({
    mutationFn: () => previewClearCaches(),
    networkMode: "always",
    onSuccess: ({ usage }) => {
      client.setQueryData(browserStorageQueryKey, usage);
    },
    onError: () => void storage.refetch(),
  });
  const usage = storage.data;
  const busy = storage.isFetching || clear.isPending;
  const result = clear.data;
  return (
    <SettingsSection
      title="Browser storage"
      headerAction={
        <Button
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={() => {
            clear.reset();
            void storage.refetch();
          }}
        >
          {storage.isFetching ? "Checking..." : "Check again"}
        </Button>
      }
    >
      {usage && (
        <dl className="space-y-1.5 px-3.5 py-2.5 text-[13px]">
          {(
            [
              ["Cached pages and code", usage.httpCacheBytes + usage.codeCacheBytes],
              ["Offline files and site caches", usage.siteCacheBytes],
              ["Other browser data", usage.otherBytes],
              ["Total", usage.totalBytes],
            ] as const
          ).map(([name, bytes]) => (
            <div key={name} className="flex justify-between gap-3 last:font-medium">
              <dt>{name}</dt>
              <dd className="font-mono text-xs whitespace-nowrap tabular-nums">
                {formatBytes(bytes)}
              </dd>
            </div>
          ))}
        </dl>
      )}
      <SettingsRow
        title="Clear cached files"
        description="You stay signed in. Sites may need to download files again."
        control={
          <AlertDialog>
            <AlertDialogTrigger
              render={
                <Button
                  size="sm"
                  variant="destructive-outline"
                  disabled={busy || !usage || usage.totalBytes === usage.otherBytes}
                >
                  {clear.isPending ? "Clearing..." : "Clear cache"}
                </Button>
              }
            />
            <AlertDialogPopup>
              <AlertDialogHeader>
                <AlertDialogTitle>Clear cached files?</AlertDialogTitle>
                <AlertDialogDescription>
                  Threadlines will remove cached pages, code and offline files for all projects on
                  this computer, including scripts that let sites work offline. You stay signed in.
                  Threadlines keeps cookies, local storage and site databases.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose
                  render={
                    <Button variant="outline" data-alert-dialog-primary-action="true">
                      Cancel
                    </Button>
                  }
                />
                <AlertDialogClose
                  render={
                    <Button variant="destructive" onClick={() => clear.mutate()}>
                      Clear cache
                    </Button>
                  }
                />
              </AlertDialogFooter>
            </AlertDialogPopup>
          </AlertDialog>
        }
      />
      <div role="status" className="px-3.5 py-2.5 text-xs text-muted-foreground empty:hidden">
        {storage.isError
          ? "Couldn't measure browser storage. Check again."
          : clear.isError
            ? "Couldn't finish clearing cached files. Try again."
            : result
              ? `Freed ${formatBytes(result.freedBytes)}.${result.failedSessions ? " Some caches couldn't be cleared. Try again." : ""}`
              : !usage
                ? "Measuring browser storage..."
                : null}
      </div>
    </SettingsSection>
  );
}
