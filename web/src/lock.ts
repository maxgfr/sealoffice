// SPDX-License-Identifier: AGPL-3.0-only
// Lock screen of a protected library, auto-lock and the key management dialogs.
import { download, rescueButton } from './exporter';
import type { NamedBytes } from './importer';
import type { FlushResult } from './autosave';
import { diskLinksSupported, IdbHandleStore } from './diskfile';
import { forgetSettings, IDLE_SETTING } from './localsettings';
import { prfSupported, unlockWithPasskey } from './passkey';
import { sync } from './sync-switch';
import { createLibrary, MIN_PASSPHRASE, sharedOriginRisk } from './protection';
import { alert, button, closeAfter, confirm, copyText, errorMessage, form, h, modal } from './ui';
import { RECOVERY_KEY_PREFIX, recoveryKeyFile, type Vault } from './vault';

export { MIN_PASSPHRASE };
const HIDDEN_LOCK_MS = 2 * 60 * 1000;
const DEFAULT_IDLE_MINUTES = 10;
/** How long `holdLock` puts off the automatic lock, and the handover to another tab, where someone is waiting. */
export const LOCK_HELD_MS = 2 * 60 * 1000;
export const HANDOVER_HELD_MS = 10 * 1000;

/** Shows the unlock screen of a protected library in `root` until it is unlocked. */
export async function lockScreen(root: HTMLElement, vault: Vault): Promise<void> {
  const passkey = (await vault.passkey()) !== null && (await prfSupported());
  return new Promise<void>((resolve) => {
    const error = h('p', { class: 'form-error', role: 'alert' });
    const passphrase = h('input', { id: 'passphrase', type: 'password', autocomplete: 'current-password', required: true });
    const submit = h('button', { type: 'submit', class: 'primary' }, 'Unlock');
    const forgot = button('Forgot passphrase? Use the recovery key', () => {
      void recoveryResetDialog(vault).then((reset) => {
        if (!reset) return;
        card.remove();
        resolve();
      });
    }, 'link');
    const lostBoth = button('Lost both? Delete everything and start over', () => {
      error.textContent = '';
      startOverDialog(vault, root).then((done) => {
        if (!done) return;
        card.remove();
        resolve();
      }, (e: unknown) => {
        error.textContent = errorMessage(e);
      });
    }, 'link');
    const passkeyButton = passkey
      ? button('Unlock with a passkey', () => {
        error.textContent = '';
        unlockWithPasskey(vault).then(() => {
          card.remove();
          resolve();
        }, (e: unknown) => {
          error.textContent = errorMessage(e);
        });
      })
      : null;
    const lockForm = h(
      'form',
      { class: 'form', novalidate: true },
      h('label', { class: 'field', for: 'passphrase' }, h('span', {}, 'Passphrase'), passphrase),
      error,
      h('div', { class: 'actions' }, passkeyButton, submit),
      h('div', { class: 'lock-links' }, forgot, lostBoth),
    );
    const card = h(
      'main',
      { class: 'card lock' },
      h('p', { class: 'brand' }, 'sealoffice'),
      h('h1', {}, 'Library locked'),
      h('p', { class: 'muted' }, 'Your documents are encrypted on this device. Enter your passphrase to open them.'),
      lockForm,
    );
    lockForm.addEventListener('submit', (event) => {
      event.preventDefault();
      error.textContent = '';
      submit.disabled = true;
      submit.textContent = 'Unlocking…';
      // Let the button repaint before Argon2id keeps the page busy.
      requestAnimationFrame(() => setTimeout(() => {
        vault.unlock(passphrase.value)
          .then(() => {
            passphrase.value = '';
            card.remove();
            resolve();
          })
          .catch((e: unknown) => {
            error.textContent = errorMessage(e);
            submit.disabled = false;
            submit.textContent = 'Unlock';
            passphrase.select();
          });
      }, 0));
    });
    root.replaceChildren(card);
    passphrase.focus();
  });
}

