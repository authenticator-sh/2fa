import { useEffect, useRef, useState, type RefObject } from 'react';
import { X } from 'lucide-react';
import { track } from '@/billing/events';
import { createT, type Language } from '@/utils/i18n';

// A bubble under the header's orange cloud, saying what the cloud means.
//
// Why (owner, 2026-12-14): of the people who opened the list in the cloud's
// first days, 1.6 % clicked it — about the iPhone banner's 2 %, against 15 %
// for the backup banner in Settings. A crossed-out cloud reads as a state
// ("offline"), not as an offer, and the title only shows on hover. The bubble
// says it in words, with the count where it weighs: "87 accounts are only in
// this browser."
//
// Shown as the list opens, gone by itself after a few seconds. At most once a
// day and MAX_SHOWS times in all; never again once it or the cloud is clicked
// or it is closed (and the cloud itself goes once the backup is on). The
// server turns it on (policy ui.backup_tip), so half can have it and half not.
//
// It floats over the list and moves nothing: the iPhone banner got most of its
// clicks by pushing the codes down under a pointer already on its way
// (ServerBanner, CLICK_GUARD_MS). For the same reason it comes a moment after
// the list and takes no click in its first second.

const KEY = 'backupTip';
const MAX_SHOWS = 3;
const GAP_MS = 20 * 3_600_000;
/** After the list is on screen: the first code is usually copied in the first second or two. */
const APPEAR_AFTER_MS = 800;
const SHOW_FOR_MS = 6000;
const CLICK_GUARD_MS = 1000;
const FADE_MS = 200;
/** From this many accounts the bubble names the count. */
export const TIP_COUNT_FROM = 11;

interface TipState {
  /** Times shown. */
  n: number;
  /** When it was last shown. */
  at: number;
  /** Clicked, closed, or the cloud clicked: never again. */
  done: boolean;
}

async function readState(): Promise<TipState> {
  try {
    const found = await chrome.storage.local.get(KEY);
    const s = found[KEY] as Partial<TipState> | undefined;
    return { n: typeof s?.n === 'number' ? s.n : 0, at: typeof s?.at === 'number' ? s.at : 0, done: s?.done === true };
  } catch {
    return { n: MAX_SHOWS, at: 0, done: true }; // Cannot read: no bubble is the safe answer.
  }
}

async function writeState(state: TipState): Promise<void> {
  try {
    await chrome.storage.local.set({ [KEY]: state });
  } catch {
    // A bubble shown once more is no harm.
  }
}

/** The cloud was clicked, or the bubble answered: it has done its work. */
export async function backupTipDone(): Promise<void> {
  const state = await readState();
  if (!state.done) await writeState({ ...state, done: true });
}

export function tipEligible(state: TipState, now: number): boolean {
  return !state.done && state.n < MAX_SHOWS && now - state.at >= GAP_MS;
}

/** Accounts as a bucket for the event: the same cuts as the reports by accounts. */
export function accountsBucket(n: number): string {
  if (n >= 50) return '50+';
  if (n >= 11) return '11-49';
  if (n >= 6) return '6-10';
  if (n >= 3) return '3-5';
  return '1-2';
}

type Phase = 'waiting' | 'shown' | 'leaving' | 'gone';

/**
 * Mounted while the cloud is orange, the server asks for the bubble and the
 * list is what is on screen; unmounted when any of that stops.
 */
