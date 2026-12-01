// Whether this computer has a camera at all, asked before the camera is.
//
// A week of 1.16.3 (17–23 Nov 2026): 442 installs were sent to the scanner page
// and told "No camera found" there — 283 of them new installs on Windows — and
// half of them never added an account. Of the 1,281 who started moving from
// Google Authenticator, 168 met it, and 43 % of those got an account in against
// 78 % of the ones whose camera started. The way round — a picture of the code
// — was on the screen before they pressed the camera button, as the smaller of
// two.
//
// The list of devices answers this without a prompt and whatever the camera
// permission is set to. Measured in Chromium (2026-11-24, a page that had never
// asked): with a camera the list holds one nameless `videoinput`, and it still
// does with the camera blocked for the site; with no camera it holds none, and
// getUserMedia answers NotFoundError — the very error the scanner page turns
// into "No camera found". An earlier note beside the guide's picture button
// said the list was one blank entry either way; that was wrong.
//
// What it cannot see: a camera switched off for the whole system or by a
// company's policy, where the list may come back empty or not, and a webcam
// plugged in a minute later. So "none" only changes which button leads — the
// camera's own stays beside it — and anything short of a plain answer is
// "unknown", which changes nothing.

import { useEffect, useState } from 'react';

export type CameraPresence = 'none' | 'some' | 'unknown';

/** What a list of devices says: 'none' only for a list with no camera in it. */
export function cameraPresenceOf(devices: ReadonlyArray<{ kind: string }> | null | undefined): CameraPresence {
  if (!devices) return 'unknown';
  return devices.some(device => device.kind === 'videoinput') ? 'some' : 'none';
}

/**
 * Only on the extension's own pages. The Mac and iPhone apps show this
 * interface in a WebKit view, where the list before a grant is not known to
 * mean the same thing — and an iPhone has a camera anyway.
 */
function canTell(): boolean {
  return typeof location !== 'undefined' && location.protocol === 'chrome-extension:';
}

export async function cameraPresence(): Promise<CameraPresence> {
  if (!canTell()) return 'unknown';
  const media = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
  if (!media?.enumerateDevices) return 'unknown';
  try {
    // The browser may hold the answer back while the page is not visible; a
    // guide that waited for it would be a guide with no buttons.
    const devices = await Promise.race([
      media.enumerateDevices(),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 1500)),
    ]);
    return cameraPresenceOf(devices);
  } catch {
    return 'unknown';
  }
}

/** 'unknown' until the browser has answered, and again whenever a device comes or goes. */
export function useCameraPresence(): CameraPresence {
  const [presence, setPresence] = useState<CameraPresence>('unknown');

  useEffect(() => {
    let live = true;
    const ask = () => {
      void cameraPresence().then(answer => {
        if (live) setPresence(answer);
      });
    };
    ask();
    const media = canTell() && typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    media?.addEventListener?.('devicechange', ask);
    return () => {
      live = false;
      media?.removeEventListener?.('devicechange', ask);
    };
  }, []);

  return presence;
}
