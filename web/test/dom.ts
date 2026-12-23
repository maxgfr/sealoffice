// SPDX-License-Identifier: AGPL-3.0-only
// A stand-in for the page: just enough DOM for the dialogs of ui.ts, and a
// clock for the timers of lock.ts, which only run when a test fires them.

export class FakeElement {
  readonly children: (FakeElement | string)[] = [];
  parent: FakeElement | null = null;
  disabled = false;
  hidden = false;
  checked = false;
  open = false;
  selected = '';
  value = '';
  href = '';
  download = '';
  rel = '';
  title = '';
  readonly style: Record<string, string> = {};
  /** No layout here: every box is empty, at the top left. */
  readonly offsetWidth = 0;
  readonly offsetHeight = 0;
  private readonly attributes = new Map<string, string>();
  private readonly listeners = new Map<string, ((event: Event) => void)[]>();

  constructor(private readonly page: FakePage, readonly tag: string) {}

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  dispatch(type: string): void {
    for (const listener of this.listeners.get(type) ?? []) listener(new Event(type, { cancelable: true }));
  }

  append(...nodes: (FakeElement | string)[]): void {
    for (const node of nodes) {
      if (node instanceof FakeElement) node.parent = this;
      this.children.push(node);
    }
  }

  replaceChildren(...nodes: (FakeElement | string)[]): void {
    this.textContent = '';
    this.append(...nodes);
  }

  remove(): void {
    this.parent?.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }

  get textContent(): string {
    return this.children.map((c) => (typeof c === 'string' ? c : c.textContent)).join('');
  }

  set textContent(text: string) {
    this.children.splice(0, Infinity, ...(text === '' ? [] : [text]));
  }

  /** Every element under this one, in document order. */
  all(): FakeElement[] {
    return this.children.flatMap((c) => (typeof c === 'string' ? [] : [c, ...c.all()]));
  }

  /** `selector`: tag names separated by commas. */
  querySelectorAll(selector: string): FakeElement[] {
    const tags = selector.split(',').map((t) => t.trim());
    return this.all().filter((el) => tags.includes(el.tag));
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  focus(): void {
    this.page.document.activeElement = this;
  }

  /** Text fields: the whole value is selected. */
  select(): void {
    this.selected = this.value;
  }

  click(): void {
    if (this.disabled) return;
    if (this.tag === 'a') this.page.downloads.push(this.download);
    this.dispatch('click');
    if (this.attributes.get('type') !== 'submit') return;
    let form: FakeElement | null = this;
    while (form && form.tag !== 'form') form = form.parent;
    form?.dispatch('submit');
  }

  getBoundingClientRect(): { top: number; left: number; right: number; bottom: number } {
    return { top: 0, left: 0, right: 0, bottom: 0 };
  }

  showModal(): void {
    this.open = true;
  }

  close(): void {
    if (!this.open) return;
    this.open = false;
    queueMicrotask(() => this.dispatch('close'));
  }

  /** The input whose label reads `label`. */
  field(label: string): FakeElement {
    const input = this.querySelectorAll('label').find((l) => l.textContent === label)?.querySelector('input');
    if (!input) throw new Error(`no field "${label}" in: ${this.textContent}`);
    return input;
  }

  button(label: string): FakeElement {
    const found = this.querySelectorAll('button').find((b) => b.textContent === label);
    if (!found) throw new Error(`no button "${label}" in: ${this.textContent}`);
    return found;
  }

  check(label: string): void {
    const box = this.field(label);
    box.checked = true;
    box.dispatch('change');
  }
}

interface Timer {
  ms: number;
  callback: () => void;
}

export class FakePage {
  readonly body = new FakeElement(this, 'body');
  readonly document = {
    body: this.body,
    activeElement: this.body,
    visibilityState: 'visible',
    createElement: (tag: string): FakeElement => new FakeElement(this, tag),
    createElementNS: (_namespace: string, tag: string): FakeElement => new FakeElement(this, tag),
    querySelector: (selector: string): FakeElement | null => this.body.querySelector(selector),
    addEventListener: (type: string, listener: (event: Event) => void): void => this.events.addEventListener(type, listener),
    removeEventListener: (type: string, listener: (event: Event) => void): void => this.events.removeEventListener(type, listener),
  };
  /** The names of the files downloaded. */
  readonly downloads: string[] = [];
  reloads = 0;
  private readonly events = new EventTarget();
  private readonly timers: Timer[] = [];
  private readonly window = {
    innerWidth: 1280,
    innerHeight: 800,
    setTimeout: (callback: () => void, ms: number): number => {
      this.timers.push({ ms, callback });
      return 0; // never the id of a real timer: clearTimeout ignores it
    },
    clearTimeout: (): void => undefined,
    addEventListener: (type: string, listener: (event: Event) => void): void => this.events.addEventListener(type, listener),
    removeEventListener: (type: string, listener: (event: Event) => void): void => this.events.removeEventListener(type, listener),
  };
  private readonly location = { host: 'sealoffice.test', href: 'https://sealoffice.test/', reload: (): void => { this.reloads++; } };

  /** Puts this page in the globals; the function returned puts back what was there. */
  install(): () => void {
    const g = globalThis as unknown as Record<string, unknown>;
    const mine = { document: this.document, window: this.window, location: this.location } as const;
    const before = Object.keys(mine).map((name) => [name, Object.getOwnPropertyDescriptor(g, name)] as const);
    for (const [name, value] of Object.entries(mine)) Object.defineProperty(g, name, { configurable: true, writable: true, value });
    return () => {
      for (const [name, descriptor] of before) {
        if (descriptor) Object.defineProperty(g, name, descriptor);
        else delete g[name];
      }
    };
  }

  /** The user types or points, or the tab is shown or hidden. */
  emit(type: string): void {
    this.events.dispatchEvent(new Event(type));
  }

  /** The user presses `key`; false when the page keeps the browser from acting on it. */
  press(key: string): boolean {
    return this.events.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key }));
  }

  /** Runs the last timer set for `ms`; throws when there is none. */
  fire(ms: number): void {
    const timer = this.timers.findLast((t) => t.ms === ms);
    if (!timer) throw new Error(`no timer of ${ms} ms`);
    this.timers.splice(this.timers.indexOf(timer), 1);
    timer.callback();
  }

  /** The dialog on top. */
  get dialog(): FakeElement {
    const top = this.body.querySelectorAll('dialog').findLast((d) => d.open);
    if (!top) throw new Error('no dialog is open');
    return top;
  }
}

/** Lets every pending promise and event settle. */
export const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A promise the test settles. */
export function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
