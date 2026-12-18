import { useState, useRef, useEffect, useId } from 'react';
import { Upload, Monitor, Loader2, Camera, ChevronDown, KeyRound, Smartphone, Globe, Clock } from 'lucide-react';
import { QR_ANSWER_ROW, QrAnswerFold } from './QrAnswerRow';
import type { Account } from '@/types';
import { validateSecret, cleanSecret, secretProblem, secretCharsKind, isUsableSecret } from '@/utils/totp';
import { parseQRCode, parseOTPAuthURL, generateRandomColor, qrFailureKey, qrFailureKind, qrFailureMessage, UnsupportedOTPTypeError } from '@/utils/qr-parser';
import { saveErrorMessage } from '@/utils/save-error';
import { captureCurrentTab } from '@/utils/screen-capture';
import { decodeQrFromImage } from '@/utils/qr-decode';
import { ModalHeader } from './ModalHeader';
import { GroupInput } from './GroupInput';
import { createT, type Language } from '@/utils/i18n';
import { reasonOfKey, reportAddCancel, reportAddFail, reportAddStep } from '@/billing/onboarding';
import { linkDropsParameters, otpauthLinksIn, settlePastedLink } from '@/utils/uri-import';
import { steamSecretToBase32 } from '@/utils/import-formats';

/** The longest period codes are generated for (totp.ts safePeriod, qr-parser.ts). */
const MAX_PERIOD_SECONDS = 3600;

interface AddAccountModalProps {
  onClose: () => void;
  /**
   * `batch` says which code of a split Google Authenticator export this was, so
   * the parent can tell the user there are more to scan. The modal closes on
   * success, so it cannot say so itself.
   */
  onAdd: (
    account: Account | Account[],
    batch?: { index: number; total: number },
    /** Entries in a migration code that could not be added (HOTP, damaged). */
    unsupported?: number,
    /** How a single account came in: typed into the form, or read from a QR code. */
    via?: 'form' | 'qr'
  ) => Promise<boolean | void>;
  language: Language;
  /** Existing group names, offered as suggestions — the field stays free text. */
  groups?: string[];
  /** Group to prefill, so adding from inside a filtered list lands in it. */
  defaultGroup?: string;
  /** The tab to open on. The first-run guide's "I have a secret key" asks for the form. */
  initialTab?: 'manual' | 'qr';
  /**
   * Scan the tab behind the popup as soon as the dialog opens: the first-run
   * guide's "Scan QR from screen" is that click already, and making the reader
   * find the same button again on a second screen lost half of them. A miss
   * leaves the dialog open on the QR tab with its error and every other way in.
   */
  scanScreen?: boolean;
  /**
   * Whether this tab can be scanned at all (pageWorthScanning). On the welcome
   * page or a chrome:// page the button could only fail, and it did for about 5
   * in 100 new installs: where to go instead takes its place.
   */
  canScanPage?: boolean;
  /**
   * The import and the paste box from Settings. Someone with accounts already
   * here who decides to bring the rest over from Proton, 2FAS or Aegis presses
   * "+" and found only a QR code and a form: the whole-file ways in were a
   * screen away, in Settings, where nobody went looking for them.
   */
  onImport?: () => void;
  onPasteLinks?: () => void;
}

/** Every text field on this form. */
const FIELD =
  'w-full rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 outline-none transition-all placeholder-gray-400 focus:border-accent-500 focus:ring-2 focus:ring-accent-500/20 dark:border-dark-600 dark:bg-dark-900 dark:text-gray-100 dark:placeholder-gray-500';

