import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Provider, RequestLog } from '../types';
import { LogsTab } from './LogsTab';
import { fetchLogs } from '../api';

vi.mock('../api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../api')>();
  return { ...actual, fetchLogs: vi.fn() };
});

const mockFetchLogs = vi.mocked(fetchLogs);

const providers = [
  { id: 'p1', name: 'OpenAI', preset: 'openai', spec_yaml: '', is_active: 1 },
  { id: 'p2', name: 'Anthropic', preset: 'anthropic', spec_yaml: '', is_active: 1 },
] as Provider[];

const logs: RequestLog[] = [
  {
    id: 'l1',
    trace_id: 'trace-0000000000000001',
    gateway_key_id: null,
    alias_name: 'fast-pool',
    provider_id: 'p1',
    key_id: 'k1',
    model: 'gpt-4o-mini',
    status: 'success',
    status_code: 200,
    error_type: null,
    latency_ms: 412,
    prompt_tokens: 10,
    completion_tokens: 5,
    is_stream: 0,
    is_hedged: 0,
    request_snippet: '{"messages":[{"role":"user","content":"hi"}]}',
    response_snippet: '{"id":"chatcmpl-1"}',
    created_at: '2026-12-02T10:00:00.000Z',
    endpoint: 'chat',
    cost: 0.000123,
    pool_name: 'fast-pool',
  },
  {
    id: 'l2',
    trace_id: 'trace-0000000000000002',
    gateway_key_id: null,
    alias_name: null,
    provider_id: 'p2',
    key_id: 'k2',
    model: 'claude-3-haiku',
    status: 'error',
    status_code: 429,
    error_type: 'rate_limit',
    latency_ms: 88,
    prompt_tokens: 0,
    completion_tokens: 0,
    is_stream: 0,
    is_hedged: 1,
    request_snippet: null,
    response_snippet: 'rate limited',
    created_at: '2026-12-02T10:01:00.000Z',
    endpoint: null,
    cost: 0,
    pool_name: null,
  },
];

const renderLogs = () => render(<LogsTab providers={providers} />);

beforeEach(() => {
  vi.clearAllMocks();
  mockFetchLogs.mockResolvedValue(logs);
});

describe('LogsTab', () => {
  it('describes the empty state when no traces match', async () => {
    mockFetchLogs.mockResolvedValueOnce([]);
    renderLogs();

    expect(await screen.findByText(/No request logs matching selected filters/)).toBeInTheDocument();
  });

  it('renders success and error rows with status, tokens and cost', async () => {
    renderLogs();

    expect(await screen.findByText('200 OK')).toBeInTheDocument();
    // Alias row shows the alias, then the model beneath it; the plain model row is shown as-is.
    expect(screen.getByText('fast-pool')).toBeInTheDocument();
    expect(screen.getByText('gpt-4o-mini')).toBeInTheDocument();
    expect(screen.getByText('claude-3-haiku')).toBeInTheDocument();
    expect(screen.getByText('200 OK')).toBeInTheDocument();
    expect(screen.getByText('429 rate_limit')).toBeInTheDocument();
    expect(screen.getByText('10 → 5')).toBeInTheDocument();
    expect(screen.getByText('$0.000123')).toBeInTheDocument();
    // `endpoint: null` falls back to the chat label instead of rendering a blank cell.
    expect(screen.getAllByText('chat').length).toBeGreaterThan(0);
  });

  it('passes each filter through to the API and refetches on change', async () => {
    const user = userEvent.setup();
    renderLogs();
    await screen.findByText('200 OK');

    await user.selectOptions(screen.getByLabelText('Status Filter:'), 'error');
    await waitFor(() =>
      expect(mockFetchLogs).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: 'error', limit: 100 })
      )
    );

    await user.selectOptions(screen.getByLabelText('Provider:'), 'p2');
    await waitFor(() =>
      expect(mockFetchLogs).toHaveBeenLastCalledWith(
        expect.objectContaining({ provider_id: 'p2', status: 'error' })
      )
    );

    await user.selectOptions(screen.getByLabelText('Endpoint:'), 'embeddings');
    await waitFor(() =>
      expect(mockFetchLogs).toHaveBeenLastCalledWith(
        expect.objectContaining({ endpoint: 'embeddings' })
      )
    );

    await user.type(screen.getByLabelText('Model Search:'), 'gpt');
    await waitFor(() =>
      expect(mockFetchLogs).toHaveBeenLastCalledWith(expect.objectContaining({ model: 'gpt' }))
    );
  });

  it('opens the trace inspection dialog with the request and response snippets', async () => {
    const user = userEvent.setup();
    renderLogs();
    await screen.findByText('200 OK');

    await user.click(screen.getByRole('button', { name: 'Inspect trace trace-0000000000000001' }));

    const dialog = screen.getByRole('dialog', { name: 'Trace Inspection' });
    expect(within(dialog).getByText('trace-0000000000000001')).toBeInTheDocument();
    expect(within(dialog).getByText(/Request Payload Snippet/)).toBeInTheDocument();
    expect(within(dialog).getByText(/Response Output \/ Error Snippet/)).toBeInTheDocument();
    expect(within(dialog).getByText('200 (success)')).toBeInTheDocument();

    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog', { name: 'Trace Inspection' })).not.toBeInTheDocument();
  });

  it('pauses the live refresh loop', async () => {
    const user = userEvent.setup();
    renderLogs();
    await screen.findByText('200 OK');

    await user.click(screen.getByRole('button', { name: /Live Streaming/ }));

    expect(screen.getByRole('button', { name: /Paused/ })).toBeInTheDocument();
  });

  it('keeps the last rows when a refresh fails', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const user = userEvent.setup();
    renderLogs();
    await screen.findByText('200 OK');

    mockFetchLogs.mockRejectedValueOnce(new Error('offline'));
    await user.click(screen.getByRole('button', { name: 'Refresh' }));

    await waitFor(() => expect(consoleError).toHaveBeenCalled());
    expect(screen.getByText('200 OK')).toBeInTheDocument();
    consoleError.mockRestore();
  });
});
