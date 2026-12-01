// The dot on the toolbar icon that says a "What's New" is waiting.
//
// It used to be a badge with a blank for text, which Chrome draws as a block
// over the lower half of the icon. The mark is drawn into the icon now, and
// what must hold is that it is raised only for a release with something to
// show, that it never falls back to the block, and that taking it away puts
// the plain icon back from a path the service worker can resolve too.

import { areas, check, resetState, scenario } from './harness';

export async function run(): Promise<void> {
  const badge = await import('@/utils/update-badge');
  const { WHATS_NEW } = await import('@/utils/update-notes');
  const announced = Object.keys(WHATS_NEW).pop() as string;

  const g = globalThis as any;
  const saved = { action: g.chrome.action, fetch: g.fetch, bitmap: g.createImageBitmap, canvas: g.OffscreenCanvas, getURL: g.chrome.runtime?.getURL };
  const icons: any[] = [];
  const badges: string[] = [];
  const fetched: string[] = [];
  const drawn: Array<{ size: number; arcs: number; fills: string[] }> = [];

  g.chrome.runtime = { ...(g.chrome.runtime ?? {}), getURL: (path: string) => `chrome-extension://test/${path}` };
  g.chrome.action = {
    setIcon: async (details: any) => { icons.push(details); },
    setBadgeText: async ({ text }: { text: string }) => { badges.push(text); },
    setBadgeBackgroundColor: async () => { badges.push('colour'); },
  };
  g.fetch = async (url: string) => { fetched.push(String(url)); return { ok: true, blob: async () => ({}) }; };
  g.createImageBitmap = async () => ({});
  g.OffscreenCanvas = class {
    constructor(public width: number, public height: number) {}
    getContext() {
      const record = { size: this.width, arcs: 0, fills: [] as string[] };
      drawn.push(record);
      return {
        globalCompositeOperation: 'source-over',
        fillStyle: '',
        drawImage() {},
        beginPath() {},
        arc() { record.arcs += 1; },
        fill(this: any) { record.fills.push(`${this.globalCompositeOperation}:${this.fillStyle}`); },
        getImageData: (_x: number, _y: number, w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(4) }),
      };
    }
  };

  try {
    scenario('The dot is drawn into the icon, never left to Chrome’s badge');
    await resetState();
    await badge.showUpdateBadge(announced);
    check('one icon is set', icons.length === 1, String(icons.length));
    check('as pixels, at the two sizes the toolbar asks for', JSON.stringify(Object.keys(icons[0]?.imageData ?? {})) === '["16","32"]', JSON.stringify(Object.keys(icons[0]?.imageData ?? {})));
    check('each the size it says', icons[0]?.imageData?.[16]?.width === 16 && icons[0]?.imageData?.[32]?.width === 32);
    check('drawn from the extension’s own icon files', fetched.length === 2 && fetched.every(url => url.startsWith('chrome-extension://test/icons/')), fetched.join());
    check('a ring cut out, then the dot painted', drawn.every(d => d.arcs === 2 && d.fills[0].startsWith('destination-out') && d.fills[1].startsWith('source-over:#')), JSON.stringify(drawn));
    check('and no badge text is set — that was the block', badges.length === 0, badges.join());

    scenario('A release with nothing to show raises nothing');
    icons.length = 0;
    await badge.showUpdateBadge('0.0.1');
    check('no icon change', icons.length === 0);

    scenario('Browser start puts the dot back while the modal is unread');
    areas.local.pendingWhatsNew = announced;
    await badge.restoreBadge();
    check('raised again', icons.length === 1 && !!icons[0].imageData);
    icons.length = 0;
    delete areas.local.pendingWhatsNew;
    await badge.restoreBadge();
    check('and not when nothing is pending', icons.length === 0);

    scenario('Opening the extension takes it away');
    await badge.clearUpdateBadge();
    check('any old badge is cleared', badges.join() === '');
    const paths = Object.values(icons[0]?.path ?? {}) as string[];
    check('the plain icon is back', paths.length === 3, JSON.stringify(icons[0]));
    // From the service worker a relative path resolves under background/ and
    // Chrome answers "Failed to set icon: Failed to fetch".
    check('by paths from the extension root', paths.every(path => path.startsWith('/icons/')), paths.join());

    scenario('Where the icon cannot be drawn there is no mark, and nothing breaks');
    icons.length = 0;
    g.OffscreenCanvas = undefined;
    let threw = false;
    await badge.showUpdateBadge(announced).catch(() => { threw = true; });
    check('the failure is the caller’s to ignore, as it does', threw);
    check('no icon and no block', icons.length === 0 && badges.join() === '');
    g.chrome.action = { setBadgeText: async () => {} };
    let cleared = true;
    await badge.clearUpdateBadge().catch(() => { cleared = false; });
    check('a host without a toolbar icon can still clear', cleared);
  } finally {
    g.chrome.action = saved.action;
    g.fetch = saved.fetch;
    g.createImageBitmap = saved.bitmap;
    g.OffscreenCanvas = saved.canvas;
    if (g.chrome.runtime) g.chrome.runtime.getURL = saved.getURL;
  }
}