/**
 * First launch: a new library is protected by a passphrase unless the user
 * explicitly opts out, after a warning they must acknowledge. Resolves once
 * the library exists and is open.
 */
export function createScreen(root: HTMLElement, vault: Vault): Promise<void> {
  return new Promise<void>((resolve) => {
    const error = h('p', { class: 'form-error', role: 'alert' });
    const passphrase = h('input', { id: 'new-passphrase', type: 'password', autocomplete: 'new-password', required: true });
    const repeat = h('input', { id: 'repeat-passphrase', type: 'password', autocomplete: 'new-password', required: true });
    const submit = h('button', { type: 'submit', class: 'primary' }, 'Create protected library');
    const done = (): void => {
      card.remove();
      resolve();
    };
    const unprotected = button('Continue without protection…', () => {
      error.textContent = '';
      void form({
        title: 'Continue without protection?',
        text: `${sharedOriginRisk(location.host)} Anything you put in the library can be read that way. ` +
          'You can protect it later from Settings.',
        fields: [],
        acknowledge: `I understand that any page served from ${location.host} can open these documents`,
        submit: 'Continue without protection',
        danger: true,
        validate: async () => {
          await createLibrary(vault, { protect: false, acknowledged: true });
          return null;
        },
      }).then((values) => {
        if (values) done();
      }, (e: unknown) => {
        error.textContent = errorMessage(e);
      });
    }, 'link');
    const createForm = h(
      'form',
      { class: 'form', novalidate: true },
      h('label', { class: 'field', for: 'new-passphrase' }, h('span', {}, 'Passphrase'), passphrase),
      h('label', { class: 'field', for: 'repeat-passphrase' }, h('span', {}, 'Repeat passphrase'), repeat),
      error,
      h('div', { class: 'actions' }, submit),
      h('div', { class: 'lock-links' }, unprotected),
    );
    const card = h(
      'main',
      { class: 'card lock' },
      h('p', { class: 'brand' }, 'sealoffice'),
      h('h1', {}, 'Protect your library'),
      h('p', { class: 'muted' },
        'Your documents are encrypted on this device with a key that this passphrase protects. ' +
        'sealoffice asks for it when it starts, and locks after a while without activity. ' +
        'You get a recovery key next; a passkey can be added in Settings.'),
      createForm,
    );
    createForm.addEventListener('submit', (event) => {
      event.preventDefault();
      error.textContent = '';
      if (passphrase.value.length < MIN_PASSPHRASE) {
        error.textContent = `Use at least ${MIN_PASSPHRASE} characters.`;
        return;
      }
      if (passphrase.value !== repeat.value) {
        error.textContent = 'The passphrases do not match.';
        return;
      }
      submit.disabled = true;
      submit.textContent = 'Creating…';
      // Let the button repaint before Argon2id keeps the page busy.
      requestAnimationFrame(() => setTimeout(() => {
        createLibrary(vault, { protect: true, passphrase: passphrase.value })
          .then(async (key) => {
            passphrase.value = '';
            repeat.value = '';
            if (key) await recoveryKeyDialog(key);
            done();
          })
          .catch((e: unknown) => {
            error.textContent = errorMessage(e);
            submit.disabled = false;
            submit.textContent = 'Create protected library';
          });
      }, 0));
    });
    root.replaceChildren(card);
    passphrase.focus();
  });
}

/**
 * Shows a new recovery key, after `why` if given, until the user confirms they
 * stored it (no other way out). `done` runs then, before the dialog closes.
 */
export async function recoveryKeyDialog(key: string, why = '', done = async (): Promise<void> => undefined): Promise<void> {
  await modal<Promise<void> | undefined>('Recovery key', (close, body) => {
    const stored = h('input', { id: 'recovery-stored', type: 'checkbox' });
    const next = button('Continue', () => {
      stored.disabled = true;
      closeAfter(next, done, close);
    }, 'primary');
    next.disabled = true;
    stored.addEventListener('change', () => {
      next.disabled = !stored.checked;
    });
    body.append(
      ...(why ? [h('p', {}, why)] : []),
      h('p', { class: 'muted' },
        'This key opens your library if you forget the passphrase. Store it somewhere safe, away from this device: ' +
        'anyone who has it can read your documents. It is shown again only with your passphrase.'),
      ...recoveryKeyControls(key),
      h('label', { class: 'field', for: 'recovery-stored' }, stored, h('span', {}, 'I have stored the recovery key')),
      h('div', { class: 'actions' }, next),
    );
    queueMicrotask(() => stored.focus());
  }, undefined, false);
}

