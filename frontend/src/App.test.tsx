import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import {
  UnauthorizedError,
  fetchAliases,
  fetchGatewayKeys,
  fetchKeys,
  fetchProviders,
  fetchStats,
  getAdminToken,
  subscribeToUnauthorized,
} from './api';
import type { DashboardStats } from './types';

vi.mock('./api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./api')>();
  return {
    ...actual,
    getAdminToken: vi.fn(),
    fetchStats: vi.fn(),
    fetchProviders: vi.fn(),
    fetchKeys: vi.fn(),
    fetchAliases: vi.fn(),
    fetchGatewayKeys: vi.fn(),
    subscribeToUnauthorized: vi.fn(() => () => {}),
  };
});

const mockGetAdminToken = vi.mocked(getAdminToken);
const mockFetchStats = vi.mocked(fetchStats);
const mockFetchProviders = vi.mocked(fetchProviders);
const mockFetchKeys = vi.mocked(fetchKeys);
const mockFetchAliases = vi.mocked(fetchAliases);
const mockFetchGatewayKeys = vi.mocked(fetchGatewayKeys);
const mockSubscribe = vi.mocked(subscribeToUnauthorized);

const stats: DashboardStats = {
  totalRequests: 12,
  successRequests: 11,
  errorRequests: 1,
  successRate: 91.67,
  avgLatencyMs: 320,
  p50LatencyMs: 280,
  p95LatencyMs: 640,
  totalPromptTokens: 900,
  totalCompletionTokens: 400,
  totalKeys: 2,
  activeKeys: 2,
  totalProviders: 1,
  circuits: { closed: 2, halfOpen: 0, open: 0 },
};

// jsdom has no tab lifecycle, so the tests drive `document.visibilityState` themselves. An
// own-property getter keeps the change local to a test instead of mutating the prototype for
// every file in the run.
const setVisibility = (state: DocumentVisibilityState) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
};

// `runLoad` awaits five promises, so a bare `advanceTimersByTime` would fire the next tick before
// the first one has settled. Wrapping in act() flushes both the timers and the microtasks.
const advance = async (ms: number) => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  mockGetAdminToken.mockReturnValue('admin-token');
  mockFetchStats.mockResolvedValue(stats);
  mockFetchProviders.mockResolvedValue([]);
  mockFetchKeys.mockResolvedValue([]);
  mockFetchAliases.mockResolvedValue([]);
  mockFetchGatewayKeys.mockResolvedValue([]);
  setVisibility('visible');
});

afterEach(() => {
  vi.useRealTimers();
  setVisibility('visible');
});

describe('App auth gate', () => {
  it('shows only the admin login form when no token is stored', () => {
    mockGetAdminToken.mockReturnValue('');
    render(<App />);

    expect(screen.getByRole('heading', { name: 'Admin token required' })).toBeInTheDocument();
    // The gate is a hard stop, not an overlay: no console data is requested or rendered.
    expect(screen.queryByText('System Health & Live Metrics')).not.toBeInTheDocument();
    expect(screen.queryByText(/Connecting to KeyGate backend/)).not.toBeInTheDocument();
    expect(mockFetchStats).not.toHaveBeenCalled();
  });

  it('loads the console when the stored token is accepted', async () => {
    render(<App />);

    expect(await screen.findByText('System Health & Live Metrics')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Admin token required' })).not.toBeInTheDocument();
    expect(mockFetchStats).toHaveBeenCalledTimes(1);
  });

  it('re-locks when the API broadcasts an unauthorized event', async () => {
    // `apiFetch` broadcasts on 401 as well as throwing, so a rejection swallowed somewhere else
    // can never leave the console unlocked. App must honour that broadcast, not just its own catch.
    let broadcast: ((message: string) => void) | undefined;
    mockSubscribe.mockImplementation((handler) => {
      broadcast = handler;
      return () => {};
    });

    render(<App />);
    await screen.findByText('System Health & Live Metrics');

    act(() => broadcast?.('Session revoked'));

    expect(screen.getByRole('heading', { name: 'Admin token required' })).toBeInTheDocument();
    expect(screen.getByText('Session revoked')).toBeInTheDocument();
  });

  it('re-locks the console and explains why when the token is rejected mid-load', async () => {
    // UnauthorizedError is the one failure the app must not swallow: `orFallback` re-throws it so
    // a revoked or expired token can never leave the operator looking at stale data.
    mockFetchStats.mockRejectedValueOnce(new UnauthorizedError('Token expired'));

    render(<App />);

    expect(await screen.findByRole('heading', { name: 'Admin token required' })).toBeInTheDocument();
    expect(screen.getByText('Token expired')).toBeInTheDocument();
    expect(screen.queryByText('System Health & Live Metrics')).not.toBeInTheDocument();
  });
});

// DECISION (from App.tsx): the console refreshes five endpoints on a 15-second timer, not a
// websocket and not a 1-second storm. The loop only ticks while the tab is visible, skips the
// cycle instead of queueing it when hidden, aborts the previous request when a new cycle starts
// rather than stacking them, and refreshes immediately on `visibilitychange` so a tab that comes
// back is never showing minutes-old numbers. These tests pin the parts a reader would otherwise
// have to infer.
describe('App polling loop', () => {
  it('polls while visible, stops scheduling while hidden, and refreshes on return', async () => {
    vi.useFakeTimers();
    render(<App />);
    await advance(0);

    // The first cycle runs on mount, then schedules the next one.
    expect(mockFetchStats).toHaveBeenCalledTimes(1);

    await advance(15_000);
    expect(mockFetchStats).toHaveBeenCalledTimes(2);

    // Hidden: the pending tick fires, sees the tab is not visible, and deliberately does not
    // reschedule. That is what keeps a backgrounded console from polling forever.
    setVisibility('hidden');
    await advance(15_000);
    expect(mockFetchStats).toHaveBeenCalledTimes(2);

    // ...and firing again proves the loop is actually stopped, not just deferred by one cycle.
    await advance(30_000);
    expect(mockFetchStats).toHaveBeenCalledTimes(2);

    // Returning to the tab refreshes immediately rather than waiting out the 15 seconds.
    setVisibility('visible');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(mockFetchStats).toHaveBeenCalledTimes(3);
  });

  it('keeps polling after a failed cycle instead of dying on the first error', async () => {
    vi.useFakeTimers();
    mockFetchStats.mockRejectedValueOnce(new Error('upstream down'));

    render(<App />);
    await advance(0);
    expect(screen.getByText('System Health & Live Metrics')).toBeInTheDocument();

    // A transient failure marks the data stale, but the next tick still runs and recovers.
    await advance(15_000);
    expect(mockFetchStats).toHaveBeenCalledTimes(2);
  });
});
