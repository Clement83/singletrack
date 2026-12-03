'use client';

import { useEffect, useId, useRef, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { useTranslations } from 'next-intl';
import Link from 'next/link';
import { LogOut, Settings, Smartphone, UserRound, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { DESKTOP, useMediaQuery } from '@/lib/use-media-query';
import { authClient } from '@/lib/auth-client';
import { Button } from '@/components/ui/button';
import { ActionSheet } from '@/components/ui/action-sheet';
import { FederatedAddress } from '@/components/federated-address';
import { AppDevices } from '@/components/app-devices';

type User = { id: string; name: string; email: string; fed?: { handle: string; address: string; canChange: boolean } | null };

/** Initial of the first name (avatar). */
export function initialOf(name: string): string {
  const first = [...name.trim()][0];
  return first ? first.toLocaleUpperCase() : '?';
}

function Avatar({ name, className }: { name: string; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn('flex size-10 items-center justify-center rounded-full bg-primary text-heading text-primary-foreground', className)}
    >
      {initialOf(name)}
    </span>
  );
}

/** Menu content (#1992): the essentials only; settings live on /compte. Shared by the mobile drawer and the desktop panel. */
function MenuBody({ user, onDone, onPair, version }: { user: User; onDone: () => void; onPair: () => void; version: string }) {
  const t = useTranslations('userMenu');
  const tProfile = useTranslations('userProfile');
  const router = useRouter();
  return (
    <div className="flex flex-col gap-block">
      <div className="flex flex-col gap-1">
        <Button asChild variant="ghost" className="w-full justify-start">
          <Link href={`/u/${user.id}`} onClick={onDone}>
            <UserRound aria-hidden />
            {tProfile('myProfile')}
          </Link>
        </Button>
        <Button asChild variant="ghost" className="w-full justify-start">
          <Link href="/compte" onClick={onDone}>
            <Settings aria-hidden />
            {t('options')}
          </Link>
        </Button>
      </div>
      {user.fed && <FederatedAddress {...user.fed} compact />}
      <Button variant="outline" className="w-full justify-start" onClick={onPair}>
        <Smartphone aria-hidden />
        {t('appDevices.pair')}
      </Button>
      <Button
        variant="outline"
        className="w-full"
        onClick={async () => {
          await authClient.signOut();
          onDone();
          router.replace('/login');
          router.refresh();
        }}
      >
        <LogOut aria-hidden />
        {t('signOut')}
      </Button>
      <p className="text-center text-xs text-muted-foreground">{t('version', { version })}</p>
    </div>
  );
}

function Identity({ user }: { user: User }) {
  return (
    <div className="flex min-w-0 items-center gap-3">
      <Avatar name={user.name} className="size-12" />
      <div className="min-w-0">
        <p className="truncate text-heading">{user.name}</p>
        <p className="truncate text-small text-muted-foreground">{user.fed?.address ?? user.email}</p>
      </div>
    </div>
  );
}

/**
 * User menu (#1397): round avatar (initial), top left on mobile, at the bottom of the side bar
 * on desktop. Modal drawer on mobile (vaul: trapped focus, Escape, drag to close), floating panel to the
 * right of the side bar on desktop (Escape, click outside, focus given back to the avatar).
 */
// Full-screen screens focused on a single task: no avatar on top (track editor, #1392).
const HIDDEN_ON = ['/new'];

export function UserMenu({ user, className, version }: { user: User; className?: string; version: string }) {
  const t = useTranslations('userMenu');
  const pathname = usePathname();
  const desktop = useMediaQuery(DESKTOP);
  const [open, setOpen] = useState(false);
  // The companion-app popup lives outside the menu: it survives the menu closing (#1993).
  const [pairOpen, setPairOpen] = useState(false);
  const tApp = useTranslations('userMenu.appDevices');
  const panelId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  // Desktop: Escape and a click outside the panel close it; focus enters the panel then goes back to the avatar.
  useEffect(() => {
    if (!desktop || !open) return;
    const trigger = triggerRef.current;
    panelRef.current?.querySelector<HTMLElement>('button, input')?.focus();
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (!panelRef.current?.contains(target) && !trigger?.contains(target)) setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown);
      trigger?.focus();
    };
  }, [desktop, open]);

  const trigger = (
    <button
      ref={triggerRef}
      type="button"
      aria-label={t('open')}
      aria-haspopup="dialog"
      aria-expanded={open}
      aria-controls={desktop && open ? panelId : undefined}
      onClick={() => setOpen((o) => !o)}
      className={cn(
        'flex size-touch items-center justify-center rounded-full border border-border bg-card shadow-md press hover:opacity-90',
        className,
      )}
    >
      <Avatar name={user.name} />
    </button>
  );

  if (HIDDEN_ON.includes(pathname)) return null;

  const onPair = () => {
    setOpen(false);
    setPairOpen(true);
  };
  const pairSheet = (
    <ActionSheet open={pairOpen} onOpenChange={setPairOpen} title={tApp('title')}>
      <AppDevices />
    </ActionSheet>
  );

  if (desktop)
    return (
      <>
        {trigger}
        {pairSheet}
        {open && (
          <div
            ref={panelRef}
            id={panelId}
            role="dialog"
            aria-label={t('title')}
            className="fixed bottom-4 left-[calc(var(--spacing-rail)+12px)] z-50 flex max-h-[calc(100dvh-2rem)] w-panel flex-col gap-4 overflow-y-auto overscroll-contain rounded-2xl floating p-4 text-popover-foreground"
          >
            <div className="flex items-start justify-between gap-2">
              <Identity user={user} />
              <Button variant="ghost" size="icon" aria-label={t('close')} onClick={() => setOpen(false)}>
                <X />
              </Button>
            </div>
            <MenuBody user={user} version={version} onDone={() => setOpen(false)} onPair={onPair} />
          </div>
        )}
      </>
    );

  return (
    <>
      <ActionSheet open={open} onOpenChange={setOpen} title={t('title')} trigger={trigger} header={<Identity user={user} />}>
        <MenuBody user={user} version={version} onDone={() => setOpen(false)} onPair={onPair} />
      </ActionSheet>
      {pairSheet}
    </>
  );
}
