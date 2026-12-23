// SPDX-License-Identifier: AGPL-3.0-only
// The Settings dialog: how the library is protected (passphrase, recovery key,
// passkey, auto-lock), backup and restore, storage, and deleting everything.
import type { DiskLinks } from './diskfile';
import type { DocActions } from './docactions';
import { download } from './exporter';
import {
  autoLockDialog, holdLock, MIN_PASSPHRASE, persistStorage, recoveryKeyDialog, showRecoveryKeyDialog, wipeDialog,
} from './lock';
import { prfSupported, registerPasskey } from './passkey';
import { alert, button, confirm, errorMessage, form, formatSize, h, modal } from './ui';
import { type KeyChange, recoveryKeyFile, type Vault } from './vault';

/** Protects the library with a new passphrase, then shows its recovery key; true when protected. */
export async function protectDialog(vault: Vault, links: DiskLinks | null): Promise<boolean> {
  const drawn = new NewKey(vault, links, 'protected');
  const values = await form({
    title: 'Protect with a passphrase',
    text: 'Every document is encrypted again with a new key, protected by this passphrase. sealoffice will ask for it ' +
      'each time it starts, and lock after a while without activity. You get a recovery key next.',
    fields: [
      { name: 'new', label: 'Passphrase', type: 'password', autocomplete: 'new-password' },
      { name: 'repeat', label: 'Repeat passphrase', type: 'password', autocomplete: 'new-password' },
    ],
    submit: 'Protect',
    // Only a linked file is ever encrypted to the library key on disk.
    ...(links ? { aside: () => oldKeyOffer(vault) } : {}),
    validate: async (v) => {
      if ((v.new ?? '').length < MIN_PASSPHRASE) return `Use at least ${MIN_PASSPHRASE} characters.`;
      if (v.new !== v.repeat) return 'The passphrases do not match.';
      await drawn.draw(() => vault.protect(v.new ?? ''));
      return null;
    },
  });
  if (!values) return false;
  await drawn.show();
  return true;
}

/** Protecting destroys the key that was in the clear: the last chance to keep it, for the files only it opens. */
function oldKeyOffer(vault: Vault): HTMLElement {
  const status = h('p', { class: 'muted small', 'aria-live': 'polite' });
  return h('div', {},
    h('p', { class: 'muted small' },
      'The current library key is then deleted, and the new one does not open the .pqb files saved on disk before this ' +
      '(copies of linked files, files no longer linked). If you have such files, download the current key first: ' +
      '"Open a .pqb from disk" asks for it. Anyone who has it can read those files.'),
    button('Download the current library key', () => {
      vault.clearKey().then((key) => {
        download({ name: 'sealoffice-old-library-key.txt', bytes: new TextEncoder().encode(recoveryKeyFile(key)) });
        // The browser does not say how it ends: refused, or the disk full.
        status.textContent = 'Download started. Check that you have the file before you protect the library.';
      }).catch((error: unknown) => {
        status.textContent = `Could not download the key: ${errorMessage(error)}`;
      });
    }, 'link'),
    status);
}

/** A new library key, from its drawing until the user has it; nothing locks the library in between (see `holdLock`). */
class NewKey {
  private key = '';
  private release = (): void => undefined;

  constructor(private readonly vault: Vault, private readonly links: DiskLinks | null, private readonly change: KeyChange) {}

  async draw(change: () => Promise<string>): Promise<void> {
    this.release = holdLock();
    try {
      this.key = await change();
    } catch (error) {
      this.release();
      throw error;
    }
  }

  /** Rewrites the linked files for the key, shows it, and tells which files were not rewritten. */
  async show(): Promise<void> {
    try {
      const stale = await this.rewriteLinks();
      await this.give(this.key, '', async () => stale);
    } finally {
      this.release();
    }
  }

  /** `show` for a `key` drawn before the page was closed or locked. */
  async resume(key: string): Promise<void> {
    this.release = holdLock();
    try {
      // After the click on Continue: since the reload, the browser may ask again before a file is written.
      await this.give(key, RESUMED[this.change], () => this.rewriteLinks());
    } finally {
      this.release();
    }
  }

  private async rewriteLinks(): Promise<string[]> {
    return (await this.links?.rewriteAll(this.vault)) ?? [];
  }

