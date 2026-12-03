import { describe, expect, it } from 'vitest';
import { EXPIRY_SOON_DAYS, expiringSoon, expiryInfo } from './tokenExpiry';

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0);
const DAY = 86_400_000;

describe('expiryInfo', () => {
  it('labels a missing expiry as never', () => {
    expect(expiryInfo(null, NOW)).toMatchObject({ kind: 'never', days: null, label: 'Never' });
  });

  it('flags an expiry inside the warning window', () => {
    expect(expiryInfo(NOW + 2 * DAY, NOW)).toMatchObject({
      kind: 'soon',
      days: 2,
      label: 'Expires in 2 days',
    });
    expect(expiryInfo(NOW + DAY / 2, NOW)).toMatchObject({ kind: 'soon', days: 1, label: 'Expires in 1 day' });
  });

  it('keeps an expiry beyond the window as a plain date', () => {
    const result = expiryInfo(NOW + (EXPIRY_SOON_DAYS + 3) * DAY, NOW);
    expect(result.kind).toBe('active');
    expect(result.days).toBe(EXPIRY_SOON_DAYS + 3);
  });

  it('marks a past expiry as expired', () => {
    expect(expiryInfo(NOW - 1000, NOW)).toMatchObject({ kind: 'expired', label: 'Expired' });
  });
});

describe('expiringSoon', () => {
  it('returns only active tokens inside the warning window', () => {
    const rows = [
      { id: 'soon', expires_at: NOW + 3 * DAY, is_active: true },
      { id: 'later', expires_at: NOW + 30 * DAY, is_active: true },
      { id: 'never', expires_at: null, is_active: true },
      { id: 'revoked', expires_at: NOW + DAY, is_active: false },
    ];
    expect(expiringSoon(rows, NOW).map((row) => row.id)).toEqual(['soon']);
  });
});
