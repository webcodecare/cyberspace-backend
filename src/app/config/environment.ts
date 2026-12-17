/**
 * Deployment environment rules (production / staging / development).
 * Pure functions over an env object so they can be tested; `server.ts` runs them before listening.
 */
type Env = Record<string, string | undefined>;

export type ApiKeyEnvironment = 'live' | 'test';

const APP_ENVS = ['production', 'staging', 'development'];

const value = (env: Env, name: string) => env[name]?.trim() || undefined;

/** `API_KEY_ENV` decides the key prefix. Only when it is unset do we fall back to NODE_ENV (existing deployments). */
export const resolveApiKeyEnvironment = (env: Env): ApiKeyEnvironment => {
  const appEnv = value(env, 'APP_ENV');
  if (appEnv !== undefined && !APP_ENVS.includes(appEnv)) {
    throw new Error(`APP_ENV must be one of: ${APP_ENVS.join(', ')}`);
  }

  const keyEnv = value(env, 'API_KEY_ENV') ?? (env.NODE_ENV === 'production' && appEnv !== 'staging' ? 'live' : 'test');
  if (keyEnv !== 'live' && keyEnv !== 'test') throw new Error('API_KEY_ENV must be "test" or "live"');

  if (appEnv === 'staging' && keyEnv !== 'test') throw new Error('APP_ENV=staging requires API_KEY_ENV=test');
  if (appEnv === 'development' && keyEnv !== 'test') throw new Error('APP_ENV=development requires API_KEY_ENV=test');
  if (appEnv === 'production' && keyEnv !== 'live') throw new Error('APP_ENV=production requires API_KEY_ENV=live');
  if (keyEnv === 'live' && appEnv === undefined && env.NODE_ENV !== 'production') {
    throw new Error('API_KEY_ENV=live requires APP_ENV=production (or NODE_ENV=production)');
  }
  return keyEnv;
};

/** "host/database" of a PostgreSQL URL, without credentials. Neon's pooled and direct hosts are the same database. */
const databaseIdentity = (url: string): string | null => {
  try {
    const u = new URL(url);
    return `${u.hostname.toLowerCase().replace(/-pooler(?=\.)/, '')}${u.pathname}`;
  } catch {
    return null;
  }
};

/** Throws on an unsafe or contradictory configuration. Messages never contain connection strings. */
export const assertSafeEnvironment = (env: Env): void => {
  resolveApiKeyEnvironment(env);
  if (value(env, 'APP_ENV') !== 'staging') return;

  const expected = value(env, 'STAGING_DATABASE');
  if (!expected) throw new Error('APP_ENV=staging requires STAGING_DATABASE="<host>/<database>" naming the staging database');
  const expectedId = expected.toLowerCase().split('/')[0].replace(/-pooler(?=\.)/, '') + expected.slice(expected.indexOf('/'));

  for (const name of ['DATABASE_URL', 'DIRECT_URL']) {
    const url = value(env, name);
    if (!url) throw new Error(`APP_ENV=staging requires ${name}`);
    if (databaseIdentity(url) !== expectedId) {
      throw new Error(`APP_ENV=staging but ${name} does not point at STAGING_DATABASE. Refusing to start.`);
    }
  }
};

export const isStaging = (env: Env = process.env): boolean => value(env, 'APP_ENV') === 'staging';
