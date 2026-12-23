// SPDX-License-Identifier: AGPL-3.0-only
// The settings kept in localStorage, which any other site of the origin shares:
// each key carries the name of this one, and only those are ever deleted.

export const IDLE_SETTING = 'sealoffice-idle-minutes';
export const SORT_SETTING = 'sealoffice-sort';
export const VIEW_SETTING = 'sealoffice-view';

/** Deletes this site's settings, and nothing else. */
export function forgetSettings(): void {
  try {
    for (const key of [IDLE_SETTING, SORT_SETTING, VIEW_SETTING]) localStorage.removeItem(key);
  } catch {
    // Storage blocked: nothing was kept.
  }
}
