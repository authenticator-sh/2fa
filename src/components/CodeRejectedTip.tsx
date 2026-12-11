import { useEffect, useState } from 'react';
import { HelpCircle, X } from 'lucide-react';
import { readInstall } from '@/billing/state';
import { createT, type Language } from '@/utils/i18n';
import { helpUrl } from '@/utils/links';

// "The site says the code is wrong?" — a line over the list for the first two
// days of a new install.
//
// Why: in the uninstall survey, a quarter of the people who had added one or two
// accounts left with "my codes were rejected". 120 of 192 such removals since
// 2026-10-05 had already copied a code (stage `used`); the median removal came
// 77 minutes after install. Almost always the code was right, but it came from
// an older QR code: the site makes a new one each time its setup page is
// reloaded, and the account added before that stops matching. Nobody looks
// that up. The line says it where they look next, in the popup they reopen
// after the site refused the code.
//
// Two days, one to three accounts, new installs only (installedAt is set at
// install from 1.15.0; an update of an older install has none). Closed once,
// it stays closed.

/** Off for now (owner, 2026-12-11): hidden until decided otherwise. True brings it back as it was. */
export const CODE_TIP_ENABLED = false;

const DISMISSED_KEY = 'codeTipDismissed';
const SHOW_FOR_MS = 48 * 3_600_000;
/** As ServerBanner's LIST_WAIT_MS: the list waits this long for the answer, and no longer. */
const LIST_WAIT_MS = 300;

async function readEligible(): Promise<boolean> {
  try {
    const install = await readInstall();
    if (!install || install.legacy || install.installedAt === null) return false;
    if (Date.now() - install.installedAt > SHOW_FOR_MS) return false;
    const found = await chrome.storage.local.get(DISMISSED_KEY);
    return !found[DISMISSED_KEY];
  } catch {
    return false; // No tip is the safe answer.
  }
}

let pending: Promise<boolean> | null = null;
let startedAt = 0;

/**
 * Starts the read as the page starts (popup/index.tsx), beside the accounts and
 * the banners. Over the list, the tip must never push the codes down after
 * they are on screen. That is how the iPhone banner got most of its clicks by
 * mistake (ServerBanner, CLICK_GUARD_MS). So the list waits for this as it waits
 * for the banners, and an answer that comes later counts as no tip this time.
 */
export function preloadCodeTip(): void {
  if (pending || !CODE_TIP_ENABLED) return;
  startedAt = performance.now();
  pending = readEligible();
}

/**
 * [ready, eligible, dismiss]. `ready` once the answer is in or the wait is over,
 * and `eligible` only if the answer came in time.
 */
export function useCodeTip(): [boolean, boolean, () => void] {
  // Off: nothing to wait for, and nothing to show.
  const [ready, setReady] = useState(!CODE_TIP_ENABLED);
  const [eligible, setEligible] = useState(false);
  useEffect(() => {
    if (!CODE_TIP_ENABLED) return;
    preloadCodeTip();
    let live = true;
    const timer = setTimeout(() => live && setReady(true), Math.max(0, startedAt + LIST_WAIT_MS - performance.now()));
    void pending!.then(yes => {
      if (!live) return;
      if (performance.now() - startedAt <= LIST_WAIT_MS) setEligible(yes);
      setReady(true);
    });
    // Closed in another window (or the popup and the side panel side by side): gone here too.
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && changes[DISMISSED_KEY]?.newValue) setEligible(false);
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => {
      live = false;
      clearTimeout(timer);
      chrome.storage.onChanged.removeListener(onChanged);
    };
  }, []);
  const dismiss = () => {
    setEligible(false);
    void chrome.storage.local.set({ [DISMISSED_KEY]: true }).catch(() => {});
  };
  return [ready, eligible, dismiss];
}

export function CodeRejectedTip({ language, onClose }: { language: Language; onClose: () => void }) {
  const t = createT(language);
  return (
    <div className="mx-3 mt-2 flex items-start gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-blue-900 dark:border-blue-800 dark:bg-blue-900/20 dark:text-blue-100">
      <HelpCircle size={16} className="mt-0.5 flex-shrink-0 text-accent-600 dark:text-accent-300" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="text-xs font-medium leading-snug">{t('codeTip.title')}</p>
        <p className="mt-0.5 text-xs leading-snug text-blue-800 dark:text-blue-200">{t('codeTip.body')}</p>
        <button
          type="button"
          onClick={() => chrome.tabs.create({ url: helpUrl(language, 'codes-not-working') })}
          className="mt-1 text-xs font-medium text-accent-600 underline underline-offset-2 hover:text-accent-700 dark:text-accent-300"
        >
          {t('codeTip.more')}
        </button>
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label={t('common.close')}
        title={t('common.close')}
        className="flex-shrink-0 rounded p-0.5 opacity-70 transition-opacity hover:opacity-100"
      >
        <X size={14} aria-hidden />
      </button>
    </div>
  );
}
