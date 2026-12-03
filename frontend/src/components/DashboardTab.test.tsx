import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ApiKeyItem, DashboardStats, ModelAlias } from '../types';
import { DashboardTab } from './DashboardTab';
import { updateKey } from '../api';

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return { ...actual, updateKey: vi.fn() };
});

const mockUpdateKey = vi.mocked(updateKey);

const stats: DashboardStats = {
  totalRequests: 120,
  successRequests: 115,
  errorRequests: 5,
  successRate: 95.83,
  avgLatencyMs: 210,
  p50LatencyMs: 180,
  p95LatencyMs: 640,
  totalPromptTokens: 12000,
  totalCompletionTokens: 4000,
  totalKeys: 1,
  activeKeys: 1,
  totalProviders: 1,
  spendToday: 1.2345,
  poolUsageToday: [{ pool: 'fast', tokens: 250000, spend: 6, requests: 12 }],
  budgetedKeys: [
    { id: 'g1', name: 'Agent Key', provider: 'fast', daily_budget_cap: 5, spend_today: 6.5 },
  ],
  circuits: { closed: 2, halfOpen: 1, open: 1 },
};

const keys: ApiKeyItem[] = [
  {
    id: 'k1',
    provider_id: 'p1',
    key_name: 'Primary Key',
    masked_key: 'sk-…abcd',
    key_prefix: 'sk',
    key_suffix: 'abcd',
    is_active: true,
    circuit_state: 'OPEN',
    cooldown_until: Date.now() + 90_000,
    consecutive_failures: 3,
    disabled_reason: null,
    last_error: 'upstream 503',
    rolling_success_rate: 80,
    latency_p50: 120,
    latency_p95: 300,
    total_calls_window: 42,
    rpm_cap: 60,
    current_rpm: 3,
    tpm_cap: 0,
    current_tpm: 250,
    daily_budget_cap: 5,
    daily_usage: 0,
  },
];

const aliases = [
  { alias_name: 'fast', daily_spend_cap: 5, daily_token_cap: 1000000 },
] as ModelAlias[];

const renderTab = (onRefresh = vi.fn(), tabStats: DashboardStats | null = stats, tabKeys = keys) =>
  render(
    <DashboardTab stats={tabStats} keys={tabKeys} aliases={aliases} gatewayKeys={[]} onRefresh={onRefresh} />
  );

beforeEach(() => {
  vi.clearAllMocks();
  mockUpdateKey.mockResolvedValue({ success: true });
});

describe('DashboardTab', () => {
  it('renders the KPI cards, circuits and spend', () => {
    renderTab();

    expect(screen.getByText('120')).toBeInTheDocument();
    expect(screen.getByText('95.83%')).toBeInTheDocument();
    expect(screen.getByText('180ms')).toBeInTheDocument();
    expect(screen.getByText('640ms')).toBeInTheDocument();
    expect(screen.getByText('$1.2345')).toBeInTheDocument();
    expect(screen.getByText('$6.0000')).toBeInTheDocument();
    expect(screen.getByText('Agent Key')).toBeInTheDocument();
    expect(screen.getByText('$6.5000')).toBeInTheDocument();
  });

  it('renders key health with a cooldown countdown and last error', () => {
    renderTab();

    expect(screen.getByText('Primary Key')).toBeInTheDocument();
    expect(screen.getByText('upstream 503')).toBeInTheDocument();
    expect(screen.getByText(/remaining/)).toBeInTheDocument();
  });

  it('resets a circuit and refreshes', async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    renderTab(onRefresh);

    await user.click(screen.getByTitle('Reset Circuit Breaker'));

    await waitFor(() => expect(mockUpdateKey).toHaveBeenCalledWith('k1', { reset_circuit: true }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('toggles an upstream key and refreshes', async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    renderTab(onRefresh);

    await user.click(screen.getByTitle('Disable Key'));

    await waitFor(() => expect(mockUpdateKey).toHaveBeenCalledWith('k1', { is_active: false }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('explains the empty state when no keys or traffic exist', () => {
    renderTab(vi.fn(), { ...stats, poolUsageToday: [], budgetedKeys: [] }, []);

    expect(screen.getByText(/No upstream API keys configured yet/)).toBeInTheDocument();
    expect(screen.getByText('No pool traffic yet today.')).toBeInTheDocument();
    expect(
      screen.getByText('No gateway key has exceeded its daily spend budget.')
    ).toBeInTheDocument();
  });
});
