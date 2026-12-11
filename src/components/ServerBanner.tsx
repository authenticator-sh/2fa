import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowUpRight, ChevronRight, Cloud, Lock, Smartphone, Sparkles, X } from 'lucide-react';
import { createT, type Language } from '@/utils/i18n';
import { DISMISSED_KEY, dismissBanner, pickBanner, readDismissedBanners } from '@/billing/banner';
import { offerTrialOnTurnOn } from '@/billing/backup-trial';
import { openPaywall } from '@/billing/bridge';
import { CLOUD_BACKUP_CODE_KEY } from '@/billing/cloud-backup';
import { track } from '@/billing/events';
import { BILLING_KEYS, readInstall, readPolicy } from '@/billing/state';
import { syncFromWorker } from '@/billing/sync';
import type { Banner } from '@/billing/types';
import { offersCloudBackup, readCloudBackupLocal, wishCloudBackupSetup, type LocalState } from '@/components/CloudBackupSettings';
import { useHostVault } from '@/utils/host-vault';
import { PHONE_MOVED_KEY, phoneAppUrl, readPhoneMoved } from '@/utils/phone-app';

/** Everything a banner decision reads, one copy for the whole page. */
interface BannerData {
  banners: Banner[];
  dismissed: string[];
  phoneMoved: boolean;
  local: LocalState | null;
  /** When a backup paywall last closed without Pro (BILLING_KEYS.backupPaywallLeftAt). */
  backupLeftAt: number | null;
}

/** How long after a backup paywall closed without Pro the iPhone banner keeps away. */
const PHONE_QUIET_MS = 24 * 3_600_000;

let data: BannerData | null = null;
let started = false;
let reads = 0;
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(listener => listener());

async function readBannerData(): Promise<BannerData> {
  const [banners, dismissed, phoneMoved, local, backupLeftAt] = await Promise.all([
    readInstall()
      .then(install => (install ? readPolicy(install.id) : null))
      .then(
        policy => policy?.banners ?? [],
        () => [],
      ),
    readDismissedBanners(),
    readPhoneMoved(),
    readCloudBackupLocal().catch(() => null),
    chrome.storage.local.get(BILLING_KEYS.backupPaywallLeftAt).then(
      got => (typeof got[BILLING_KEYS.backupPaywallLeftAt] === 'number' ? (got[BILLING_KEYS.backupPaywallLeftAt] as number) : null),
      () => null,
    ),
  ]);
  return { banners, dismissed, phoneMoved, local, backupLeftAt };
}

function refresh(): void {
  const mine = ++reads;
  void readBannerData()
    .then(next => {
      // A newer read is on its way — unless there is nothing yet: the list
      // waits for the first answer, and a burst of writes as the popup opens
      // would otherwise keep it waiting.
      if (mine !== reads && data) return;
      data = next;
      notify();
    })
    .catch(() => {
      // Unreadable: no banners, and nothing kept waiting for them.
      if (data) return;
      data = { banners: [], dismissed: [], phoneMoved: false, local: null, backupLeftAt: null };
      notify();
    });
}

// Not the events queue: every track() writes it, and no banner depends on it.
const touchesBanners = (key: string) =>
  (key.startsWith('billing') && key !== BILLING_KEYS.events) ||
  key.startsWith('cloudBackup') ||
  key === PHONE_MOVED_KEY ||
  key === DISMISSED_KEY;

/**
 * Starts reading what the banners need as the page starts (popup/index.tsx),
 * alongside the accounts rather than after them, and keeps it current. A
 * banner over the list shows only if this was in before the list was on
 * screen (see `settled` below; App waits for it, useServerBannersReady).
 * Safe to call again; ServerBanner calls it too.
 */
export function preloadServerBanners(): void {
  if (started) return;
  started = true;
  startedAt = performance.now();
  try {
    refresh();
    chrome.storage.onChanged.addListener((changes, area) => {
      const keys = Object.keys(changes);
      if (area === 'local' ? keys.some(touchesBanners) : area === 'sync' && keys.includes(CLOUD_BACKUP_CODE_KEY)) refresh();
    });
  } catch {
    // No storage, no banners — never a page that fails to start.
  }
}

function subscribe(listener: () => void): () => void {
  preloadServerBanners();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const snapshot = () => data;

/**
 * The longest the list waits for the banners, from the page's start. Both are
 * a few storage reads done side by side and land within milliseconds of each
 * other (e2e, 2026-11-24: ~30 ms each, 0–3 ms apart, either first) — a coin
 * toss that would leave the banner out of half the openings. So the list
 * waits; past this it goes up as it is, and a banner over it waits for the
 * next opening.
 */
const LIST_WAIT_MS = 300;
let startedAt = 0;

/** Whether the list may go up: the banners are read, or waiting longer would cost the codes. */
export function useServerBannersReady(): boolean {
  const ready = useSyncExternalStore(subscribe, snapshot) !== null;
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    if (ready) return;
    const timer = setTimeout(() => setWaited(true), Math.max(0, startedAt + LIST_WAIT_MS - performance.now()));
    return () => clearTimeout(timer);
  }, [ready]);
  return ready || waited;
}

