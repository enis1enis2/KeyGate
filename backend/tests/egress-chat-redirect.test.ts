import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http from 'http';
import dns from 'node:dns';
import type { AddressInfo } from 'net';
import type { FastifyInstance } from 'fastify';
import yaml from 'yaml';

// Must be set before src/config.ts is imported. The dynamic imports below keep that ordering:
// a static import of buildServer/db would load config first and pin the default policy.
process.env.KEYGATE_EGRESS_POLICY = 'no-private';

const PROVIDER_ID = 'redirect-test-provider';
const POOL = 'redirect-test-pool';
const FAKE_PROVIDER_HOST = 'provider.public.test';

describe('chat proxy redirect egress (no-private)', () => {
  let app: FastifyInstance;
  let appPort = 0;
  let providerServer: http.Server;
  let targetServer: http.Server;
  let providerPort = 0;
  let targetPort = 0;
  let providerHits = 0;
  let targetHits = 0;
  let gatewayToken = '';
  const originalLookup = dns.lookup;

  beforeAll(async () => {
    // The provider must pass the no-private literal check, but resolve to the local test
    // server so the test does not depend on public DNS or a writable hosts file.
    type LookupCallback = (err: NodeJS.ErrnoException | null, address: string, family: number) => void;
    const patchedLookup = (
      hostname: string,
      options: dns.LookupOptions | dns.LookupAllOptions | LookupCallback,
      callback?: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void
    ): void => {
      const cb = typeof options === 'function' ? options : callback;
      const opts = typeof options === 'function' ? {} : options;
      if (hostname === FAKE_PROVIDER_HOST) {
        if ('all' in opts && opts.all) {
          (cb as unknown as (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void)(
            null,
            [{ address: '127.0.0.1', family: 4 }]
          );
        } else {
          (cb as unknown as LookupCallback)(null, '127.0.0.1', 4);
        }
        return;
      }
      (originalLookup as unknown as (host: string, options: unknown, cb: unknown) => void)(
        hostname,
        options,
        callback
      );
    };
    (dns as unknown as { lookup: typeof dns.lookup }).lookup = patchedLookup as unknown as typeof dns.lookup;

    targetServer = http.createServer((_req, res) => {
      targetHits += 1;
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('metadata secrets');
    });
    await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', () => resolve()));
    targetPort = (targetServer.address() as AddressInfo).port;

    providerServer = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        providerHits += 1;
        // A provider-controlled redirect to a private/metadata address.
        res.writeHead(302, { Location: `http://127.0.0.1:${targetPort}/latest/meta-data/` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => providerServer.listen(0, '127.0.0.1', () => resolve()));
    providerPort = (providerServer.address() as AddressInfo).port;

    const { CONFIG } = await import('../src/config.js');
    expect(CONFIG.egress.policy).toBe('no-private');

    const { ProviderRepo, ApiKeyRepo, ModelAliasRepo, GatewayKeyRepo } = await import('../src/db/index.js');
    const { encryptSecret, generateGatewayToken } = await import('../src/crypto.js');

    ProviderRepo.create({
      id: PROVIDER_ID,
      name: 'Redirect Test Provider',
      preset: 'custom',
      spec_yaml: yaml.stringify({
        id: PROVIDER_ID,
        name: 'Redirect Test Provider',
        preset: 'custom',
        base_url: `http://${FAKE_PROVIDER_HOST}:${providerPort}/v1`,
        endpoint_paths: { chat: '/chat/completions' },
        http_method: 'POST',
        auth: { type: 'header', name: 'Authorization', template: 'Bearer {{key}}' },
      }),
    });

    const enc = encryptSecret('redirect-test-key');
    ApiKeyRepo.create({
      id: 'redirect-test-key',
      provider_id: PROVIDER_ID,
      key_name: 'Redirect Test Key',
      encrypted_key: enc.encrypted,
      iv: enc.iv,
      tag: enc.tag,
      key_prefix: 'redir',
      key_suffix: '-key',
    });

    ModelAliasRepo.upsert({
      id: 'redirect-test-alias',
      alias_name: POOL,
      strategy: 'priority',
      targets_json: JSON.stringify([
        { provider_id: PROVIDER_ID, model: 'test', weight: 100, priority: 1 },
      ]),
      hedging_enabled: false,
      hedged_delay_ms: 500,
      timeout_ms: 10000,
      is_active: true,
      endpoint_kind: 'chat',
    });

    const token = generateGatewayToken('kg-test');
    gatewayToken = token.rawToken;
    GatewayKeyRepo.create({
      id: 'redirect-test-gateway-key',
      name: 'Redirect Test Client',
      token_hash: token.tokenHash,
      token_prefix: token.tokenPrefix,
      token_suffix: token.tokenSuffix,
    });

    const { buildServer } = await import('../src/server.js');
    app = await buildServer();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const address = app.server.address();
    appPort = typeof address === 'object' && address !== null ? address.port : 0;
  });

  afterAll(async () => {
    (dns as unknown as { lookup: typeof dns.lookup }).lookup = originalLookup;
    delete process.env.KEYGATE_EGRESS_POLICY;
    if (app) await app.close();
    if (providerServer) await new Promise<void>((resolve) => providerServer.close(() => resolve()));
    if (targetServer) await new Promise<void>((resolve) => targetServer.close(() => resolve()));
  });

  it('fails /v1/chat/completions when the provider redirects to a private host', async () => {
    const res = await fetch(`http://127.0.0.1:${appPort}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${gatewayToken}`,
      },
      body: JSON.stringify({
        model: POOL,
        messages: [{ role: 'user', content: 'hello' }],
      }),
    });

    const body = await res.text();
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(body).toMatch(/egress policy refuses '127\.0\.0\.1'/);
    expect(providerHits).toBe(1);
    expect(targetHits).toBe(0);
  });
});