/** The key, plus Copy and Download buttons. */
function recoveryKeyControls(key: string): HTMLElement[] {
  const status = h('p', { class: 'muted small', 'aria-live': 'polite' });
  const copy = button('Copy', () => {
    copyText(key).then(
      () => { status.textContent = 'Copied.'; },
      (error: unknown) => { status.textContent = `Could not copy (${errorMessage(error)}). Select the key above, or download it.`; },
    );
  });
  const save = button('Download sealoffice-recovery-key.txt', () => {
    download({ name: 'sealoffice-recovery-key.txt', bytes: new TextEncoder().encode(recoveryKeyFile(key)) });
  });
  return [h('pre', { class: 'recovery-key' }, key), h('div', { class: 'actions' }, copy, save), status];
}

/** Settings: shows the recovery key again once the passphrase checks out. */
export async function showRecoveryKeyDialog(vault: Vault): Promise<void> {
  let key = '';
  const values = await form({
    title: 'Show recovery key',
    fields: [{ name: 'passphrase', label: 'Passphrase', type: 'password', autocomplete: 'current-password' }],
    submit: 'Show',
    validate: async (v) => {
      key = await vault.recoveryKey(v.passphrase ?? '');
      return null;
    },
  });
  if (!values) return;
  await modal<void>('Recovery key', (close, body) => {
    const done = button('Done', () => close(), 'primary');
    body.append(
      h('p', {}, 'It opens your library without the passphrase. Keep it away from this device.'),
      ...recoveryKeyControls(key),
      h('div', { class: 'actions' }, done),
    );
    queueMicrotask(() => done.focus());
  }, undefined);
}

/** "Forgot passphrase?": opens the library with the recovery key and sets a new passphrase. */
async function recoveryResetDialog(vault: Vault): Promise<boolean> {
  const values = await form({
    title: 'Use the recovery key',
    text: `Paste the recovery key (it starts with ${RECOVERY_KEY_PREFIX}), or the content of sealoffice-recovery-key.txt, then choose a new passphrase.`,
    fields: [
      { name: 'key', label: 'Recovery key', type: 'password', autocomplete: 'off' },
      { name: 'new', label: 'New passphrase', type: 'password', autocomplete: 'new-password' },
      { name: 'repeat', label: 'Repeat new passphrase', type: 'password', autocomplete: 'new-password' },
    ],
    submit: 'Reset passphrase',
    validate: async (v) => {
      if ((v.new ?? '').length < MIN_PASSPHRASE) return `Use at least ${MIN_PASSPHRASE} characters.`;
      if (v.new !== v.repeat) return 'The new passphrases do not match.';
      await vault.resetWithRecoveryKey(v.key ?? '', v.new ?? '');
      return null;
    },
  });
  return values !== null;
}

/** Asks the browser not to evict the library under storage pressure. */
export async function persistStorage(): Promise<void> {
  if (navigator.storage?.persist && !(await navigator.storage.persisted())) {
    await navigator.storage.persist();
  }
}

let saveBeforeLock: (() => Promise<FlushResult>) | null = null;
let unsavedDoc: () => NamedBytes | null = () => null;
let leaving = false;

/** Saves the open document before every lock (the autosaver's flush); `unsaved` is that document when it could not be. */
export function setSaveBeforeLock(flush: () => Promise<FlushResult>, unsaved: () => NamedBytes | null = () => null): void {
  saveBeforeLock = flush;
  unsavedDoc = unsaved;
}