  /**
   * Shows `key`, then the files `rewrite` could not rewrite. The last dialog
   * closes only once `keyShown` is written: a page closed right after it does
   * not show the key again, one closed before does.
   */
  private async give(key: string, why: string, rewrite: () => Promise<string[]>): Promise<void> {
    let stale: string[] = [];
    await recoveryKeyDialog(key, why, async () => {
      stale = await rewrite();
      if (stale.length === 0) await this.vault.keyShown();
    });
    if (stale.length === 0) return;
    const [title, oldKey] = this.change === 'protected'
      ? ['Some linked files are not protected yet', 'which was stored in the clear']
      : ['Some linked files keep the old key', 'which the old recovery key opens'];
    await alert(title,
      `The files on disk linked to these documents could not be rewritten: ${stale.join(', ')}. ` +
      `They are still encrypted with the old library key, ${oldKey}. Open and save each document to rewrite its file.`,
      () => this.vault.keyShown());
  }
}

/** Once the library is open: shows the recovery key of a change of key that the page did not live to finish. */
export async function resumeNewKey(vault: Vault, links: DiskLinks | null): Promise<void> {
  const unseen = await vault.unseenKey();
  if (unseen) await new NewKey(vault, links, unseen.change).resume(unseen.key);
}

/** Said before and after the change: the new key opens none of the files the old one was kept for. */
export const OLD_KEY_FILES =
  'Keep the old recovery key for the .pqb files saved on disk before the change (copies of linked files, files no longer ' +
  'linked): they still need it, and the new one does not open them.';

/** Why the recovery key is shown when the library opens. */
const RESUMED: Record<KeyChange, string> = {
  protected: 'Your library was protected with a new key, but this page closed or locked before you confirmed that you have its recovery key.',
  changed: 'Your passphrase and library key were changed, but this page closed or locked before you confirmed that you have the new ' +
    'recovery key. The old one no longer opens this library, and a passkey has to be added again in Settings. ' + OLD_KEY_FILES,
};

/** Changes the passphrase and the library key, then shows the new recovery key; true when done. */
export async function changePassphraseDialog(vault: Vault, links: DiskLinks | null): Promise<boolean> {
  const hadPasskey = (await vault.passkey()) !== null;
  const drawn = new NewKey(vault, links, 'changed');
  const values = await form({
    title: 'Change passphrase',
    text: 'Every document is encrypted again with a new key, protected by the new passphrase. You get a new recovery key ' +
      `next${hadPasskey ? ', and the passkey is removed: add it again in Settings' : ''}. ` +
      'The old passphrase and recovery key still open old copies of this library, not what you write from now on. ' +
      `${OLD_KEY_FILES} Backups keep the passphrase each was made with.`,
    fields: [
      { name: 'old', label: 'Current passphrase', type: 'password', autocomplete: 'current-password' },
      { name: 'new', label: 'New passphrase', type: 'password', autocomplete: 'new-password' },
      { name: 'repeat', label: 'Repeat new passphrase', type: 'password', autocomplete: 'new-password' },
    ],
    submit: 'Change',
    validate: async (v) => {
      if ((v.new ?? '').length < MIN_PASSPHRASE) return `Use at least ${MIN_PASSPHRASE} characters.`;
      if (v.new !== v.repeat) return 'The new passphrases do not match.';
      await drawn.draw(() => vault.changePassphrase(v.old ?? '', v.new ?? ''));
      return null;
    },
  });
  if (!values) return false;
  await drawn.show();
  return true;
}

/** Goes back to an unprotected library once the passphrase checks out; true when done. */
async function unprotectDialog(vault: Vault): Promise<boolean> {
  const values = await form({
    title: 'Remove protection',
    text: 'The library key is then stored without a passphrase: anyone using this browser profile, ' +
      `or any page served from ${location.host}, can open these documents. ` +
      'The passkey is removed; the recovery key keeps opening them. Documents locked with their own passphrase stay locked.',
    fields: [{ name: 'passphrase', label: 'Passphrase', type: 'password', autocomplete: 'current-password' }],
    acknowledge: 'I understand that the documents will no longer be protected',
    submit: 'Remove protection',
    danger: true,
    validate: async (v) => {
      await vault.unprotect(v.passphrase ?? '');
      return null;
    },
  });
  return values !== null;
}

/** What Settings asks of the page: refreshing the screens after the protection changed. */
export interface SettingsHost {
  changed(): void;
}

