// The passkey ceremony, in its own extension page opened as a small window.
//
// It is not a dialog inside the action popup for one hard reason: Chrome destroys
// that popup the instant it loses focus, and the platform authenticator prompt —
// Touch ID, Windows Hello, a phone over caBLE — takes focus by definition. The
// promise from navigator.credentials would die with the page every single time.
// The camera scanner in src/scan/ exists for the same reason, and uses a tab; a
// window is used here because confirming a passkey is one gesture, not a task.
//
// Two modes, both arriving as a query parameter:
//   ?mode=register — the vault is unlocked; link a new passkey to it.
//   ?mode=unlock   — the vault is locked; use the linked passkey to open it.
//
// Nothing here is a new permission. WebAuthn from an extension page may claim
// the extension's own origin as its relying party id; only claiming a website's
// id would need host permissions, and this page claims none.

import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Check, Fingerprint, Lock } from 'lucide-react';
import { Logo } from '@/components/Logo';
import { SupportFooter } from '@/components/SupportFooter';
import { appearanceClass, cachedAppearance, readUiStyle, rememberAppearance, UI_STYLE_KEY, type Appearance } from '@/utils/appearance';
import {
  applyDocumentLanguage,
  createT,
  loadLanguage,
  resolveLanguage,
  type Language,
  type TranslationKey,
} from '@/utils/i18n';
import {
  evaluatePrf,
  isPasskeyApiAvailable,
  newPrfSalt,
  PasskeyCancelledError,
  PasskeyNoPrfError,
  PasskeyUnsupportedError,
  registerPasskey,
} from '@/utils/passkey';
import {
  attachPasskey,
  consumeKeyHandoff,
  getVaultMeta,
  isVaultCloseEvent,
  KEY_HANDOFF_TTL_MS,
  getVaultPasskey,
  isVaultEnabled,
  stageKeyHandoff,
  unlockWithPasskey,
  WrongPasswordError,
} from '@/utils/vault';
import { track } from '@/billing/events';

type Mode = 'register' | 'unlock';

/**
 * Why a ceremony ended without a key, as reported in `passkey_fail`: a kind,
 * never anything about the passkey or the vault.
 */
type FailReason =
  | 'no_api' // no WebAuthn in this browser at all
  | 'no_prf' // the authenticator answered, but with nothing to unlock with
  | 'cancelled' // the prompt was dismissed, or held no matching passkey
  | 'no_vault' // password protection is off
  | 'not_linked' // unlock asked for, no passkey linked
  | 'wrong_key' // a passkey answered, but not the one that wrapped this vault
  | 'other';

type Status =
  | { kind: 'working' }
  | { kind: 'done' }
  | { kind: 'locked' }
  // `noPrf`: the browser has passkeys but the authenticator cannot do PRF —
  // on Windows that is Windows Hello before its February 2026 update, and the
  // user was told only "this device or browser cannot", with a working Windows
  // Hello PIN in front of them. `leftBehind`: a passkey was created on the way.
  | { kind: 'unsupported'; noPrf: boolean; leftBehind: boolean }
  // The key, not the sentence. A sentence is fixed in the language it was
  // written in: this window reads the chosen language asynchronously, so an
  // error set before that finished — or the language switched in the popup
  // while this stayed open — kept English, or the old language, on screen.
  | { kind: 'error'; messageKey: TranslationKey };

/** Milliseconds since `at`; a clock wound back reads as long ago, so a held key expires. */
function ageMs(at: number): number {
  const age = Date.now() - at;
  return age < 0 ? Infinity : age;
}

function modeFromUrl(): Mode {
  return new URLSearchParams(window.location.search).get('mode') === 'register'
    ? 'register'
    : 'unlock';
}

