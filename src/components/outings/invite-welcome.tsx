'use client';

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronLeft, UserPlus, UserRound, LogIn, Server } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { RemoteJoinSheet, type RemoteJoinSource } from './remote-join-sheet';
import { dismissWelcome, isWelcomeHidden, loginNext, subscribeWelcome } from '@/lib/outings/invite-welcome';

/**
 * Welcome window of invitation links (#1881): shown to a signed-out visitor (conditions decided by the page,
 * `shouldShowWelcome`). Pure client logic: nothing is written on open (mail scanners open links).
 * `storageToken` = the key of the per-link memory of "Continue as a guest".
 */
export function InviteWelcome({ storageToken, source, nextPath, federated, canSignUp }: {
  storageToken: string;
  source: RemoteJoinSource;
  nextPath: string;
  federated: boolean;
  canSignUp: boolean;
}) {
  const t = useTranslations('inviteWelcome');
  const ref = useRef<HTMLDialogElement>(null);
  // Server snapshot = hidden: the window only appears after hydration, once the per-link memory is read.
  const hidden = useSyncExternalStore(subscribeWelcome, () => isWelcomeHidden(storageToken), () => true);
  const [away, setAway] = useState(false); // sheet of another server open
  const [step, setStep] = useState<'choice' | 'account'>('choice');
  const [remote, setRemote] = useState(false);
  const login = loginNext(nextPath);

  const open = !hidden && !away;
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  function guest() {
    dismissWelcome(storageToken);
  }

  function haveAccount() {
    if (federated) setStep('account');
    else location.assign(login);
  }

  return (
    <>
      <dialog
        ref={ref}
        aria-label={t('title')}
        // Escape / backdrop = same as "Continue as a guest".
        onCancel={(e) => { e.preventDefault(); guest(); }}
        className="m-0 mt-auto w-full max-w-none rounded-t-2xl border border-border bg-card p-4 pb-[calc(1rem+env(safe-area-inset-bottom))] text-card-foreground shadow-sheet backdrop:bg-scrim md:m-auto md:w-96 md:rounded-2xl md:floating"
        data-testid="invite-welcome"
      >
        {step === 'choice' ? (
          <div className="flex flex-col gap-3">
            <h2 className="text-heading text-balance">{t('title')}</h2>
            <Button type="button" size="lg" onClick={haveAccount} data-testid="welcome-have-account"><LogIn aria-hidden /> {t('haveAccount')}</Button>
            {canSignUp && <Button asChild size="lg" variant="secondary"><a href={login} data-testid="welcome-create">{<UserPlus aria-hidden />} {t('createAccount')}</a></Button>}
            <Button type="button" size="lg" variant="ghost" onClick={guest} data-testid="welcome-guest"><UserRound aria-hidden /> {t('guest')}</Button>
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            <div className="flex items-center gap-2">
              <Button type="button" variant="ghost" size="icon" aria-label={t('back')} onClick={() => setStep('choice')}><ChevronLeft /></Button>
              <h2 className="text-heading text-balance">{t('whichServer')}</h2>
            </div>
            <Button asChild size="lg"><a href={login} data-testid="welcome-this-server"><LogIn aria-hidden /> {t('thisServer')}</a></Button>
            <Button type="button" size="lg" variant="secondary" onClick={() => { setAway(true); setRemote(true); }} data-testid="welcome-other-server"><Server aria-hidden /> {t('otherServer')}</Button>
          </div>
        )}
      </dialog>
      {federated && (
        <RemoteJoinSheet
          source={source}
          loginHref={login}
          controlled={{ open: remote, onClose: () => { setRemote(false); setAway(false); setStep('choice'); } }}
        />
      )}
    </>
  );
}