/** True once the page is reloading on purpose, so no "leave page?" prompt is due. */
export function unloading(): boolean {
  return leaving;
}

let holds = 0;
const waiting = new Set<() => void>();

/**
 * Puts off the automatic lock and the handover to another tab until the
 * function returned is called: from the moment a new library key is drawn until
 * the user has its recovery key and the linked files are rewritten. Only for a
 * while (LOCK_HELD_MS, HANDOVER_HELD_MS): nobody may be there to answer, and an
 * open library must not stay so. What the lock then interrupts is taken up
 * again at the next unlock (`Vault.unseenKey`).
 */
export function holdLock(): () => void {
  holds++;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    holds--;
    if (holds === 0) for (const go of [...waiting]) go();
  };
}

/** Resolves once nothing holds the lock, after `limitMs` at the latest. */
function lockFree(limitMs: number): Promise<void> {
  if (holds === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const go = (): void => {
      clearTimeout(timer);
      waiting.delete(go);
      resolve();
    };
    const timer = window.setTimeout(go, limitMs);
    waiting.add(go);
  });
}

/** Whether the dialog `handOver` leaves in this tab is still open: asked again, one is enough. */
let keptNotice = false;

/**
 * Another tab asked for the library: saves and locks, without a question nobody
 * would see. False when the open document could not be saved: the library stays
 * here with its changes, and this tab says why.
 */
export async function handOver(vault: Vault): Promise<boolean> {
  await lockFree(HANDOVER_HELD_MS);
  const problem = await lockNow(vault, false);
  if (problem === null) return true;
  if (!keptNotice) {
    keptNotice = true;
    void alert('The library stays in this tab',
      `Another tab asked for it, but the open document has changes that are not in the library. ${problem} ` +
      'Save it here first, or close this tab to drop them.', undefined, rescueButton(unsavedDoc())).finally(() => {
      keptNotice = false;
    });
  }
  return false;
}

/**
 * Saves the open document, then frees the key and reloads, so nothing
 * decrypted survives in the page. When the save cannot happen, `interactive`
 * asks before dropping the changes; otherwise nothing is locked. Resolves to
 * null once locked, else to why the document was not saved.
 */
export async function lockNow(vault: Vault, interactive = true): Promise<string | null> {
  if (saveBeforeLock) {
    const problem = await saveBeforeLock().then(
      (result) => (result === 'unsavable'
        ? 'The document cannot be saved to the library.'
        : result === 'timeout' ? 'Saving the document did not finish.' : null),
      (error: unknown) => `Saving the document failed: ${errorMessage(error)}`,
    );
    if (problem) {
      console.warn(problem);
      if (!interactive) return problem;
      const sure = await confirm('Lock without saving?', `${problem} Unsaved changes will be lost.`, 'Lock anyway', true, rescueButton(unsavedDoc()));
      if (!sure) return problem;
    }
  }
  leaving = true;
  try {
    await vault.close();
  } finally {
    location.reload();
  }
  return null;
}

export function idleMinutes(): number {
  let saved: string | null = null;
  try {
    saved = localStorage.getItem(IDLE_SETTING);
  } catch {
    // Storage blocked: use the default.
  }
  const minutes = Number(saved);
  return Number.isFinite(minutes) && minutes >= 1 ? Math.floor(minutes) : DEFAULT_IDLE_MINUTES;
}

function setIdleMinutes(minutes: number): void {
  try {
    localStorage.setItem(IDLE_SETTING, String(minutes));
  } catch {
    // Storage blocked: the setting lasts for this page only.
  }
}

/**
 * Locks after `idleMinutes()` without input, or after the tab stays hidden for
 * two minutes; only while the library is protected (it can change in Settings),
 * and later while `holdLock` is on. Returns a function that stops it.
 */
