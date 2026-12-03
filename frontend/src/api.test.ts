import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LifecycleDisabledError,
  UnauthorizedError,
  addKey,
  bulkRotateGatewayKeys,
  clearAdminToken,
  clearHistory,
  createAdminToken,
  deleteGatewayKey,
  errorMessage,
  fetchAdminTokens,
  fetchAuditLog,
  fetchHistory,
  fetchLogs,
  fetchProviders,
  fetchStats,
  getAdminToken,
  revokeAdminToken,
  rotateAdminToken,
  rotateGatewayKey,
  rotateOwnAdminToken,
  setAdminTokenExpiry,
  setGatewayKeyExpiry,
  saveProvider,
  setAdminToken,
  subscribeToUnauthorized,
} from './api';

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

describe('admin token storage', () => {
  it('stores the token in sessionStorage', () => {
    setAdminToken('admin-token');

    expect(getAdminToken()).toBe('admin-token');
    expect(sessionStorage.getItem('keygate.admin_token')).toBe('admin-token');
  });

  it('clears the stored token', () => {
    setAdminToken('admin-token');
    clearAdminToken();

    expect(getAdminToken()).toBe('');
  });
});

describe('gateway key lifecycle', () => {
  beforeEach(() => {
    setAdminToken('admin-token');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('rotates a key and returns the one-time token', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse(200, { token: 'kg-live-new', id: 'k1', name: 'Prod', expires_at: null })
    );
    vi.stubGlobal('fetch', fetchMock);

    const res = await rotateGatewayKey('k1', 7);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/gateway-keys/k1/rotate');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ expires_in_days: 7 });
    expect(res.token).toBe('kg-live-new');
  });

  it('sends an empty object when rotation uses the server default lifetime', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { token: 'kg-live-new' }));
    vi.stubGlobal('fetch', fetchMock);

    await rotateGatewayKey('k1');

    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({});
  });

  it('surfaces a rotation failure from the server', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(403, { error: 'Token lifecycle is disabled.' })));

    await expect(rotateGatewayKey('k1')).rejects.toThrow('Token lifecycle is disabled.');
  });

  it('sets and clears expiry in days', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { success: true, expires_at: null }));
    vi.stubGlobal('fetch', fetchMock);

    await setGatewayKeyExpiry('k1', 0);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/gateway-keys/k1/expiry');
    expect(JSON.parse(String(init.body))).toEqual({ expires_in_days: 0 });
  });

  it('surfaces an expiry failure from the server', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(404, { error: 'Gateway key not found.' })));

    await expect(setGatewayKeyExpiry('k1', 30)).rejects.toThrow('Gateway key not found.');
  });
});

describe('admin token lifecycle client', () => {
  beforeEach(() => {
    setAdminToken('admin-token');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lists admin tokens', async () => {
    const rows = [{ id: 't1', actor: 'ops', masked_token: 'kg-admin_ab...cd', is_active: true, expires_at: null }];
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(200, rows)));

    await expect(fetchAdminTokens()).resolves.toEqual(rows);
  });

  it('turns a 403 into the lifecycle-disabled error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(async () => jsonResponse(403, { error: 'Token lifecycle is disabled. Set the flag.' }))
    );

    await expect(fetchAdminTokens()).rejects.toBeInstanceOf(LifecycleDisabledError);
    await expect(fetchAdminTokens()).rejects.toThrow('Token lifecycle is disabled. Set the flag.');
  });

  it('issues an admin token for an actor', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { token: 'kg-admin_new', id: 't1' }));
    vi.stubGlobal('fetch', fetchMock);

    await createAdminToken({ actor: 'ha', expires_in_days: 30 });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/admin-tokens');
    expect(JSON.parse(String(init.body))).toEqual({ actor: 'ha', expires_in_days: 30 });
  });

  it('surfaces an issuance failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(400, { error: 'actor is invalid' })));

    await expect(createAdminToken({ actor: 'BAD!' })).rejects.toThrow('actor is invalid');
  });

  it('rotates another admin token, optionally with a lifetime', async () => {
    const fetchMock = vi.fn().mockImplementation(async () => jsonResponse(200, { token: 'kg-admin_r' }));
    vi.stubGlobal('fetch', fetchMock);

    await rotateAdminToken('t1', 7);
    await rotateAdminToken('t1');

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/admin-tokens/t1/rotate');
    expect(JSON.parse(String(init.body))).toEqual({ expires_in_days: 7 });
    const secondInit = fetchMock.mock.calls[1]?.[1] as RequestInit | undefined;
    expect(JSON.parse(String(secondInit?.body))).toEqual({});
  });

  it('rotates the current admin token through the self endpoint', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { token: 'kg-admin_self' }));
    vi.stubGlobal('fetch', fetchMock);

    await rotateOwnAdminToken();

    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/admin-tokens/self/rotate');
  });

  it('revokes an admin token and surfaces failures', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { success: true }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(revokeAdminToken('t1')).resolves.toBeUndefined();
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/admin-tokens/t1/revoke');

    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(404, {})));
    await expect(revokeAdminToken('t1')).rejects.toThrow('Failed to revoke admin token');
  });

  it('sets admin token expiry in days', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { success: true, expires_at: null }));
    vi.stubGlobal('fetch', fetchMock);

    await setAdminTokenExpiry('t1', 0);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/admin-tokens/t1/expiry');
    expect(JSON.parse(String(init.body))).toEqual({ expires_in_days: 0 });
  });

  it('bulk rotates gateway keys with an optional lifetime', async () => {
    const body = { rotated: [{ id: 'k1', name: 'Prod', token: 'kg-live_b', expires_at: null }], skipped: [] };
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, body));
    vi.stubGlobal('fetch', fetchMock);

    await expect(bulkRotateGatewayKeys(['k1', 'k2'], 30)).resolves.toEqual(body);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/gateway-keys/bulk-rotate');
    expect(JSON.parse(String(init.body))).toEqual({ ids: ['k1', 'k2'], expires_in_days: 30 });
  });

  it('surfaces a bulk rotation failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(400, { error: 'ids is required' })));

    await expect(bulkRotateGatewayKeys([])).rejects.toThrow('ids is required');
  });
});

