// Tokens inside this window are called out in the console so an operator can rotate them before
// clients start failing. The backend does not need to know the threshold: expires_at is already
// part of every listing.
export const EXPIRY_SOON_DAYS = 7;

const DAY_MS = 86_400_000;

export type ExpiryKind = 'never' | 'expired' | 'soon' | 'active';

export interface ExpiryInfo {
  kind: ExpiryKind;
  days: number | null;
  label: string;
  className: string;
}

const STYLES: Record<ExpiryKind, string> = {
  never: 'bg-slate-800/60 text-slate-400 border border-slate-700/60',
  expired: 'bg-rose-500/10 text-rose-400 border border-rose-500/20',
  soon: 'bg-amber-500/10 text-amber-300 border border-amber-500/30',
  active: 'bg-slate-800/60 text-slate-400 border border-slate-700/60',
};

export function expiryInfo(expiresAt: number | null | undefined, now = Date.now()): ExpiryInfo {
  if (!expiresAt) {
    return { kind: 'never', days: null, label: 'Never', className: STYLES.never };
  }

  const remaining = expiresAt - now;
  if (remaining <= 0) {
    return { kind: 'expired', days: 0, label: 'Expired', className: STYLES.expired };
  }

  const days = Math.ceil(remaining / DAY_MS);
  if (days <= EXPIRY_SOON_DAYS) {
    return {
      kind: 'soon',
      days,
      label: days === 1 ? 'Expires in 1 day' : `Expires in ${days} days`,
      className: STYLES.soon,
    };
  }

  return { kind: 'active', days, label: new Date(expiresAt).toLocaleDateString(), className: STYLES.active };
}

/** Active credentials that expire within the warning window. */
export function expiringSoon<T extends { expires_at: number | null; is_active: boolean }>(
  tokens: T[],
  now = Date.now()
): T[] {
  return tokens.filter((token) => token.is_active && expiryInfo(token.expires_at, now).kind === 'soon');
}