export function AddAccountModal({ onClose, onAdd, language, groups = [], defaultGroup = '', initialTab = 'qr', scanScreen = false, canScanPage = true, onImport, onPasteLinks }: AddAccountModalProps) {
  const t = createT(language);
  const ids = useId();
  const [tab, setTab] = useState<'manual' | 'qr'>(initialTab);
  const [name, setName] = useState('');
  const [issuer, setIssuer] = useState('');
  const [group, setGroup] = useState(defaultGroup);
  const [secret, setSecret] = useState('');
  const [algorithm, setAlgorithm] = useState<'SHA1' | 'SHA256' | 'SHA512'>('SHA1');
  const [digits, setDigits] = useState<number>(6);
  const [period, setPeriod] = useState(30);
  const [codeType, setCodeType] = useState<'totp' | 'steam'>('totp');
  const [error, setError] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  // Folded away by default. Someone pasting a key they already have does not
  // need four lines telling them where to get one, and open by default it
  // pushed the Add button off the bottom of the modal.
  const [showKeyHelp, setShowKeyHelp] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [scanning, setScanning] = useState(false);
  /**
   * An image being read and saved, from any of the three ways in — the file
   * picker, a drop, a screenshot.
   *
   * They had no guard in common: dropping a second image while the first was
   * still being decoded, or choosing a file during a screen scan, ran two
   * imports side by side, and the one that finished last closed the screen on
   * the other's error. The ref answers at once; the state disables the buttons.
   */
  const reading = useRef(false);
  const [busyReading, setBusyReading] = useState(false);
  /** A save in flight — the form stays open and the button stays busy. */
  const [saving, setSaving] = useState(false);
  const errorRef = useRef<HTMLDivElement>(null);
  /**
   * The screen scan found no code, or could not read the page. Most who get
   * here pressed "Scan QR on this page" on the first-run screen over a page
   * with no code on it (1.15.1, 22–26 Oct 2026: 1,182 of 1,602). About 70 % of
   * new installs do go on to add an account (by client_ts: the "one in five"
   * once written here compared arrival times, and events arrive in batches),
   * many only after pressing the same button again. So the error names the
   * miss and the answers say what to do, including the two a beginner needs:
   * the code is on a site, or there is no code yet.
   */
  const [missed, setMissed] = useState(false);

  // Reported for the admin's view of where adds go wrong (billing/onboarding.ts):
  // the tab shown, each way of reading a code, each refusal, and leaving.
  useEffect(() => {
    void reportAddStep(tab, 'open');
    // Once per opening; a tab change reports itself.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Shows a refusal and reports which one it was. */
  const fail = (flow: 'manual' | 'qr', key: Parameters<typeof t>[0], kind?: string, message?: string) => {
    setError(message ?? t(key));
    void reportAddFail(flow, reasonOfKey(key), kind);
  };

  /** The field a refusal is about: marked, and where the cursor goes. */
  const [badField, setBadField] = useState<'name' | 'secret' | null>(null);
  const pointAt = (field: 'name' | 'secret') => {
    setBadField(field);
    document.getElementById(`${ids}-${field}`)?.focus();
  };

  /** A save that threw: its own words on screen, only the fact in the report. */
  const failSave = (flow: 'manual' | 'qr', message: string) => {
    setError(message);
    void reportAddFail(flow, 'save_failed');
  };

  useEffect(() => {
    if (error && errorRef.current) {
      errorRef.current.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }
  }, [error]);

  // What the manual form's own field was set to.
  const typedGroup = group.trim() ? { group: group.trim() } : {};

  // The QR tab has no group field — a scan adds the accounts and closes the
  // modal in one click, so any field there would have to be filled before the
  // thing it applies to exists, and grouping is easy enough to do afterwards by
  // editing. What a scan does inherit is the group the list was filtered to:
  // scanning from inside "Work" and having the accounts land outside it looks
  // like the scan silently failed, because they are not in the visible list.
  const filteredGroup = defaultGroup.trim() ? { group: defaultGroup.trim() } : {};

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    setError('');

    // Said field by field, and the field pointed at: one sentence for "name
    // and secret are required" left the person to work out which of two boxes
    // it meant. A name left empty beside a filled-in issuer is not an error at
    // all — the issuer is the name.
    const accountName = name.trim() || issuer.trim();
    // Spaces alone are no key: cleanSecret drops them, and "only letters A–Z"
    // is no answer to an empty field.
    const secretGiven = cleanSecret(secret) !== '';
    if (!accountName || !secretGiven) {
      if (!accountName && !secretGiven) fail('manual', 'addAccount.errorNameRequired');
      else if (!secretGiven) fail('manual', 'addAccount.errorSecretMissing');
      else fail('manual', 'addAccount.errorNameMissing');
      pointAt(!secretGiven ? 'secret' : 'name');
      return;
    }

    // A Steam secret usually comes out of a Steam Desktop Authenticator
    // maFile, where `shared_secret` is Base64, not Base32. Converted here so
    // the user can paste what the file holds. Only for Steam: for TOTP a
    // Base64 guess that happens to decode is a key for a different account.
    let usableSecret = secret;
    if (codeType === 'steam') {
      usableSecret = steamSecretToBase32(secret) || secret;
    }

    if (!validateSecret(usableSecret)) {
      const problem = secretProblem(usableSecret);
      const kind = problem === 'chars' ? secretCharsKind(usableSecret) : undefined;
      fail(
        'manual',
        problem === 'code'
          ? 'addAccount.errorSecretIsCode'
          : problem === 'short'
            ? 'addAccount.errorSecretShort'
            : kind === 'link_web'
              // A web address (72 people in 1.16.7's first five days): the
              // letters-and-digits sentence told them nothing about where the
              // key is.
              ? 'addAccount.errorSecretWebLink'
              : problem === 'chars'
                ? 'addAccount.errorSecretChars'
                : 'addAccount.errorInvalidSecret',
        kind
      );
      pointAt('secret');
      return;
    }

    // Emptying the number field gives parseInt('') === NaN, which saved an
    // account whose code never changes and never works. Nothing downstream can
    // recover from it, so it is caught here. So is a period over an hour:
    // generation only honours 1–3600 seconds and quietly used 30 for anything
    // else, so 7200 was saved and every code was wrong (audit 2026-11-25).
    if (!Number.isInteger(period) || period < 1 || period > MAX_PERIOD_SECONDS) {
      fail('manual', 'addAccount.errorInvalidPeriod');
      return;
    }

    const account: Account = codeType === 'steam'
      ? {
          id: Date.now().toString() + Math.random().toString(36).substring(7),
          name: accountName,
          issuer: issuer || 'Steam',
          secret: cleanSecret(usableSecret),
          algorithm: 'SHA1',
          digits: 5,
          period: 30,
          type: 'steam',
          createdAt: Date.now(),
          color: generateRandomColor(),
          ...typedGroup,
        }
      : {
          id: Date.now().toString() + Math.random().toString(36).substring(7),
          name: accountName,
          issuer: issuer || accountName,
          secret: cleanSecret(usableSecret),
          algorithm,
          digits,
          period,
          createdAt: Date.now(),
          color: generateRandomColor(),
          ...typedGroup,
        };

    // Awaited, and its failure shown.
    //
    // This was `onAdd(account); onClose();` — the promise dropped on the floor
    // and the modal closed regardless. A vault that locked while the form was
    // open, a storage write refused by quota, a concurrent write: every one of
    // them ended with the modal gone, no message, and nothing saved. The user
    // had just typed a seed off an enrolment page that only shows it once. The
    // QR branch of this same component has always awaited inside a try/catch;
    // only the hand-typed path did not.
    setSaving(true);
    try {
      // False: the free limit stopped it and the paywall was closed without
      // Pro. The screen stays, with what was typed, for after the upgrade.
      if ((await onAdd(account)) === false) return;
      onClose();
    } catch (err) {
      console.error('Could not save the account:', err);
      fail('manual', 'addAccount.errorSaveFailed');
    } finally {
      setSaving(false);
    }
  };

  const handleClose = () => {
    void reportAddCancel(tab, 'closed');
    onClose();
  };

  /**
   * The secret field also accepts a whole otpauth:// link.
   *
   * Someone holding one link opens "Add account", and until now the only thing
   * here was a form asking for the pieces separately — so they took the URL
   * apart by hand to fill it in. The parser that reads QR codes reads exactly
   * this string; the field just had to offer it. Anything that is not a link
   * stays a secret, as before.
   */
  const handleSecretChange = (value: string) => {
    setSecret(value);
    // Found anywhere in what was pasted, not only at its start: a link copied
    // with the quotes and comma of a JSON export, or with a label before it,
    // used to stay in the field as a key that could only be refused.
    const links = otpauthLinksIn(value);
    if (links.length === 0) return;

    // One form holds one account. A migration link holds however many the user
    // exported, and several links are several accounts, so saying where they go
    // is more use than failing quietly.
    if (links.length > 1 || /^otpauth-migration:\/\//i.test(links[0])) {
      fail('manual', 'addAccount.pastedMigration', links.length > 1 ? 'several' : undefined);
      return;
    }

    // From where the link starts — a label or a quote before it is not part
    // of it — read as settlePastedLink decides: whole, or without a note typed
    // after its last value. A note glued onto a key that came last made wrong
    // codes; cutting at the first space made wrong codes of a key written in
    // groups. When the two readings are two plausible keys, nothing is
    // guessed: the user is asked for the link on its own (audit 2026-11-25).
    const trimmed = value.trim();
    const fromStart = trimmed.slice(Math.max(0, trimmed.search(/otpauth:\/\//i)));
    // And up to a quote or bracket of the text around it (a JSON export's
    // `",`): a real link never holds one unencoded, while a space it may.
    const wrapEnd = fromStart.search(/["<>`]/);
    const fromLink = wrapEnd === -1 ? fromStart : fromStart.slice(0, wrapEnd);
    const settled = settlePastedLink(fromLink);
    if (settled === null) {
      fail('manual', 'addAccount.pastedLinkUnclear');
      return;
    }
    // Then the link as the search found it, ended at a quote or bracket of the
    // text around it — but not when a raw space inside a value cut it short:
    // that reading would quietly put 6 digits and 30 seconds in place of what
    // the link said.
    const candidates = [settled];
    if (links[0] !== settled && !linkDropsParameters(fromLink, links[0])) candidates.push(links[0]);

    try {
      let parsed: ReturnType<typeof parseOTPAuthURL> = null;
      let refused: UnsupportedOTPTypeError | null = null;
      for (const candidate of candidates) {
        let reading: ReturnType<typeof parseOTPAuthURL> = null;
        try {
          reading = parseOTPAuthURL(candidate);
        } catch (error) {
          if (!(error instanceof UnsupportedOTPTypeError)) throw error;
          refused ??= error;
        }
        if (!reading) continue;
        parsed ??= reading;
        // A reading with a key that cannot make codes — the quote of a JSON
        // export still on its end — gives way to the next one.
        if (isUsableSecret(reading.secret)) {
          parsed = reading;
          break;
        }
      }
      if (!parsed && refused) throw refused;
      if (!parsed) return;
      setName(parsed.name);
      // "Unknown" is what the parser invents for a link with no issuer at all;
      // it is not a name to put in front of the user as if they had typed it.
      setIssuer(parsed.issuer === 'Unknown' ? '' : parsed.issuer);
      setSecret(parsed.secret);
      setError('');
      if (parsed.type === 'steam') {
        // Opened for the same reason as below: the code type just changed.
        setCodeType('steam');
        setShowAdvanced(true);
        return;
      }
      setCodeType('totp');
      setAlgorithm(parsed.algorithm);
      setDigits(parsed.digits);
      setPeriod(parsed.period);
      // Opened, not applied silently: a link carrying 8 digits or a 60-second
      // period has just changed settings the user never touched, and finding
      // that out later — from codes that do not work — is worse than seeing it.
      if (parsed.algorithm !== 'SHA1' || parsed.digits !== 6 || parsed.period !== 30) {
        setShowAdvanced(true);
      }
    } catch (error) {
      // Understood and refused, not unreadable: say which refusal it was.
      if (error instanceof UnsupportedOTPTypeError) fail('manual', qrFailureKey(links[0], error));
    }
  };

  const handleTabChange = (newTab: 'manual' | 'qr') => {
    if (newTab !== tab) void reportAddStep(newTab, 'open');
    setTab(newTab);
    setError('');
    setMissed(false);
  };

  const openCameraPage = (step: string) => {
    void reportAddStep('qr', step);
    chrome.tabs.create({ url: chrome.runtime.getURL('scan.html') });
  };

  const processQRFile = async (file: File, source: 'file' | 'screen' = 'file') => {
    try {
      setError('');
      setMissed(false);
      const result = await decodeQrFromImage(file);

      if (!result) {
        // The capture is of the tab this popup sits over, and most of the
        // empty ones were taken with no code on it: that is a different
        // instruction from "try a clearer picture".
        fail('qr', source === 'screen' ? 'addAccount.errorNoQrScreen' : 'addAccount.errorNoQr');
        if (source === 'screen') setMissed(true);
        return;
      }

      const parsed = parseQRCode(result);
      if (parsed) {
        // Parsed QR data contains the secret; not logged.

        // Every migration code goes this way, even one with a single usable
        // account: the single-account path below drops the batch position and
        // the skipped count, so "code 1 of 2" with its HOTP entries filtered out
        // said only "Account added" and the user stopped scanning.
        if (parsed.type === 'migration') {
          // Prepare all accounts from migration
          const accountsToAdd: Account[] = parsed.accounts.map((accountData, index) => ({
            id: Date.now().toString() + index + Math.random().toString(36).substring(7),
            name: accountData.name,
            issuer: accountData.issuer,
            secret: cleanSecret(accountData.secret),
            algorithm: accountData.algorithm,
            digits: accountData.digits,
            period: accountData.period,
            ...(accountData.type ? { type: accountData.type } : {}),
            createdAt: Date.now() + index,
            color: generateRandomColor(),
            ...filteredGroup,
          }));

          // Add all accounts through onAdd to ensure state updates
          try {
            if ((await onAdd(accountsToAdd, parsed.batch, parsed.skipped ?? 0)) === false) return;
          } catch (err) {
            console.error('Could not save the scanned accounts:', err);
            failSave('qr', saveErrorMessage(err, t));
            return;
          }
          console.log(`Successfully added ${accountsToAdd.length} accounts from migration`);
          onClose();
          return;
        }

        // Handle single account (either from regular URL or single migration entry)
        const accountData = parsed.accounts[0];
        const account: Account = {
          id: Date.now().toString() + Math.random().toString(36).substring(7),
          name: accountData.name,
          issuer: accountData.issuer,
          secret: cleanSecret(accountData.secret),
          algorithm: accountData.algorithm,
          digits: accountData.digits,
          period: accountData.period,
          ...(accountData.type ? { type: accountData.type } : {}),
          createdAt: Date.now(),
          color: generateRandomColor(),
          ...filteredGroup,
        };
        try {
          if ((await onAdd(account, undefined, undefined, 'qr')) === false) return;
        } catch (err) {
          console.error('Could not save the scanned account:', err);
          failSave('qr', saveErrorMessage(err, t));
          return;
        }
        onClose();
      } else {
        // The scanned text is never shown. A QR that failed to parse is still
        // a QR somebody pointed at their secrets: a migration payload that
        // could not be read is base64 of real seeds, and an otpauth:// link
        // whose secret we rejected carries that secret in the query string.
        // Printing the first hundred characters put both on screen, in the one
        // flow people screen-share and screenshot for support. It also handed
        // a crafted code a hundred characters of attacker-chosen text inside
        // the extension's own chrome.
        console.error('Failed to parse QR code (content withheld)');
        // Ours but unreadable says so; "invalid QR" is for everything else.
        fail('qr', qrFailureKey(result), qrFailureKind(result), qrFailureMessage(t, result, qrFailureKey(result)));
      }
    } catch (err) {
      console.error('QR scan error:', err);
      if (err instanceof UnsupportedOTPTypeError) {
        fail('qr', qrFailureKey('', err));
        return;
      }
      // Only decoding is left in this try — saving has its own — so this is an
      // image that could not be read, not a reason to print its internals.
      fail('qr', 'addAccount.errorInvalidQR');
    }
  };

  /** Run one image import at a time; a second request while one runs is dropped. */
  const readExclusively = async (work: () => Promise<void>) => {
    if (reading.current) return;
    reading.current = true;
    setBusyReading(true);
    try {
      await work();
    } finally {
      reading.current = false;
      setBusyReading(false);
    }
  };

  const handleQRUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const input = e.target;
    const file = input.files?.[0];
    // Cleared straight away: a file input fires no change for the file it
    // already holds, so choosing the same image again — after fixing the
    // reason it failed, or after "no QR found" on a photo worth a second try —
    // did nothing at all.
    input.value = '';
    if (!file) return;
    void reportAddStep('qr', 'image');
    await readExclusively(() => processQRFile(file));
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);

    const file = e.dataTransfer.files?.[0];
    if (file && file.type.startsWith('image/')) {
      void reportAddStep('qr', 'drop');
      await readExclusively(() => processQRFile(file));
    } else {
      fail('qr', 'addAccount.errorDropImage');
    }
  };


  const handleScanFromScreen = () =>
    readExclusively(async () => {
      try {
        setError('');
        setScanning(true);
        void reportAddStep('qr', 'screen');
        const dataUrl = await captureCurrentTab();

        // Convert the captured data URL into a File for the QR decoder.
        const response = await fetch(dataUrl);
        const blob = await response.blob();
        const file = new File([blob], 'screenshot.png', { type: 'image/png' });

        await processQRFile(file, 'screen');
      } catch (err) {
        console.error('Screen scan failed:', err);
        // Two refusals, two instructions. No activeTab for that tab — the
        // extension was not opened from its icon there: the welcome page opened
        // it, or a side panel or window outlived the tab it was opened on. Or
        // a restricted page (chrome://, Web Store, PDFs, other extensions).
        // Either beats the raw system error, which reads as "it just broke".
        const noAccess = /activeTab|all_urls|permission/i.test(err instanceof Error ? err.message : String(err));
        fail('qr', noAccess ? 'addAccount.errorNoAccess' : 'addAccount.errorScreenHint');
        setMissed(true);
      } finally {
        setScanning(false);
      }
    });

  // Once per opening, held by a ref: a second capture would be a second
  // screenshot of the page nobody asked for.
  const scannedOnOpen = useRef(false);
  useEffect(() => {
    if (!scanScreen || scannedOnOpen.current) return;
    scannedOnOpen.current = true;
    void handleScanFromScreen();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Prevent default drag behavior on the entire modal to avoid browser opening the file
  const handleModalDragOver = (e: React.DragEvent) => {
    e.preventDefault();
  };

  const handleModalDrop = (e: React.DragEvent) => {
    e.preventDefault();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col bg-gray-50 dark:bg-dark-800 anim-sheet"
      role="dialog"
      aria-modal="true"
      aria-label={t('addAccount.title')}
      onDragOver={handleModalDragOver}
      onDrop={handleModalDrop}
    >
      <ModalHeader title={t('addAccount.title')} back={t('common.back')} onBack={handleClose} />

      {/* max-w-md so the form does not stretch into a wide window or side
          panel; in the popup it simply fills it. */}
      <div className="flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-md p-4">
          {/* The same segmented control Settings uses for view mode and popup
              size, only full width: a solid blue tab competed with the blue
              Add button for the eye, and this is a switch, not the action. */}
          <div className="mb-4 flex rounded-lg bg-gray-200 p-0.5 dark:bg-dark-600">
            {([['manual', 'addAccount.manual'], ['qr', 'addAccount.qrCode']] as const).map(([id, key]) => (
              <button
                key={id}
                type="button"
                // A two-way switch rather than ARIA tabs: the panels are not
                // kept mounted side by side, and tab semantics promise arrow-key
                // navigation this control does not have. Pressed says which.
                aria-pressed={tab === id}
                onClick={() => handleTabChange(id)}
                className={`flex-1 rounded-md py-1.5 text-sm font-medium transition-colors ${
                  tab === id
                    ? 'bg-white text-gray-900 shadow-sm dark:bg-dark-800 dark:text-gray-100'
                    : 'text-gray-500 hover:text-gray-700 dark:text-gray-400 dark:hover:text-gray-200'
                }`}
              >
                {t(key)}
              </button>
            ))}
          </div>

          {tab === 'manual' ? (
            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label htmlFor={`${ids}-name`} className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                  {t('addAccount.accountName')}
                </label>
                <input
                  id={`${ids}-name`}
                  type="text" autoCorrect="off" autoComplete="off" spellCheck={false} autoCapitalize="none"
                  value={name}
                  onChange={(e) => {
                    setName(e.target.value);
                    if (badField === 'name') setBadField(null);
                  }}
                  placeholder={t('addAccount.accountNamePlaceholder')}
                  aria-invalid={badField === 'name' || undefined}
                  className={`${FIELD} ${badField === 'name' ? 'border-red-400 dark:border-red-500' : ''}`}
                />
              </div>

              <div>
                <label htmlFor={`${ids}-secret`} className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                  {t('addAccount.secretKeyNotCode')}
                </label>
                <input
                  id={`${ids}-secret`}
                  type="text" autoCorrect="off" autoComplete="off" spellCheck={false} autoCapitalize="characters"
                  value={secret}
                  onChange={(e) => {
                    handleSecretChange(e.target.value);
                    if (badField === 'secret') setBadField(null);
                  }}
                  placeholder={t('addAccount.secretKeyPlaceholder')}
                  aria-invalid={badField === 'secret' || undefined}
                  className={`${FIELD} font-mono placeholder:font-sans ${badField === 'secret' ? 'border-red-400 dark:border-red-500' : ''}`}
                />
                {/* The heading is the toggle, so the string is reused with its
                    trailing colon trimmed — in every language, rather than
                    twenty edited files. */}
                <button
                  type="button"
                  onClick={() => setShowKeyHelp(!showKeyHelp)}
                  className="mt-2 flex items-center gap-1 text-xs font-medium text-accent-600 dark:text-accent-400 transition-colors hover:text-accent-700 dark:hover:text-accent-300"
                >
                  <ChevronDown
                    size={13}
                    className={`transition-transform ${showKeyHelp ? 'rotate-180' : ''}`}
                  />
                  {t('addAccount.whereToFind').replace(/[:\uff1a]\s*$/, '')}
                </button>
                {showKeyHelp && (
                  <div className="mt-2 bg-blue-50 dark:bg-blue-900/20 rounded-lg p-3">
                    <ul className="text-xs text-blue-800 dark:text-blue-400 space-y-1 list-disc list-inside">
                      <li>{t('addAccount.tipCantScan')}</li>
                      <li>{t('addAccount.tipKeyExample')} <code className="bg-blue-100 dark:bg-blue-900/40 px-1 py-0.5 rounded">JBSWY3DPEHPK3PXP</code></li>
                      <li>{t('addAccount.tipKeyLength')}</li>
                      {/* The field parses a pasted link (handleSecretChange), and
                          nothing else on the form said so — people were taking
                          the link apart by hand to fill in the pieces. */}
                      <li>{t('addAccount.tipPasteLink')}</li>
                    </ul>
                  </div>
                )}
              </div>

              {/* Advanced Settings Toggle */}
              <div>
                {/* The same chevron as the help above it: two disclosures a
                    line apart drawn in two different ways read as two
                    different kinds of control. */}
                <button
                  type="button"
                  onClick={() => setShowAdvanced(!showAdvanced)}
                  className="flex items-center gap-1 text-xs font-medium text-gray-600 transition-colors hover:text-gray-900 dark:text-gray-400 dark:hover:text-gray-200"
                >
                  <ChevronDown
                    size={13}
                    className={`transition-transform ${showAdvanced ? 'rotate-180' : ''}`}
                  />
                  {t('addAccount.advanced')}
                </button>
              </div>

              {showAdvanced && (
                <div className="space-y-4 pt-2">
                  <div>
                    <label htmlFor={`${ids}-issuer`} className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                      {t('addAccount.issuer')}
                    </label>
                    <input
                      id={`${ids}-issuer`}
                      type="text" autoCorrect="off" autoComplete="off" spellCheck={false} autoCapitalize="none"
                      value={issuer}
                      onChange={(e) => setIssuer(e.target.value)}
                      placeholder={t('addAccount.issuerPlaceholder')}
                      className={FIELD}
                    />
                  </div>

                  <div>
                    <label htmlFor={`${ids}-type`} className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                      {t('addAccount.codeType')}
                    </label>
                    <select
                      id={`${ids}-type`}
                      value={codeType}
                      onChange={(e) => setCodeType(e.target.value as 'totp' | 'steam')}
                      className={FIELD}
                    >
                      <option value="totp">{t('addAccount.codeTypeTotp')}</option>
                      <option value="steam">{t('addAccount.codeTypeSteam')}</option>
                    </select>
                  </div>

                  {/* Steam fixes all three. Showing them would invite a change
                      that the generator then ignores. */}
                  {codeType === 'totp' && (
                  <div className="grid grid-cols-3 gap-3">
                  <div>
                    <label htmlFor={`${ids}-algorithm`} className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                      {t('addAccount.algorithm')}
                    </label>
                    <select
                      id={`${ids}-algorithm`}
                      value={algorithm}
                      onChange={(e) => setAlgorithm(e.target.value as any)}
                      className={FIELD}
                    >
                      <option value="SHA1">SHA1</option>
                      <option value="SHA256">SHA256</option>
                      <option value="SHA512">SHA512</option>
                    </select>
                  </div>

                  <div>
                    <label htmlFor={`${ids}-digits`} className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                      {t('addAccount.digits')}
                    </label>
                    <select
                      id={`${ids}-digits`}
                      value={digits}
                      onChange={(e) => setDigits(parseInt(e.target.value))}
                      className={FIELD}
                    >
                      <option value="6">6</option>
                      {digits !== 6 && digits !== 8 && <option value={digits}>{digits}</option>}
                      <option value="8">8</option>
                    </select>
                  </div>

                  <div>
                    <label htmlFor={`${ids}-period`} className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1.5">
                      {t('addAccount.period')}
                    </label>
                    <input
                      id={`${ids}-period`}
                      type="number"
                      min={1}
                      max={MAX_PERIOD_SECONDS}
                      value={period}
                      onChange={(e) => setPeriod(parseInt(e.target.value))}
                      className={FIELD}
                    />
                  </div>
                  </div>
                  )}
                </div>
              )}

              {/* Last field before the button: the only optional one on this
                  form, and an empty box above the name and the secret reads as
                  another thing that has to be filled in. */}
              <GroupInput
                inputId="add-account-group"
                value={group}
                onChange={setGroup}
                groups={groups}
                language={language}
              />

              {error && (
                <div ref={errorRef} role="alert" className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-3">
                  <p className="text-red-600 dark:text-red-400 text-sm">{error}</p>
                </div>
              )}

              <button
                type="submit"
                disabled={saving}
                className="w-full bg-accent-600 hover:bg-accent-700 disabled:opacity-60 text-white font-medium text-sm py-2.5 rounded-lg transition-colors flex items-center justify-center gap-2"
              >
                {saving && <Loader2 size={16} className="animate-spin" />}
                {t('addAccount.add')}
              </button>
            </form>
          ) : (
            <div className="space-y-3">

              {/* Drag and Drop Upload Area */}
              <div
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                className={`border-2 border-dashed rounded-lg p-4 text-center transition-all ${
                  isDragging
                    ? 'border-accent-500 bg-blue-50 dark:bg-blue-900/20'
                    : 'border-gray-300 dark:border-dark-500 hover:border-gray-400 dark:hover:border-dark-400'
                }`}
              >
                <Upload className="mx-auto mb-2 text-gray-500 dark:text-gray-400" size={28} />
                <p className="text-gray-600 dark:text-gray-300 text-sm mb-1 font-medium">
                  {isDragging ? t('addAccount.dragDropQR') : t('addAccount.uploadQR')}
                </p>
                <p className="text-gray-500 dark:text-gray-400 text-xs mb-2.5">
                  {t('addAccount.orClickToUpload')}
                </p>
                {/* A real button, not a styled span in a label: the input it
                    opens is display:none, so neither the input nor the label
                    could take focus and the only way to this — the way in for
                    anyone whose camera cannot read a code — was the mouse. */}
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/*"
                  onChange={handleQRUpload}
                  className="hidden"
                />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={busyReading}
                  className="inline-block disabled:opacity-60 bg-accent-600 hover:bg-accent-700 text-white font-medium text-sm py-1.5 px-5 rounded-lg transition-colors"
                >
                  {t('addAccount.chooseImage')}
                </button>
              </div>

              {/* Scan from screen */}
              {/* Two rules either side of the word rather than one rule under a
                  patch of background: the patch was the sheet's colour, and
                  showed as a box wherever the sheet's colour is another. */}
              <div className="flex items-center gap-3">
                <div className="flex-1 border-t border-gray-200 dark:border-dark-600"></div>
                <span className="text-xs text-gray-500 dark:text-gray-400">{t('accounts.or')}</span>
                <div className="flex-1 border-t border-gray-200 dark:border-dark-600"></div>
              </div>

              <button
                onClick={() => openCameraPage('camera_page')}
                className="w-full flex items-center justify-center gap-2 py-2 px-4 rounded-lg border border-gray-300 dark:border-dark-500 bg-white dark:bg-dark-700 hover:bg-gray-50 dark:hover:bg-dark-600 text-gray-700 dark:text-gray-200 font-medium text-sm transition-all"
              >
                <Camera size={16} />
                {t('addAccount.scanWithCamera')}
              </button>

              {canScanPage ? (
                <button
                  onClick={handleScanFromScreen}
                  disabled={scanning || busyReading}
                  className="w-full flex items-center justify-center gap-2 py-2 px-4 rounded-lg border border-gray-300 dark:border-dark-500 bg-white dark:bg-dark-700 hover:bg-gray-50 dark:hover:bg-dark-600 text-gray-700 dark:text-gray-200 font-medium text-sm transition-all disabled:opacity-50"
                >
                  {scanning ? (
                    <Loader2 size={16} className="animate-spin" />
                  ) : (
                    <Monitor size={16} />
                  )}
                  {t('addAccount.scanFromScreen')}
                </button>
              ) : (
                <p className="flex gap-2 px-1 text-xs leading-relaxed text-gray-600 dark:text-gray-300">
                  <Monitor size={16} className="shrink-0" />
                  {t('addAccount.scanPageHint')}
                </p>
              )}

              {/* Info */}
              <div className="bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg p-2">
                <p className="text-blue-700 dark:text-blue-300 text-xs">
                  <span className="font-semibold">{t('addAccount.tipLabel')}</span> {t('addAccount.tipScanInfo')}
                </p>
              </div>

              {/* Error Display. One block with what to do instead, so the
                  scroll that brings the error into view brings that too. */}
              {error && (
                <div ref={errorRef} className="space-y-2">
                  <div role="alert" className="bg-red-50 dark:bg-red-900/20 border border-red-200 dark:border-red-800 rounded-lg p-3">
                    <p className="text-red-600 dark:text-red-400 text-sm">{error}</p>
                  </div>
                  {missed && (
                    <>
                      <p className="pt-1 text-xs font-medium text-gray-600 dark:text-gray-300">{t('addAccount.missWhere')}</p>
                      <QrAnswerFold
                        icon={Globe}
                        label={t('addAccount.missSite')}
                        how={t('addAccount.missSiteHow')}
                        onOpen={() => void reportAddStep('qr', 'miss_site')}
                      />
                      <button onClick={() => openCameraPage('miss_camera')} className={QR_ANSWER_ROW}>
                        <Smartphone size={16} className="shrink-0" />
                        {t('addAccount.missPhone')}
                      </button>
                      <QrAnswerFold
                        icon={Clock}
                        label={t('addAccount.missNone')}
                        how={t('addAccount.missNoneHow')}
                        onOpen={() => void reportAddStep('qr', 'miss_none')}
                      />
                      <button
                        onClick={() => {
                          void reportAddStep('qr', 'miss_key');
                          handleTabChange('manual');
                        }}
                        className={QR_ANSWER_ROW}
                      >
                        <KeyRound size={16} className="shrink-0" />
                        {t('addAccount.missKey')}
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Under both tabs, and quiet: a whole app moved over is a different
              thing from the one account these tabs add, done once. */}
          {onImport && onPasteLinks && (
            <p className="mt-5 text-center text-xs text-gray-500 dark:text-gray-400">
              {t('addAccount.moving')}{' '}
              <button
                type="button"
                onClick={() => {
                  void reportAddStep(tab, 'to_import');
                  onImport();
                }}
                className="font-medium text-accent-600 hover:underline dark:text-accent-400"
              >
                {t('addAccount.importFile')}
              </button>
              <span aria-hidden> · </span>
              <button
                type="button"
                onClick={() => {
                  void reportAddStep(tab, 'to_paste');
                  onPasteLinks();
                }}
                className="font-medium text-accent-600 hover:underline dark:text-accent-400"
              >
                {t('import.paste')}
              </button>
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
