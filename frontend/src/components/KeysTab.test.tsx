import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiKeyItem, Provider } from '../types';
import { KeysTab } from './KeysTab';
import { addKey, deleteKey, updateKey } from '../api';

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return { ...actual, addKey: vi.fn(), updateKey: vi.fn(), deleteKey: vi.fn() };
});

const mockAddKey = vi.mocked(addKey);
const mockUpdateKey = vi.mocked(updateKey);
const mockDeleteKey = vi.mocked(deleteKey);

const providers: Provider[] = [
  { id: 'p1', name: 'OpenAI', preset: 'openai', spec_yaml: '', is_active: 1 },
];

const keys: ApiKeyItem[] = [
  {
    id: 'k1',
    provider_id: 'p1',
    key_name: 'Primary Key',
    masked_key: 'sk-…abcd',
    key_prefix: 'sk',
    key_suffix: 'abcd',
    is_active: true,
    circuit_state: 'CLOSED',
    cooldown_until: 0,
    consecutive_failures: 0,
    disabled_reason: null,
    last_error: null,
    rolling_success_rate: 99,
    latency_p50: 120,
    latency_p95: 300,
    total_calls_window: 42,
    rpm_cap: 0,
    current_rpm: 3,
    tpm_cap: 1000,
    current_tpm: 250,
    daily_budget_cap: 5,
    daily_usage: 0,
  },
];

const renderTab = (onRefresh = vi.fn()) =>
  render(<KeysTab keys={keys} providers={providers} onRefresh={onRefresh} />);

beforeEach(() => {
  vi.clearAllMocks();
  mockAddKey.mockResolvedValue({ success: true, id: 'k2' });
  mockUpdateKey.mockResolvedValue({ success: true });
  mockDeleteKey.mockResolvedValue(true);
});

describe('KeysTab', () => {
  it('renders the key card with its health, caps and masked secret', () => {
    renderTab();

    expect(screen.getByText('Primary Key')).toBeInTheDocument();
    expect(screen.getByText('sk-…abcd')).toBeInTheDocument();
    expect(screen.getByText('CLOSED')).toBeInTheDocument();
    expect(screen.getByText('3 / ∞')).toBeInTheDocument();
    expect(screen.getByText('250 / 1000')).toBeInTheDocument();
  });

  it('stores a trimmed key with numeric caps and refreshes the console', async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    renderTab(onRefresh);

    await user.click(screen.getByRole('button', { name: 'Add Upstream Key' }));
    await user.type(screen.getByLabelText('Key Friendly Name:'), '  Backup Key ');
    await user.type(screen.getByLabelText('Upstream Secret API Key:'), ' sk-secret ');
    await user.clear(screen.getByLabelText('RPM Cap:'));
    await user.type(screen.getByLabelText('RPM Cap:'), '10');
    await user.clear(screen.getByLabelText('TPM Cap:'));
    await user.type(screen.getByLabelText('TPM Cap:'), '20');
    await user.clear(screen.getByLabelText('Daily Cap ($):'));
    await user.type(screen.getByLabelText('Daily Cap ($):'), '1.5');
    await user.click(screen.getByRole('button', { name: 'Save Encrypted Key' }));

    await waitFor(() =>
      expect(mockAddKey).toHaveBeenCalledWith({
        provider_id: 'p1',
        key_name: 'Backup Key',
        api_key: 'sk-secret',
        rpm_cap: 10,
        tpm_cap: 20,
        daily_budget_cap: 1.5,
      })
    );
    expect(onRefresh).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('rejects a submission without a name or secret', () => {
    renderTab();

    fireEvent.click(screen.getByRole('button', { name: 'Add Upstream Key' }));
    const form = screen.getByRole('button', { name: 'Save Encrypted Key' }).closest('form')!;
    fireEvent.submit(form);

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Please fill in provider, key name, and API key.'
    );
    expect(mockAddKey).not.toHaveBeenCalled();
  });

  it('toggles and resets a key through the API', async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    renderTab(onRefresh);

    await user.click(screen.getByRole('button', { name: 'Disable Primary Key' }));
    await waitFor(() => expect(mockUpdateKey).toHaveBeenCalledWith('k1', { is_active: false }));

    await user.click(screen.getByRole('button', { name: 'Reset circuit for Primary Key' }));
    await waitFor(() => expect(mockUpdateKey).toHaveBeenCalledWith('k1', { reset_circuit: true }));

    expect(onRefresh).toHaveBeenCalledTimes(2);
  });

  it('deletes a key only after the confirmation dialog is accepted', async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    renderTab(onRefresh);

    await user.click(screen.getByRole('button', { name: 'Delete Primary Key' }));
    expect(screen.getByRole('dialog', { name: 'Delete upstream key?' })).toBeInTheDocument();
    expect(mockDeleteKey).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(mockDeleteKey).toHaveBeenCalledWith('k1'));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});
