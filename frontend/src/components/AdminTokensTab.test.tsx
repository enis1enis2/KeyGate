import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AdminTokensTab } from './AdminTokensTab';
import {
  LifecycleDisabledError,
  fetchAdminTokens,
  rotateOwnAdminToken,
} from '../api';
import type { AdminToken } from '../types';

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual,
    fetchAdminTokens: vi.fn(),
    rotateOwnAdminToken: vi.fn(),
    rotateAdminToken: vi.fn(),
    revokeAdminToken: vi.fn(),
    createAdminToken: vi.fn(),
  };
});

const mockFetch = vi.mocked(fetchAdminTokens);
const mockRotateSelf = vi.mocked(rotateOwnAdminToken);

const token = (overrides: Partial<AdminToken> = {}): AdminToken => ({
  id: 't1',
  actor: 'ops',
  masked_token: 'kg-admin_ab...cd',
  is_active: true,
  expires_at: Date.now() + 2 * 86_400_000,
  created_at: '2026-12-01T10:00:00.000Z',
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  sessionStorage.clear();
  mockFetch.mockResolvedValue([token()]);
  mockRotateSelf.mockResolvedValue({
    token: 'kg-admin_replacement',
    id: 't1',
    actor: 'ops',
    expires_at: null,
  });
});

describe('AdminTokensTab', () => {
  it('shows the enablement steps when the lifecycle feature is off', async () => {
    mockFetch.mockRejectedValue(new LifecycleDisabledError('Token lifecycle is disabled.'));

    render(<AdminTokensTab />);

    expect(await screen.findByText('Token lifecycle is off')).toBeInTheDocument();
    expect(screen.getByText('KEYGATE_TOKEN_LIFECYCLE_ENABLED=true')).toBeInTheDocument();
    expect(screen.getByText('docs/token-lifecycle.md')).toBeInTheDocument();
  });

  it('flags a token that expires inside the warning window', async () => {
    render(<AdminTokensTab />);

    expect(await screen.findByText('ops')).toBeInTheDocument();
    expect(screen.getByText('Expires in 2 days')).toBeInTheDocument();
    expect(screen.getByText(/1 active admin token expires within 7 days/)).toBeInTheDocument();
  });

  it('rotates the console token in place and keeps the session signed in', async () => {
    const user = userEvent.setup();
    sessionStorage.setItem('keygate.admin_token', 'kg-admin_old');
    render(<AdminTokensTab />);
    await screen.findByText('ops');

    await user.click(screen.getByRole('button', { name: 'Rotate my token' }));
    expect(screen.getByText(/token in this browser is replaced immediately/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Rotate' }));

    expect(await screen.findByText('kg-admin_replacement')).toBeInTheDocument();
    expect(sessionStorage.getItem('keygate.admin_token')).toBe('kg-admin_replacement');
    expect(mockRotateSelf).toHaveBeenCalledTimes(1);
  });
});
