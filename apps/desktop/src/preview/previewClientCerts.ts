/**
 * Client certificate chooser (mTLS / smartcard / corporate SSO) for in-app
 * browser pages and sign-in pop-ups.
 *
 * Without a listener, Electron silently picks the first certificate in the
 * list without asking the user. Here preview pages get a native chooser sheet
 * over the window showing the page, matching `previewPasskeys.ts`.
 */
import * as Electron from "electron";

/** How a client certificate reads in the chooser: subject name, then issuer if distinct. */
export function clientCertificateLabel(cert: Electron.Certificate): string {
  const subject = cert.subjectName?.trim() || cert.subject?.commonName?.trim() || "";
  const issuer = cert.issuerName?.trim() || cert.issuer?.commonName?.trim() || "";
  if (subject !== "" && issuer !== "" && subject !== issuer) {
    return `${subject} (${issuer})`;
  }
  return subject || issuer || "Client certificate";
}

function certificateSite(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.host || url;
  } catch {
    return url;
  }
}

/** The window showing a preview page: the app window around a panel tab, or a sign-in pop-up. */
function windowShowingContents(contents: Electron.WebContents): Electron.BrowserWindow | null {
  if (contents.isDestroyed()) return null;
  return Electron.BrowserWindow.fromWebContents(contents.hostWebContents ?? contents);
}

export interface ChooseClientCertificateInput {
  readonly url: string;
  readonly certificates: ReadonlyArray<Electron.Certificate>;
  readonly contents: Electron.WebContents;
  readonly showMessageBox?: (
    parent: Electron.BrowserWindow | null,
    options: Electron.MessageBoxOptions,
  ) => Promise<Electron.MessageBoxReturnValue>;
}

/**
 * Prompts the user to pick one of `certificates` (or cancel) for a site
 * requesting client-certificate authentication. Invokes `callback` exactly
 * once so Chromium never stalls waiting on a decision.
 */
export function chooseClientCertificate(
  input: ChooseClientCertificateInput,
  callback: (certificate?: Electron.Certificate) => void,
): void {
  let settled = false;
  const finish = (cert?: Electron.Certificate) => {
    if (settled) return;
    settled = true;
    callback(cert);
  };

  if (input.certificates.length === 0 || input.contents.isDestroyed()) {
    finish();
    return;
  }

  const site = certificateSite(input.url);
  const buttons = [...input.certificates.map(clientCertificateLabel), "Cancel"];
  const options: Electron.MessageBoxOptions = {
    type: "question",
    message: `Select a certificate for ${site}`,
    detail:
      input.certificates.length === 1
        ? "This site requested a client certificate to identify you."
        : "This site requested a client certificate. Choose which certificate to send.",
    buttons,
    defaultId: 0,
    cancelId: buttons.length - 1,
    noLink: true,
  };

  const onDestroyed = () => finish();
  input.contents.once("destroyed", onDestroyed);

  const show =
    input.showMessageBox ??
    ((parent, boxOptions) =>
      parent === null
        ? Electron.dialog.showMessageBox(boxOptions)
        : Electron.dialog.showMessageBox(parent, boxOptions));

  const parent = windowShowingContents(input.contents);
  show(parent, options).then(
    ({ response }) => {
      if (!input.contents.isDestroyed()) {
        input.contents.removeListener("destroyed", onDestroyed);
      }
      finish(input.certificates[response]);
    },
    () => {
      if (!input.contents.isDestroyed()) {
        input.contents.removeListener("destroyed", onDestroyed);
      }
      finish();
    },
  );
}
