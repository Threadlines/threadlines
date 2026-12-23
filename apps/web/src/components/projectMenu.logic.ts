/**
 * What the project menus share: the picker on a new thread and the sidebar's
 * project filter. Apart from ProjectPickerMenu, which loads with a chat, so the
 * sidebar doesn't bring the whole picker into startup.
 */
import type { KeyboardEvent } from "react";

/**
 * Past this many projects a project menu gets a search line. Fewer fit on
 * screen at once, where a search box would only be one more row to look past.
 */
export const PROJECT_SEARCH_MIN_PROJECTS = 9;

/**
 * For a button inside a menu row: Enter and Space press the button itself.
 * Left to bubble, the menu would read them as picking the row (or, while a
 * search holds focus, the highlighted match) instead.
 */
export function keepActivationKeys(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.key === "Enter" || event.key === " ") {
    event.stopPropagation();
  }
}
