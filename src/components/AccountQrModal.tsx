import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Info } from 'lucide-react';
import { ModalHeader } from './ModalHeader';
import type { Account } from '@/types';
import { accountLabel } from '@/utils/account-label';
import { createT, type Language } from '@/utils/i18n';
import { accountOddity, buildAccountCode } from '@/utils/transfer-qr';
import { drawQR, type QRDrawing } from '@/utils/qr-encode';

interface AccountQrModalProps {
  account: Account;
  language: Language;
  onClose: () => void;
}

/**
 * One account's QR code: the code its service showed once, shown again.
 *
 * For adding the account to another authenticator for good — a second phone,
 * a password manager. Add to phone (TransferModal) moves the lot in Google
 * Authenticator's export format; this is a single otpauth:// code, which is
 * what every authenticator reads. Share (ShareModal) is the opposite job:
 * codes for an hour, and the key stays here.
 *
 * Asked for by name ("Show QR code"), so the code is on the screen at once,
 * with what it gives away said under it. The key is already one click away in
 * Edit, behind the same lock.
 *
 * Nothing is written or sent anywhere: the code exists only on this screen.
 */
export function AccountQrModal({ account, language, onClose }: AccountQrModalProps) {
  const t = createT(language);
  const code = useMemo(() => buildAccountCode(account), [account]);
  const oddity = useMemo(() => accountOddity(account), [account]);
  const [qr, setQr] = useState<QRDrawing | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!code) return;
    let alive = true;
    // Level M, not the batch's L: one account is a short text, and the
    // sturdier code costs it nothing a phone would notice.
    drawQR(code.text, 'M')
      .then(drawing => alive && setQr(drawing))
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, [code]);

  return (
    <div
      className="fixed inset-0 z-50 flex flex-col bg-gray-50 dark:bg-dark-800 anim-sheet"
      role="dialog"
      aria-modal="true"
      aria-label={t('transfer.oneTitle')}
      data-testid="account-qr"
    >
      <ModalHeader title={t('transfer.oneTitle')} back={t('common.back')} onBack={onClose} />

      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-md p-4">
          {!code || failed ? (
            <p className="text-sm text-red-600 dark:text-red-400">
              {code ? t('transfer.failed') : t('transfer.skipped', accountLabel(account))}
            </p>
          ) : (
            <div className="space-y-3">
              <p className="truncate text-center text-sm font-medium text-gray-900 dark:text-gray-100">
                {accountLabel(account)}
              </p>

              {/* A white field in both themes, as every other code here:
                  cameras read an inverted code far less reliably. */}
              <div className="mx-auto w-full max-w-[260px] rounded-lg bg-white p-3">
                {qr ? (
                  <svg
                    viewBox={`0 0 ${qr.size} ${qr.size}`}
                    shapeRendering="crispEdges"
                    className="block h-auto w-full text-black"
                    role="img"
                    aria-label={t('transfer.oneTitle')}
                    data-testid="account-qr-code"
                  >
                    <path d={qr.path} fill="currentColor" />
                  </svg>
                ) : (
                  <div className="aspect-square w-full" />
                )}
              </div>

              <p className="text-center text-xs leading-relaxed text-gray-600 dark:text-gray-400">{t('transfer.oneScan')}</p>

              <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs leading-relaxed text-amber-900 dark:border-amber-900/40 dark:bg-amber-900/20 dark:text-amber-200">
                <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
                <span>{t('transfer.oneCaution')}</span>
              </div>

              {oddity && (
                <div
                  data-testid="account-qr-note"
                  className="flex items-start gap-2 rounded-lg border border-gray-200 bg-white p-3 text-xs leading-relaxed text-gray-600 dark:border-dark-600 dark:bg-dark-900 dark:text-gray-400"
                >
                  <Info size={14} className="mt-0.5 flex-shrink-0" />
                  <span>{oddity === 'steam' ? t('transfer.oneSteam') : t('transfer.oneOdd')}</span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      <div className="flex-shrink-0 border-t border-gray-200 bg-white p-3 dark:border-dark-700 dark:bg-dark-900">
        <div className="mx-auto flex w-full max-w-md">
          <button
            type="button"
            onClick={onClose}
            className="flex flex-1 items-center justify-center rounded-lg bg-accent-600 py-2.5 text-sm font-medium text-white transition-colors hover:bg-accent-700"
          >
            {t('transfer.done')}
          </button>
        </div>
      </div>
    </div>
  );
}
