// Welcome window of invitation links (#1881): display conditions and per-link memory. Pure, no network.

export type WelcomeContext = {
  /** A signed-in visitor never sees the window. */
  signedIn: boolean;
  /** `/i/<token>`: invitation already attached to an account. */
  attached?: boolean;
  /** `/i/<token>`: answer already given (`status !== 'pending'`). */
  answered?: boolean;
  closed: boolean;
  cancelled: boolean;
};

export function shouldShowWelcome(c: WelcomeContext): boolean {
  return !c.signedIn && !c.attached && !c.answered && !c.closed && !c.cancelled;
}

export const WELCOME_KEY_PREFIX = 'singletrack:invite-welcome:';

export function welcomeStorageKey(token: string): string {
  return WELCOME_KEY_PREFIX + token;
}

type Store = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStore(): Store | null {
  try { return localStorage; } catch { return null; }
}

/** True when the visitor chose "Continue as a guest" on this device for that link. */
export function isWelcomeDismissed(token: string, store: Store | null = defaultStore()): boolean {
  try { return store?.getItem(welcomeStorageKey(token)) === '1'; } catch { return false; }
}

const listeners = new Set<() => void>();
export function subscribeWelcome(cb: () => void): () => void {
  listeners.add(cb);
  return () => void listeners.delete(cb);
}

export function dismissWelcome(token: string, store: Store | null = defaultStore()): void {
  try { store?.setItem(welcomeStorageKey(token), '1'); } catch { /* private window */ }
  // Also remembered for the current page view when storage is unavailable.
  memory.add(token);
  listeners.forEach((l) => l());
}
const memory = new Set<string>();
export function isWelcomeHidden(token: string): boolean {
  return memory.has(token) || isWelcomeDismissed(token);
}

export function loginNext(path: string): string {
  return `/login?next=${encodeURIComponent(path)}`;
}
