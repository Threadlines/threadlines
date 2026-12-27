import type { GitCommitIdentity, GitCommitIdentityMissing } from "@threadlines/contracts";
import { useId, useState } from "react";

import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";

const MAX_LENGTH = 200;

/** What Git keeps of a typed name or email: it drops angle brackets itself. */
function identityValue(value: string): string {
  return value.replace(/[<>\r\n]/gu, "").trim();
}

function GitIdentityForm(props: {
  readonly missing: GitCommitIdentityMissing;
  readonly submitLabel: string;
  readonly onCancel: () => void;
  readonly onSubmit: (identity: GitCommitIdentity) => void;
}) {
  const nameId = useId();
  const emailId = useId();
  const [name, setName] = useState(props.missing.name ?? "");
  const [email, setEmail] = useState(props.missing.email ?? "");
  const identity = { name: identityValue(name), email: identityValue(email) };
  const complete = identity.name.length > 0 && identity.email.length > 0;

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        if (complete) props.onSubmit(identity);
      }}
    >
      <DialogHeader>
        <DialogTitle>Set your Git name and email</DialogTitle>
        <DialogDescription>
          Git puts both on every commit. Anyone who can open the project&apos;s history can see
          them.
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="space-y-4">
        <div className="space-y-1.5">
          <Label htmlFor={nameId} className="text-xs font-medium text-foreground">
            Name
          </Label>
          <Input
            id={nameId}
            size="sm"
            autoFocus
            autoComplete="name"
            maxLength={MAX_LENGTH}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={emailId} className="text-xs font-medium text-foreground">
            Email
          </Label>
          <Input
            id={emailId}
            size="sm"
            type="email"
            autoComplete="email"
            spellCheck={false}
            maxLength={MAX_LENGTH}
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </div>
        <p className="text-xs text-muted-foreground">
          Saved in Git&apos;s settings on this project&apos;s computer and used for every project
          there. You&apos;re only asked once.
        </p>
      </DialogPanel>
      <DialogFooter>
        <Button type="button" variant="outline" size="sm" onClick={props.onCancel}>
          Cancel
        </Button>
        <Button type="submit" size="sm" disabled={!complete}>
          {props.submitLabel}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Asks for the name and email Git needs, at the commit that found them missing. */
export function GitIdentityDialog(props: {
  /** What Git has so far, or null while nothing is being asked. */
  readonly missing: GitCommitIdentityMissing | null;
  readonly submitLabel: string;
  readonly onCancel: () => void;
  readonly onSubmit: (identity: GitCommitIdentity) => void;
}) {
  return (
    <Dialog
      open={props.missing !== null}
      onOpenChange={(open) => {
        if (!open) props.onCancel();
      }}
    >
      <DialogPopup className="max-w-md">
        {props.missing !== null ? (
          <GitIdentityForm
            missing={props.missing}
            submitLabel={props.submitLabel}
            onCancel={props.onCancel}
            onSubmit={props.onSubmit}
          />
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}
