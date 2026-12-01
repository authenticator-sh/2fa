import { WHATS_NEW } from './update-notes';

// The dot on the toolbar icon: something is waiting behind it.
//
// An update with "What's New" copy raises it. It promises that opening the
// extension shows something, which is why a release with no entry in WHATS_NEW
// gets no dot: it opens to the same screen as the day before.
//
// The dot is drawn into the icon itself. It used to be a badge with a single
// space for text, on the theory that Chrome draws a blank badge as a small
// coloured mark. It draws a full-size one: a blue block over the lower half of
// the icon, in the icon's own colour, which read as a broken icon rather than
// as news. Chrome has no smaller badge and no way to ask for one, so the mark
// is ours: the icon with a small dot in its top right corner, set through
// setIcon and taken away the same way.

/** Red, because the icon is blue: a dot in the icon's own colour is not seen. */
const DOT_COLOR = '#EF4444';

/** The sizes the toolbar asks for, and the file each is drawn from. */
const DOT_ICONS: ReadonlyArray<{ size: number; file: string }> = [
  { size: 16, file: 'icons/icon16.png' },
  { size: 32, file: 'icons/icon128.png' },
];

/**
 * What the manifest says the icon is — the way back from the dotted one.
 *
 * From the root, with the slash: setIcon resolves a path against the script
 * that calls it, and from the service worker (background/) "icons/…" is a file
 * that does not exist — "Failed to set icon: Failed to fetch".
 */
const PLAIN_ICON = { 16: '/icons/icon16.png', 48: '/icons/icon48.png', 128: '/icons/icon128.png' };

/**
 * The icon at `size` pixels with the dot on it.
 *
 * A third of the icon across, touching the top and right edges — small enough
 * to leave the keyhole alone — with a thin ring cut out of the icon around it.
 * Cut out, not painted white, so it holds on a light toolbar and a dark one.
 */
async function dottedIcon(size: number, file: string): Promise<ImageData> {
  const response = await fetch(chrome.runtime.getURL(file));
  if (!response.ok) throw new Error(`${file} ${response.status}`);
  const bitmap = await createImageBitmap(await response.blob());
  const canvas = new OffscreenCanvas(size, size);
  const context = canvas.getContext('2d');
  if (!context) throw new Error('no 2d context');
  context.drawImage(bitmap, 0, 0, size, size);

  const radius = size * 0.17;
  const x = size - radius;
  const y = radius;
  context.globalCompositeOperation = 'destination-out';
  context.beginPath();
  context.arc(x, y, radius + size * 0.06, 0, Math.PI * 2);
  context.fill();
  context.globalCompositeOperation = 'source-over';
  context.fillStyle = DOT_COLOR;
  context.beginPath();
  context.arc(x, y, radius, 0, Math.PI * 2);
  context.fill();
  return context.getImageData(0, 0, size, size);
}

/**
 * Raise the dot. Where it cannot be drawn — a host with no toolbar, a browser
 * without OffscreenCanvas in its worker — there is simply no dot: the modal
 * still opens on the next visit, and no mark is better than the block.
 */
async function showDot(): Promise<void> {
  const imageData: Record<number, ImageData> = {};
  for (const { size, file } of DOT_ICONS) imageData[size] = await dottedIcon(size, file);
  await chrome.action.setIcon({ imageData });
}

export async function showUpdateBadge(version: string): Promise<void> {
  if (WHATS_NEW[version]) await showDot();
}

/**
 * Puts the dot back on browser start: an icon set from code lasts for the
 * browser session and no longer.
 */
export async function restoreBadge(): Promise<void> {
  const { pendingWhatsNew } = await chrome.storage.local.get('pendingWhatsNew');
  if (typeof pendingWhatsNew === 'string' && WHATS_NEW[pendingWhatsNew]) await showDot();
}

/** Opening the extension is what the dot asked for, so the first open clears it. */
export async function clearUpdateBadge(): Promise<void> {
  // The block an older version may have left behind, on a profile that updated
  // from it with the modal still unread.
  await chrome.action.setBadgeText({ text: '' });
  // Not every host has a toolbar icon to set (the Mac and iPhone apps).
  await chrome.action.setIcon?.({ path: PLAIN_ICON });
}
