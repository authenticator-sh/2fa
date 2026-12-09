import { lazy, Suspense, useEffect, useState } from 'react';
import type { Language } from '@/utils/i18n';
import { subscribeBackupOffer, type BackupOfferRequest } from '@/billing/bridge';

// Loaded when first asked for, like the paywall: most opens never show it.
const BackupTrialOffer = lazy(() => import('./BackupTrialOffer'));

/** Draws the free cloud backup trial's offer when one is asked for (openBackupOffer). */
export function BackupOfferHost({ language }: { language: Language }) {
  const [request, setRequest] = useState<BackupOfferRequest | null>(null);
  useEffect(() => subscribeBackupOffer(setRequest), []);
  if (!request) return null;
  return (
    <Suspense fallback={<div className="fixed inset-0 z-[60] bg-white dark:bg-neutral-950" />}>
      <BackupTrialOffer key={request.id} language={language} request={request} />
    </Suspense>
  );
}