export function startAutoLock(vault: Vault): () => void {
  let idleTimer = 0;
  let hiddenTimer = 0;
  let inputs = 0;
  let stopped = false;
  const lockUnless = async (userBack: () => boolean): Promise<void> => {
    // A hold on a library not protected yet: it is about to be.
    if (!vault.isProtected && holds === 0) return;
    await lockFree(LOCK_HELD_MS);
    if (vault.isProtected && !stopped && !userBack()) await lockNow(vault);
  };
  const reset = (): void => {
    const input = ++inputs;
    clearTimeout(idleTimer);
    idleTimer = window.setTimeout(() => void lockUnless(() => inputs !== input), idleMinutes() * 60 * 1000);
  };
  const onVisibility = (): void => {
    clearTimeout(hiddenTimer);
    if (document.visibilityState === 'hidden') {
      hiddenTimer = window.setTimeout(() => void lockUnless(() => document.visibilityState !== 'hidden'), HIDDEN_LOCK_MS);
    }
  };
  const activity = ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart'];
  for (const type of activity) window.addEventListener(type, reset, { capture: true, passive: true });
  document.addEventListener('visibilitychange', onVisibility);
  reset();
  return () => {
    stopped = true;
    clearTimeout(idleTimer);
    clearTimeout(hiddenTimer);
    for (const type of activity) window.removeEventListener(type, reset, { capture: true });
    document.removeEventListener('visibilitychange', onVisibility);
  };
}

/**
 * "Lost both?": without the passphrase or the recovery key nothing can be
 * decrypted, so the only way out is to erase the library and start an empty
 * one, through the same first-launch screen. True once that is done.
 */
async function startOverDialog(vault: Vault, root: HTMLElement): Promise<boolean> {
  const values = await form({
    title: 'Delete everything and start over',
    text: 'Without the passphrase or the recovery key, nothing in this library can be recovered. ' +
      'Every document, its version history, the passkey and the settings in this browser are erased for good. ' +
      `Documents linked to files on disk keep those files. ${storageStays()}Type DELETE to confirm.`,
    fields: [{ name: 'confirm', label: 'Confirmation' }],
    submit: 'Delete everything',
    danger: true,
    acknowledge: 'I understand that nothing can be recovered',
    ready: (v) => v.confirm === 'DELETE',
  });
  if (!values) return false;
  await wipe(vault);
  await createScreen(root, vault);
  return true;
}

/** Erases what the sync keeps here, the library, then what the browser keeps beside it: the links to files on disk (their names) and the settings. */
async function wipe(vault: Vault): Promise<void> {
  // First, and nothing is erased when it fails: an empty library that still syncs would be taken for deletions.
  await sync.forget();
  await vault.wipe();
  forgetSettings();
  if (!diskLinksSupported()) return;
  await new IdbHandleStore().clear().catch((error: unknown) => console.warn('could not forget the linked files:', error));
}

/** Said before the library is erased from this browser, while it is also kept elsewhere. */
function storageStays(): string {
  return sync.isSetUp()
    ? 'What is on your own storage stays there, and on your other devices; this browser forgets how to open it, so keep the setup code. '
    : '';
}

export async function wipeDialog(vault: Vault): Promise<void> {
  const values = await form({
    title: 'Delete all documents',
    text: 'This permanently deletes every document, its history, the library key and the settings from this browser. ' +
      `Documents linked to files on disk keep those files. ${storageStays()}Type DELETE to confirm.`,
    fields: [{ name: 'confirm', label: 'Confirmation' }],
    submit: 'Delete everything',
    danger: true,
    validate: (v) => (v.confirm === 'DELETE' ? null : 'Type DELETE in capital letters.'),
  });
  if (values) {
    await wipe(vault);
    location.reload();
  }
}

export async function autoLockDialog(): Promise<void> {
  await form({
    title: 'Auto-lock',
    text: 'Lock the library after this many minutes without activity.',
    fields: [{ name: 'minutes', label: 'Minutes', type: 'number', value: String(idleMinutes()) }],
    submit: 'Save',
    validate: (v) => {
      const minutes = Number(v.minutes);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 240) return 'Enter a whole number from 1 to 240.';
      setIdleMinutes(minutes);
      return null;
    },
  });
}
