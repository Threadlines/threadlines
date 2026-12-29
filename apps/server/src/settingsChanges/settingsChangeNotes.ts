/**
 * What an agent is told about a settings change it asked for, at its next
 * turn. Worded from the
 * request as it ended: the computer's part as settled, the device part as the
 * claiming app reported it, or as unconfirmed when it never did.
 */
import type {
  OrchestrationSettingsChangeRequest,
  SettingsChangeItem,
} from "@threadlines/contracts";
import { currentPlaceId, placeById, placePathLabel } from "@threadlines/shared/appPlaces";
import { describeEditValue } from "@threadlines/shared/settingsEdits";

// A card saved before a place moved names it by its old id; it reads as the place now.
const landsOnDevice = (change: SettingsChangeItem) => {
  const place = currentPlaceId(change.place);
  return place !== null && placeById(place).edit?.lands === "device";
};

const nameOf = (change: SettingsChangeItem) => {
  const place = currentPlaceId(change.place);
  return place !== null ? placePathLabel(place) : change.place;
};

const valueOf = (change: SettingsChangeItem) => {
  const place = currentPlaceId(change.place);
  return place !== null ? describeEditValue(place, change.value) : String(change.value);
};

const nowIs = (changes: ReadonlyArray<SettingsChangeItem>) =>
  changes.map((change) => `${nameOf(change)} is now ${valueOf(change)}`).join("; ");

const asked = (changes: ReadonlyArray<SettingsChangeItem>) =>
  changes
    .map((change) =>
      change.themeAction?.kind === "delete"
        ? `delete saved theme “${change.themeAction.theme.name}”`
        : `${nameOf(change)} to ${valueOf(change)}`,
    )
    .join(", ");

/** The device part, once the claim won: as the app reported it, or unconfirmed. */
function devicePart(request: OrchestrationSettingsChangeRequest): string | undefined {
  const changes = request.changes.filter(landsOnDevice);
  if (changes.length === 0) return undefined;
  const where = request.claim?.deviceLabel ?? "the device they answered from";
  const report = request.device;
  if (report === undefined || (report.applied.length === 0 && report.failed.length === 0)) {
    return `Their app on ${where} didn't confirm the change there (${asked(changes)}).`;
  }
  // A conflicting report can't establish success for that setting.
  const applied = changes.filter(
    (change) =>
      report.applied.includes(change.place) &&
      !report.failed.some((failure) => failure.place === change.place),
  );
  return [
    applied.length > 0 ? `On ${where}: ${nowIs(applied)}.` : undefined,
    ...report.failed.map((failure) => {
      const change = changes.find((entry) => entry.place === failure.place);
      return `${change === undefined ? failure.place : nameOf(change)} couldn't be changed on ${where}: ${failure.detail}`;
    }),
  ]
    .filter((part): part is string => part !== undefined)
    .join(" ");
}

/** The note for one settled request, or null when the agent needn't hear (it replaced it). */
export function settingsChangeNote(request: OrchestrationSettingsChangeRequest): string | null {
  const computer = request.changes.filter((change) => !landsOnDevice(change));
  const detail = request.detail !== undefined ? ` ${request.detail}` : "";
  const action = request.changes[0]?.themeAction;
  switch (request.status) {
    case "changed": {
      // The library deletion is final even if the answering app closes before reporting its fallback.
      if (action?.kind === "delete") {
        const failure = request.device?.failed[0];
        const local = failure
          ? ` The app couldn't update its local theme selection. ${failure.detail}`
          : request.device?.applied.length
            ? ""
            : " The app didn't confirm its local theme selection.";
        return `The user approved deleting “${action.theme.name}” from the shared theme library. It was deleted.${local}`;
      }
      const parts = [
        "The user accepted your settings change.",
        computer.length > 0 ? `On this computer: ${nowIs(computer)}.` : undefined,
        devicePart(request),
      ];
      return parts.filter((part): part is string => part !== undefined).join(" ");
    }
    case "failed":
    case "uncertain": {
      // Neither ending authorizes the app to apply the pair or a deletion fallback.
      if (action) {
        const outcome =
          request.status === "failed"
            ? "the change failed"
            : "Threadlines couldn't confirm the outcome";
        // A generic Change claim doesn't establish approval to delete this theme.
        if (
          action.kind === "delete" &&
          request.claim?.deleteThemeEntryId !== action.theme.entryId
        ) {
          return `Threadlines received no matching Delete confirmation for “${action.theme.name}”, and ${outcome}.${detail}`;
        }
        return `The user approved your request (${asked(request.changes)}), but ${outcome}.${detail}`;
      }
      const parts = [
        computer.length > 0
          ? `The user accepted your settings change, but on this computer it didn't all go through.${detail}`
          : `The user accepted your settings change.${detail}`,
        devicePart(request),
      ];
      return parts.filter((part): part is string => part !== undefined).join(" ");
    }
    case "declined":
      return `The user said no to your settings change (${asked(request.changes)}). Don't ask again unless they bring it up.`;
    case "cancelled":
      return `Your settings change (${asked(request.changes)}) was cancelled before the user answered.${detail}`;
    case "replaced":
    case "waiting":
    case "claimed":
      return null;
  }
}
