import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GatewayKey } from '../types';
import { GatewayKeysTab } from './GatewayKeysTab';
import { bulkRotateGatewayKeys, revokeGatewayKey, rotateGatewayKey, setGatewayKeyExpiry } from '../api';

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual,
    createGatewayKey: vi.fn(),
    revokeGatewayKey: vi.fn(),
    deleteGatewayKey: vi.fn(),
    rotateGatewayKey: vi.fn(),
    bulkRotateGatewayKeys: vi.fn(),
    setGatewayKeyExpiry: vi.fn(),
  };
});

const mockRotate = vi.mocked(rotateGatewayKey);
const mockSetExpiry = vi.mocked(setGatewayKeyExpiry);
const mockRevoke = vi.mocked(revokeGatewayKey);
const mockBulkRotate = vi.mocked(bulkRotateGatewayKeys);

const keys: GatewayKey[] = [
  {
    id: 'k1',
    name: 'Production Agent',
    masked_token: 'kg-live_ab...cd',
    is_active: true,
    rpm_limit: 0,
    tpm_limit: 0,
    allowed_aliases: ['*'],
    expires_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
  },
];

const renderTab = (onRefresh = vi.fn()) =>
  render(<GatewayKeysTab gatewayKeys={keys} aliases={[]} onRefresh={onRefresh} />);

beforeEach(() => {
  vi.clearAllMocks();
  mockRevoke.mockResolvedValue(true);
  mockRotate.mockResolvedValue({ token: 'kg-live-new-secret', id: 'k1', name: 'Production Agent', expires_at: null });
  mockSetExpiry.mockResolvedValue({ success: true, expires_at: null });
  mockBulkRotate.mockResolvedValue({ rotated: [], skipped: [] });
});

describe('GatewayKeysTab lifecycle controls', () => {
  it('shows a key without expiry as never expiring', () => {
    renderTab();
    expect(screen.getByRole('columnheader', { name: 'Expires' })).toBeInTheDocument();
    expect(screen.getByText('Never')).toBeInTheDocument();
  });

  it('rotates a key after confirmation and reveals the replacement token once', async () => {
    const user = userEvent.setup();
    renderTab();

    await user.click(screen.getByRole('button', { name: 'Rotate' }));
    expect(screen.getByText(/The current token stops working immediately/)).toBeInTheDocument();

    const confirm = screen.getAllByRole('button', { name: 'Rotate' }).at(-1)!;
    await user.click(confirm);

    await waitFor(() => expect(mockRotate).toHaveBeenCalledWith('k1'));
    expect(await screen.findByText('kg-live-new-secret')).toBeInTheDocument();
  });

  it('saves a new expiry in days', async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    renderTab(onRefresh);

    await user.click(screen.getByRole('button', { name: 'Expiry' }));
    const input = screen.getByLabelText('Expires in (days):');
    await user.clear(input);
    await user.type(input, '45');
    await user.click(screen.getByRole('button', { name: 'Save Expiry' }));

    await waitFor(() => expect(mockSetExpiry).toHaveBeenCalledWith('k1', 45));
    await waitFor(() => expect(onRefresh).toHaveBeenCalled());
  });

  it('bulk rotates selected keys and reveals every replacement token once', async () => {
    const user = userEvent.setup();
    const second: GatewayKey = {
      ...keys[0]!,
      id: 'k2',
      name: 'Expiring Agent',
      expires_at: Date.now() + 2 * 86_400_000,
    };
    mockBulkRotate.mockResolvedValue({
      rotated: [
        { id: 'k1', name: 'Production Agent', token: 'kg-live-bulk-one', expires_at: null },
        { id: 'k2', name: 'Expiring Agent', token: 'kg-live-bulk-two', expires_at: null },
      ],
      skipped: [],
    });

    render(<GatewayKeysTab gatewayKeys={[keys[0]!, second]} aliases={[]} onRefresh={vi.fn()} />);

    expect(screen.getByText(/1 active gateway key expires within 7 days/)).toBeInTheDocument();
    await user.click(screen.getByLabelText('Select gateway key Expiring Agent'));
    await user.click(screen.getByRole('button', { name: 'Rotate selected (1)' }));
    await user.click(screen.getByRole('button', { name: 'Rotate 1' }));

    expect(await screen.findByText('kg-live-bulk-two')).toBeInTheDocument();
    expect(screen.getByText('kg-live-bulk-one')).toBeInTheDocument();
    expect(mockBulkRotate).toHaveBeenCalledWith(['k2']);
  });

  it('revokes an active key', async () => {
    const user = userEvent.setup();
    renderTab();

    await user.click(screen.getByRole('button', { name: 'Revoke' }));
    const confirm = screen.getAllByRole('button', { name: 'Revoke' }).at(-1)!;
    await user.click(confirm);

    await waitFor(() => expect(mockRevoke).toHaveBeenCalledWith('k1'));
  });
});
