/**
 * Production-hardening regression tests: login limits, client IP handling, submission limits,
 * session revocation, cookie attributes and visibility of inactive records.
 * Real HTTP requests against the real app and a real PostgreSQL. They TRUNCATE tables, so they only
 * run when TEST_DATABASE_URL points at a database on localhost that has the migrations applied.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcrypt';
import { parseTrustProxy } from '../src/app/config/trustProxy';

describe('TRUST_PROXY parsing', () => {
  for (const raw of [undefined, '', '  ', 'false', '0']) {
    it(`${JSON.stringify(raw)} trusts no proxy`, () => assert.equal(parseTrustProxy(raw), false));
  }
  for (const [raw, expected] of [
    ['1', 1],
    [' 2 ', 2],
    ['10.0.0.5', ['10.0.0.5']],
    ['10.0.0.5, 172.16.0.0/12', ['10.0.0.5', '172.16.0.0/12']],
    ['loopback,fd00::/8', ['loopback', 'fd00::/8']],
  ] as const) {
    it(`accepts ${JSON.stringify(raw)}`, () => assert.deepEqual(parseTrustProxy(raw), expected));
  }
  for (const raw of ['true', 'TRUE', 'yes', '*', '-1', '999', '1.5', '0.0.0.0/0', '::/0', '10.0.0.5,true', 'proxy.local', '10.0.0.1/99']) {
    it(`refuses ${JSON.stringify(raw)}`, () => assert.throws(() => parseTrustProxy(raw), /Invalid TRUST_PROXY/));
  }
});

const url = process.env.TEST_DATABASE_URL;
if (url && !['localhost', '127.0.0.1'].includes(new URL(url).hostname)) {
  throw new Error('TEST_DATABASE_URL must be on localhost: these tests wipe the database.');
}

/* eslint-disable @typescript-eslint/no-explicit-any */
describe('hardening (integration)', { skip: !url && 'set TEST_DATABASE_URL to run' }, () => {
  let prisma: any, app: any, server: Server, base: string, apiKeys: any;
  let admin: any, user: any;
  const PASSWORD = 'correct horse';
  const SECRET = 'test-internal-secret';

  const call = async (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await res.text();
    return { status: res.status, raw, body: JSON.parse(raw) as any, headers: res.headers };
  };
  const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
  const as = (u: any) => bearer(jwt.sign({ id: u.id, tv: u.tokenVersion }, 'test-jwt'));
  /** What the Next.js server sends on behalf of a visitor. */
  const via = (ip: string) => ({ 'X-Internal-Proxy-Secret': SECRET, 'X-Client-IP': ip });
  const login = (email: string, password: string, headers: Record<string, string> = {}) =>
    call('POST', '/api/auth/login', headers, { email, password });

  before(async () => {
    Object.assign(process.env, {
      DATABASE_URL: url,
      DIRECT_URL: url,
      NODE_ENV: 'test',
      APP_ENV: '',
      API_KEY_ENV: '',
      TRUST_PROXY: '',
      API_KEY_PEPPER: 'test-pepper',
      JWT_ACCESS_TOKEN_SECRET: 'test-jwt',
      JWT_REFRESH_TOKEN_SECRET: 'test-refresh',
      JWT_ACCESS_TOKEN_EXPIRES_IN: '1h',
      JWT_REFRESH_TOKEN_EXPIRES_IN: '7d',
      BCRYPT_SALT_ROUNDS: '4',
      API_RATE_LIMIT_PER_MINUTE: '100000',
    });
    console.error = () => {}; // the error handler logs every expected 4xx
    prisma = require('../src/app/utils/prisma').default;
    apiKeys = require('../src/app/modules/apiKey/apiKey.service').ApiKeyService;
    app = require('../src/app').default;
    server = app.listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    server?.close();
    await prisma?.$disconnect();
  });

  beforeEach(async () => {
    delete process.env.INTERNAL_PROXY_SECRET;
    app.set('trust proxy', false);
    await new Promise((r) => setTimeout(r, 30)); // let fire-and-forget request logs finish
    await prisma.$executeRawUnsafe(
      `TRUNCATE "RateLimit","Product","ProductTranslation","FeaturedProduct","Inquiry","Category","Setting","User","ApiKey","ApiRequestLog","ApiIdempotencyKey","Banner","Partner","Job","JobApplication" RESTART IDENTITY CASCADE`,
    );
    const password = await bcrypt.hash(PASSWORD, 4);
    admin = await prisma.user.create({ data: { email: 'admin@test.local', password, role: 'ADMIN' } });
    user = await prisma.user.create({ data: { email: 'user@test.local', password, role: 'SALES' } });
  });

  describe('login', () => {
    it('correct credentials return a working token', async () => {
      const r = await login('user@test.local', PASSWORD);
      assert.equal(r.status, 200);
      assert.equal((await call('GET', '/api/user/profile', bearer(r.body.data.access_token))).status, 200);
    });

    it('a wrong password and an unknown email get byte-identical responses', async () => {
      const wrong = await login('user@test.local', 'nope');
      const unknown = await login('nobody@test.local', 'nope');
      assert.equal(wrong.status, 401);
      assert.equal(unknown.status, 401);
      assert.equal(wrong.raw, unknown.raw);
      assert.equal(wrong.body.message, 'Invalid email or password');
    });

    it('a deactivated account is not revealed without the right password', async () => {
      await prisma.user.update({ where: { id: user.id }, data: { isActive: false } });
      assert.equal((await login('user@test.local', 'nope')).raw, (await login('nobody@test.local', 'nope')).raw);
      const owner = await login('user@test.local', PASSWORD);
      assert.equal(owner.status, 403);
    });

    it('repeated failures are cut off with 429 and Retry-After, even for the right password', async () => {
      for (let i = 0; i < 10; i++) assert.equal((await login('user@test.local', 'nope')).status, 401, `attempt ${i + 1}`);
      const blocked = await login('user@test.local', PASSWORD);
      assert.equal(blocked.status, 429);
      assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    });

    it('an unknown email is limited the same way as a real one', async () => {
      for (let i = 0; i < 10; i++) await login('nobody@test.local', 'nope');
      assert.equal((await login('nobody@test.local', 'nope')).status, 429);
    });

    it('changing the letter case of the email does not buy more attempts', async () => {
      for (let i = 0; i < 10; i++) await login(i % 2 ? 'USER@test.local' : 'user@TEST.local', 'nope');
      assert.equal((await login('User@Test.Local', 'nope')).status, 429);
    });

    it('a successful login clears the failure count', async () => {
      for (let i = 0; i < 9; i++) await login('user@test.local', 'nope');
      assert.equal((await login('user@test.local', PASSWORD)).status, 200);
      for (let i = 0; i < 9; i++) assert.equal((await login('user@test.local', 'nope')).status, 401);
    });

    it('parallel guesses cannot race past the limit', async () => {
      const results = await Promise.all(Array.from({ length: 40 }, () => login('user@test.local', 'nope')));
      assert.equal(results.filter((r) => r.status === 401).length, 10);
      assert.equal(results.filter((r) => r.status === 429).length, 30);
    });

    it('the lock is temporary: it lifts when the window expires', async () => {
      for (let i = 0; i < 11; i++) await login('user@test.local', 'nope');
      assert.equal((await login('user@test.local', PASSWORD)).status, 429);
      await prisma.$executeRawUnsafe(`UPDATE "RateLimit" SET "resetAt" = now() - interval '1 second'`);
      assert.equal((await login('user@test.local', PASSWORD)).status, 200);
    });

    it('with client IPs available, an attacker does not lock the owner out', async () => {
      process.env.INTERNAL_PROXY_SECRET = SECRET;
      for (let i = 0; i < 5; i++) assert.equal((await login('user@test.local', 'nope', via('203.0.113.66'))).status, 401);
      for (let i = 0; i < 40; i++) assert.equal((await login('user@test.local', 'nope', via('203.0.113.66'))).status, 429);
      assert.equal((await login('user@test.local', PASSWORD, via('198.51.100.10'))).status, 200);
    });

    it('one address spraying many accounts is cut off', async () => {
      process.env.INTERNAL_PROXY_SECRET = SECRET;
      for (let i = 0; i < 30; i++) assert.equal((await login(`victim${i}@test.local`, 'nope', via('203.0.113.66'))).status, 401);
      assert.equal((await login('victim99@test.local', 'nope', via('203.0.113.66'))).status, 429);
    });

    it('a distributed attack on one account hits the account-wide limit', async () => {
      process.env.INTERNAL_PROXY_SECRET = SECRET;
      for (let i = 0; i < 30; i++) assert.equal((await login('user@test.local', 'nope', via(`203.0.113.${i + 1}`))).status, 401);
      assert.equal((await login('user@test.local', 'nope', via('203.0.113.200'))).status, 429);
    });

    it('emails and addresses are not stored in the counter table', async () => {
      process.env.INTERNAL_PROXY_SECRET = SECRET;
      await login('user@test.local', 'nope', via('203.0.113.66'));
      const rows = JSON.stringify(await prisma.rateLimit.findMany());
      assert.doesNotMatch(rows, /user@test|203\.0\.113/);
    });
  });

  describe('client IP and spoofing', () => {
    it('without the shared secret, X-Client-IP and X-Forwarded-For do not create new buckets', async () => {
      for (let i = 0; i < 10; i++) {
        await login('user@test.local', 'nope', { 'X-Client-IP': `198.51.100.${i}`, 'X-Forwarded-For': `198.51.100.${i}` });
      }
      assert.equal((await login('user@test.local', 'nope', { 'X-Client-IP': '198.51.100.99' })).status, 429);
    });

    it('with a wrong secret, X-Client-IP is ignored and the caller is keyed by its real address', async () => {
      process.env.INTERNAL_PROXY_SECRET = SECRET;
      for (let i = 0; i < 5; i++) {
        await login('user@test.local', 'nope', { 'X-Internal-Proxy-Secret': 'guess', 'X-Client-IP': `198.51.100.${i}` });
      }
      const r = await login('user@test.local', 'nope', { 'X-Internal-Proxy-Secret': 'guess', 'X-Client-IP': '198.51.100.99' });
      assert.equal(r.status, 429);
    });

    describe('API key IP allow-list', () => {
      const ALLOWED = '203.0.113.5';
      let key: string;
      const list = (headers: Record<string, string>) => call('GET', '/api/v1/products', { 'X-API-Key': key, ...headers });
      const trust = (value: string) => app.set('trust proxy', parseTrustProxy(value));

      beforeEach(async () => {
        key = (await apiKeys.CreateKey({ name: '1c', permissions: ['products:read'], allowedIps: [ALLOWED] }, admin.id)).secret;
      });

      it('TRUST_PROXY disabled: a spoofed X-Forwarded-For is rejected', async () => {
        const r = await list({ 'X-Forwarded-For': ALLOWED });
        assert.equal(r.status, 403);
        assert.equal(r.body.code, 'IP_NOT_ALLOWED');
      });

      it('TRUST_PROXY disabled: other forwarding headers are ignored too', async () => {
        for (const h of ['X-Real-IP', 'X-Client-IP', 'Forwarded', 'True-Client-IP', 'CF-Connecting-IP']) {
          assert.equal((await list({ [h]: h === 'Forwarded' ? `for=${ALLOWED}` : ALLOWED })).status, 403, h);
        }
      });

      it('the internal proxy secret does not grant an allow-listed address', async () => {
        process.env.INTERNAL_PROXY_SECRET = SECRET;
        assert.equal((await list(via(ALLOWED))).status, 403);
      });

      it('TRUST_PROXY=1: the address appended by the proxy is used', async () => {
        trust('1');
        assert.equal((await list({ 'X-Forwarded-For': ALLOWED })).status, 200);
        assert.equal((await list({ 'X-Forwarded-For': '198.51.100.7' })).status, 403);
      });

      it('TRUST_PROXY=1: an address prepended by the client is ignored', async () => {
        trust('1');
        assert.equal((await list({ 'X-Forwarded-For': `${ALLOWED}, 198.51.100.7` })).status, 403);
      });

      it('TRUST_PROXY=2: exactly two hops are trusted', async () => {
        trust('2');
        assert.equal((await list({ 'X-Forwarded-For': `${ALLOWED}, 10.0.0.2` })).status, 200);
        assert.equal((await list({ 'X-Forwarded-For': `${ALLOWED}, 198.51.100.7, 10.0.0.2` })).status, 403);
      });

      it('TRUST_PROXY=<address>: the header is honoured from that proxy', async () => {
        trust('127.0.0.1');
        assert.equal((await list({ 'X-Forwarded-For': ALLOWED })).status, 200);
      });

      it('TRUST_PROXY=<address>: a direct request from any other address cannot spoof', async () => {
        trust('10.9.9.9');
        assert.equal((await list({ 'X-Forwarded-For': ALLOWED })).status, 403);
      });
    });
  });

  describe('public submission limits', () => {
    const inquiry = (headers: Record<string, string> = {}) =>
      call('POST', '/api/inquiries', headers, { productId: 'p1', name: 'x', phone: '1' });
    const register = (n: number, headers: Record<string, string>) =>
      call('POST', '/api/auth/register', headers, { name: 'New User', email: `new${n}@test.local`, password: 'secret123' });

    beforeEach(async () => {
      process.env.INTERNAL_PROXY_SECRET = SECRET;
      await prisma.product.create({ data: { id: 'p1', category: 'x', syncedAt: new Date() } });
    });

    it('inquiries: 10 per visitor per window, then 429', async () => {
      for (let i = 0; i < 10; i++) assert.equal((await inquiry(via('198.51.100.20'))).status, 201);
      const r = await inquiry(via('198.51.100.20'));
      assert.equal(r.status, 429);
      assert.ok(r.headers.get('retry-after'));
      assert.equal(await prisma.inquiry.count(), 10);
    });

    it('inquiries: another visitor is unaffected', async () => {
      for (let i = 0; i < 11; i++) await inquiry(via('198.51.100.20'));
      assert.equal((await inquiry(via('198.51.100.21'))).status, 201);
    });

    it('inquiries: rotating X-Forwarded-For from a direct caller does not help', async () => {
      for (let i = 0; i < 10; i++) assert.equal((await inquiry({ 'X-Forwarded-For': `192.0.2.${i}` })).status, 201);
      assert.equal((await inquiry({ 'X-Forwarded-For': '192.0.2.99' })).status, 429);
    });

    it('inquiries: without INTERNAL_PROXY_SECRET one shared ceiling applies, well above the per-visitor limit', async () => {
      delete process.env.INTERNAL_PROXY_SECRET;
      for (let i = 0; i < 25; i++) assert.equal((await inquiry()).status, 201);
      await prisma.$executeRawUnsafe(`UPDATE "RateLimit" SET "count" = 300`);
      assert.equal((await inquiry()).status, 429);
    });

    it('job applications: 10 per visitor per hour, counted before the upload is parsed', async () => {
      const apply = (headers: Record<string, string>) => call('POST', '/api/job-applications', headers, {});
      for (let i = 0; i < 10; i++) assert.notEqual((await apply(via('198.51.100.30'))).status, 429);
      assert.equal((await apply(via('198.51.100.30'))).status, 429);
      assert.notEqual((await apply(via('198.51.100.31'))).status, 429);
    });

    it('job applications: rotating X-Forwarded-For does not bypass the limit', async () => {
      const apply = (i: number) => call('POST', '/api/job-applications', { 'X-Forwarded-For': `192.0.2.${i}` }, {});
      for (let i = 0; i < 10; i++) assert.notEqual((await apply(i)).status, 429);
      assert.equal((await apply(99)).status, 429);
    });

    it('registration: 10 per visitor per hour', async () => {
      for (let i = 0; i < 10; i++) assert.equal((await register(i, via('198.51.100.40'))).status, 201);
      assert.equal((await register(11, via('198.51.100.40'))).status, 429);
      assert.equal((await register(12, via('198.51.100.41'))).status, 201);
    });

    it('reading endpoints are not affected by the submission limits', async () => {
      for (let i = 0; i < 40; i++) assert.equal((await call('GET', '/api/products', via('198.51.100.50'))).status, 200);
    });
  });

  describe('session revocation', () => {
    const change = (token: string, old_password = PASSWORD, new_password = 'battery staple') =>
      call('PATCH', '/api/auth/change-password', bearer(token), { old_password, new_password });
    const tokenFor = async () => (await login('user@test.local', PASSWORD)).body.data.access_token as string;
    const profile = async (token: string) => (await call('GET', '/api/user/profile', bearer(token))).status;

    it('a password change invalidates every token issued before it', async () => {
      const laptop = await tokenFor();
      const phone = await tokenFor();
      assert.equal((await change(laptop)).status, 200);
      assert.equal(await profile(laptop), 401);
      assert.equal(await profile(phone), 401);
    });

    it('the response carries a new token that works', async () => {
      const r = await change(await tokenFor());
      assert.equal(await profile(r.body.data.access_token), 200);
    });

    it('logging in with the new password works, with the old one it does not', async () => {
      await change(await tokenFor());
      assert.equal((await login('user@test.local', PASSWORD)).status, 401);
      assert.equal((await login('user@test.local', 'battery staple')).status, 200);
    });

    it('a token issued before this release (no tv claim) keeps working until the password changes', async () => {
      const legacy = jwt.sign({ id: user.id, email: user.email, role: user.role }, 'test-jwt');
      assert.equal(await profile(legacy), 200);
      assert.equal((await change(await tokenFor())).status, 200);
      assert.equal(await profile(legacy), 401);
    });

    it("other users' sessions are untouched", async () => {
      await change(await tokenFor());
      assert.equal((await call('GET', '/api/user/profile', as(admin))).status, 200);
    });

    it('a revoked token gets no extra rights on optional-auth endpoints', async () => {
      const stale = as(admin);
      await prisma.banner.create({ data: { titleAZ: 'h', titleEN: 'hidden', titleRU: 'h', isActive: false } });
      assert.equal((await call('GET', '/api/banners', stale)).body.data.length, 1);
      await prisma.user.update({ where: { id: admin.id }, data: { tokenVersion: 1 } });
      assert.ok(!(await call('GET', '/api/banners', stale)).raw.includes('hidden'));
    });

    it('a failed change (wrong current password) revokes nothing', async () => {
      const token = await tokenFor();
      assert.equal((await change(token, 'wrong')).status, 401);
      assert.equal(await profile(token), 200);
    });

    it('guessing the current password with a stolen session is limited', async () => {
      const token = await tokenFor();
      for (let i = 0; i < 5; i++) assert.equal((await change(token, 'wrong')).status, 401);
      assert.equal((await change(token)).status, 429);
    });

    it('of two concurrent changes only one succeeds', async () => {
      const token = await tokenFor();
      const results = await Promise.all([change(token, PASSWORD, 'first-new'), change(token, PASSWORD, 'second-new')]);
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 401]);
      assert.equal((await prisma.user.findUnique({ where: { id: user.id } })).tokenVersion, 1);
    });
  });

  describe('refresh cookie attributes', () => {
    const flows: [string, () => Promise<Headers>][] = [
      ['login', async () => (await login('user@test.local', PASSWORD)).headers],
      ['register', async () => (await call('POST', '/api/auth/register', {}, { name: 'New User', email: 'n@test.local', password: 'secret123' })).headers],
      ['change-password', async () => (await call('PATCH', '/api/auth/change-password', as(user), { old_password: PASSWORD, new_password: 'battery staple' })).headers],
    ];

    for (const [name, run] of flows) {
      for (const env of ['production', 'development']) {
        it(`${name} in ${env}`, async () => {
          const before = process.env.NODE_ENV;
          process.env.NODE_ENV = env;
          try {
            const cookie = (await run()).get('set-cookie') ?? '';
            assert.match(cookie, /^REFRESH_TOKEN=/);
            assert.match(cookie, /; HttpOnly/);
            assert.match(cookie, /; SameSite=Strict/);
            assert.match(cookie, /; Path=\//);
            assert.match(cookie, /; Max-Age=604800/);
            if (env === 'production') assert.match(cookie, /; Secure/);
            else assert.doesNotMatch(cookie, /; Secure/);
          } finally {
            process.env.NODE_ENV = before;
          }
        });
      }
    }
  });

  describe('malformed URLs', () => {
    for (const path of ['/api/products/%00', '/api/products/a%00b', '/api/news/slug/%00', '/api/projects/%00', '/api/products?q=%00']) {
      it(`GET ${path} is a 400, not a database error`, async () => {
        assert.equal((await call('GET', path)).status, 400);
      });
    }
  });

  describe('inactive records', () => {
    let hiddenParent: any, hiddenChild: any;

    beforeEach(async () => {
      for (const [name, isActive] of [['shown', true], ['hidden', false]] as const) {
        await prisma.banner.create({ data: { titleAZ: name, titleEN: `banner-${name}`, titleRU: name, isActive } });
        await prisma.partner.create({ data: { name: `partner-${name}`, isActive } });
      }
      const cat = (slug: string, isActive: boolean, parentId: number | null = null) =>
        prisma.category.create({ data: { slug, nameEN: slug, nameAZ: '', nameRU: '', isActive, parentId } });
      await cat('cat-shown', true);
      hiddenParent = await cat('cat-hidden', false);
      hiddenChild = await cat('cat-child-of-hidden', true, hiddenParent.id);
    });

    const cases: [string, string[], string[]][] = [
      ['/banners', ['banner-shown'], ['banner-hidden']],
      ['/banners/active', ['banner-shown'], ['banner-hidden']],
      ['/partners', ['partner-shown'], ['partner-hidden']],
      ['/partners/active', ['partner-shown'], ['partner-hidden']],
      ['/categories', ['cat-shown'], ['cat-hidden', 'cat-child-of-hidden']],
    ];

    for (const [path, shown, hidden] of cases) {
      it(`GET /api${path} hides inactive records from anonymous callers and regular users`, async () => {
        for (const headers of [{}, as(user)]) {
          const r = await call('GET', `/api${path}`, headers);
          assert.equal(r.status, 200);
          for (const s of shown) assert.ok(r.raw.includes(s), s);
          for (const s of hidden) assert.ok(!r.raw.includes(s), s);
        }
      });
    }

    for (const path of ['/banners', '/partners', '/categories']) {
      it(`GET /api${path} still returns everything to an administrator`, async () => {
        const r = await call('GET', `/api${path}`, as(admin));
        assert.match(r.raw, /hidden/);
      });
    }

    it('an inactive category, or one under an inactive parent, is a 404 by id', async () => {
      for (const c of [hiddenParent, hiddenChild]) {
        assert.equal((await call('GET', `/api/categories/${c.id}`)).status, 404);
        assert.equal((await call('GET', `/api/categories/${c.id}`, as(admin))).status, 200);
      }
    });

    it('single banner and partner lookups stay admin-only', async () => {
      for (const path of ['/api/banners/2', '/api/partners/2']) {
        assert.equal((await call('GET', path)).status, 401);
        assert.equal((await call('GET', path, as(admin))).status, 200);
      }
    });
  });
});