export default function App() {
  const [language, setLanguage] = useState<Language>('en');
  const [status, setStatus] = useState<Status>({ kind: 'working' });
  // The style and light/dark picked in the popup, as the scan page does: the
  // cached copy for the first frame, then storage.
  const [appearance, setAppearance] = useState<Appearance>(() => cachedAppearance());
  useEffect(() => {
    chrome.storage.local.get(['darkMode', UI_STYLE_KEY], result => {
      const read = { style: readUiStyle(result[UI_STYLE_KEY]), dark: result.darkMode === true };
      setAppearance(read);
      rememberAppearance(read);
    });
  }, []);
  const mode = modeFromUrl();
  const t = createT(language);
  // Windows gets its own words: there the cause is nearly always an old build,
  // and the fix — Windows Update, or the phone option in the same prompt — is
  // one the user can act on. Elsewhere the generic sentence stands.
  const [isWindows, setIsWindows] = useState(false);
  useEffect(() => {
    chrome.runtime
      .getPlatformInfo?.()
      .then(info => setIsWindows(info?.os === 'win'))
      .catch(() => {});
  }, []);
  // The key staged for registration, once taken, so a dismissed prompt can be
  // retried without going back to the popup; never written anywhere, since the
  // hand-off is single use. Not for the life of the window, as it once was: a
  // window left open after a cancelled prompt kept the master key past every
  // lock, and its button then linked whoever's passkey was presented next — a
  // way in that outlives password changes (audit 2026-11-25). So it is held
  // for the hand-off's own two minutes, dropped the moment the vault closes
  // anywhere, and tied to the vault it came from.
  const registration = useRef<{ key: Uint8Array; vaultId: string; takenAt: number } | null>(null);
  useEffect(() => {
    if (!chrome.storage?.onChanged?.addListener) return;
    const onChanged = (changes: Record<string, unknown>, areaName: string) => {
      if (isVaultCloseEvent(areaName, changes)) registration.current = null;
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => chrome.storage.onChanged.removeListener(onChanged);
  }, []);

  useEffect(() => {
    (async () => {
      // The same rule as every other page: the language picked in the popup
      // wins, and only without one does the browser's decide. This window used
      // the browser's alone, so it could open mid-unlock in a language the
      // user had switched away from.
      let stored: unknown;
      try {
        stored = (await chrome.storage.local.get('language')).language;
      } catch {
        // Unreadable storage is no choice made; the browser's language stands in.
      }
      const language = resolveLanguage(stored);
      await loadLanguage(language);
      applyDocumentLanguage(language);
      setLanguage(language);
    })();
  }, []);

  // And follow it while the window is open: it is small and easy to leave
  // behind the popup, where the language can be changed underneath it.
  useEffect(() => {
    if (!chrome.storage?.onChanged?.addListener) return;
    const onChanged = (changes: Record<string, { newValue?: unknown }>, areaName: string) => {
      if (areaName !== 'local' || !('language' in changes)) return;
      const next = resolveLanguage(changes.language.newValue);
      loadLanguage(next).then(() => {
        applyDocumentLanguage(next);
        setLanguage(next);
      });
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => chrome.storage.onChanged.removeListener(onChanged);
  }, []);

  const run = useCallback(async () => {
    setStatus({ kind: 'working' });
    // Queued for the next sync; never awaited, since reporting must not hold up
    // or break the thing reported. The OS comes with the install's own sync.
    const fail = (reason: FailReason, extra?: { left_behind: boolean }) =>
      void track('passkey_fail', { mode, reason, ...extra });

    if (!isPasskeyApiAvailable()) {
      fail('no_api');
      setStatus({ kind: 'unsupported', noPrf: false, leftBehind: false });
      return;
    }

    try {
      if (!(await isVaultEnabled())) {
        fail('no_vault');
        setStatus({ kind: 'error', messageKey: 'vault.passkey.needsUnlock' });
        return;
      }

      if (mode === 'register') {
        // Registration needs the master key, and it comes from one place only:
        // the hand-off the popup stages after the user re-enters their password
        // (vault.stagePasskeyRegistration). This page used to fall back to the
        // unlocked session, which made the password prompt decorative — opening
        // passkey.html?mode=register in an unlocked browser linked a passkey
        // with no password at all. With nothing staged, the user goes back to
        // the popup and asks again.
        const held = registration.current;
        if (held && (ageMs(held.takenAt) > KEY_HANDOFF_TTL_MS || (await getVaultMeta())?.vaultId !== held.vaultId)) {
          registration.current = null;
        }
        if (!registration.current) {
          const key = await consumeKeyHandoff('register');
          const vaultId = (await getVaultMeta())?.vaultId;
          if (key && vaultId) registration.current = { key, vaultId, takenAt: Date.now() };
        }
        const taken = registration.current;
        if (!taken) {
          setStatus({ kind: 'locked' });
          return;
        }
        const masterKey = taken.key;

        const prfSalt = newPrfSalt();
        const label = t('vault.passkey.labelDefault');
        const { credentialId, prfOutput } = await registerPasskey(prfSalt, label);
        // The prompt can stand for minutes. A lock, a close elsewhere or the
        // two minutes running out while it did dropped the held key — and the
        // copy taken above must not link a passkey regardless.
        if (registration.current !== taken || ageMs(taken.takenAt) > KEY_HANDOFF_TTL_MS) {
          registration.current = null;
          setStatus({ kind: 'locked' });
          return;
        }
        // attachPasskey verifies the wrapper round-trips before anything is
        // written, so a passkey that cannot reproduce its own PRF output never
        // becomes a stored wrapper that opens nothing.
        await attachPasskey(masterKey, credentialId, prfSalt, prfOutput, label, taken.vaultId);
        registration.current = null;
        void track('passkey_added');
        setStatus({ kind: 'done' });
        return;
      }

      const registered = await getVaultPasskey();
      if (!registered) {
        fail('not_linked');
        setStatus({ kind: 'error', messageKey: 'vault.passkey.failed' });
        return;
      }

      const prfOutput = await evaluatePrf(registered.credentialId, registered.prfSalt);
      const masterKey = await unlockWithPasskey(prfOutput);
      // unlockWithPasskey wrote this context's session, which the popup cannot
      // see when auto-lock is "every open". Stage it so the next popup open
      // adopts it once — the biometric prompt was the authentication event.
      // Staging also fires a session change event, which is how a popup that is
      // still open leaves its lock screen without being reopened.
      await stageKeyHandoff(masterKey, 'unlock');
      setStatus({ kind: 'done' });

      // Best effort, in this order on purpose. openPopup lands the user straight
      // back where they were, but it needs a user gesture that may already have
      // expired during the biometric prompt, and it does not exist before Chrome
      // 127 — so it is allowed to fail silently. Closing this window is what
      // must always happen: leaving it open makes the user dismiss a window to
      // get back to the codes they just unlocked.
      try {
        await chrome.action?.openPopup?.();
      } catch {
        // No gesture, or too old a Chrome. The popup opens on the next click.
      }
      window.setTimeout(() => window.close(), 400);
    } catch (error) {
      console.error('Passkey ceremony failed:', error);
      if (error instanceof PasskeyCancelledError) {
        fail('cancelled');
        setStatus({ kind: 'error', messageKey: 'vault.passkey.cancelled' });
        return;
      }
      // NotSupportedError is reported as no_prf too: the browser has passkeys
      // (no_api is ruled out above), so what refused is the authenticator, and
      // the way out for the user is the same.
      if (error instanceof PasskeyUnsupportedError || error instanceof PasskeyNoPrfError) {
        const leftBehind = error instanceof PasskeyNoPrfError && error.leftBehind;
        fail('no_prf', mode === 'register' ? { left_behind: leftBehind } : undefined);
        setStatus({ kind: 'unsupported', noPrf: true, leftBehind });
        return;
      }
      fail(error instanceof WrongPasswordError ? 'wrong_key' : 'other');
      setStatus({ kind: 'error', messageKey: 'vault.passkey.failed' });
    }
  }, [mode, t]);

  // Deliberately not automatic. A WebAuthn call that fires on page load, before
  // the user has read what the page is for, reads as a prompt out of nowhere —
  // and browsers increasingly refuse ceremonies without a user gesture anyway.
  const heading =
    mode === 'register' ? t('vault.passkey.confirmRegister') : t('vault.passkey.confirmUnlock');

  return (
    <div className={appearanceClass(appearance)}>
      <div className="min-h-screen flex flex-col items-center justify-center gap-6 bg-gray-50 dark:bg-dark-900 p-6">
        <Logo />

        <div className="w-full max-w-sm bg-white dark:bg-dark-800 rounded-xl border border-gray-200 dark:border-dark-600 p-6 text-center">
          <div className="w-12 h-12 mx-auto rounded-full bg-gray-100 dark:bg-dark-700 flex items-center justify-center mb-4">
            {status.kind === 'done' ? (
              <Check className="text-green-600 dark:text-green-400" size={22} />
            ) : status.kind === 'unsupported' || status.kind === 'error' ? (
              <AlertTriangle className="text-amber-500" size={22} />
            ) : status.kind === 'locked' ? (
              <Lock className="text-gray-500 dark:text-gray-400" size={22} />
            ) : (
              <Fingerprint className="text-accent-500" size={22} />
            )}
          </div>

          <h1 className="text-base font-semibold text-gray-900 dark:text-gray-100 mb-2">
            {t('vault.passkey.title')}
          </h1>

          {status.kind === 'done' ? (
            <p className="text-sm text-gray-600 dark:text-gray-300">{t('vault.passkey.done')}</p>
          ) : status.kind === 'unsupported' ? (
            <>
              <p className="text-sm text-gray-600 dark:text-gray-300">
                {!status.noPrf
                  ? t('vault.passkey.unsupported')
                  : isWindows
                    ? t('vault.passkey.noPrfWindows')
                    : t('vault.passkey.noPrf')}
              </p>
              {status.leftBehind && isWindows && (
                <p className="mt-3 text-xs text-gray-500 dark:text-gray-400">{t('vault.passkey.leftBehindWindows')}</p>
              )}
              {/* The words above send the user back to the prompt — to pick
                  the phone or a security key there — so the page has to be
                  able to bring the prompt back. */}
              {status.noPrf && (
                <button
                  onClick={run}
                  className="mt-5 w-full flex items-center justify-center gap-2 border border-gray-300 dark:border-dark-500 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-dark-700 font-medium text-sm py-2.5 rounded-lg transition-colors"
                >
                  <Fingerprint size={16} />
                  {t('scan.retry')}
                </button>
              )}
            </>
          ) : status.kind === 'locked' ? (
            <p className="text-sm text-gray-600 dark:text-gray-300">{t('vault.passkey.needsUnlock')}</p>
          ) : (
            <>
              <p className="text-sm text-gray-600 dark:text-gray-300 mb-5">{heading}</p>

              {status.kind === 'error' && (
                <p role="alert" className="flex items-center justify-center gap-1.5 text-xs text-red-600 dark:text-red-400 mb-4">
                  <AlertTriangle size={14} aria-hidden />
                  {t(status.messageKey)}
                </p>
              )}

              <button
                onClick={run}
                className="w-full flex items-center justify-center gap-2 bg-accent-600 hover:bg-accent-700 text-white font-medium text-sm py-2.5 rounded-lg transition-colors"
              >
                <Fingerprint size={16} />
                {mode === 'register' ? t('vault.passkey.add') : t('vault.passkey.unlockButton')}
              </button>
            </>
          )}

          {status.kind === 'done' && (
            <button
              onClick={() => window.close()}
              className="mt-5 w-full text-xs text-gray-500 dark:text-gray-400 hover:underline py-1"
            >
              {t('common.ok')}
            </button>
          )}
        </div>

        <SupportFooter language={language} />
      </div>
    </div>
  );
}
