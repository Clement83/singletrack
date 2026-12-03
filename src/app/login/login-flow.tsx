'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/field';
import { authClient, otpError } from '@/lib/auth-client';
import { FINE_POINTER } from '@/lib/use-desktop-autofocus';

/** Passwordless sign-in (#1377): email → code received by email (or link / QR code from the same email). */
export function LoginFlow({ next, hint }: { next?: string; hint?: string }) {
  const router = useRouter();
  const t = useTranslations('auth');
  const [email, setEmail] = useState(hint ?? ''); // what was typed: an email or an identifier (#1991)
  const [mode, setMode] = useState<'email' | 'handle'>('email');
  const [step, setStep] = useState<'email' | 'code'>('email');
  const [error, setError] = useState<string>();
  const [info, setInfo] = useState<string>();
  const [pending, setPending] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const codeRef = useRef<HTMLInputElement>(null);
  // Focus on the code when it appears, only with mouse and keyboard (#1390: on mobile the keyboard would hide the screen).
  useEffect(() => {
    if (step === 'code' && window.matchMedia(FINE_POINTER).matches) codeRef.current?.focus();
  }, [step]);

  async function sendCode(to: string) {
    setPending(true);
    setError(undefined);
    const res = await fetch('/api/login/code', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ identifier: to, next }),
    }).catch(() => null);
    setPending(false);
    if (!res?.ok) {
      const code = (await res?.json().catch(() => ({})))?.code as string | undefined;
      if (code === 'UNKNOWN_IDENTIFIER') return setError(t('errors.unknownIdentifier'));
      return setError(t(`errors.${otpError({ code, status: res?.status })}`));
    }
    setMode(((await res.json()) as { mode: 'email' | 'handle' }).mode);
    setEmail(to);
    setStep('code');
  }

  async function verify(otp: string) {
    setPending(true);
    setError(undefined);
    let name: string | undefined;
    if (mode === 'handle') {
      const res = await fetch('/api/login/verify', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ identifier: email, otp }),
      }).catch(() => null);
      if (!res?.ok) {
        setPending(false);
        const code = (await res?.json().catch(() => ({})))?.code as string | undefined;
        return setError(t(`errors.${otpError({ code, status: res?.status })}`));
      }
      name = ((await res.json()) as { user?: { name?: string } }).user?.name;
    } else {
      const { data, error } = await authClient.signIn.emailOtp({ email, otp });
      if (error) {
        setPending(false);
        return setError(t(`errors.${otpError(error)}`));
      }
      name = data?.user.name;
    }
    router.replace(name ? (next ?? '/') : `/bienvenue${next ? `?next=${encodeURIComponent(next)}` : ''}`);
    router.refresh();
  }

  if (step === 'email')
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void sendCode(String(new FormData(e.currentTarget).get('email')).trim().toLowerCase());
        }}
        className="flex flex-col gap-4"
      >
        <Field label={t('identifierLabel')} error={error}>
          {(c) => <Input {...c} name="email" type="text" inputMode="email" autoComplete="username" spellCheck={false} autoCapitalize="none" defaultValue={email} required />}
        </Field>
        <Button type="submit" size="lg" disabled={pending}>
          {pending ? t('sending') : t('sendCode')}
        </Button>
      </form>
    );

  return (
    <form
      ref={formRef}
      onSubmit={(e) => {
        e.preventDefault();
        void verify(String(new FormData(e.currentTarget).get('code')));
      }}
      className="flex flex-col gap-4"
    >
      <p>
        {mode === 'handle'
          ? t('codeSentToAccount')
          : t.rich('codeSentTo', { email, strong: (chunks) => <strong className="break-all">{chunks}</strong> })}
      </p>
      <Field label={t('codeLabel')} hint={info ?? t('codeHint')} error={error}>
        {(c) => (
          <Input
            {...c}
            name="code"
            inputMode="numeric"
            autoComplete="one-time-code"
            spellCheck={false}
            pattern="[0-9]{6}"
            maxLength={6}
            required
            ref={codeRef}
            className="text-center text-title tracking-[0.5em] tabular-nums"
            onChange={(e) => {
              e.currentTarget.value = e.currentTarget.value.replace(/\D/g, '').slice(0, 6);
              if (e.currentTarget.value.length === 6 && !pending) formRef.current?.requestSubmit();
            }}
          />
        )}
      </Field>
      <Button type="submit" size="lg" disabled={pending}>
        {pending ? t('signingIn') : t('signIn')}
      </Button>
      <div className="flex justify-between">
        <Button variant="ghost" onClick={() => { setStep('email'); setError(undefined); setInfo(undefined); }}>
          {mode === 'handle' ? t('changeIdentifier') : t('changeEmail')}
        </Button>
        <Button
          variant="ghost"
          disabled={pending}
          onClick={async () => {
            await sendCode(email);
            setInfo(t('resent'));
          }}
        >
          {t('resend')}
        </Button>
      </div>
    </form>
  );
}
