import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModelAlias } from '../types';
import { PlaygroundTab } from './PlaygroundTab';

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
    description: null,
    endpoint_kind: 'chat',
    daily_token_cap: 0,
    daily_spend_cap: 0,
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

const mockFetch = vi.fn();

const jsonResponse = (body: unknown, status = 200) =>
  ({
    ok: status < 400,
    status,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
  }) as unknown as Response;

const streamingResponse = (chunks: string[]) => {
  const encoder = new TextEncoder();
  let index = 0;
  return {
    ok: true,
    status: 200,
    headers: new Headers({
      'content-type': 'text/event-stream',
      'x-keygate-provider': 'stream-provider',
    }),
    body: {
      getReader: () => ({
        read: async () =>
          index < chunks.length
            ? { done: false, value: encoder.encode(chunks[index++]) }
            : { done: true, value: undefined },
        releaseLock: () => {},
      }),
    },
  } as unknown as Response;
};

const textContentIs = (text: string) => (_: string, element: Element | null) =>
  element?.textContent === text;

beforeEach(() => {
  mockFetch.mockReset();
  vi.stubGlobal('fetch', mockFetch);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const addGatewayKey = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.type(screen.getByPlaceholderText(/gateway token/), 'kg-live-test');
};

describe('PlaygroundTab', () => {
  it('keeps the composer disabled until a gateway key is entered', async () => {
    const user = userEvent.setup();
    render(<PlaygroundTab aliases={aliases} />);

    expect(screen.getByPlaceholderText('Add a gateway key on the left to start…')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();

    await addGatewayKey(user);

    expect(screen.getByPlaceholderText(/Type a message and press Enter/)).toBeEnabled();
    expect(sessionStorage.getItem('keygate.playground_key')).toBe('kg-live-test');
    expect(
      screen.getByText(textContentIs('POST /v1/chat/completions · Bearer ●●●●test · SSE stream'))
    ).toBeInTheDocument();
  });

  it('posts a non-streaming request and renders the completion with usage', async () => {
    const user = userEvent.setup();
    mockFetch.mockResolvedValue(
      jsonResponse({
        choices: [{ message: { content: 'Hi there' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      })
    );
    render(<PlaygroundTab aliases={aliases} />);

    await addGatewayKey(user);
    await user.click(screen.getByRole('checkbox', { name: 'Stream the response' }));
    await user.type(screen.getByPlaceholderText(/Type a message/), 'Hello');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText('Hi there')).toBeInTheDocument();
    expect(screen.getByText(/Completed in \d+ms\./)).toBeInTheDocument();
    expect(screen.getByText(textContentIs('10 in / 5 out'))).toBeInTheDocument();

    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/v1/chat/completions');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer kg-live-test' });
    const body = JSON.parse(init.body as string) as {
      model: string;
      stream: boolean;
      messages: Array<{ role: string; content: string }>;
    };
    expect(body.model).toBe('fast');
    expect(body.stream).toBe(false);
    expect(body.messages.at(-1)).toEqual({ role: 'user', content: 'Hello' });
  });

  it('surfaces an upstream error inside the conversation', async () => {
    const user = userEvent.setup();
    mockFetch.mockResolvedValue(
      jsonResponse({ error: { message: 'quota exceeded' } }, 429)
    );
    render(<PlaygroundTab aliases={aliases} />);

    await addGatewayKey(user);
    await user.type(screen.getByPlaceholderText(/Type a message/), 'Hello');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText('[error] quota exceeded')).toBeInTheDocument();
    expect(screen.getByText('quota exceeded')).toBeInTheDocument();
  });

  it('assembles streamed SSE deltas and records their usage', async () => {
    const user = userEvent.setup();
    mockFetch.mockResolvedValue(
      streamingResponse([
        'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":" world"}}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}\n\n',
        'data: [DONE]\n\n',
      ])
    );
    render(<PlaygroundTab aliases={aliases} />);

    await addGatewayKey(user);
    await user.type(screen.getByPlaceholderText(/Type a message/), 'Hello');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText('Hello world')).toBeInTheDocument();
    expect(screen.getByText(/Completed in \d+ms via stream-provider\./)).toBeInTheDocument();
    expect(screen.getByText(textContentIs('3 in / 2 out'))).toBeInTheDocument();
  });

  it('clears the conversation back to its empty state', async () => {
    const user = userEvent.setup();
    mockFetch.mockResolvedValue(
      jsonResponse({ choices: [{ message: { content: 'Hi there' } }] })
    );
    render(<PlaygroundTab aliases={aliases} />);

    await addGatewayKey(user);
    await user.click(screen.getByRole('checkbox', { name: 'Stream the response' }));
    await user.type(screen.getByPlaceholderText(/Type a message/), 'Hello');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    expect(await screen.findByText('Hi there')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Clear Chat' }));

    await waitFor(() =>
      expect(screen.getByText('Ask something to warm up your pool.')).toBeInTheDocument()
    );
  });
});