export function settingsDialog(vault: Vault, actions: DocActions, host: SettingsHost): Promise<void> {
  return modal<void>('Settings', (close, body) => {
    const run = (action: () => Promise<unknown>): void => actions.run(action);
    const protection = h('section', { class: 'settings-section', 'aria-labelledby': 'settings-protection' });
    const storage = h('p', { class: 'muted small' });
    const renderProtection = async (): Promise<void> => {
      const heading = h('h3', { id: 'settings-protection' }, 'Protection');
      if (!vault.isProtected) {
        protection.replaceChildren(
          heading,
          h('p', {}, h('strong', {}, 'Not protected'),
            `: anyone using this browser profile, or any page served from ${location.host}, can open these documents.`),
          h('div', { class: 'settings-actions' }, button('Protect with a passphrase…', () => run(async () => {
            if (!(await protectDialog(vault, actions.diskLinks))) return;
            host.changed();
            await renderProtection();
          }), 'primary')),
        );
        return;
      }
      const passkeyButton = await passkeySetting(vault, run);
      protection.replaceChildren(
        heading,
        h('p', {}, h('strong', {}, 'Protected'), ' with a passphrase. sealoffice locks after a while without activity.'),
        h('div', { class: 'settings-actions' },
          button('Change passphrase…', () => run(async () => {
            if (!(await changePassphraseDialog(vault, actions.diskLinks))) return;
            await renderProtection();
            await alert('Passphrase changed', `Use the new passphrase and the new recovery key from now on. ${OLD_KEY_FILES}`);
          })),
          button('Show recovery key…', () => run(() => showRecoveryKeyDialog(vault))),
          passkeyButton,
          button('Auto-lock…', () => run(autoLockDialog)),
          button('Remove protection…', () => run(async () => {
            if (!(await unprotectDialog(vault))) return;
            host.changed();
            await renderProtection();
          }), 'danger-link'),
        ),
      );
    };
    const renderStorage = async (): Promise<void> => {
      if (!navigator.storage?.estimate) return;
      const { usage, quota } = await navigator.storage.estimate();
      const persisted = navigator.storage.persisted ? await navigator.storage.persisted() : false;
      storage.replaceChildren(
        `${formatSize(usage ?? 0)} used of ${formatSize(quota ?? 0)}. `,
        persisted
          ? 'Persistent: the browser will not evict it.'
          : 'Not persistent: the browser may evict it when space runs low. ',
      );
      if (!persisted && 'persist' in navigator.storage) {
        storage.append(button('Make persistent', () => run(async () => {
          await persistStorage();
          if (!(await navigator.storage.persisted())) {
            await alert('Not granted', 'The browser declined. Installing the app or bookmarking the page can help; keep backups either way.');
          }
          await renderStorage();
        }), 'link'));
      }
    };
    const done = button('Done', () => close(), 'primary');
    body.append(
      protection,
      h('section', { class: 'settings-section' },
        h('h3', {}, 'Backup & restore'),
        h('p', { class: 'muted small' }, 'A backup is one file, encrypted with a passphrase you choose.'),
        h('div', { class: 'settings-actions' },
          button('Back up library…', () => run(() => actions.backup())),
          button('Restore a backup…', () => run(async () => {
            if (await actions.restore()) host.changed();
          })))),
      h('section', { class: 'settings-section' }, h('h3', {}, 'Storage'), storage),
      h('section', { class: 'settings-section' },
        h('h3', {}, 'Delete all documents'),
        h('div', { class: 'settings-actions' }, button('Delete all documents…', () => run(() => wipeDialog(vault)), 'danger-link'))),
      h('div', { class: 'actions' }, done),
    );
    renderProtection().catch((error: unknown) => {
      protection.replaceChildren(h('p', { class: 'form-error' }, errorMessage(error)));
    });
    renderStorage().catch((error: unknown) => console.warn('storage estimate unavailable:', error));
    queueMicrotask(() => done.focus());
  }, undefined);
}

/** "Add passkey…" or "Remove passkey", when this browser supports PRF. */
async function passkeySetting(vault: Vault, run: (action: () => Promise<unknown>) => void): Promise<HTMLElement | null> {
  if (!(await prfSupported())) return null;
  const has = (await vault.passkey()) !== null;
  const el: HTMLElement = has
    ? button('Remove passkey', () => run(async () => {
      if (!(await confirm('Remove the passkey?', 'The library will open with the passphrase only.', 'Remove', true))) return;
      await vault.removePasskey();
      el.replaceWith(h('span', { class: 'muted small' }, 'Passkey removed.'));
    }))
    : button('Add passkey…', () => run(async () => {
      await registerPasskey(vault);
      el.replaceWith(h('span', { class: 'muted small' }, 'Passkey added.'));
      await alert('Passkey added', 'The lock screen now offers to unlock with this passkey.');
    }));
  return el;
}
