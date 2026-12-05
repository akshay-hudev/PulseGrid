import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/config/env';

const valid = {
  DATABASE_URL: 'postgresql://user:pass@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  API_INTERNAL_SECRET: 'x'.repeat(32),
};

function issuesFor(env: Record<string, string>): string[] {
  try {
    loadConfig(env);
    return [];
  } catch (error) {
    if (error instanceof ConfigError) return error.issues;
    throw error;
  }
}

describe('loadConfig', () => {
  it('applies safe defaults for optional settings', () => {
    const config = loadConfig(valid);
    expect(config.PROCESS_ROLES).toEqual(['api']);
    expect(config.RATE_WINDOW_MS).toBe(3_600_000);
    expect(config.DELIVERY_MODE).toBe('sandbox');
    expect(config.DEMO_LOGIN_ENABLED).toBe(false);
  });

  it('fails fast on a missing or short internal secret and on missing URLs', () => {
    expect(issuesFor({ ...valid, API_INTERNAL_SECRET: 'short' }).join()).toMatch(/API_INTERNAL_SECRET/);
    expect(issuesFor({ REDIS_URL: valid.REDIS_URL, API_INTERNAL_SECRET: valid.API_INTERNAL_SECRET }).join()).toMatch(/DATABASE_URL/);
    expect(issuesFor({ ...valid, REDIS_URL: 'http://localhost' }).join()).toMatch(/REDIS_URL/);
  });

  it('treats empty strings from .env templates as unset', () => {
    expect(issuesFor({ ...valid, API_INTERNAL_SECRET: '' }).join()).toMatch(/API_INTERNAL_SECRET/);
  });

  it('parses role lists and rejects unknown roles', () => {
    expect(loadConfig({ ...valid, PROCESS_ROLES: 'api, worker,reconciler', SMTP_HOST: 'localhost' }).PROCESS_ROLES).toEqual([
      'api',
      'worker',
      'reconciler',
    ]);
    expect(issuesFor({ ...valid, PROCESS_ROLES: 'api,scheduler' }).join()).toMatch(/PROCESS_ROLES/);
  });

  it('requires a delivery target only when this process runs the worker', () => {
    expect(issuesFor({ ...valid, PROCESS_ROLES: 'worker' }).join()).toMatch(/SMTP_HOST/);
    expect(issuesFor({ ...valid, PROCESS_ROLES: 'worker', DELIVERY_TRANSPORT: 'http-gateway' }).join()).toMatch(/SMTP_GATEWAY_URL/);
  });

  it('refuses sandbox mode with an SMTP host that relays to real inboxes', () => {
    const worker = { ...valid, PROCESS_ROLES: 'worker' };
    expect(issuesFor({ ...worker, SMTP_HOST: 'smtp.gmail.com' }).join()).toMatch(/sandbox/);
    expect(issuesFor({ ...worker, SMTP_HOST: 'smtp.ethereal.email' })).toEqual([]);
    expect(issuesFor({ ...worker, SMTP_HOST: 'smtp.gmail.com', DELIVERY_MODE: 'live' })).toEqual([]);
  });

  it('rejects localhost CORS origins in production', () => {
    expect(issuesFor({ ...valid, NODE_ENV: 'production' }).join()).toMatch(/CORS_ORIGINS/);
  });

  it('requires the SENDING lease to outlive the delivery timeout', () => {
    expect(issuesFor({ ...valid, SENDING_LEASE_MS: '10000', DELIVERY_TIMEOUT_MS: '30000' }).join()).toMatch(/SENDING_LEASE_MS/);
  });
});
