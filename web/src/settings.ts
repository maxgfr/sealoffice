// SPDX-License-Identifier: AGPL-3.0-only
// The Settings dialog: how the library is protected (passphrase, recovery key,
// passkey, auto-lock), backup and restore, a storage of the user's own, the
// space used, and deleting everything.
import type { DiskLinks } from './diskfile';
import type { DocActions } from './docactions';
import { download } from './exporter';
import {
  autoLockDialog, holdLock, MIN_PASSPHRASE, persistStorage, recoveryKeyDialog, showRecoveryKeyDialog, wipeDialog,
} from './lock';
import { prfSupported, registerPasskey } from './passkey';
import { sync } from './sync-switch';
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
      `${OLD_KEY_FILES} Backups keep the passphrase each was made with.` +
      (sync.isSetUp() ? ' The setup code of your own storage stays the same: whoever has an old copy of this library can find it there.' : ''),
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
      'The passkey is removed; the recovery key keeps opening them. Documents locked with their own passphrase stay locked.' +
      (sync.isSetUp() ? ' Your own storage is disconnected from this browser first: what is there stays, and the setup code opens it.' : ''),
    fields: [{ name: 'passphrase', label: 'Passphrase', type: 'password', autocomplete: 'current-password' }],
    acknowledge: 'I understand that the documents will no longer be protected',
    submit: 'Remove protection',
    danger: true,
    validate: async (v) => {
      // Its settings must not be kept beside a key in the clear. Not before the passphrase is known to be right: the
      // safety copies go too, and stay when the storage was disconnected.
      await vault.recoveryKey(v.passphrase ?? '');
      await sync.forget();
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

/** The library on a storage of the user's own: localkeep's panel, loaded once it is set up or asked for. */
class StorageSection {
  readonly el = h('section', { class: 'settings-section', 'aria-labelledby': 'settings-own-storage' });
  private readonly missing = h('p', { class: 'form-error small', role: 'status' });
  private readonly place = h('div', { class: 'own-storage' });
  private stop = (): void => undefined;
  /** Which `render` is shown: one that comes meanwhile takes the place of a panel still on its way. */
  private drawn = 0;

  constructor(private readonly vault: Vault, private readonly run: (action: () => Promise<unknown>) => void) {}

  /** Draws it for the library as it is now: only a protected one can hold the access to a storage. */
  render(): void {
    this.drawn++;
    this.stop();
    this.place.replaceChildren();
    this.el.replaceChildren(
      h('h3', { id: 'settings-own-storage' }, 'Your own storage'),
      h('p', { class: 'muted small' },
        'Keep the documents on a storage of yours too, and find them on your other devices: GitHub, GitLab, Codeberg, S3, WebDAV, ' +
        'or a folder of yours, synced by Google Drive or iCloud for example. They are encrypted first. The setup code brings them to ' +
        'a new device, with the folder itself when it is one: keep it as you would a password. Each device keeps its own passphrase and version history, and a locked ' +
        'document stays locked. One that is too large for the storage stays on this device, and is listed here.'),
    );
    if (!this.vault.isProtected) {
      this.el.append(h('p', { class: 'small' }, 'Protect the library with a passphrase first: it also protects the access to your storage.'));
      return;
    }
    this.el.append(this.missing, this.place);
    if (sync.isSetUp()) {
      this.run(() => this.open());
    } else {
      this.place.append(h('div', { class: 'settings-actions' }, button('Set up your storage…', () => this.run(() => this.open()))));
    }
  }

  close(): void {
    this.drawn++;
    this.stop();
  }

  private async open(): Promise<void> {
    const drawn = this.drawn;
    const { getKeep, leftOut, mountPanel } = await sync.load();
    const keep = await getKeep();
    if (drawn !== this.drawn) return;
    this.place.replaceChildren();
    const unmount = mountPanel(this.place, keep, { lang: 'en', heading: 4, files: false });
    const unsubscribe = keep.subscribe(({ target }) => {
      const names = target ? leftOut() : [];
      this.missing.textContent = names.length === 0 ? '' : `Damaged on this device, and left out: ${names.map((name) => `"${name}"`).join(', ')}.`;
    });
    this.stop = () => {
      unmount();
      unsubscribe();
      this.stop = () => undefined;
    };
  }
}

export async function settingsDialog(vault: Vault, actions: DocActions, host: SettingsHost): Promise<void> {
  const own = new StorageSection(vault, (action) => actions.run(action));
  await modal<void>('Settings', (close, body) => {
    const run = (action: () => Promise<unknown>): void => actions.run(action);
    const protection = h('section', { class: 'settings-section', 'aria-labelledby': 'settings-protection' });
    const storage = h('p', { class: 'muted small' });
    const renderProtection = async (): Promise<void> => {
      own.render();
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
      own.el,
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
  }, undefined).finally(() => own.close());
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
