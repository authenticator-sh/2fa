import { useEffect, useRef, useState } from 'react';
import { offerTrialOnTurnOn, trialOfferable } from '@/billing/backup-trial';
import { openPaywall } from '@/billing/bridge';
import { CLOUD_SYNC_STATUS_KEYS, onCloudSyncActivity, readCloudSyncStatus, type CloudSyncStatus } from '@/billing/cloud-backup';
import { createT, type Language } from '@/utils/i18n';
import { LapsedCloud, useTrialView } from '@/components/BackupTrialBits';
import { BackupTip, backupTipDone } from '@/components/BackupTip';
import { offersCloudBackup, useCloudBackupLocal, wishCloudBackupSetup, type LocalState } from '@/components/CloudBackupSettings';

/** Cloud sync's state, kept current — the header's cloud and the Settings line read the same. */
export function useCloudSyncStatus(): CloudSyncStatus {
  return useCloudSyncStatusRead() ?? { state: 'off' };
}

/** The same, null until it has been read once: the header draws nothing before it knows. */
function useCloudSyncStatusRead(): CloudSyncStatus | null {
  const [status, setStatus] = useState<CloudSyncStatus | null>(null);
  useEffect(() => {
    let alive = true;
    let generation = 0;
    const refresh = () => {
      const mine = ++generation;
      void readCloudSyncStatus().then(next => {
        if (alive && mine === generation) setStatus(next);
      });
    };
    refresh();
    const stopActivity = onCloudSyncActivity(refresh);
    const onChanged = (changes: Record<string, unknown>, area: string) => {
      if ((area === 'local' || area === 'sync') && CLOUD_SYNC_STATUS_KEYS.some(key => key in changes)) refresh();
    };
    chrome.storage?.onChanged?.addListener(onChanged);
    return () => {
      alive = false;
      stopActivity();
      chrome.storage?.onChanged?.removeListener(onChanged);
    };
  }, []);
  return status;
}

/**
 * Whether the header shows the orange cloud for a backup that is off
 * (policy ui.backup_icon): only with accounts to keep, and only where a click
 * can lead somewhere — something to buy, a free trial to take, or a license
 * or code here to set it up with. Also while a Checkout opened from here is
 * unpaid (owner, 2026-12-11): it is the way back to the purchase, and nothing
 * else in the list offers one.
 */
export function offCloudShown(local: LocalState, trialHere: boolean, hasAccounts: boolean): boolean {
  if (!local.offIcon || !hasAccounts) return false;
  return offersCloudBackup(local) || buyingNow(local) || trialHere || !!local.entitlement || local.code.kind !== 'none';
}

/** A Checkout opened from here and not yet paid, with nothing bought: the paywall is the way back. */
const buyingNow = (local: LocalState): boolean => local.pending && !local.hasPro && !local.entitlement && local.code.kind === 'none' && local.buyable;

/** Whether a free trial of the backup would open from here now (backup-trial.ts), kept current with the backup's state. */
function useTrialHere(local: LocalState | null): boolean {
  const [here, setHere] = useState(false);
  useEffect(() => {
    if (!local) return;
    let alive = true;
    void trialOfferable()
      .catch(() => false)
      .then(next => {
        if (alive) setHere(next);
      });
    return () => {
      alive = false;
    };
  }, [local]);
  return here;
}

/**
 * The cloud in the header, the way Google Authenticator shows its synced
 * cloud. While cloud backup is on here: green — a tick when this device and
 * the other devices agree, a pulse while it is reading or sending — or orange
 * with an exclamation mark when the last attempt failed or the code has to be
 * typed again; a click opens Settings at cloud backup, where the reason and
 * "Sync now" are. While it is off: orange and crossed out where the server
 * asks for it (offCloudShown), and a click turns it on — the free trial's
 * screen where there is one, else the backup paywall, else Settings with the
 * license's setup. A free trial's copy that stopped is crossed out too
 * (BackupTrialBits), and turns it on again.
 *
 * Read again on every change of what it depends on (CLOUD_SYNC_STATUS_KEYS)
 * and when a sync starts or ends in this page; nothing on a timer.
 */
/** How long "no cloud" must hold before the header gives the theme button its place back. */
const OFF_SETTLE_MS = 600;

