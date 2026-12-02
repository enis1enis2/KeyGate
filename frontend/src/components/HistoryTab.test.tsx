import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatHistoryEntry, ChatHistorySet } from '../types';
import { HistoryTab } from './HistoryTab';
import { clearHistory, deleteHistoryEntry, fetchHistory } from '../api';

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return {
    ...actual,
    fetchHistory: vi.fn(),
    clearHistory: vi.fn(),
    deleteHistoryEntry: vi.fn(),
  };
});

const mockFetchHistory = vi.mocked(fetchHistory);
const mockClearHistory = vi.mocked(clearHistory);
const mockDeleteHistoryEntry = vi.mocked(deleteHistoryEntry);

const entry = (overrides: Partial<ChatHistoryEntry>): ChatHistoryEntry => ({
  id: 'e0',
  trace_id: 'trace-alpha-000000000001',
  pool_name: 'alpha',
  provider_id: 'p1',
  key_id: 'k1',
  model: 'gpt-4o-mini',
  role: 'user',
  content: null,
  prompt_tokens: 10,
  completion_tokens: 5,
  is_stream: 1,
  created_at: '2026-12-02T10:00:00.000Z',
  ...overrides,
});

const completeTrace: ChatHistorySet = {
  entries: [
    entry({ id: 'e1', role: 'user', content: 'Hello there' }),
    entry({ id: 'e2', role: 'assistant', content: 'Hi! How can I help?' }),
  ],
  pools: [{ pool_name: 'alpha', count: 2 }],
};

const partialTrace: ChatHistorySet = {
  entries: [
    entry({
      id: 'e3',
      trace_id: 'trace-beta-000000000002',
      pool_name: 'beta',
      model: 'claude-3-haiku',
      role: 'assistant',
      content: 'orphan answer',
      is_stream: 0,
      prompt_tokens: 0,
      completion_tokens: 0,
      created_at: '2026-12-02T11:00:00.000Z',
    }),
  ],
  pools: [{ pool_name: 'beta', count: 1 }],
};

const renderHistory = (poolNames?: string[]) => render(<HistoryTab poolNames={poolNames} />);

beforeEach(() => {
  vi.clearAllMocks();
  mockFetchHistory.mockResolvedValue(completeTrace);
  mockClearHistory.mockResolvedValue(2);
  mockDeleteHistoryEntry.mockResolvedValue(true);
});

describe('HistoryTab', () => {
  it('seeds the pool selector from the alias list when history is empty', async () => {
    mockFetchHistory.mockResolvedValueOnce({ entries: [], pools: [] });
    renderHistory(['alpha', 'beta']);

    expect(await screen.findByText(/No recorded messages yet/)).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'alpha' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'beta' })).toBeInTheDocument();
    // Nothing selected means nothing to clear.
    expect(screen.queryByRole('button', { name: 'Clear Pool' })).not.toBeInTheDocument();
  });

  it('pairs the prompt and answer of one trace and shows its routing metadata', async () => {
    renderHistory();

    expect(await screen.findByText('Hello there')).toBeInTheDocument();
    expect(screen.getByText('Hi! How can I help?')).toBeInTheDocument();
    expect(screen.getByText('Answer · gpt-4o-mini')).toBeInTheDocument();
    expect(screen.getByText('10 → 5 tok')).toBeInTheDocument();
    expect(screen.getByText('SSE')).toBeInTheDocument();
    // The pool summary chip and the selector option both carry the pool name.
    expect(screen.getByRole('option', { name: 'alpha' })).toBeInTheDocument();
  });

  it('marks a missing half of an exchange instead of leaving a silent gap', async () => {
    mockFetchHistory.mockResolvedValueOnce(partialTrace);
    renderHistory();

    expect(await screen.findByText('orphan answer')).toBeInTheDocument();
    expect(screen.getByText('user message not captured')).toBeInTheDocument();
    expect(screen.getByText('JSON')).toBeInTheDocument();
    // Zero-token exchanges omit the token strip rather than printing "0 → 0".
    expect(screen.queryByText('0 → 0 tok')).not.toBeInTheDocument();
  });

  it('filters by pool and clears that pool only after confirmation', async () => {
    const user = userEvent.setup();
    renderHistory();
    await screen.findByText('Hello there');

    await user.selectOptions(screen.getByLabelText('Filter chat history by pool'), 'alpha');
    await waitFor(() => expect(mockFetchHistory).toHaveBeenLastCalledWith('alpha'));

    await user.click(screen.getByRole('button', { name: 'Clear Pool' }));
    const dialog = screen.getByRole('dialog', { name: 'Clear pool history?' });
    expect(mockClearHistory).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole('button', { name: 'Clear history' }));

    await waitFor(() => expect(mockClearHistory).toHaveBeenCalledWith('alpha'));
  });

  it('deletes both stored messages of a trace after confirmation', async () => {
    const user = userEvent.setup();
    renderHistory();
    await screen.findByText('Hello there');

    await user.click(screen.getByRole('button', { name: 'Delete exchange trace-alpha-0000' }));
    const dialog = screen.getByRole('dialog', { name: 'Delete this exchange?' });

    await user.click(within(dialog).getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(mockDeleteHistoryEntry).toHaveBeenCalledWith('e1'));
    expect(mockDeleteHistoryEntry).toHaveBeenCalledWith('e2');
  });

  it('shows a load failure as an alert', async () => {
    mockFetchHistory.mockRejectedValueOnce(new Error('history offline'));
    renderHistory();

    expect(await screen.findByRole('alert')).toHaveTextContent('history offline');
  });

  it('pauses the six-second live refresh', async () => {
    const user = userEvent.setup();
    renderHistory();
    await screen.findByText('Hello there');

    await user.click(screen.getByRole('button', { name: /Live/ }));

    expect(screen.getByRole('button', { name: /Paused/ })).toBeInTheDocument();
  });
});
