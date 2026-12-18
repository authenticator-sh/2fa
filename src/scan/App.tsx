// Camera QR scanner.
//
// This lives in its own extension page opened as a tab, not in the popup: the
// popup is destroyed the moment it loses focus, and Chrome's camera permission
// prompt takes focus — so the user could never reach the "Allow" button. In a
// tab the prompt behaves normally and Chrome remembers the grant for the
// extension's origin.
//
// Camera access needs no manifest permission for an extension page; it goes
// through the standard web prompt. The manifest still declares only "storage"
// and "activeTab".

import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, CameraOff, Check, Globe, KeyRound, Loader2, Lock, Smartphone, Upload, Video } from 'lucide-react';
import { QR_ANSWER_ROW, QrAnswerFold } from '@/components/QrAnswerRow';
import { BlockedGuide, PromptMock } from '@/components/CameraHelp';
import { cameraPermissionState, classifyDenial, type DenialKind } from '@/utils/camera-denial';
import type jsQRType from 'jsqr';
import { Logo } from '@/components/Logo';
import { ModalHeader } from '@/components/ModalHeader';
import { FeedbackHost } from '@/components/FeedbackHost';
import { PaywallHost } from '@/components/PaywallHost';
import { afterAccountsAdded } from '@/billing/backup-trial';
import { addWithLimit } from '@/billing/add';
import { reasonOfKey, reportAddCancel, reportAddFail, reportAddStep } from '@/billing/onboarding';
import { finishHeldAdd, isHeld } from '@/billing/held-add';
import { BILLING_KEYS } from '@/billing/state';
import { hasPendingCheckout, syncBilling } from '@/billing/sync';
import { accountLabel } from '@/utils/account-label';
import { SupportFooter } from '@/components/SupportFooter';
import { applyDocumentLanguage, createT, loadLanguage, resolveLanguage, type Language, type TranslationKey } from '@/utils/i18n';
import { settingsFromChanges } from '@/utils/settings-watch';
import { appearanceClass, cachedAppearance, readUiStyle, rememberAppearance, UI_STYLE_KEY } from '@/utils/appearance';
import { addMultipleAccounts } from '@/utils/storage';
import { readActiveGroup } from '@/utils/active-group';
import { noteVaultActivity, VaultLockedError } from '@/utils/vault';
import { foreignQrKind, generateRandomColor, isAuthenticatorQR, parseQRCode, qrFailureKey, qrFailureMessage } from '@/utils/qr-parser';
import { decodeQrFromImage } from '@/utils/qr-decode';
import { toast } from '@/utils/ui-feedback';
import { cleanSecret } from '@/utils/totp';
import type { Account } from '@/types';
import { describeImport, type ImportOutcome } from '@/utils/import-message';
import { saveErrorKey } from '@/utils/save-error';

type Status =
  | { kind: 'starting' }
  // Opened from "No camera?" (scan.html?mode=image): a picture is asked for
  // and the camera is not, until the person says so.
  | { kind: 'image' }
  | { kind: 'scanning' }
  // `group` is the filter the popup had on when it opened the scanner, if any —
  // named in the result so the accounts are not simply missing later.
  | { kind: 'added'; outcome: ImportOutcome; group?: string; batch?: { index: number; total: number } }
  | { kind: 'locked' }
  // Stopped by the free limit on the way to Checkout: kept, and added here once
  // Pro is on (billing/held-add.ts). `label` names it; `ids` are its accounts.
  | { kind: 'held'; label: string; ids: string[]; group?: string }
  // `how` is why: a setting that says Block, a question closed unanswered, or
  // the operating system — three different things to do (utils/camera-denial.ts).
  | { kind: 'denied'; how: DenialKind }
  | { kind: 'noCamera' }
  // Found, but taken: another app has it open, or the system could not start it.
  | { kind: 'busy' }
  // `title` defaults to the camera failing to start, the original case; a
  // failed save or a refused code is not that and must not say so.
  //
  // Keys, not sentences. A sentence is written in whatever language is active
  // at the moment of failure, and on this page that moment can come before the
  // locale's chunk has loaded — the camera is started on mount, alongside the
  // language read — so the card stayed English for the life of the tab. A key
  // is translated when the card is drawn, in the language of that render.
  | { kind: 'error'; body: TranslationKey; title?: TranslationKey };

/**
 * The scanner drawn inside another window instead of as its own tab — the Mac
 * app (desktop/), whose camera this is. There is no browser around it: "Done"
 * and the back arrow close it, the camera question is the system's own (so no
 * picture of Chrome's), and any refusal is the system's.
 */
export interface EmbeddedScanner {
  mode?: 'image';
  onClose: () => void;
  /**
   * The host's way to its own camera switch (the iPhone app: Settings →
   * Authenticator). Offered first when the system refused the camera: there
   * is nothing on this page that can change that.
   */
  openSettings?: { label: string; run: () => void };
}