export function CloudSyncIndicator({
  language,
  onOpen,
  hasAccounts,
  accountCount = 0,
  tipAllowed = false,
  onShown,
  expected = false,
}: {
  language: Language;
  onOpen: () => void;
  hasAccounts: boolean;
  /** For the bubble under the orange cloud (BackupTip), which names the count from 11 on. */
  accountCount?: number;
  /** The list is what is on screen — no Settings, paywall or setup over it: the bubble may show. */
  tipAllowed?: boolean;
  /** Whether a cloud is drawn: the header gives up the theme button for it. */
  onShown?: (shown: boolean) => void;
  /** Drawn the last time the popup was open: its place is kept while the state is read. */
  expected?: boolean;
}) {
  const t = createT(language);
  const offButton = useRef<HTMLButtonElement>(null);
  const read = useCloudSyncStatusRead();
  const trial = useTrialView();
  const [local] = useCloudBackupLocal();
  const trialHere = useTrialHere(local);
  const lapsed = trial.phase.kind === 'lapsed' && !!trial.words;
  const offShown = !!local && offCloudShown(local, trialHere, hasAccounts);
  // Nothing until the state is known: an orange cloud for a moment before the
  // green one would say the backup is off when it is on.
  const shown = read !== null && (read.state !== 'off' || lapsed || offShown);
  // A cloud is told at once; its absence only once it has held a moment — the
  // reads behind it (status, the backup's local state, the trial, the
  // accounts) land one after another, and each "not yet" would hand the theme
  // button the place for a frame, the bell jumping each time.
  const [settledOff, setSettledOff] = useState(false);
  useEffect(() => {
    if (shown) {
      setSettledOff(false);
      onShown?.(true);
      return;
    }
    const timer = setTimeout(() => {
      setSettledOff(true);
      onShown?.(false);
    }, OFF_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [shown, onShown]);
  // Its place, empty, while it is expected and not yet known.
  const placeholder =
    expected && !settledOff ? (
      <span aria-hidden className="p-1.5">
        <svg width={18} height={18} />
      </span>
    ) : null;
  if (read === null) return placeholder;
  const status = read;
  if (status.state === 'off') {
    if (lapsed) return <LapsedCloud language={language} view={trial} />;
    if (!local || !offShown) return placeholder;
    const turnOn = async () => {
      // Found by itself: the bubble has nothing left to say.
      void backupTipDone();
      // Something to buy (again, after a Checkout left unpaid), or a trial to take: as Settings' "Turn on" does.
      if (offersCloudBackup(local) || buyingNow(local) || trialHere) {
        if ((await offerTrialOnTurnOn('header')) !== null) return;
        const result = await openPaywall({ trigger: 'backup_header' });
        // Pro is in: the setup opens by itself in Settings — now, for a key
        // typed in; for a Checkout tab, whenever Settings is next opened.
        if (result === 'activated' || result === 'checkout') wishCloudBackupSetup();
        if (result === 'activated') onOpen();
        return;
      }
      // A license or a code here: its setup is in Settings.
      onOpen();
    };
    const label = t('cloudSync.off');
    return (
      <>
        <button
          ref={offButton}
          type="button"
          onClick={() => void turnOn()}
          className="p-1.5 rounded-lg transition-colors hover:bg-gray-100 dark:hover:bg-dark-700"
          title={label}
          aria-label={label}
          data-sync-state="off"
        >
          <OffCloudMark />
        </button>
        {local.offTip && tipAllowed && hasAccounts && (
          <BackupTip language={language} anchor={offButton} accounts={accountCount} onTurnOn={() => void turnOn()} />
        )}
      </>
    );
  }

  let label: string;
  if (status.state === 'syncing') label = t('cloudSync.syncing');
  else if (status.state === 'error') label = t('cloudSync.problem');
  else if (status.at === null) label = t('cloudSync.synced');
  else {
    const old = Date.now() - status.at > 86_400_000;
    const time = new Intl.DateTimeFormat(language, old ? { dateStyle: 'medium', timeStyle: 'short' } : { timeStyle: 'short' }).format(new Date(status.at));
    label = `${t('cloudSync.synced')} · ${time}`;
  }

  return (
    <button
      type="button"
      onClick={onOpen}
      className="p-1.5 rounded-lg transition-colors hover:bg-gray-100 dark:hover:bg-dark-700"
      title={label}
      aria-label={label}
      data-sync-state={status.state}
    >
      <CloudMark state={status.state} />
    </button>
  );
}

/**
 * Lucide's cloud, drawn with what it says inside — this lucide has no cloud-check.
 *
 * Drawn a little over the box, with the stroke thinned back to match. The
 * cloud is as wide as the help icon's circle but flat, so at nine tenths
 * (until 2026-12-08) it read as the one small icon in the header row; at
 * full size and a touch more it carries the same weight as its neighbours.
 */
const CLOUD_SCALE = 1.05;
function CloudMark({ state }: { state: 'ok' | 'syncing' | 'error' }) {
  // On is green, a pulse while it moves; a problem is orange, like a backup that is off.
  const tone =
    state === 'error'
      ? 'text-amber-500 dark:text-amber-400'
      : state === 'syncing'
        ? 'text-emerald-600 dark:text-emerald-400 animate-pulse'
        : 'text-emerald-600 dark:text-emerald-400';
  return (
    <svg
      width={18}
      height={18}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={tone}
      aria-hidden="true"
    >
      <g transform={`translate(12 12) scale(${CLOUD_SCALE}) translate(-12 -12)`} strokeWidth={2 / CLOUD_SCALE}>
        <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />
        {state === 'ok' && <path d="m8.5 13 2.5 2.5 4.5-4.5" />}
        {state === 'error' && (
          <>
            <path d="M12 9.5v3" />
            <path d="M12 15.5h.01" />
          </>
        )}
        {state === 'syncing' && (
          <>
            <path d="M12 16v-5.5" />
            <path d="m9.5 13 2.5-2.5 2.5 2.5" />
          </>
        )}
      </g>
    </svg>
  );
}

/** Lucide's cloud-off, orange: no copy of the accounts anywhere but here. The same mark as a stopped trial's (BackupTrialBits). */
function OffCloudMark() {
  return (
    <svg
      width={18}
      height={18}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="text-amber-500 dark:text-amber-400"
      aria-hidden="true"
    >
      <path d="m2 2 20 20" />
      <path d="M5.782 5.782A7 7 0 0 0 9 19h8.5a4.5 4.5 0 0 0 1.307-.193" />
      <path d="M21.532 16.5A4.5 4.5 0 0 0 17.5 10h-1.79A7.008 7.008 0 0 0 10 5.07" />
    </svg>
  );
}
