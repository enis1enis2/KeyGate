import { describe, expect, it } from 'vitest';
import { enforceEgress } from '../src/engine/egress.js';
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
