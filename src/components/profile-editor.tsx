'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import { Pencil } from 'lucide-react';
import { toast } from 'sonner';
import { authClient } from '@/lib/auth-client';
import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/field';
import { VisibilitySwitcher } from '@/components/visibility-switcher';
import { FederatedAddress } from '@/components/federated-address';

/** "Edit" panel of my own profile (#1990): first name, federated handle (single change), profile visibility. Owner only. */
export function ProfileEditor({ name, visibility, fed }: {
  name: string;
  visibility: 'private' | 'public';
  fed: { handle: string; address: string; canChange: boolean } | null;
}) {
  const t = useTranslations('userProfile');
  const tm = useTranslations('userMenu');
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();

  async function saveName(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const next = String(new FormData(e.currentTarget).get('name')).trim();
    if (!next || next === name) return;
    setPending(true);
    setError(undefined);
    const { error } = await authClient.updateUser({ name: next });
    setPending(false);
    if (error) return setError(tm('error'));
    toast.success(tm('nameSaved'));
    router.refresh();
  }

  if (!open) {
    return (
      <Button variant="outline" className="self-start" onClick={() => setOpen(true)}>
        <Pencil aria-hidden />
        {t('edit')}
      </Button>
    );
  }
  return (
    <section aria-label={t('edit')} className="flex flex-col gap-block rounded-2xl border border-border bg-card p-4 shadow-sm">
      <form onSubmit={saveName} className="flex flex-col gap-3">
        <Field label={tm('nameLabel')} error={error}>
          {(c) => <Input {...c} name="name" defaultValue={name} autoComplete="given-name" maxLength={60} required />}
        </Field>
        <Button type="submit" disabled={pending}>{pending ? tm('saving') : tm('save')}</Button>
      </form>
      {fed && <FederatedAddress {...fed} />}
      <VisibilitySwitcher initial={visibility} />
      <Button variant="ghost" onClick={() => setOpen(false)}>{t('close')}</Button>
    </section>
  );
}
