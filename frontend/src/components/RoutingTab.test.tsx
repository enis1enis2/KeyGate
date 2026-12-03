import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DashboardStats, ModelAlias, Provider } from '../types';
import { RoutingTab } from './RoutingTab';
import { deleteAlias, saveAlias } from '../api';

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return { ...actual, saveAlias: vi.fn(), deleteAlias: vi.fn() };
});

const mockSaveAlias = vi.mocked(saveAlias);
const mockDeleteAlias = vi.mocked(deleteAlias);

const providers: Provider[] = [
  { id: 'p1', name: 'OpenAI', preset: 'openai', spec_yaml: '', is_active: 1 },
  { id: 'p2', name: 'Groq', preset: 'groq', spec_yaml: '', is_active: 1 },
];

const aliases: ModelAlias[] = [
  {
    id: 'a1',
    alias_name: 'fast',
    strategy: 'weighted-by-health',
    targets: [{ provider_id: 'p1', model: 'gpt-4o-mini', weight: 1, priority: 1 }],
    hedging_enabled: 0,
    hedged_delay_ms: 500,
    timeout_ms: 30000,
    is_active: 1,
    description: 'Low-latency pool',
    endpoint_kind: 'chat',
    daily_token_cap: 1000000,
    daily_spend_cap: 5,
    search_enabled: 0,
    search_provider: 'duckduckgo',
    search_max_results: 3,
    search_max_rounds: 3,
    search_off_notice: 0,
    classifier_provider_id: null,
    classifier_model: null,
    tiers: [],
  },
];

const stats = {
  totalRequests: 12,
  successRequests: 12,
  errorRequests: 0,
  successRate: 100,
  avgLatencyMs: 200,
  p50LatencyMs: 180,
  p95LatencyMs: 400,
  totalPromptTokens: 1000,
  totalCompletionTokens: 500,
  totalKeys: 1,
  activeKeys: 1,
  totalProviders: 1,
  spendToday: 2.5,
  poolUsageToday: [{ pool: 'fast', tokens: 250000, spend: 2.5, requests: 12 }],
  budgetedKeys: [],
  circuits: { closed: 1, halfOpen: 0, open: 0 },
} satisfies DashboardStats;

const textContentIs = (text: string) => (_: string, element: Element | null) =>
  element?.textContent === text;

const renderTab = (onRefresh = vi.fn()) =>
  render(<RoutingTab aliases={aliases} providers={providers} stats={stats} onRefresh={onRefresh} />);

beforeEach(() => {
  vi.clearAllMocks();
  mockSaveAlias.mockResolvedValue({ success: true, id: 'a1' });
  mockDeleteAlias.mockResolvedValue(true);
});

describe('RoutingTab', () => {
  it("shows the pool's chain preview and today's usage against its caps", () => {
    renderTab();

    expect(screen.getByText('p1:gpt-4o-mini')).toBeInTheDocument();
    expect(screen.getByText('12 req today')).toBeInTheDocument();
    expect(screen.getByText(textContentIs(`${(250000).toLocaleString()} tok`))).toBeInTheDocument();
    expect(screen.getByText(textContentIs('$2.5000 / $5'))).toBeInTheDocument();
    expect(screen.getByDisplayValue('fast')).toBeInTheDocument();
  });

  it('requires a pool name before saving', async () => {
    const user = userEvent.setup();
    renderTab();

    const nameInput = screen.getByDisplayValue('fast');
    await user.clear(nameInput);
    await user.click(screen.getByRole('button', { name: 'Save Pool' }));

    expect(screen.getByRole('status')).toHaveTextContent('Pool name is required');
    expect(mockSaveAlias).not.toHaveBeenCalled();
  });

  it('requires at least one target in the chain', async () => {
    const user = userEvent.setup();
    renderTab();

    await user.click(screen.getByTitle('Remove Target'));
    await user.click(screen.getByRole('button', { name: 'Save Pool' }));

    expect(screen.getByRole('status')).toHaveTextContent(
      'At least one target provider is required in the chain'
    );
    expect(mockSaveAlias).not.toHaveBeenCalled();
  });

  it('saves the pool with an added failover target', async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    renderTab(onRefresh);

    await user.click(screen.getByRole('button', { name: 'Add Target' }));
    await user.click(screen.getByRole('button', { name: 'Save Pool' }));

    await waitFor(() =>
      expect(mockSaveAlias).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'a1',
          alias_name: 'fast',
          strategy: 'weighted-by-health',
          daily_token_cap: 1000000,
          daily_spend_cap: 5,
          targets: expect.arrayContaining([
            expect.objectContaining({ provider_id: 'p1', model: 'gpt-4o-mini' }),
            expect.objectContaining({ provider_id: 'p1', priority: 2 }),
          ]),
        })
      )
    );
    expect(await screen.findByRole('status')).toHaveTextContent('AI pool saved successfully!');
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  it('deletes a pool only after the confirmation dialog is accepted', async () => {
    const user = userEvent.setup();
    const onRefresh = vi.fn();
    renderTab(onRefresh);

    await user.click(screen.getByRole('button', { name: 'Delete pool fast' }));
    expect(screen.getByRole('dialog', { name: 'Delete AI pool?' })).toBeInTheDocument();
    expect(mockDeleteAlias).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(mockDeleteAlias).toHaveBeenCalledWith('a1'));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });
});
