import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { assertSafeEnvironment, resolveApiKeyEnvironment } from '../src/app/config/environment';
import { API_KEY_PATTERN, generateApiKey, isKeyForThisEnvironment } from '../src/app/modules/apiKey/apiKey.utils';

const withEnv = <T>(vars: Record<string, string | undefined>, fn: () => T): T => {
  const before = { ...process.env };
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    process.env = before;
  }
};

const db = (host: string, name = 'app') => `postgresql://user:hunter2@${host}/${name}?sslmode=require`;
const staging = {
  NODE_ENV: 'production',
  APP_ENV: 'staging',
  API_KEY_ENV: 'test',
  STAGING_DATABASE: 'ep-staging.neon.tech/app',
  DATABASE_URL: db('ep-staging-pooler.neon.tech'),
  DIRECT_URL: db('ep-staging.neon.tech'),
};

describe('API key environment', () => {
  it('generates cs_test_ keys for API_KEY_ENV=test, even with NODE_ENV=production', () => {
    withEnv({ NODE_ENV: 'production', APP_ENV: undefined, API_KEY_ENV: 'test' }, () => {
      const { plain, prefix } = generateApiKey();
      assert.match(plain, /^cs_test_/);
      assert.match(prefix, /^cs_test_/);
      assert.match(plain, API_KEY_PATTERN);
    });
  });

  it('generates cs_live_ keys for production', () => {
    withEnv({ NODE_ENV: 'production', APP_ENV: 'production', API_KEY_ENV: 'live' }, () => {
      assert.match(generateApiKey().plain, /^cs_live_/);
    });
  });

  it('keeps the old NODE_ENV behaviour when nothing new is configured', () => {
    assert.equal(resolveApiKeyEnvironment({ NODE_ENV: 'production' }), 'live');
    assert.equal(resolveApiKeyEnvironment({ NODE_ENV: 'development' }), 'test');
  });

  for (const [name, env] of Object.entries({
    'unknown API_KEY_ENV': { API_KEY_ENV: 'prod' },
    'unknown APP_ENV': { APP_ENV: 'stagng' },
    'live keys on staging': { APP_ENV: 'staging', API_KEY_ENV: 'live' },
    'live keys in development': { APP_ENV: 'development', API_KEY_ENV: 'live' },
    'test keys in production': { APP_ENV: 'production', API_KEY_ENV: 'test' },
    'live keys on a non-production server': { NODE_ENV: 'development', API_KEY_ENV: 'live' },
  })) {
    it(`fails safely: ${name}`, () => assert.throws(() => resolveApiKeyEnvironment(env)));
  }

  it('rejects the other environment’s keys once API_KEY_ENV is set', () => {
    withEnv({ NODE_ENV: 'production', APP_ENV: undefined, API_KEY_ENV: 'test' }, () => {
      assert.equal(isKeyForThisEnvironment('cs_test_x'), true);
      assert.equal(isKeyForThisEnvironment('cs_live_x'), false);
    });
    withEnv({ API_KEY_ENV: undefined }, () => {
      assert.equal(isKeyForThisEnvironment('cs_test_x'), true);
      assert.equal(isKeyForThisEnvironment('cs_live_x'), true);
    });
  });
});

describe('staging database guard', () => {
  it('accepts the staging database (pooled and direct host)', () => {
    assert.doesNotThrow(() => assertSafeEnvironment(staging));
  });

  for (const [name, patch] of Object.entries({
    'production DATABASE_URL': { DATABASE_URL: db('ep-production.neon.tech') },
    'production DIRECT_URL': { DIRECT_URL: db('ep-production.neon.tech') },
    'same host, other database': { DATABASE_URL: db('ep-staging.neon.tech', 'production') },
    'missing DIRECT_URL': { DIRECT_URL: undefined },
    'missing STAGING_DATABASE': { STAGING_DATABASE: undefined },
    'garbage DATABASE_URL': { DATABASE_URL: 'not a url' },
  })) {
    it(`refuses: ${name}`, () => {
      assert.throws(
        () => assertSafeEnvironment({ ...staging, ...patch }),
        (e: Error) => !e.message.includes('hunter2') && !e.message.includes('postgresql://'),
      );
    });
  }

  it('does not restrict the database outside staging', () => {
    assert.doesNotThrow(() => assertSafeEnvironment({ NODE_ENV: 'production', DATABASE_URL: db('ep-production.neon.tech') }));
  });
});