/** Closed or followed: gone from this page at once, and from the browser for good. */
function forget(id: string): Promise<void> {
  reads++; // a read already under way predates this; the write brings its own
  if (data && !data.dismissed.includes(id)) {
    data = { ...data, dismissed: [...data.dismissed, id] };
    notify();
  }
  return dismissBanner(id);
}

/**
 * How long a banner over the list takes no click after it appears. On
 * 2026-11-23/24 the iPhone banner (1.16.3) got 524 clicks, 361 of them within
 * a second of its showing and most in 0.1–0.4 s — far too soon to have read
 * it: it came in a moment after the list, pushed it down, and the click meant
 * for the first code landed on it, opening a tab and closing the popup. The
 * backup banner in Settings, which nobody reaches for by habit, had 5 such
 * clicks of 2,314. Real clicks barely start before 2 s.
 */
const CLICK_GUARD_MS = 1000;

/**
 * The banners the server sets (policy.banner): whether there are any, where
 * each stands — the top of Settings or above the accounts — what it says, and
 * what a click does (billing/banner.ts decides). Rendered in both places; each
 * shows the one banner that names it, so Settings and the list can carry
 * different banners at once.
 *
 * A vault banner opens the password setup through `onVault`; App decides
 * whether it is offered (`offersVault`), since only App knows the accounts on
 * screen and whether its own VaultPrompt is already asking.
 *
 * A phone banner opens Move to phone through `onPhone`: the QR code that gets
 * the iPhone app, then the accounts as QR codes. A link would be no use here —
 * the App Store page opened on a computer installs nothing on the phone. It
 * asks only while there are accounts to move and none were moved from here,
 * and never where there is no phone app to get (lite, the iPhone app itself).
 *
 * Over the list a banner never moves the codes: it is there in the list's first
 * frame or waits for the next opening, and it takes no click in its first
 * second (CLICK_GUARD_MS). Its data is read from the page's start for that
 * (preloadServerBanners).
 *
 * Closing hides that banner's id on this browser and nothing else, so the next
 * banner the server sets shows to people who closed this one. Every opening it
 * shows in sends one banner_view, every click one banner_click; a paywall it
 * opens carries its id in paywall_view and in the checkout that follows, so
 * the admin has its funnel through to the purchase.
 */
