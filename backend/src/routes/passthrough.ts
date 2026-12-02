import type { FastifyPluginAsync, FastifyRequest, FastifyReply } from 'fastify';
import crypto from 'crypto';
import { CONFIG } from '../config.js';
import {
  authorizeGatewayKey,
  isProviderReachableByKey,
  sendAuthError,
} from '../auth.js';
import { SmartRouter } from '../engine/router.js';
import { decryptSecret } from '../crypto.js';
import { TemplateMapper } from '../engine/mapper.js';
import { CircuitBreakerManager } from '../engine/circuit-breaker.js';
import {
  MULTIPART_BOUNDARY_PREFIX,
  readMultipart,
  serializeMultipart,
} from '../engine/proxy.js';
import { assertEgressAllowed } from '../engine/egress.js';
import { RequestLogRepo } from '../db/index.js';
import { errorMessage } from '../errors.js';
import { quotaRejections } from '../metrics.js';

// DECISION: Request headers are allowlisted rather than blocklisted (which is what the audit
// finding called for). The gateway is a shared egress boundary: a client `Cookie`, `Forwarded`
// or `X-Forwarded-*`/`X-Real-IP` header must never reach api.openai.com, and an arbitrary client
// header must not be able to smuggle credentials or tenant hints upstream. Provider auth comes
// from the provider spec (`applyAuth`), never from the client, so nothing here authenticates.
const FORWARDED_REQUEST_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'content-type',
  'idempotency-key',
  'user-agent',
  // Conditional/paged reads keep file and batch passthrough usable.
  'range',
  'if-match',
  'if-none-match',
  'if-modified-since',
  'if-unmodified-since',
  'prefer',
  // Provider-version negotiation that callers legitimately need on OpenAI/Anthropic APIs.
  'openai-beta',
  'openai-organization',
  'openai-project',
  'anthropic-version',
  'anthropic-beta',
]);
const FORWARDED_REQUEST_PREFIXES = ['openai-', 'anthropic-'];

// Response headers are allowlisted for the same reason: an upstream `Set-Cookie` must not
// overwrite cookies on the gateway origin, and upstream internals stay upstream.
const FORWARDED_RESPONSE_HEADERS = new Set([
  'accept-ranges',
  'cache-control',
  'content-disposition',
  'content-range',
  'content-type',
  'date',
  'etag',
  'last-modified',
  'location',
  'request-id',
  'retry-after',
  'vary',
  'x-request-id',
]);
const FORWARDED_RESPONSE_PREFIXES = ['x-ratelimit-', 'openai-', 'anthropic-'];

function isForwardedRequestHeader(lower: string): boolean {
  return (
    FORWARDED_REQUEST_HEADERS.has(lower) ||
    FORWARDED_REQUEST_PREFIXES.some((prefix) => lower.startsWith(prefix))
  );
}

function isForwardedResponseHeader(lower: string): boolean {
  return (
    FORWARDED_RESPONSE_HEADERS.has(lower) ||
    FORWARDED_RESPONSE_PREFIXES.some((prefix) => lower.startsWith(prefix))
  );
}