export function BackupTip({
  language,
  anchor,
  accounts,
  onTurnOn,
}: {
  language: Language;
  /** The cloud's button: the bubble points at it. */
  anchor: RefObject<HTMLElement | null>;
  accounts: number;
  onTurnOn: () => void;
}) {
  const t = createT(language);
  const [phase, setPhase] = useState<Phase>('waiting');
  const [place, setPlace] = useState<{ top: number; arrow: number; width: number } | null>(null);
  const shownAt = useRef(0);
  const props = useRef<{ accounts: string; nth: number } | null>(null);
  const phaseRef = useRef<Phase>('waiting');
  phaseRef.current = phase;

  // Whether to show at all, a moment after the list is up.
  useEffect(() => {
    let alive = true;
    const timer = setTimeout(() => {
      void readState().then(state => {
        const now = Date.now();
        const button = anchor.current;
        if (!alive || !button || !tipEligible(state, now)) return;
        const rect = button.getBoundingClientRect();
        const width = Math.min(260, window.innerWidth - 24);
        const rtl = document.documentElement.dir === 'rtl';
        const center = rect.left + rect.width / 2;
        // From the bubble's end (12px off the window's edge) to the cloud's middle.
        const arrow = (rtl ? center - 12 : window.innerWidth - 12 - center) - 5;
        setPlace({ top: rect.bottom + 8, arrow: Math.max(8, Math.min(width - 18, arrow)), width });
        const nth = state.n + 1;
        props.current = { accounts: accountsBucket(accounts), nth };
        void writeState({ n: nth, at: now, done: false });
        void track('backup_tip_view', props.current);
        shownAt.current = Date.now();
        setPhase('shown');
      });
    }, APPEAR_AFTER_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Gone by itself.
  useEffect(() => {
    if (phase !== 'shown') return;
    const timer = setTimeout(() => leave('timeout'), SHOW_FOR_MS);
    return () => clearTimeout(timer);
  }, [phase]); // eslint-disable-line react-hooks/exhaustive-deps

  // Taken away while shown: the list gave way to something else.
  useEffect(
    () => () => {
      if (phaseRef.current === 'shown' && props.current) void track('backup_tip_close', { ...props.current, how: 'away' });
    },
    [],
  );

  const leave = (how: 'timeout' | 'close' | 'click') => {
    if (phaseRef.current !== 'shown') return;
    phaseRef.current = 'leaving';
    setPhase('leaving');
    if (how !== 'click' && props.current) void track('backup_tip_close', { ...props.current, how });
    setTimeout(() => setPhase('gone'), FADE_MS);
  };

  if (phase === 'waiting' || phase === 'gone' || !place) return null;

  const tooSoon = () => Date.now() - shownAt.current < CLICK_GUARD_MS;
  const text = accounts >= TIP_COUNT_FROM ? t('cloudSync.tipMany', accounts) : t('cloudSync.tipFew');

  return (
    <div
      data-ui="backup-tip"
      role="status"
      className={`fixed z-40 transition-opacity duration-200 motion-reduce:transition-none ${phase === 'shown' ? 'opacity-100' : 'opacity-0'}`}
      style={{ top: place.top, insetInlineEnd: 12, width: place.width }}
    >
      <span
        aria-hidden
        className="absolute -top-1 h-2.5 w-2.5 rotate-45 bg-gray-900 dark:bg-gray-100"
        style={{ insetInlineEnd: place.arrow }}
      />
      <div className="relative rounded-xl bg-gray-900 text-white shadow-lg dark:bg-gray-100 dark:text-gray-900">
        <button
          type="button"
          onClick={() => {
            if (tooSoon()) return;
            void track('backup_tip_click', props.current ?? undefined);
            void backupTipDone();
            leave('click');
            onTurnOn();
          }}
          className="block w-full cursor-pointer rounded-xl py-2.5 ps-3 pe-8 text-start text-[13px] leading-snug"
        >
          {text}
        </button>
        <button
          type="button"
          onClick={() => {
            if (tooSoon()) return;
            void backupTipDone();
            leave('close');
          }}
          aria-label={t('common.close')}
          title={t('common.close')}
          className="absolute end-1.5 top-1.5 cursor-pointer rounded-md p-1 text-gray-400 hover:text-white dark:text-gray-500 dark:hover:text-gray-900"
        >
          <X size={14} />
        </button>
      </div>
    </div>
  );
}