describe('apiFetch', () => {
  beforeEach(() => {
    setAdminToken('admin-token');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('sends the admin token as a bearer header', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, {}));
    vi.stubGlobal('fetch', fetchMock);

    await fetchStats();

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('/api/dashboard/stats');
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer admin-token');
  });

  it('clears the token, broadcasts and throws on 401', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(401, { error: 'Token expired' })));
    const onUnauthorized = vi.fn();
    const unsubscribe = subscribeToUnauthorized(onUnauthorized);

    await expect(fetchStats()).rejects.toBeInstanceOf(UnauthorizedError);

    expect(getAdminToken()).toBe('');
    expect(onUnauthorized).toHaveBeenCalledWith('Token expired');
    unsubscribe();
  });

  it('defaults the broadcast message when the 401 body is empty', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
    const onUnauthorized = vi.fn();
    const unsubscribe = subscribeToUnauthorized(onUnauthorized);

    await expect(fetchStats()).rejects.toThrow('Unauthorized');
    expect(onUnauthorized).toHaveBeenCalledWith('Unauthorized');
    unsubscribe();
  });
});

describe('error handling', () => {
  beforeEach(() => {
    setAdminToken('admin-token');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('throws a per-endpoint message for a failed read, without touching the token', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(500, { error: 'boom' })));

    await expect(fetchProviders()).rejects.toThrow('Failed to fetch providers');
    expect(getAdminToken()).toBe('admin-token');
  });

  it('surfaces the server message from a failed mutation', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(400, { error: 'spec_yaml is invalid' })));

    await expect(saveProvider('bad')).rejects.toThrow('spec_yaml is invalid');
  });

  it('falls back to a generic message when the error body is not JSON', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>oops</html>', { status: 502 })));

    await expect(saveProvider('bad')).rejects.toThrow('Failed to save provider');
  });

  it('propagates network failures unchanged', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));

    await expect(fetchStats()).rejects.toThrow('Failed to fetch');
  });

  it('sends mutations as JSON with the bearer header', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, { success: true }));
    vi.stubGlobal('fetch', fetchMock);

    await addKey({ provider_id: 'p', key_name: 'k', api_key: 'sk-x' });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = new Headers(init.headers);
    expect(url).toBe('/api/keys');
    expect(init.method).toBe('POST');
    expect(headers.get('Content-Type')).toBe('application/json');
    expect(headers.get('Authorization')).toBe('Bearer admin-token');
    expect(JSON.parse(String(init.body))).toEqual({ provider_id: 'p', key_name: 'k', api_key: 'sk-x' });
  });

  it('treats a 401 on a mutation as an auth failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(401, { error: 'Token expired' })));

    await expect(addKey({ provider_id: 'p', key_name: 'k', api_key: 'sk-x' })).rejects.toBeInstanceOf(UnauthorizedError);
    expect(getAdminToken()).toBe('');
  });

  it('returns the success flag from delete endpoints', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse(200, { success: true }))
        .mockResolvedValueOnce(jsonResponse(200, { success: false }))
    );

    await expect(deleteGatewayKey('a')).resolves.toBe(true);
    await expect(deleteGatewayKey('b')).resolves.toBe(false);
  });

  it('builds query strings for filters and pool scoping', async () => {
    // A fresh Response per call: a single instance's body can only be read once.
    const fetchMock = vi.fn().mockImplementation(() => Promise.resolve(jsonResponse(200, [])));
    vi.stubGlobal('fetch', fetchMock);

    await fetchLogs({ status: 'error', endpoint: 'embeddings', limit: 25 });
    await fetchHistory('fast', 50);
    await clearHistory('slow pool');

    const urls = fetchMock.mock.calls.map((call) => call[0] as string);
    expect(urls[0]).toBe('/api/logs?status=error&endpoint=embeddings&limit=25');
    expect(urls[1]).toBe('/api/history?pool=fast&limit=50');
    expect(urls[2]).toBe('/api/history?pool=slow%20pool');
  });
});

describe('fetchAuditLog', () => {
  beforeEach(() => {
    setAdminToken('admin-token');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('requests the bare endpoint when no filters are set', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, []));
    vi.stubGlobal('fetch', fetchMock);

    await fetchAuditLog();

    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/audit');
  });

  it('passes the actor filter and limit as query parameters', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse(200, []));
    vi.stubGlobal('fetch', fetchMock);

    await fetchAuditLog({ actor: 'ops team', limit: 25 });

    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/audit?actor=ops+team&limit=25');
  });

  it('rejects loudly when the trail cannot be read', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(500, { error: 'boom' })));

    await expect(fetchAuditLog()).rejects.toThrow('Failed to fetch the audit trail');
  });
});

describe('errorMessage', () => {
  it('unwraps Error, string and unknown values', () => {
    expect(errorMessage(new Error('boom'))).toBe('boom');
    expect(errorMessage('plain')).toBe('plain');
    expect(errorMessage('')).toBe('Something went wrong');
    expect(errorMessage(undefined)).toBe('Something went wrong');
  });
});
