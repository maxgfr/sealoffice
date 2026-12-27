// SPDX-License-Identifier: AGPL-3.0-only
// A private GitHub repository in memory (`me/data`, token `T`), and what a
// person does in localkeep's panel. The requests are answered on the browser
// context, those of the courier page (localkeep.html) included.
import type { BrowserContext, Locator, Page } from 'playwright';

const REPO = '/repos/me/data';
const TOKEN = 'T';

export class FakeGithub {
  /** Sealed files, by path (`localkeep/<app>.lk`). */
  readonly files = new Map<string, { bytes: Buffer; sha: string }>();
  /** Every request that reached it, as `METHOD path`. */
  readonly calls: string[] = [];
  private gate: Promise<void> | null = null;
  private versions = 0;

  /** To call on each context (each device) before its first page. */
  async serve(context: BrowserContext): Promise<void> {
    await context.route('https://api.github.com/**', async (route) => {
      const request = route.request();
      const headers = {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'authorization, accept, content-type, x-github-api-version',
        'access-control-allow-methods': 'GET, PUT, DELETE',
      };
      if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
      const path = decodeURIComponent(new URL(request.url()).pathname);
      this.calls.push(`${request.method()} ${path}`);
      const [status, json] = this.answer(request.method(), path, request.headers().authorization, request.postData());
      await this.gate;
      return route.fulfill({ status, headers, json }).catch(() => undefined);
    });
  }

  /** Keeps every answer back until the returned function is called. */
  hold(): () => void {
    let open = (): void => undefined;
    this.gate = new Promise((resolve) => {
      open = resolve;
    });
    return () => {
      this.gate = null;
      open();
    };
  }

  private answer(method: string, path: string, authorization: string | undefined, body: string | null): readonly [number, object] {
    if (authorization !== `Bearer ${TOKEN}`) return [401, {}];
    if (path === REPO) return [200, { private: true, permissions: { push: true } }];
    const name = path.slice(`${REPO}/contents/`.length);
    const file = this.files.get(name);
    if (method === 'GET') {
      if (!path.startsWith(`${REPO}/contents/`) || !file) return [404, { message: 'Not Found' }];
      return [200, { type: 'file', sha: file.sha, size: file.bytes.length, encoding: 'base64', content: file.bytes.toString('base64') }];
    }
    const { sha, content } = JSON.parse(body ?? '{}') as { sha?: string; content?: string };
    // As GitHub does: no version named for a file that exists, or another version than the present one
    if (file && sha === undefined) return [422, { message: '"sha" wasn\'t supplied.' }];
    if (sha !== file?.sha) return [409, { message: 'does not match' }];
    if (method === 'DELETE') this.files.delete(name);
    else this.files.set(name, { bytes: Buffer.from(content ?? '', 'base64'), sha: `sha-${++this.versions}` });
    return [file ? 200 : 201, {}];
  }
}

export const panel = (page: Page): Locator => page.locator('localkeep-panel');
const connected = (page: Page): Promise<void> => panel(page).getByText('Connected to GitHub').waitFor({ timeout: 30_000 });

export const panelText = (page: Page): Promise<string> => panel(page).evaluate((el) =>
  [...(el.shadowRoot?.children ?? [])].map((child) => (child as HTMLElement).innerText ?? '').join('\n'));

/** Until no sync runs any more, well or not. */
export async function idle(page: Page): Promise<void> {
  await panel(page).getByRole('button', { name: 'Sync now' }).and(page.locator(':not([aria-disabled])')).waitFor({ timeout: 60_000 });
}

/** Fills the panel's form in, saves, and waits for the first sync. */
export async function connectGithub(page: Page): Promise<void> {
  await panel(page).getByLabel('Private repository').fill('me/data');
  await panel(page).getByLabel('Access token').fill(TOKEN);
  await panel(page).getByRole('button', { name: 'Save and sync' }).click();
  await connected(page);
  await idle(page);
}

/** What "Copy the setup code" puts on the clipboard. */
export async function copySetupCode(page: Page): Promise<string> {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await panel(page).getByRole('button', { name: 'Copy the setup code' }).click();
  await panel(page).getByRole('status').filter({ hasText: 'Copied' }).waitFor({ timeout: 10_000 });
  return page.evaluate(() => navigator.clipboard.readText());
}

export async function enterSetupCode(page: Page, code: string): Promise<void> {
  await panel(page).getByText('I already set this up').click();
  await panel(page).getByLabel('Setup code').fill(code);
  await panel(page).getByRole('button', { name: 'Use this code' }).click();
  await connected(page);
  await idle(page);
}

/** Presses "Sync now"; what the panel then says. */
export async function syncNow(page: Page): Promise<string> {
  await idle(page);
  await panel(page).getByRole('button', { name: 'Sync now' }).click();
  await page.waitForTimeout(100);
  await idle(page);
  return panelText(page);
}