export default function App({ embedded }: { embedded?: EmbeddedScanner }) {
  const [language, setLanguage] = useState<Language>('en');
  const [darkMode, setDarkMode] = useState(() => cachedAppearance().dark);
  const [uiStyle, setUiStyle] = useState(() => cachedAppearance().style);
  /** Read once: the address does not change under the page. */
  const imageModeRef = useRef(
    embedded
      ? embedded.mode === 'image'
      : typeof location !== 'undefined' && new URLSearchParams(location.search).get('mode') === 'image'
  );
  const [status, setStatus] = useState<Status>(() =>
    imageModeRef.current ? { kind: 'image' } : { kind: 'starting' }
  );

  // Reported for the admin's view of where adds go wrong (billing/onboarding.ts):
  // the page opening, the camera running, every way a scan ends without an
  // account, and the tab closed before one was added.
  useEffect(() => {
    void reportAddStep('camera', 'open');
  }, []);
  const lastStatus = useRef<Status['kind']>('starting');
  useEffect(() => {
    lastStatus.current = status.kind;
    if (status.kind === 'scanning') void reportAddStep('camera', 'scanning');
    else {
      const reason =
        status.kind === 'denied'
          ? { blocked: 'camera_denied', dismissed: 'camera_dismissed', system: 'camera_system' }[status.how]
          : status.kind === 'noCamera'
            ? 'no_camera'
            : status.kind === 'busy'
              ? 'camera_busy'
              : status.kind === 'locked'
                ? 'locked'
                : status.kind === 'held'
                  ? 'limit_held'
                  : status.kind === 'error'
                    ? reasonOfKey(status.body)
                    : null;
      // The same refusal again on "Try again" is the same person stuck, not a
      // new one: counted once in a row, so the admin's numbers are people.
      // Kept across the "starting" in between — "Try again" passes through it,
      // and forgetting there sent each retry again. A scan that worked, or a
      // different refusal, starts a new row.
      if (reason && reason !== lastFail.current) void reportAddFail('camera', reason);
      if (reason) lastFail.current = reason;
      else if (status.kind === 'added') lastFail.current = null;
    }
  }, [status]);
  const lastFail = useRef<string | null>(null);

  // The browser's question is still up: after a moment it is worth pointing at.
  const [slowStart, setSlowStart] = useState(false);
  // Chrome has not been answered about the camera yet, so its question is
  // coming: say what to press at once. The 1.2 s wait above is for a camera
  // already allowed, where a hint would only flash; people who closed the
  // question (camera_dismissed, ~370 in five days after 1.16.7) mostly did it
  // before that wait was over.
  const [askExpected, setAskExpected] = useState(false);
  useEffect(() => {
    setSlowStart(false);
    if (status.kind !== 'starting') return;
    const timer = setTimeout(() => setSlowStart(true), 1200);
    return () => clearTimeout(timer);
  }, [status]);
  useEffect(() => {
    const leaving = () => {
      if (lastStatus.current !== 'added') void reportAddCancel('camera', lastStatus.current);
    };
    window.addEventListener('pagehide', leaving);
    return () => {
      window.removeEventListener('pagehide', leaving);
      // Embedded, closing the scanner is the leaving: the window stays.
      if (embedded) leaving();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  /**
   * Every video input, listed once a grant makes the labels readable. An empty
   * label is kept empty and named at render, for the same reason as above.
   */
  const [cameras, setCameras] = useState<{ id: string; label: string }[]>([]);
  /** The device the live stream is actually using, so the picker shows it. */
  const [cameraId, setCameraId] = useState('');
  const [decodingImage, setDecodingImage] = useState(false);

  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  /** Stops whichever frame loop is running — rVFC and rAF cancel differently. */
  const stopLoopRef = useRef<(() => void) | null>(null);
  /** A second start() while the first is still awaiting getUserMedia leaked its stream. */
  const startingRef = useRef(false);
  // Guards the async add path: a QR stays in frame for many frames, and without
  // this the same account gets submitted a dozen times before the first write
  // lands.
  const handledRef = useRef(false);
  /** Which `start()` run owns the camera; see the comment in start(). */
  const startGenerationRef = useRef(0);
  /** The camera the user explicitly picked; null means the browser's choice. */
  const chosenCameraRef = useRef<string | null>(null);
  /** A second image while the first is still decoding would race the add. */
  const decodingImageRef = useRef(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const t = createT(language);
  // The callbacks below are memoised — the document listeners hang off them —
  // so they read `t` through this ref instead of closing over the first
  // render's copy.
  const tRef = useRef(t);
  tRef.current = t;

  /** This export has codes the user has not scanned yet. */
  const moreCodes =
    status.kind === 'added' && !!status.batch && status.batch.index < status.batch.total;

  useEffect(() => {
    chrome.storage.local.get(['language', 'darkMode', UI_STYLE_KEY], result => {
      const appearance = { style: readUiStyle(result[UI_STYLE_KEY]), dark: result.darkMode === true };
      setDarkMode(appearance.dark);
      setUiStyle(appearance.style);
      rememberAppearance(appearance);
      // Same rule as the popup: a stored choice wins, otherwise the browser's
      // own language decides. This page opens in its own tab, where landing in
      // English is even more jarring than in a 360px popup.
      const language: Language = resolveLanguage(result.language);
      if (language !== 'en') loadLanguage(language).then(() => setLanguage(language));
    });
  }, []);

  // The popup's language and theme switches can be used while this tab is open,
  // and someone who switches language to read an error here expects it to
  // change.
  useEffect(() => {
    if (!chrome.storage?.onChanged?.addListener) return;
    const onChanged = (changes: Record<string, { newValue?: unknown }>, areaName: string) => {
      const patch = settingsFromChanges(changes, areaName);
      if (patch.darkMode !== undefined) setDarkMode(patch.darkMode);
      if (patch.uiStyle) setUiStyle(patch.uiStyle);
      const next = patch.language;
      if (next) loadLanguage(next).then(() => setLanguage(next));
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => chrome.storage.onChanged.removeListener(onChanged);
  }, []);

  // The scanner is its own page, so it needs the same treatment as the popup.
  useEffect(() => {
    applyDocumentLanguage(language);
  }, [language]);

  // A code held for Pro on its way to Checkout: added as soon as Pro is on,
  // whichever window it came on in. This tab stays open while the person pays
  // in another, so coming back to it asks the server whether they have.
  const statusRef = useRef(status);
  statusRef.current = status;
  useEffect(() => {
    if (!chrome.storage?.onChanged?.addListener) return;
    const settle = async () => {
      const done = await finishHeldAdd();
      if (!done || done.added + done.updated === 0) return;
      const now = statusRef.current;
      if (now.kind === 'held' && done.accounts.every(a => now.ids.includes(a.id))) {
        setStatus({ kind: 'added', outcome: { added: done.added, updated: done.updated, skipped: 0, total: done.accounts.length, unsupported: 0 }, group: now.group });
      } else {
        toast('success', tRef.current('billing.heldAdded', accountLabel(done.accounts[0]!)));
      }
    };
    const onChanged = (changes: Record<string, { newValue?: unknown }>, areaName: string) => {
      if (areaName === 'local' && changes[BILLING_KEYS.entitlement]?.newValue) void settle();
    };
    const onVisible = () => {
      if (document.visibilityState !== 'visible' || statusRef.current.kind !== 'held') return;
      void hasPendingCheckout().then(pending => (pending ? syncBilling({ force: true }) : undefined));
    };
    chrome.storage.onChanged.addListener(onChanged);
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);
    return () => {
      chrome.storage.onChanged.removeListener(onChanged);
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
    };
  }, []);

  const stopCamera = useCallback(() => {
    stopLoopRef.current?.();
    stopLoopRef.current = null;
    streamRef.current?.getTracks().forEach(track => track.stop());
    streamRef.current = null;
  }, []);

  // A blocked camera is fixed in the browser's own settings, outside this
  // page. When the setting flips to Allow, carry on without being asked: a
  // reload, because Chrome keeps answering a page that was refused with its
  // earlier No until it is loaded again.
  useEffect(() => {
    if (status.kind !== 'denied' || status.how !== 'blocked') return;
    let watched: PermissionStatus | null = null;
    let gone = false;
    const onChange = () => {
      if (watched?.state === 'granted') location.reload();
    };
    navigator.permissions
      ?.query({ name: 'camera' as PermissionName })
      .then(result => {
        if (gone) return;
        watched = result;
        result.addEventListener('change', onChange);
      })
      .catch(() => {});
    return () => {
      gone = true;
      watched?.removeEventListener('change', onChange);
    };
  }, [status]);

  const handleDecoded = useCallback(
    async (text: string) => {
      let parsed;
      try {
        parsed = parseQRCode(text);
      } catch (error) {
        // A QR we read and refuse — counter-based, or a kind or parameters we
        // cannot generate. Unlike an unrecognised code, rescanning this one
        // will never help, so the session ends with an explanation instead of
        // looping on the camera.
        stopCamera();
        setStatus({ kind: 'error', title: 'scan.refusedTitle', body: qrFailureKey(text, error) });
        return;
      }

      if (!parsed || parsed.accounts.length === 0) {
        // One of ours whose payload cannot be read: a migration export cut
        // short, a link whose secret is not Base32. The QR decoder's own error
        // correction has already vouched for the bytes, so rescanning returns
        // the same payload — the camera used to keep "scanning" it forever with
        // nothing on screen to say it had been seen at all.
        if (isAuthenticatorQR(text)) {
          stopCamera();
          setStatus({ kind: 'error', title: 'scan.refusedTitle', body: qrFailureKey(text) });
          return;
        }
        // Microsoft's own setup code: the camera is pointed at the right
        // page and the wrong code, and scanning on in silence leaves the
        // person holding it there. Stop and say which link gives the other one.
        if (foreignQrKind(text) === 'microsoft') {
          stopCamera();
          setStatus({ kind: 'error', title: 'scan.refusedTitle', body: qrFailureKey(text) });
          return;
        }
        // Not an otpauth QR — keep scanning rather than failing the session.
        handledRef.current = false;
        return;
      }

      stopCamera();

      // The scanner runs in its own tab, but the popup that launched it may have
      // had a group filter on — and it restores that filter when it reopens. An
      // account added without the group would land outside the filter and simply
      // not be there, which on a 2FA app reads as a scan that silently failed.
      // The in-popup QR paths already inherit the filter; this one is the same
      // promise kept from a different window.
      const filteredGroup = (await readActiveGroup())?.trim() || undefined;

      const accounts: Account[] = parsed.accounts.map((data, index) => ({
        id: Date.now().toString() + index + Math.random().toString(36).substring(7),
        name: data.name,
        issuer: data.issuer,
        secret: cleanSecret(data.secret),
        algorithm: data.algorithm,
        digits: data.digits,
        period: data.period,
        ...(data.type ? { type: data.type } : {}),
        createdAt: Date.now() + index,
        color: generateRandomColor(),
        ...(filteredGroup ? { group: filteredGroup } : {}),
      }));

      try {
        // A Google Authenticator export is an import; one code from a sign-up
        // page is a new account — and is kept through Checkout, so the code
        // does not have to be scanned again after paying.
        const single = parsed.type !== 'migration';
        const continuesBatch = !single && (parsed.batch?.index ?? 1) > 1;
        // A code found and kept is the user at work, and this page has no other
        // way to say so: account writes no longer count as activity.
        await noteVaultActivity().catch(() => {});
        const result = await addWithLimit('scan', origin => addMultipleAccounts(accounts, origin, { continuesBatch }), {
          import: !single,
          hold: single ? accounts : undefined,
        });
        if (!result) {
          const ids = accounts.map(a => a.id);
          // Gone to Checkout: waiting for Pro, and said so. Otherwise the
          // paywall was left without Pro: nothing was written, and the card
          // says so rather than going back to a camera that looks idle.
          setStatus(
            single && (await isHeld(ids))
              ? { kind: 'held', label: accountLabel(accounts[0]!), ids, group: filteredGroup }
              : { kind: 'error', title: 'scan.limitTitle', body: 'scan.limitBody' }
          );
          return;
        }
        setStatus({
          kind: 'added',
          outcome: { ...result, unsupported: parsed.skipped ?? 0 },
          group: filteredGroup,
          batch: parsed.batch,
        });
        // An add makes the free cloud backup trial's ask due an hour on
        // (billing/backup-trial.ts) — counted from the last code of a Google
        // Authenticator export, not between its codes.
        const moreToScan = !!parsed.batch && parsed.batch.index < parsed.batch.total;
        if (result.added > 0 && !moreToScan) void afterAccountsAdded();
      } catch (error) {
        if (error instanceof VaultLockedError) {
          setStatus({ kind: 'locked' });
          return;
        }
        console.error('Failed to add scanned accounts:', error);
        setStatus({ kind: 'error', title: 'scan.saveFailedTitle', body: saveErrorKey(error) });
      }
    },
    [stopCamera]
  );

  const start = useCallback(async () => {
    // Two starts overlapping — a double click on "Scan another" — used to leave
    // the first getUserMedia stream running with nothing tracking it, so the
    // camera light stayed on until the tab closed.
    if (startingRef.current) return;
    startingRef.current = true;
    stopCamera();

    setStatus({ kind: 'starting' });
    setAskExpected(false);
    // Not awaited: the question must not wait for this answer.
    if (!embedded && navigator.permissions?.query) {
      navigator.permissions.query({ name: 'camera' as PermissionName }).then(
        (permission) => setAskExpected(permission.state === 'prompt'),
        () => {}
      );
    }
    handledRef.current = false;

    // This run's ticket. Everything below happens after at least one await —
    // getUserMedia alone spans the whole time the permission prompt is up — and
    // an image pasted or dropped in that window finishes the scan without ever
    // touching the camera. The stream then arrived with nothing left to attach
    // it to: the code returned at `if (!video) return` still holding a live
    // MediaStream, so the camera light stayed on over the "Account added" card
    // until the tab was closed. Worse when the video was still mounted — the
    // success card was replaced by a preview that could decode nothing.
    const generation = ++startGenerationRef.current;
    /** True once this run has been overtaken by a decode or a newer start. */
    const superseded = () => handledRef.current || generation !== startGenerationRef.current;

    try {
      let decode: typeof jsQRType;
      try {
        // Same lazy import as the image path — jsQR only loads once a scan starts.
        decode = (await import('jsqr')).default;
      } catch (error) {
        console.error('Could not load the QR decoder:', error);
        setStatus({ kind: 'error', body: 'scan.errorBody' });
        return;
      }

      let stream: MediaStream;
      try {
        // A laptop has no `environment` camera, so the browser falls back to
        // its default device — which can be a virtual camera (OBS, phone-link)
        // showing a black or frozen frame. Once the user picks a real one in
        // the dropdown, ask for it by id. `ideal`, not `exact`: a remembered
        // camera that got unplugged should fall back, not dead-end the page.
        const chosen = chosenCameraRef.current;
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            video: {
              ...(chosen ? { deviceId: { ideal: chosen } } : { facingMode: 'environment' }),
              width: { ideal: 1280 },
              height: { ideal: 720 },
            },
            audio: false,
          });
        } catch (error) {
          // A camera that cannot do what was asked (a size, a facing) is not a
          // camera that cannot work: ask for whatever it has.
          const name = error instanceof DOMException ? error.name : '';
          if (name !== 'OverconstrainedError' && name !== 'ConstraintNotSatisfiedError') throw error;
          stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
        }
      } catch (error) {
        const name = error instanceof DOMException ? error.name : '';
        if (!navigator.mediaDevices?.getUserMedia || error instanceof TypeError) {
          // No media API at all (an unusual browser or a locked-down one).
          setStatus({ kind: 'noCamera' });
        } else if (name === 'NotAllowedError' || name === 'SecurityError') {
          const message = error instanceof DOMException ? error.message : '';
          setStatus({
            kind: 'denied',
            how: embedded ? 'system' : classifyDenial(name, message, await cameraPermissionState()),
          });
        } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
          setStatus({ kind: 'noCamera' });
        } else if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
          setStatus({ kind: 'busy' });
        } else {
          console.error('Could not start the camera:', error);
          setStatus({ kind: 'error', body: 'scan.errorBody' });
        }
        return;
      }

      // Nothing has been recorded anywhere until this line, so a run that lost
      // the race has to close its own stream rather than hand it over.
      if (superseded()) {
        stream.getTracks().forEach(track => track.stop());
        return;
      }

      streamRef.current = stream;

      // Labels are only readable after a grant, which is also the moment a
      // wrong default camera becomes visible as a wrong preview — list the
      // alternatives so there is a way out that is not "buy a better webcam".
      navigator.mediaDevices
        .enumerateDevices()
        .then(devices => {
          const inputs = devices.filter(device => device.kind === 'videoinput');
          setCameras(
            inputs.map(device => ({
              id: device.deviceId,
              label: device.label,
            }))
          );
        })
        .catch(() => {});
      const activeId = stream.getVideoTracks()[0]?.getSettings?.().deviceId;
      if (activeId) setCameraId(activeId);

      // Most of the "hold it there, keep holding it" is the webcam hunting for
      // focus on a phone screen 30cm away, not the decoder. Asking for
      // continuous autofocus costs nothing where it is unsupported.
      try {
        const [track] = stream.getVideoTracks();
        const capabilities = (track.getCapabilities?.() ?? {}) as { focusMode?: string[] };
        if (capabilities.focusMode?.includes('continuous')) {
          await track.applyConstraints({
            advanced: [{ focusMode: 'continuous' } as MediaTrackConstraintSet],
          });
        }
      } catch {
        // Focus control is optional; scanning still works without it.
      }

      const video = videoRef.current;
      // Checked again: applying the focus constraint above is another await.
      if (!video || superseded()) {
        stopCamera();
        return;
      }

      video.srcObject = stream;
      await video.play().catch(() => {});
      // And once more before the status is written — otherwise a scan that has
      // already succeeded has its confirmation replaced by a live preview.
      if (superseded()) {
        stopCamera();
        return;
      }
      setStatus({ kind: 'scanning' });

      const canvas = canvasRef.current!;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });

      // The camera runs at 1280x720, and reading that back is ~3.7 MB per frame
      // before jsQR has looked at a single pixel. A QR needs nothing like it:
      // decoding a downscaled centre square costs about a sixteenth as much, and
      // the frames saved go into a preview that no longer stutters — which is
      // itself most of why aiming took so long.
      const DECODE_SIZE = 480;
      const CROP = 0.8;
      let frameCount = 0;

      const scanFrame = () => {
        if (handledRef.current || !ctx || video.readyState !== video.HAVE_ENOUGH_DATA) return;

        const vw = video.videoWidth;
        const vh = video.videoHeight;
        if (!vw || !vh) return;

        // The viewfinder points people at the middle; the edges are background
        // that costs pixels and never holds the code.
        const frame = frameCount++;
        const side = Math.min(vw, vh) * CROP;
        const sx = (vw - side) / 2;
        const sy = (vh - side) / 2;
        // Downscaling to 480 is right for speed but wrong for dense codes: a
        // full Google Authenticator export runs ~100 modules across, which at
        // 480px is ~3px per module — the edge of what jsQR resolves, and any
        // blur pushes it over. About once a second, one frame is decoded at
        // the crop's native size instead.
        const size =
          frame % 30 === 29 ? Math.round(side) : Math.min(DECODE_SIZE, Math.round(side));

        // Assigning width resets the whole canvas, so only do it on a change.
        if (canvas.width !== size || canvas.height !== size) {
          canvas.width = size;
          canvas.height = size;
        }

        ctx.drawImage(video, sx, sy, side, side, 0, 0, size, size);
        const { data } = ctx.getImageData(0, 0, size, size);

        // `attemptBoth` runs the detector a second time over the whole frame
        // whenever the first pass finds nothing — which is every frame while the
        // user is still aiming, the entire stretch that actually matters.
        // Inverted codes barely exist for otpauth, so they get an occasional
        // frame instead of half the budget.
        const found = decode(data, size, size, {
          inversionAttempts: frame % 8 === 7 ? 'attemptBoth' : 'dontInvert',
        });

        if (found?.data) {
          handledRef.current = true;
          handleDecoded(found.data);
        }
      };

      // requestVideoFrameCallback fires once per frame the camera actually
      // delivers (~30/s); rAF fires 60 times a second and would decode half of
      // them twice over.
      const withVideoFrames = video as HTMLVideoElement & {
        requestVideoFrameCallback?: (cb: () => void) => number;
        cancelVideoFrameCallback?: (handle: number) => void;
      };

      if (typeof withVideoFrames.requestVideoFrameCallback === 'function') {
        let handle = 0;
        const onFrame = () => {
          scanFrame();
          if (!handledRef.current) handle = withVideoFrames.requestVideoFrameCallback!(onFrame);
        };
        handle = withVideoFrames.requestVideoFrameCallback(onFrame);
        stopLoopRef.current = () => withVideoFrames.cancelVideoFrameCallback?.(handle);
      } else {
        let handle = 0;
        const tick = () => {
          handle = requestAnimationFrame(tick);
          scanFrame();
        };
        handle = requestAnimationFrame(tick);
        stopLoopRef.current = () => cancelAnimationFrame(handle);
      }
    } finally {
      startingRef.current = false;
    }
  }, [handleDecoded, stopCamera]);

  /** The camera's fallback: a picture of the code — chosen, dropped, or pasted. */
  const handleImageFile = useCallback(
    async (file: Blob) => {
      if (decodingImageRef.current) return;
      decodingImageRef.current = true;
      setDecodingImage(true);
      try {
        void reportAddStep('camera', 'image');
        const text = await decodeQrFromImage(file);
        if (!text) {
          void reportAddFail('camera', 'image_no_qr');
          toast('error', tRef.current('addAccount.errorNoQr'));
          return;
        }
        // Freeze the camera loop while the add is in flight, exactly like a
        // camera hit — otherwise a QR still in frame lands twice.
        handledRef.current = true;
        await handleDecoded(text);
        if (!handledRef.current) {
          // handleDecoded read it, found no otpauth in it, and reset the guard
          // expecting a live camera loop — which its early return in the
          // camera path keeps running, but this path froze. Restart it.
          void reportAddFail('camera', 'image_not_otpauth', foreignQrKind(text));
          toast('error', qrFailureMessage(tRef.current, text, 'addAccount.errorInvalidQR'));
          // Back to the camera only if it was the camera that was running.
          if (imageModeRef.current) handledRef.current = false;
          else start();
        }
      } catch (error) {
        console.error('Could not read the uploaded image:', error);
        void reportAddFail('camera', 'image_unreadable');
        toast('error', tRef.current('addAccount.errorNoQr'));
      } finally {
        decodingImageRef.current = false;
        setDecodingImage(false);
      }
    },
    // `t` is read through tRef rather than listed: it is rebuilt every render
    // and would drag the document listeners with it.
    [handleDecoded, start]
  );

  useEffect(() => {
    // Image mode asks for no camera: the permission question must not appear
    // for someone who came here because they have none.
    if (!imageModeRef.current) start();
    return stopCamera;
    // Intentionally once: restarts go through the retry button.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // The whole page accepts a picture of the code — dropped, or pasted with
  // Ctrl+V. A screenshot lands on the clipboard already; forcing a
  // save-to-file detour before "Choose image" would be the longest possible
  // path to the same pixels.
  useEffect(() => {
    const onDragOver = (event: DragEvent) => event.preventDefault();
    const onDrop = (event: DragEvent) => {
      event.preventDefault();
      const file = event.dataTransfer?.files?.[0];
      if (file && file.type.startsWith('image/')) handleImageFile(file);
    };
    const onPaste = (event: ClipboardEvent) => {
      const item = Array.from(event.clipboardData?.items ?? []).find(entry =>
        entry.type.startsWith('image/')
      );
      const file = item?.getAsFile();
      if (file) {
        event.preventDefault();
        handleImageFile(file);
      }
    };
    document.addEventListener('dragover', onDragOver);
    document.addEventListener('drop', onDrop);
    document.addEventListener('paste', onPaste);
    return () => {
      document.removeEventListener('dragover', onDragOver);
      document.removeEventListener('drop', onDrop);
      document.removeEventListener('paste', onPaste);
    };
  }, [handleImageFile]);

  const message = () => {
    switch (status.kind) {
      case 'denied':
        if (status.how === 'dismissed')
          return { icon: Video, tone: 'yellow', title: t('scan.dismissedTitle'), body: t('scan.dismissedBody') };
        if (status.how === 'system')
          return { icon: CameraOff, tone: 'red', title: t('scan.systemTitle'), body: t('scan.systemBody') };
        return { icon: CameraOff, tone: 'red', title: t('scan.deniedTitle'), body: t('scan.deniedBody') };
      case 'image':
        return { icon: Upload, tone: 'blue', title: t('onboarding.ga.noCamera'), body: t('scan.uploadHint') };
      case 'busy':
        return { icon: CameraOff, tone: 'yellow', title: t('scan.busyTitle'), body: t('scan.busyBody') };
      case 'noCamera':
        return { icon: CameraOff, tone: 'red', title: t('scan.noCameraTitle'), body: t('scan.noCameraBody') };
      case 'locked':
        return { icon: Lock, tone: 'yellow', title: t('scan.lockedTitle'), body: t('scan.lockedBody') };
      case 'held':
        return { icon: Lock, tone: 'yellow', title: t('scan.limitTitle'), body: t('billing.heldWaiting', status.label) };
      case 'error':
        return { icon: AlertTriangle, tone: 'red', title: t(status.title ?? 'scan.errorTitle'), body: t(status.body) };
      default:
        return null;
    }
  };

  const problem = message();

  // A real button, not a styled label: the input it opens is display:none, so
  // neither the input nor a label around it could take focus, and the one way
  // in for anyone whose camera cannot read the code was the mouse. The same
  // pattern as AddAccountModal's "Choose image".
  const renderUpload = (primary: boolean) => (
    <>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        disabled={decodingImage}
        onChange={event => {
          const file = event.target.files?.[0];
          if (file) handleImageFile(file);
          // Reset so re-picking the same file fires onChange again.
          event.target.value = '';
        }}
      />
      <button
        type="button"
        onClick={() => fileInputRef.current?.click()}
        disabled={decodingImage}
        className={`flex w-full items-center justify-center gap-2 rounded-lg py-2.5 text-sm font-medium transition-colors disabled:cursor-wait ${
          primary
            ? 'bg-accent-600 text-white hover:bg-accent-700'
            : 'border border-gray-300 bg-white text-gray-700 hover:bg-gray-50 dark:border-dark-500 dark:bg-dark-700 dark:text-gray-200 dark:hover:bg-dark-600'
        }`}
      >
        {decodingImage ? <Loader2 className="animate-spin" size={16} /> : <Upload size={16} />}
        {t('addAccount.chooseImage')}
      </button>
    </>
  );

  return (
    <div className={appearanceClass({ style: uiStyle, dark: darkMode })}>
      {/* Inside the Mac and iPhone apps (embedded) it is one of the app's own
          screens: its header bar with the arrow back, content from the edges
          the other screens use. As a tab in Chrome it is a page: a centred
          column under the logo, with room around it. */}
      <div className={`min-h-screen bg-gray-50 dark:bg-dark-900 flex flex-col ${embedded ? '' : 'items-center px-6 py-10'}`}>
        {embedded && <ModalHeader title={t('scan.title')} back={t('common.back')} onBack={embedded.onClose} />}
        <div className={embedded ? 'mx-auto w-full max-w-md p-4' : 'w-full max-w-md'}>
          {!embedded && (
            <div className="flex items-center gap-2 mb-6">
              <Logo size={28} />
              <h1 className="text-xl font-semibold text-gray-900 dark:text-gray-100">{t('scan.title')}</h1>
            </div>
          )}

          {status.kind === 'added' ? (
            <div className="bg-white dark:bg-dark-800 border border-gray-200 dark:border-dark-600 rounded-xl p-6 text-center">
              <div
                className={`w-12 h-12 rounded-full flex items-center justify-center mx-auto mb-3 ${
                  status.outcome.added > 0
                    ? 'bg-green-100 dark:bg-green-900/30'
                    : 'bg-gray-100 dark:bg-dark-700'
                }`}
              >
                <Check
                  className={status.outcome.added > 0 ? 'text-green-600 dark:text-green-400' : 'text-gray-500 dark:text-gray-400'}
                  size={24}
                />
              </div>
              <h2 className="text-base font-medium text-gray-900 dark:text-gray-100 mb-1">
                {describeImport(status.outcome, language, status.group)}
              </h2>
              {status.outcome.added > 0 && !moreCodes && (
                <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">{t('scan.addedBody')}</p>
              )}

              {/* Google Authenticator caps a code at ten accounts and puts the
                  rest behind a "Next" button that is easy to miss. Someone who
                  scans one code and reads "10 imported" as "finished" leaves the
                  other twenty on the phone and only finds out when they need
                  one. The payload says which code this was, so say it. */}
              {moreCodes && (
                <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50 p-3 text-start dark:border-amber-800 dark:bg-amber-900/20">
                  <div className="text-sm font-medium text-amber-900 dark:text-amber-200">
                    {t('scan.batchMore', status.batch!.index, status.batch!.total, status.batch!.total - status.batch!.index)}
                  </div>
                  <p className="mt-1 text-xs leading-relaxed text-amber-800 dark:text-amber-300">
                    {t('scan.batchBody')}
                  </p>
                </div>
              )}

              {status.batch && !moreCodes && (
                <p className="mb-4 text-sm text-green-700 dark:text-green-400">
                  {t('scan.batchLast', status.batch.total)}
                </p>
              )}

              {/* With codes still to come, "Scan another" is the action that
                  finishes the job, so it stops being the quiet one. */}
              <div className="flex gap-2">
                <button
                  onClick={() => {
                    if (imageModeRef.current) {
                      handledRef.current = false;
                      setStatus({ kind: 'image' });
                    } else {
                      void start();
                    }
                  }}
                  className={`flex-1 text-sm font-medium py-2.5 rounded-lg transition-colors ${
                    moreCodes
                      ? 'bg-accent-600 hover:bg-accent-700 text-white'
                      : 'border border-gray-300 dark:border-dark-500 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-dark-700'
                  }`}
                >
                  {moreCodes ? t('scan.scanNext') : t('scan.scanAnother')}
                </button>
                <button
                  onClick={() => (embedded ? embedded.onClose() : window.close())}
                  className={`flex-1 font-medium text-sm py-2.5 rounded-lg transition-colors ${
                    moreCodes
                      ? 'border border-gray-300 dark:border-dark-500 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-dark-700'
                      : 'bg-accent-600 hover:bg-accent-700 text-white'
                  }`}
                >
                  {t('scan.done')}
                </button>
              </div>
            </div>
          ) : problem ? (
            <div className="bg-white dark:bg-dark-800 border border-gray-200 dark:border-dark-600 rounded-xl p-6 text-center">
              <div
                className={`w-12 h-12 rounded-full flex items-center justify-center mx-auto mb-3 ${
                  problem.tone === 'red'
                    ? 'bg-red-100 dark:bg-red-900/30'
                    : problem.tone === 'blue'
                      ? 'bg-blue-100 dark:bg-blue-900/30'
                      : 'bg-yellow-100 dark:bg-yellow-900/30'
                }`}
              >
                <problem.icon
                  className={
                    problem.tone === 'red'
                      ? 'text-red-600 dark:text-red-400'
                      : problem.tone === 'blue'
                        ? 'text-accent-600 dark:text-accent-400'
                        : 'text-yellow-600 dark:text-yellow-400'
                  }
                  size={24}
                />
              </div>
              <h2 className="text-base font-medium text-gray-900 dark:text-gray-100 mb-1">{problem.title}</h2>
              <p className="text-sm text-gray-500 dark:text-gray-400 mb-4">{problem.body}</p>
              {status.kind === 'denied' && status.how === 'blocked' && (
                <BlockedGuide
                  steps={[t('scan.deniedStep1'), t('scan.deniedStep2'), t('scan.deniedStep3')]}
                  allow={t('scan.allowLabel')}
                />
              )}
              {status.kind === 'denied' && status.how === 'dismissed' && (
                <div className="mb-4">
                  <PromptMock allow={t('scan.allowLabel')} />
                </div>
              )}
              {/* A computer with no camera is not stuck: whether it matters
                  depends on where the code is, which this page cannot know. Not
                  in the Mac app, which has no icon to click or popup to open. */}
              {status.kind === 'noCamera' && !embedded && (
                <div className="mb-4 space-y-2 text-start">
                  <p className="text-xs font-medium text-gray-600 dark:text-gray-300">{t('addAccount.missWhere')}</p>
                  <QrAnswerFold
                    icon={Globe}
                    label={t('addAccount.missSite')}
                    how={t('addAccount.missSiteHow')}
                    onOpen={() => void reportAddStep('camera', 'miss_site')}
                  />
                  <QrAnswerFold
                    icon={Smartphone}
                    label={t('scan.noCameraPhone')}
                    how={t('scan.noCameraPhoneHow')}
                    onOpen={() => void reportAddStep('camera', 'miss_phone')}
                  />
                  <button
                    type="button"
                    onClick={() => {
                      void reportAddStep('camera', 'miss_key');
                      location.assign(chrome.runtime.getURL('popup.html?add=manual'));
                    }}
                    className={QR_ANSWER_ROW}
                  >
                    <KeyRound size={16} className="shrink-0" />
                    {t('addAccount.missKey')}
                  </button>
                </div>
              )}
              {/* A retry cannot work until something outside this page changes
                  — the setting, the system, the hardware — so the picture of
                  the code is what leads there; where a retry asks again (the
                  question was closed, the camera was busy), it leads. */}
              {(() => {
                const retryFirst = status.kind === 'busy' || status.kind === 'error' || (status.kind === 'denied' && status.how === 'dismissed');
                const retry = (
                  <button
                    onClick={start}
                    className={
                      retryFirst
                        ? 'w-full bg-accent-600 hover:bg-accent-700 text-white font-medium text-sm py-2.5 rounded-lg transition-colors'
                        : 'w-full border border-gray-300 dark:border-dark-500 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-dark-700 font-medium text-sm py-2.5 rounded-lg transition-colors'
                    }
                  >
                    {status.kind === 'image' ? t('addAccount.scanWithCamera') : t('scan.retry')}
                  </button>
                );
                if (status.kind === 'denied' && status.how === 'system' && embedded?.openSettings) {
                  return (
                    <>
                      <button
                        onClick={embedded.openSettings.run}
                        className="w-full bg-accent-600 hover:bg-accent-700 text-white font-medium text-sm py-2.5 rounded-lg transition-colors"
                      >
                        {embedded.openSettings.label}
                      </button>
                      <div className="mt-2">{renderUpload(false)}</div>
                    </>
                  );
                }
                return retryFirst ? (
                  <>
                    {retry}
                    <div className="mt-2">{renderUpload(false)}</div>
                  </>
                ) : (
                  <>
                    {renderUpload(true)}
                    <div className="mt-2">{retry}</div>
                  </>
                );
              })()}
              {/* The way out that does not depend on the thing that just
                  failed. Every state on this card — denied, no camera, error —
                  is one a picture of the code walks straight past. */}
              {/* Not under "Choose a screenshot": its own line above says it already. */}
              {status.kind !== 'image' && (
                <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">{t('scan.uploadHint')}</p>
              )}
            </div>
          ) : (
            <>
              <div className="relative aspect-[4/3] w-full overflow-hidden rounded-xl bg-black">
                <video ref={videoRef} playsInline muted className="h-full w-full object-cover" />
                {/* Viewfinder guide */}
                <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                  {/* Sized to what the decoder actually reads (CROP, an 80%
                      centre crop): the old fixed 192px square taught people to
                      hold the code smaller — and so blurrier — than it had to
                      be. 66% was still teaching it: under object-cover in a 4:3
                      box the crop lands at 80% of the container height at every
                      resolution the camera offers, so the guide covered 68% of
                      the read area by area and the dimming outside it actively
                      discouraged filling the rest. A dense code — a full Google
                      Authenticator export runs about a hundred modules across —
                      held to fill a 66% guide sits right where the cheap
                      downscaled pass stops resolving, which is the one case
                      that most needs the camera. */}
                  <div className="aspect-square h-[80%] rounded-lg border-2 border-white/80 shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]" />
                </div>
                {status.kind === 'starting' && (
                  <div className="absolute inset-0 flex items-center justify-center bg-black/60">
                    <Loader2 className="animate-spin text-white" size={28} />
                  </div>
                )}
              </div>

              {cameras.length > 1 && (
                <select
                  value={cameraId}
                  onChange={event => {
                    chosenCameraRef.current = event.target.value;
                    setCameraId(event.target.value);
                    start();
                  }}
                  aria-label={t('scan.selectCamera')}
                  className="mt-3 w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-700 outline-none focus:border-accent-500 dark:border-dark-500 dark:bg-dark-700 dark:text-gray-200"
                >
                  {cameras.map((camera, index) => (
                    <option key={camera.id} value={camera.id}>
                      {camera.label || t('scan.cameraN', index + 1)}
                    </option>
                  ))}
                </select>
              )}

              {/* Plain text on purpose: with an icon in front it read as a
                  third button — same layout as the two real ones below it —
                  and it did nothing when clicked. */}
              {status.kind === 'starting' && (slowStart || askExpected) && !embedded && (
                <div className="mt-4">
                  <PromptMock allow={t('scan.allowLabel')} />
                </div>
              )}
              <p className="mt-4 text-center text-sm text-gray-600 dark:text-gray-400">
                {status.kind === 'starting' ? (slowStart || askExpected ? t('scan.waitingHint') : t('scan.starting')) : t('scan.hint')}
              </p>

              <div className="mt-3">{renderUpload(false)}</div>
              <p className="mt-2 text-center text-xs text-gray-500 dark:text-gray-400">
                {t('scan.uploadHint')}
              </p>
            </>
          )}

          <canvas ref={canvasRef} className="hidden" />

          {/* The app around an embedded scanner has its own way to help. */}
          {!embedded && (
            <div className="mt-10 rounded-xl border border-gray-200 dark:border-dark-600 overflow-hidden">
              <SupportFooter language={language} />
            </div>
          )}
        </div>
        <FeedbackHost />
        <PaywallHost language={language} />
      </div>
    </div>
  );
}
