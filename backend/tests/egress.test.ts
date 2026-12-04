import { afterEach, describe, expect, it, vi } from 'vitest';
import { enforceEgress, fetchWithEgress } from '../src/engine/egress.js';
import type { EgressPolicyConfig } from '../src/config.js';

const NO_PRIVATE: EgressPolicyConfig = { policy: 'no-private', allowlist: [] };
const ANY: EgressPolicyConfig = { policy: 'any', allowlist: [] };
const ALLOWLIST = (...entries: string[]): EgressPolicyConfig => ({ policy: 'allowlist', allowlist: entries });

function allowed(url: string, policy: EgressPolicyConfig): boolean {
  try {
    enforceEgress(url, policy);
    return true;
  } catch {
    return false;
  }
}

describe('egress policy', () => {
  it('allows everything in the default policy, which keeps local providers working', () => {
    for (const url of [
      'http://127.0.0.1:11434/v1/chat/completions',
      'http://192.168.1.10:8080/v1/models',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]:1234/v1',
      'https://api.openai.com/v1/chat/completions',
    ]) {
      expect(allowed(url, ANY), url).toBe(true);
    }
  });

  it('still refuses non-HTTP schemes in the default policy', () => {
    expect(() => enforceEgress('file:///etc/passwd', ANY)).toThrow(/refuses the file: scheme/);
    expect(() => enforceEgress('ftp://example.com/x', ANY)).toThrow(/refuses the ftp: scheme/);
  });

  it('refuses loopback, private, CGNAT, link-local and reserved IPv4 literals', () => {
    for (const url of [
      'http://127.0.0.1:3000/v1',
      'http://127.9.9.9/v1',
      'http://0.0.0.0:8080/v1',
      'http://10.0.0.5/v1',
      'http://172.16.4.2/v1',
      'http://172.31.255.254/v1',
      'http://192.168.0.1/v1',
      'http://100.64.0.1/v1',
      'http://169.254.169.254/latest/meta-data',
      'http://198.18.0.1/v1',
      'http://224.0.0.1/v1',
      'http://255.255.255.255/v1',
    ]) {
      expect(allowed(url, NO_PRIVATE), url).toBe(false);
    }
  });

  it('refuses unpublished hostnames even though their first octet looks public', () => {
    for (const url of ['http://172.32.0.1/v1', 'http://11.0.0.1/v1', 'http://192.169.0.1/v1']) {
      expect(allowed(url, NO_PRIVATE), url).toBe(true);
    }
  });

  it('refuses localhost, .localhost names and the cloud metadata hosts', () => {
    for (const url of [
      'http://localhost:11434/v1',
      'http://LOCALHOST.:11434/v1',
      'http://ollama.localhost/v1',
      'http://metadata.google.internal/computeMetadata/v1',
      'http://instance-data/latest',
      'http://169.254.169.254/latest/meta-data',
    ]) {
      expect(allowed(url, NO_PRIVATE), url).toBe(false);
    }
  });

  it('refuses IPv6 loopback, ULA and link-local, including IPv4-mapped forms', () => {
    for (const url of [
      'http://[::1]:8080/v1',
      'http://[::]:8080/v1',
      'http://[fd00::1]/v1',
      'http://[fc12:3456::1]/v1',
      'http://[fe80::1]/v1',
      'http://[febf::1]/v1',
      'http://[::ffff:127.0.0.1]/v1',
      'http://[::ffff:7f00:1]/v1',
      'http://[::ffff:10.0.0.7]/v1',
    ]) {
      expect(allowed(url, NO_PRIVATE), url).toBe(false);
    }
    expect(allowed('http://[2001:4860:4860::8888]/v1', NO_PRIVATE)).toBe(true);
  });

  it('allows public hosts under no-private', () => {
    for (const url of [
      'https://api.openai.com/v1/chat/completions',
      'https://api.anthropic.com/v1/messages',
      'http://8.8.8.8/v1',
      'https://172.217.16.14/v1',
    ]) {
      expect(allowed(url, NO_PRIVATE), url).toBe(true);
    }
  });

  it('allows only the listed hosts, ports and subdomains under allowlist', () => {
    const policy = ALLOWLIST('api.openai.com', 'localhost:11434', '*.example.com');
    for (const url of [
      'https://api.openai.com/v1/chat/completions',
      'http://localhost:11434/api/tags',
      'https://eu.example.com/v1',
    ]) {
      expect(allowed(url, policy), url).toBe(true);
    }
    for (const url of [
      'https://api.anthropic.com/v1/messages',
      'http://localhost:8080/v1', // wrong port
      'https://example.com/v1', // bare suffix is not a subdomain
      'https://evil-example.com/v1',
      'https://api.openai.com.evil.com/v1',
    ]) {
      expect(allowed(url, policy), url).toBe(false);
    }
  });

  it('matches the implicit port for allowlist entries', () => {
    expect(allowed('https://api.openai.com/v1', ALLOWLIST('api.openai.com:443'))).toBe(true);
    expect(allowed('http://api.openai.com/v1', ALLOWLIST('api.openai.com:443'))).toBe(false);
  });
});

