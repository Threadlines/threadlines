import { DESKTOP_DOWNLOAD_ADDRESS, DESKTOP_DOWNLOAD_URL } from "~/branding";
import { CopyIconButton } from "../../CopyButton";

/**
 * Where another computer gets Threadlines: an address to copy or type there.
 * Not a link, which would open it on this computer.
 */
export function DownloadAddress({ onCopy }: { readonly onCopy?: () => void }) {
  return (
    <span className="inline-flex items-center gap-0.5 align-middle whitespace-nowrap">
      <span className="font-mono text-[12px] text-foreground select-all">
        {DESKTOP_DOWNLOAD_ADDRESS}
      </span>
      <CopyIconButton
        size="icon-xs"
        variant="ghost"
        className="-my-1 text-muted-foreground hover:text-foreground"
        value={DESKTOP_DOWNLOAD_URL}
        what="download address"
        aria-label="Copy download address"
        onClick={onCopy}
      />
    </span>
  );
}