export function ServerBanner({
  language,
  place,
  offersVault = false,
  hasAccounts = false,
  onVault,
  onPhone,
}: {
  language: Language;
  place: Banner['place'];
  offersVault?: boolean;
  /**
   * Any accounts here. The backup banner waits for one: a copy of nothing is
   * nothing to sell, and in October 2026 a third of those who opened its
   * paywall had no account at all (327 of 1,080), most gone in seconds.
   */
  hasAccounts?: boolean;
  onVault?: () => void;
  onPhone?: () => void;
}) {
  const t = createT(language);
  const hostVault = useHostVault();
  const current = useSyncExternalStore(subscribe, snapshot);
  const tracked = useRef<string | null>(null);
  const appearedAt = useRef(0);

  const decide = (d: BannerData | null): Banner | null => {
    if (!d || !d.local) return null;
    return pickBanner(d.banners, {
      place,
      language,
      offersBackup: offersCloudBackup(d.local) && hasAccounts,
      canBuy: !d.local.hasPro && !d.local.pending && d.local.buyable,
      offersVault: offersVault && !!onVault,
      offersPhone:
        hasAccounts &&
        !d.phoneMoved &&
        !!onPhone &&
        !!phoneAppUrl() &&
        // Not the free way to the same safety right after the paid one was weighed.
        !(d.backupLeftAt !== null && Date.now() - d.backupLeftAt < PHONE_QUIET_MS && Date.now() >= d.backupLeftAt),
      dismissed: d.dismissed,
    });
  };
  // Over the list a banner is there from the list's first frame or not at all
  // this time: one that came in later pushed the codes down under a reaching
  // cursor. What was in when this mounted is all it may show — it can still go
  // (closed, accounts moved), not arrive; a late one waits for the next opening.
  const [settled] = useState(() => (place === 'accounts' ? (decide(snapshot())?.id ?? null) : undefined));
  const decided = decide(current);
  const shown = settled !== undefined && decided?.id !== settled ? null : decided;
  const props = shown ? { id: shown.id, action: shown.action, place: shown.place } : null;

  useEffect(() => {
    if (props && tracked.current !== props.id) {
      tracked.current = props.id;
      appearedAt.current = Date.now();
      void track('banner_view', props);
    }
  }, [props?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!shown || !props) return null;

  // A click this soon was meant for the list (CLICK_GUARD_MS).
  const tooSoon = () => place === 'accounts' && Date.now() - appearedAt.current < CLICK_GUARD_MS;

  const open = async () => {
    if (tooSoon()) return;
    // On disk before anything opens: a popup is torn down as a tab takes focus.
    await track('banner_click', props);
    if (shown.action === 'url' && shown.url) {
      // Following the link is an answer too, as with the old promo card.
      await forget(shown.id);
      await syncFromWorker();
      void chrome.tabs.create({ url: shown.url });
      return;
    }
    if (shown.action === 'vault') {
      onVault?.();
      return;
    }
    if (shown.action === 'phone') {
      // Not closed by the click: it goes once the accounts are moved, or by its cross.
      onPhone?.();
      return;
    }
    if (shown.action === 'backup') {
      // The free trial's screen where there is one to offer (offerTrialOnTurnOn), the paywall otherwise.
      if ((await offerTrialOnTurnOn('banner')) !== null) return;
      void openPaywall({ trigger: 'backup_banner', banner: shown.id }).then(result => {
        if (result === 'activated' || result === 'checkout') wishCloudBackupSetup();
      });
      return;
    }
    void openPaywall({ trigger: 'banner', banner: shown.id });
  };

  const close = () => {
    if (tooSoon()) return;
    void track('banner_close', props);
    void forget(shown.id);
  };

  const Icon =
    shown.action === 'backup'
      ? Cloud
      : shown.action === 'paywall'
        ? Sparkles
        : shown.action === 'vault'
          ? Lock
          : shown.action === 'phone'
            ? Smartphone
            : ArrowUpRight;
  // The backup and vault banners without words of their own speak in the
  // shipped ones — the vault's are VaultPrompt's, already in every language.
  const shipped =
    shown.action === 'vault'
      ? { eyebrow: t('settings.sectionSecurity'), title: t('vault.prompt.title'), cta: t('vault.prompt.enable') }
      : { eyebrow: t('cloud.title'), title: t('paywall.backup.title'), cta: t('cloud.turnOn') };
  // On a phone a vault banner offers Face ID, whatever the server wrote for
  // the extension's password (utils/host-vault.ts).
  const own = shown.action === 'vault' && hostVault ? { eyebrow: shipped.eyebrow, ...hostVault.offerText() } : null;
  const eyebrow = own ? own.eyebrow : shown.text ? shown.text.eyebrow : shipped.eyebrow;
  const title = own ? own.title : shown.text ? shown.text.title : shipped.title;
  const cta = own ? own.cta : shown.text ? shown.text.cta : shipped.cta;

  return (
    <BannerCard
      icon={Icon}
      eyebrow={eyebrow}
      title={title}
      cta={cta}
      closeLabel={t('common.close')}
      accounts={place === 'accounts'}
      onOpen={() => void open()}
      onClose={close}
    />
  );
}

/** The blue card every banner is drawn as. */
function BannerCard({
  icon: Icon,
  eyebrow,
  title,
  cta,
  closeLabel,
  accounts,
  onOpen,
  onClose,
}: {
  icon: typeof Cloud;
  eyebrow?: string | null;
  title: string;
  cta: string;
  closeLabel: string;
  accounts: boolean;
  onOpen: () => void;
  onClose: () => void;
}) {
  return (
    <section
      aria-label={eyebrow ?? title}
      className={`relative overflow-hidden rounded-xl bg-gradient-to-br from-accent-600 to-accent-700 text-white shadow-sm${accounts ? ' mx-3 mt-3 mb-1' : ''}`}
    >
      {/* The icon again, large and faint, bleeding off the corner. */}
      <Icon size={96} strokeWidth={1.25} aria-hidden className="pointer-events-none absolute -bottom-6 -end-4 text-white/10" />
      <button
        type="button"
        onClick={onOpen}
        className="relative flex w-full items-center gap-3 p-3.5 pe-9 text-start focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-white"
      >
        <span className="flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full bg-white/15 ring-1 ring-white/25">
          <Icon size={20} aria-hidden />
        </span>
        <span className="min-w-0 flex-1">
          {eyebrow && <span className="block text-[11px] font-medium uppercase tracking-wide text-white/75">{eyebrow}</span>}
          <span className={`block text-sm font-semibold leading-snug${eyebrow ? ' mt-0.5' : ''}`}>{title}</span>
          <span className="mt-2 inline-flex items-center gap-0.5 rounded-full bg-white px-3 py-1 text-xs font-semibold text-accent-700">
            {cta}
            <ChevronRight size={14} aria-hidden className="rtl:rotate-180" />
          </span>
        </span>
      </button>
      <button
        type="button"
        onClick={onClose}
        aria-label={closeLabel}
        title={closeLabel}
        className="absolute end-2 top-2 rounded-full p-1 text-white/70 transition-colors hover:bg-white/15 hover:text-white"
      >
        <X size={14} aria-hidden />
      </button>
    </section>
  );
}