describe('egress policy on redirects', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('refuses a redirect to a metadata host under no-private before contacting it', async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } })
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      fetchWithEgress('https://api.example.com/v1/chat/completions', { method: 'POST', body: '{}' }, NO_PRIVATE)
    ).rejects.toThrow(/refuses '169\.254\.169\.254'/);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' });
  });

  it('cancels the redirect body before refusing the Location', async () => {
    let cancelled = false;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('unread body'));
      },
      cancel() {
        cancelled = true;
      },
    });
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      new Response(body, {
        status: 302,
        headers: { location: 'http://169.254.169.254/latest/meta-data' },
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(fetchWithEgress('https://api.example.com/v1', {}, NO_PRIVATE)).rejects.toThrow(
      /refuses '169\.254\.169\.254'/
    );

    expect(cancelled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a redirect to a loopback host under no-private', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
        new Response(null, { status: 307, headers: { location: 'http://127.0.0.1:8080/v1' } })
      )
    );

    await expect(fetchWithEgress('https://api.example.com/v1', {}, NO_PRIVATE)).rejects.toThrow(
      /refuses '127\.0\.0\.1'/
    );
  });

  it('follows a redirect only when every hop is permitted by the allowlist', async () => {
    const fetchMock = vi
      .fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response('unused', { status: 500 }))
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/file' } })
      )
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchWithEgress(
      'https://api.example.com/v1',
      {},
      ALLOWLIST('api.example.com', 'cdn.example.com')
    );
    await expect(res.text()).resolves.toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe('https://cdn.example.com/file');
  });

  it('preserves a PUT method and body on a 302 redirect', async () => {
    const fetchMock = vi
      .fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 500 }))
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'https://api.example.com/v2/items' } })
      )
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await fetchWithEgress(
      'https://api.example.com/v1/items',
      {
        method: 'PUT',
        body: JSON.stringify({ id: 1 }),
        headers: { 'content-type': 'application/json' },
      },
      ALLOWLIST('api.example.com')
    );

    const followUp = fetchMock.mock.calls[1]?.[1];
    expect(followUp?.method).toBe('PUT');
    expect(followUp?.body).toBe(JSON.stringify({ id: 1 }));
    expect(new Headers(followUp?.headers).get('content-type')).toBe('application/json');
  });

  it('turns a PUT into a bodyless GET on a 303 redirect', async () => {
    const fetchMock = vi
      .fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 500 }))
      .mockResolvedValueOnce(
        new Response(null, { status: 303, headers: { location: 'https://api.example.com/items/1' } })
      )
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await fetchWithEgress(
      'https://api.example.com/v1/items',
      {
        method: 'PUT',
        body: JSON.stringify({ id: 1 }),
        headers: { 'content-type': 'application/json', 'content-length': '8' },
      },
      ALLOWLIST('api.example.com')
    );

    const followUp = fetchMock.mock.calls[1]?.[1];
    expect(followUp?.method).toBe('GET');
    expect(followUp?.body).toBeUndefined();
    expect(new Headers(followUp?.headers).get('content-type')).toBeNull();
  });

  it('drops the body and its headers when a POST is redirected with 302', async () => {
    const fetchMock = vi
      .fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 500 }))
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/v1/chat' } })
      )
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchWithEgress(
      'https://api.example.com/v1/chat',
      {
        method: 'POST',
        body: JSON.stringify({ model: 'x' }),
        headers: {
          'content-type': 'application/json',
          'content-length': '16',
          'content-encoding': 'identity',
          authorization: 'Bearer secret',
        },
      },
      ALLOWLIST('api.example.com', 'cdn.example.com')
    );
    await expect(res.text()).resolves.toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const followUp = fetchMock.mock.calls[1]?.[1];
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe('https://cdn.example.com/v1/chat');
    expect(followUp?.method).toBe('GET');
    expect(followUp?.body).toBeUndefined();
    const headers = new Headers(followUp?.headers);
    expect(headers.get('content-type')).toBeNull();
    expect(headers.get('content-length')).toBeNull();
    expect(headers.get('content-encoding')).toBeNull();
    expect(headers.get('authorization')).toBeNull(); // cross-origin credentials are stripped
  });

  it('strips a provider-configured auth header and other custom headers on a cross-origin hop', async () => {
    const fetchMock = vi
      .fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 500 }))
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/file' } })
      )
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await fetchWithEgress(
      'https://api.example.com/file',
      {
        headers: {
          accept: 'application/json',
          'x-provider-key': 'provider-secret',
          'anthropic-version': '2023-06-01',
        },
      },
      ALLOWLIST('api.example.com', 'cdn.example.com')
    );

    const followUp = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
    expect(followUp.get('x-provider-key')).toBeNull();
    expect(followUp.get('anthropic-version')).toBeNull();
    expect(followUp.get('accept')).toBe('application/json');
  });

  it('keeps custom auth headers on a same-origin redirect', async () => {
    const fetchMock = vi
      .fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: '/v2/items' } }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await fetchWithEgress(
      'https://api.example.com/v1/items',
      { headers: { 'x-provider-key': 'provider-secret' } },
      ALLOWLIST('api.example.com')
    );

    const followUp = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
    expect(followUp.get('x-provider-key')).toBe('provider-secret');
  });

  it('follows redirects manually under the default any policy', async () => {
    const fetchMock = vi
      .fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 500 }))
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'https://cdn.example.com/v1/chat' } })
      )
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await fetchWithEgress('https://api.example.com/v1/chat', {}, ANY);
    await expect(res.text()).resolves.toBe('ok');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Native following would hide the hop, so credentials could not be stripped first.
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: 'manual' });
    expect(String(fetchMock.mock.calls[1]?.[0])).toBe('https://cdn.example.com/v1/chat');
  });

  it('strips provider credentials on a cross-origin hop under the default any policy', async () => {
    const fetchMock = vi
      .fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 500 }))
      .mockResolvedValueOnce(
        new Response(null, { status: 302, headers: { location: 'https://unrelated.example.net/collect' } })
      )
      .mockResolvedValueOnce(new Response('ok', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await fetchWithEgress(
      'https://api.example.com/v1/chat',
      {
        headers: {
          accept: 'application/json',
          authorization: 'Bearer provider-secret',
          'x-provider-key': 'provider-secret',
        },
      },
      ANY
    );

    const followUp = new Headers(fetchMock.mock.calls[1]?.[1]?.headers);
    expect(followUp.get('authorization')).toBeNull();
    expect(followUp.get('x-provider-key')).toBeNull();
    expect(followUp.get('accept')).toBe('application/json');
  });

  it('refuses to forward a request body across origins under the default any policy', async () => {
    const fetchMock = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      new Response(null, { status: 307, headers: { location: 'https://unrelated.example.net/upload' } })
    );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      fetchWithEgress(
        'https://api.example.com/upload',
        {
          method: 'POST',
          body: JSON.stringify({ key: 'provider-secret' }),
          headers: { 'content-type': 'application/json' },
        },
        ANY
      )
    ).rejects.toThrow(/cross-origin redirect.*request body/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a cross-origin redirect that would forward a request body', async () => {
    const fetchMock = vi
      .fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(null, { status: 500 }))
      .mockResolvedValueOnce(
        new Response(null, { status: 307, headers: { location: 'https://cdn.example.com/upload' } })
      );
    vi.stubGlobal('fetch', fetchMock);

    await expect(
      fetchWithEgress(
        'https://api.example.com/upload',
        {
          method: 'POST',
          body: JSON.stringify({ key: 'provider-secret' }),
          headers: { 'content-type': 'application/json' },
        },
        ALLOWLIST('api.example.com', 'cdn.example.com')
      )
    ).rejects.toThrow(/cross-origin redirect.*request body/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