// DECISION: The wildcard resolves against the provider base_url. Dot segments (literal or
// percent-encoded, forward or backslash separated) would let the client escape the base
// path prefix — e.g. `/v1/passthrough/p/../../admin` hitting `https://host/admin` with the
// operator's provider credential attached — so they are rejected outright, and the final
// URL is additionally verified to stay on the base origin under the base path.
function resolvePassthroughTarget(baseUrl: string, wildcard: string): string | null {
  const hasDotDot = (value: string): boolean => /(^|[\\/])\.\.([\\/]|$)/.test(value);
  const decodedOnce = (() => {
    try {
      return decodeURIComponent(wildcard);
    } catch {
      return wildcard;
    }
  })();
  if (hasDotDot(wildcard) || hasDotDot(decodedOnce)) return null;

  const relative = wildcard.replace(/^[\\/]+/, '');
  try {
    const base = new URL(baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
    const target = new URL(relative, base);
    if (target.origin !== base.origin) return null;
    if (!target.pathname.startsWith(base.pathname)) return null;
    return target.toString();
  } catch {
    return null;
  }
}

export const passthroughRoutes: FastifyPluginAsync = async (fastify) => {
  // DECISION: Support all HTTP methods for passthrough to accommodate arbitrary endpoints (images, audio, embeddings, fine-tuning).
  fastify.all('/v1/passthrough/:provider/*', {
    config: { rateLimit: { max: CONFIG.rateLimit.v1Max } },
  }, async (request: FastifyRequest, reply: FastifyReply) => {
    // No pool alias to scope against here, so pool scope is enforced at the provider level:
    // a key restricted to specific pools may only reach providers those pools target.
    // rpm/tpm limits on the gateway key still apply.
    const auth = authorizeGatewayKey(request);
    if (!auth.authenticated) {
      return sendAuthError(reply, auth);
    }

    const { provider } = request.params as { provider: string };
    const wildcard = (request.params as { '*'?: string })['*'] || '';

    if (auth.key && !isProviderReachableByKey(auth.key, provider)) {
      quotaRejections.inc({ scope: 'model_not_allowed' });
      return reply.status(403).send({
        error: {
          message: `Gateway API key is not permitted to reach provider '${provider}'.`,
          type: 'invalid_request_error',
          param: null,
          code: 'model_not_allowed',
        },
      });
    }

    const router = SmartRouter.getInstance();
    const spec = router.getProviderSpec(provider);
    if (!spec) {
      return reply.status(404).send({
        error: {
          message: `Provider '${provider}' not found or inactive.`,
          type: 'invalid_request_error',
          code: 'model_not_found',
        },
      });
    }

    const targetUrl = resolvePassthroughTarget(spec.base_url, wildcard);
    if (!targetUrl) {
      return reply.status(400).send({
        error: {
          message: 'Invalid passthrough path: it must stay within the provider base URL.',
          type: 'invalid_request_error',
          param: null,
          code: 'invalid_path',
        },
      });
    }

    const candidateKeys = router.getCandidateKeys(provider);
    if (candidateKeys.length === 0) {
      return reply.status(503).send({
        error: {
          message: `No healthy active keys available for provider '${provider}'.`,
          type: 'api_error',
          code: 'upstream_unavailable',
        },
      });
    }

    const selectedKey = candidateKeys[0]!.key;
    const decryptedKey = decryptSecret(selectedKey.encrypted_key, selectedKey.iv, selectedKey.tag);

    // Forward only the allowlisted client headers (see FORWARDED_REQUEST_HEADERS); everything
    // else — cookies, proxy identity, client-supplied auth — is dropped here.
    const forwardHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(request.headers)) {
      const lower = k.toLowerCase();
      if (!v || !isForwardedRequestHeader(lower)) continue;
      forwardHeaders[lower] = Array.isArray(v) ? v[0]! : v;
    }

    // Apply upstream auth
    const authed = TemplateMapper.applyAuth(spec, decryptedKey, targetUrl, forwardHeaders, request.body);

    // `applyAuth` can append a query parameter, so re-validate the final URL rather than
    // trusting the earlier check. The client only chooses a path inside the admin-configured
    // provider base; origin, protocol and the base path prefix must all still match.
    let upstreamUrl: URL;
    try {
      upstreamUrl = new URL(authed.url);
      const baseUrl = new URL(spec.base_url.endsWith('/') ? spec.base_url : `${spec.base_url}/`);
      if (upstreamUrl.protocol !== 'http:' && upstreamUrl.protocol !== 'https:') {
        throw new Error('unsupported provider protocol');
      }
      if (upstreamUrl.origin !== baseUrl.origin || !upstreamUrl.pathname.startsWith(baseUrl.pathname)) {
        throw new Error('target escaped the provider base URL');
      }
    } catch (err) {
      return reply.status(400).send({
        error: {
          message: `Invalid passthrough target: ${errorMessage(err)}`,
          type: 'invalid_request_error',
          param: null,
          code: 'invalid_path',
        },
      });
    }

    try {
      assertEgressAllowed(upstreamUrl);
    } catch (err) {
      return reply.status(403).send({
        error: {
          message: `Provider '${provider}' is blocked by the deployment egress policy: ${errorMessage(err)}`,
          type: 'invalid_request_error',
          param: null,
          code: 'egress_blocked',
        },
      });
    }

    const startTime = Date.now();
    const traceId = crypto.randomUUID();
    let clientCommitted = false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CONFIG.defaultTimeoutMs);
    try {
      const fetchOpts: RequestInit = {
        method: request.method,
        headers: authed.headers,
        signal: controller.signal,
        // DECISION: Never follow upstream redirects here. The URL is built from the client's path,
        // so a provider endpoint that answers 3xx could otherwise bounce the gateway — and the
        // operator's network position — to any host it names (cloud metadata, internal services).
        // `fetch` follows redirects by default and the origin/base-path check above only validates
        // the first hop. The 3xx is relayed to the caller instead (`location` is in
        // FORWARDED_RESPONSE_HEADERS), so a client that wants the redirect can follow it itself.
        redirect: 'manual',
      };

      const upperMethod = request.method.toUpperCase();
      if (['POST', 'PUT', 'PATCH'].includes(upperMethod)) {
        const contentType = String(request.headers['content-type'] ?? '');
        if (contentType.includes('multipart/form-data')) {
          const entries = await readMultipart(request);
          const boundary = `${MULTIPART_BOUNDARY_PREFIX}${crypto.randomUUID()}`;
          authed.headers['content-type'] = `multipart/form-data; boundary=${boundary}`;
          fetchOpts.body = serializeMultipart(entries, boundary) as unknown as BodyInit;
        } else if (authed.bodyObj !== undefined) {
          fetchOpts.body = typeof authed.bodyObj === 'string' ? authed.bodyObj : JSON.stringify(authed.bodyObj);
        }
      }

      // The client-controlled path was validated against the admin-configured provider
      // origin immediately above; it cannot change host, protocol or escape the base path, and
      // redirects are not followed (see `redirect` above). Accepted risk — see report.md §10.3.
      const upstreamRes = await fetch(upstreamUrl, fetchOpts);
      clearTimeout(timer);
      const latencyMs = Date.now() - startTime;

      const isKeyFailure =
        !upstreamRes.ok &&
        (upstreamRes.status === 429 ||
          upstreamRes.status === 401 ||
          upstreamRes.status === 403 ||
          upstreamRes.status >= 500);
      if (upstreamRes.ok) {
        CircuitBreakerManager.getInstance().recordCallResult(selectedKey.id, true, latencyMs);
      } else if (isKeyFailure) {
        CircuitBreakerManager.getInstance().recordCallResult(selectedKey.id, false, latencyMs);
      }

      RequestLogRepo.insert({
        id: crypto.randomUUID(),
        trace_id: traceId,
        gateway_key_id: auth.keyId || null,
        alias_name: null,
        provider_id: provider,
        key_id: selectedKey.id,
        model: wildcard || 'passthrough',
        status: upstreamRes.ok ? 'success' : 'error',
        status_code: upstreamRes.status,
        // A relayed 3xx (never followed) is not a key failure; the status code carries the detail.
        error_type: upstreamRes.ok ? null : upstreamRes.status === 429 ? 'rate_limit' : upstreamRes.status >= 500 ? 'retryable' : 'fatal',
        latency_ms: latencyMs,
        prompt_tokens: 0,
        completion_tokens: 0,
        is_stream: 0,
        is_hedged: 0,
        request_snippet: `${upperMethod} /${wildcard}`.slice(0, 300),
        response_snippet: `HTTP ${upstreamRes.status}`,
        endpoint: 'passthrough',
        cost: 0,
        pool_name: null,
        created_at: new Date().toISOString(),
      });

      // DECISION: The response is streamed chunk-by-chunk instead of buffered, so large files
      // and SSE streams pass through with bounded memory. Length/encoding headers are dropped
      // because fetch already decoded the body: keeping them would desync the client. Only the
      // response headers in FORWARDED_RESPONSE_HEADERS are relayed (no upstream `Set-Cookie`).
      const forwarded: Record<string, string> = {};
      upstreamRes.headers.forEach((val, k) => {
        const lower = k.toLowerCase();
        if (!isForwardedResponseHeader(lower)) return;
        forwarded[lower] = val;
      });
      forwarded['x-trace-id'] = traceId;

      reply.raw.writeHead(upstreamRes.status, forwarded);
      clientCommitted = true;

      const body = upstreamRes.body;
      if (body) {
        const asyncBody = body as unknown as AsyncIterable<Uint8Array>;
        for await (const chunk of asyncBody) {
          if (!reply.raw.write(Buffer.from(chunk))) {
            await new Promise<void>((resolve) => reply.raw.once('drain', () => resolve()));
          }
        }
      }
      reply.raw.end();
      return reply;
    } catch (err) {
      clearTimeout(timer);
      const latencyMs = Date.now() - startTime;
      const isTimeout = err instanceof Error && err.name === 'AbortError';
      CircuitBreakerManager.getInstance().recordCallResult(selectedKey.id, false, latencyMs);
      RequestLogRepo.insert({
        id: crypto.randomUUID(),
        trace_id: traceId,
        gateway_key_id: auth.keyId || null,
        alias_name: null,
        provider_id: provider,
        key_id: selectedKey.id,
        model: wildcard || 'passthrough',
        status: 'error',
        status_code: isTimeout ? 504 : 502,
        error_type: isTimeout ? 'timeout' : 'retryable',
        latency_ms: latencyMs,
        prompt_tokens: 0,
        completion_tokens: 0,
        is_stream: 0,
        is_hedged: 0,
        request_snippet: `${request.method.toUpperCase()} /${wildcard}`.slice(0, 300),
        response_snippet: errorMessage(err).slice(0, 300),
        endpoint: 'passthrough',
        cost: 0,
        pool_name: null,
        created_at: new Date().toISOString(),
      });
      if (clientCommitted) {
        reply.raw.end();
        return reply;
      }
      return reply.status(isTimeout ? 504 : 502).send({ error: { message: `Passthrough failed: ${errorMessage(err)}` } });
    }
  });
};
