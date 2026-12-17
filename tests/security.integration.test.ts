/**
 * Security regression tests: inquiry ownership, price visibility and related data exposure.
 * Real HTTP requests against the real app and a real PostgreSQL. They TRUNCATE tables, so they only
 * run when TEST_DATABASE_URL points at a database on localhost that has the migrations applied.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import jwt from 'jsonwebtoken';

const url = process.env.TEST_DATABASE_URL;
if (url && !['localhost', '127.0.0.1'].includes(new URL(url).hostname)) {
  throw new Error('TEST_DATABASE_URL must be on localhost: these tests wipe the database.');
}

/* eslint-disable @typescript-eslint/no-explicit-any */
describe('security (integration)', { skip: !url && 'set TEST_DATABASE_URL to run' }, () => {
  let prisma: any, server: Server, base: string, apiKeys: any;
  let admin: any, userA: any, userB: any;

  const call = async (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const raw = await res.text();
    return { status: res.status, raw, body: JSON.parse(raw) as any };
  };
  const as = (user: any) => ({ Authorization: `Bearer ${jwt.sign({ id: user.id }, 'test-jwt')}` });
  const get = (path: string, user?: any) => call('GET', `/api${path}`, user ? as(user) : {});

  before(async () => {
    Object.assign(process.env, {
      DATABASE_URL: url,
      DIRECT_URL: url,
      NODE_ENV: 'test',
      APP_ENV: '',
      API_KEY_ENV: '',
      API_KEY_PEPPER: 'test-pepper',
      JWT_ACCESS_TOKEN_SECRET: 'test-jwt',
      API_RATE_LIMIT_PER_MINUTE: '100000',
    });
    console.error = () => {}; // the error handler logs every expected 4xx
    prisma = require('../src/app/utils/prisma').default;
    apiKeys = require('../src/app/modules/apiKey/apiKey.service').ApiKeyService;
    const app = require('../src/app').default;
    server = app.listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(async () => {
    server?.close();
    await prisma?.$disconnect();
  });

  beforeEach(async () => {
    await new Promise((r) => setTimeout(r, 30)); // let fire-and-forget request logs finish
    await prisma.$executeRawUnsafe(
      `TRUNCATE "Product","ProductTranslation","FeaturedProduct","Inquiry","Category","Setting","User","ApiKey","ApiRequestLog","ApiIdempotencyKey","SolutionCategory","SolutionSection","SolutionBundle","SolutionBundleItem","News","NewsTranslation" RESTART IDENTITY CASCADE`,
    );
    const user = (email: string, role: string) => prisma.user.create({ data: { email, password: 'x', role } });
    admin = await user('admin@test.local', 'ADMIN');
    userA = await user('a@test.local', 'SALES');
    userB = await user('b@test.local', 'SALES');
  });

  describe('inquiry authorization', () => {
    let ofA: any, ofB: any, anonymous: any;

    beforeEach(async () => {
      const make = (name: string, phone: string, submittedById: number | null) =>
        prisma.inquiry.create({ data: { name, phone, submittedById } });
      ofA = await make('Customer A', '+994500000001', userA.id);
      ofB = await make('Customer B', '+994500000002', userB.id);
      anonymous = await make('Anonymous C', '+994500000003', null);
    });

    it('User A can read their own inquiry', async () => {
      const r = await get(`/inquiries/${ofA.id}`, userA);
      assert.equal(r.status, 200);
      assert.equal(r.body.data.name, 'Customer A');
    });

    it("User A cannot read User B's inquiry", async () => {
      const r = await get(`/inquiries/${ofB.id}`, userA);
      assert.equal(r.status, 404);
      for (const secret of ['Customer B', '+994500000002', 'b@test.local']) assert.ok(!r.raw.includes(secret), secret);
    });

    it('User A cannot read an inquiry submitted anonymously', async () => {
      const r = await get(`/inquiries/${anonymous.id}`, userA);
      assert.equal(r.status, 404);
      assert.ok(!r.raw.includes('+994500000003'));
    });

    it("someone else's inquiry is indistinguishable from one that does not exist", async () => {
      const foreign = await get(`/inquiries/${ofB.id}`, userA);
      const missing = await get('/inquiries/424242', userA);
      assert.equal(foreign.status, missing.status);
      assert.deepEqual(foreign.body, missing.body);
    });

    it('walking through sequential ids yields only the own inquiry', async () => {
      const readable: number[] = [];
      for (let id = 1; id <= 10; id++) if ((await get(`/inquiries/${id}`, userA)).status === 200) readable.push(id);
      assert.deepEqual(readable, [ofA.id]);
    });

    it('/inquiries/my is scoped to the token, whatever the query string says', async () => {
      const r = await get(`/inquiries/my?userId=${userB.id}&submittedById=${userB.id}`, userA);
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.data.map((i: any) => i.id), [ofA.id]);
    });

    it('a regular user cannot list all inquiries', async () => {
      assert.equal((await get('/inquiries', userA)).status, 403);
    });

    it("User A cannot modify User B's inquiry", async () => {
      assert.equal((await call('PATCH', `/api/inquiries/${ofB.id}/status`, as(userA), { status: 'DONE' })).status, 403);
      for (const method of ['PATCH', 'PUT']) {
        assert.equal((await call(method, `/api/inquiries/${ofB.id}`, as(userA), { name: 'pwned' })).status, 404, method);
      }
      assert.deepEqual(await prisma.inquiry.findUnique({ where: { id: ofB.id } }), ofB);
    });

    it('User A cannot change the status of their own inquiry (admin-only workflow)', async () => {
      assert.equal((await call('PATCH', `/api/inquiries/${ofA.id}/status`, as(userA), { status: 'DONE' })).status, 403);
    });

    it("User A cannot delete User B's inquiry", async () => {
      assert.equal((await call('DELETE', `/api/inquiries/${ofB.id}`, as(userA))).status, 404);
      assert.ok(await prisma.inquiry.findUnique({ where: { id: ofB.id } }));
    });

    it('a new inquiry cannot be attributed to another user through the request body', async () => {
      await prisma.product.create({ data: { id: 'p1', category: 'x', syncedAt: new Date() } });
      const body = { productId: 'p1', name: 'spoof', phone: '1', submittedById: userB.id };
      const loggedIn = await call('POST', '/api/inquiries', as(userA), body);
      assert.equal(loggedIn.body.data.submittedById, userA.id);
      const guest = await call('POST', '/api/inquiries', {}, body);
      assert.equal(guest.body.data.submittedById, null);
    });

    it('administrators can read every inquiry, including anonymous ones', async () => {
      for (const i of [ofA, ofB, anonymous]) {
        const r = await get(`/inquiries/${i.id}`, admin);
        assert.equal(r.status, 200);
        assert.equal(r.body.data.phone, i.phone);
      }
      assert.equal((await get('/inquiries', admin)).body.data.length, 3);
    });

    it('administrators can change the status of any inquiry', async () => {
      const r = await call('PATCH', `/api/inquiries/${ofB.id}/status`, as(admin), { status: 'IN_PROGRESS' });
      assert.equal(r.status, 200);
      assert.equal(r.body.data.status, 'IN_PROGRESS');
    });

    it('the role comes from the database, not from a claim in the token', async () => {
      const token = jwt.sign({ id: userA.id, role: 'ADMIN' }, 'test-jwt');
      const r = await call('GET', `/api/inquiries/${ofB.id}`, { Authorization: `Bearer ${token}` });
      assert.equal(r.status, 404);
    });

    it('a deactivated administrator loses access', async () => {
      await prisma.user.update({ where: { id: admin.id }, data: { isActive: false } });
      assert.equal((await get(`/inquiries/${ofB.id}`, admin)).status, 403);
    });

    for (const [name, headers] of [
      ['no token', {}],
      ['a garbage token', { Authorization: 'Bearer nope' }],
      ['a token signed with another secret', { Authorization: `Bearer ${jwt.sign({ id: 1 }, 'wrong')}` }],
      ['an expired token', { Authorization: `Bearer ${jwt.sign({ id: 1, exp: 1 }, 'test-jwt')}` }],
    ] as const) {
      it(`requests with ${name} are rejected with 401`, async () => {
        for (const [method, path] of [
          ['GET', '/inquiries'],
          ['GET', '/inquiries/my'],
          ['GET', '/inquiries/1'],
          ['PATCH', '/inquiries/1/status'],
        ]) {
          const r = await call(method, `/api${path}`, headers, method === 'GET' ? undefined : { status: 'DONE' });
          assert.equal(r.status, 401, `${method} ${path}`);
        }
      });
    }

    for (const id of ['abc', '0', '-1', '1.5', '1e3', '0x1', '99999999999999', '2147483648', '1%20OR%201=1']) {
      it(`invalid inquiry id "${id}" is a plain 404`, async () => {
        for (const who of [userA, admin]) {
          const r = await get(`/inquiries/${id}`, who);
          assert.equal(r.status, 404);
          assert.equal(r.body.message, 'Inquiry not found');
        }
        const patch = await call('PATCH', `/api/inquiries/${id}/status`, as(admin), { status: 'DONE' });
        assert.equal(patch.status, 404);
        assert.equal(patch.body.message, 'Inquiry not found');
      });
    }

    it('an invalid status value is a 400', async () => {
      const r = await call('PATCH', `/api/inquiries/${ofA.id}/status`, as(admin), { status: 'HACKED' });
      assert.equal(r.status, 400);
    });
  });

  describe('price visibility', () => {
    const PRODUCT = '7391.37';
    const BUNDLE = '8462.48';
    const LINE = '9573.59';
    let bundleId: number;

    const setPrices = (value: boolean) =>
      call('PATCH', '/api/settings/showPrices', as(admin), { value }).then((r) => assert.equal(r.status, 200));
    const assertNoPrices = (raw: string, where: string) => {
      for (const price of [PRODUCT, BUNDLE, LINE]) assert.ok(!raw.includes(price), `${price} leaked from ${where}`);
    };

    beforeEach(async () => {
      await prisma.category.create({ data: { slug: 'laptops', nameEN: 'Laptops', nameAZ: '', nameRU: '' } });
      await prisma.product.create({
        data: {
          id: 'p1', sku: 'SKU-1', brand: 'Dell', category: 'laptops', price: PRODUCT, currency: 'USD', stock: 3, syncedAt: new Date(),
          translations: { create: { lang: 'EN', name: 'Alpha' } },
          featured: { create: {} },
        },
      });
      await prisma.product.create({
        data: {
          id: 'p2', category: 'laptops', price: '10.00', currency: 'USD', syncedAt: new Date(),
          translations: { create: { lang: 'EN', name: 'Related' } },
        },
      });
      const category = await prisma.solutionCategory.create({ data: { slug: 'office' } });
      const section = await prisma.solutionSection.create({ data: { categoryId: category.id } });
      const bundle = await prisma.solutionBundle.create({
        data: {
          sectionId: section.id, slug: 'b', price: BUNDLE,
          items: { create: [{ productId: 'p1', price: LINE }, { price: LINE }] },
        },
      });
      bundleId = bundle.id;
    });

    const publicPaths = [
      '/products',
      '/products?q=Alpha',
      '/products?q=SKU-1',
      '/products?brand=Dell',
      '/products?category=laptops',
      '/products/p1',
      '/products/shop',
      '/products/shop?q=Alpha',
      '/products/shop?featured=true',
      '/products/shop?sort=nameAsc',
      '/products/shop?sort=priceAsc',
      '/products/shop?sort=priceDesc',
      '/products/shop?category=laptops',
      '/solutions/categories',
      '/solutions/categories?home=true',
      '/solutions/categories/office',
      '/categories',
      '/settings',
    ];

    for (const path of publicPaths) {
      it(`showPrices=false: GET ${path} exposes no price (anonymous, user or admin token)`, async () => {
        await setPrices(false);
        for (const who of [undefined, userA, admin]) {
          const r = await get(path, who);
          assert.equal(r.status, 200);
          assertNoPrices(r.raw, path);
        }
      });
    }

    it('showPrices=false: price and currency are null on list, detail and related products', async () => {
      await setPrices(false);
      const list = (await get('/products')).body.data;
      assert.equal(list.length, 2);
      for (const p of list) assert.deepEqual([p.price, p.currency], [null, null]);
      const detail = (await get('/products/p1')).body.data;
      assert.deepEqual([detail.price, detail.currency], [null, null]);
      assert.equal(detail.sku, 'SKU-1');
    });

    it('showPrices=false: bundle, bundle lines and nested products are masked', async () => {
      await setPrices(false);
      const bundle = (await get('/solutions/categories/office')).body.data.sections[0].bundles[0];
      assert.equal(bundle.price, null);
      assert.equal(bundle.items.length, 2);
      for (const item of bundle.items) assert.equal(item.price, null);
      const linked = bundle.items.find((i: any) => i.product);
      assert.deepEqual([linked.product.price, linked.product.currency], [null, null]);
    });

    for (const path of ['/products', '/products/shop']) {
      it(`showPrices=false: price filters on GET ${path} cannot be used to guess a price`, async () => {
        await setPrices(false);
        const ids = async (qs: string) => (await get(`${path}${qs}`)).body.data.map((p: any) => p.id).sort();
        for (const qs of ['?minPrice=7000', '?maxPrice=20', '?minPrice=7391&maxPrice=7392', '?minPrice=1&maxPrice=2']) {
          assert.deepEqual(await ids(qs), ['p1', 'p2'], qs);
        }
      });
    }

    it('showPrices=false: price sorting does not reveal the price order', async () => {
      await setPrices(false);
      const order = async (sort: string) => (await get(`/products/shop?sort=${sort}`)).body.data.map((p: any) => p.id);
      assert.deepEqual(await order('priceAsc'), await order('relevance'));
      assert.deepEqual(await order('priceDesc'), await order('relevance'));
    });

    it('showPrices=false: the response to an anonymous inquiry submission exposes no price', async () => {
      await setPrices(false);
      const r = await call('POST', '/api/inquiries', {}, { productId: 'p1', name: 'x', phone: '1' });
      assert.equal(r.status, 201);
      assertNoPrices(r.raw, 'POST /inquiries');
      const b = await call('POST', '/api/inquiries', {}, { bundleId, name: 'x', phone: '1' });
      assert.equal(b.status, 201);
      assertNoPrices(b.raw, 'POST /inquiries (bundle)');
    });

    it("showPrices=false: a user's own inquiries expose no price", async () => {
      const i = await prisma.inquiry.create({ data: { productId: 'p1', name: 'x', phone: '1', submittedById: userA.id } });
      const b = await prisma.inquiry.create({ data: { bundleId, name: 'x', phone: '1', submittedById: userA.id } });
      await setPrices(false);
      for (const path of ['/inquiries/my', `/inquiries/${i.id}`, `/inquiries/${b.id}`]) {
        const r = await get(path, userA);
        assert.equal(r.status, 200);
        assertNoPrices(r.raw, path);
      }
    });

    it('showPrices=false: administrators still get the real prices', async () => {
      const i = await prisma.inquiry.create({ data: { productId: 'p1', name: 'x', phone: '1' } });
      await setPrices(false);
      for (const path of ['/products/admin', '/inquiries', `/inquiries/${i.id}`]) {
        const r = await get(path, admin);
        assert.equal(r.status, 200);
        assert.ok(r.raw.includes(PRODUCT), path);
      }
      const bundle = await get(`/solutions/admin/bundles/${bundleId}`, admin);
      for (const price of [PRODUCT, BUNDLE, LINE]) assert.ok(bundle.raw.includes(price), price);
    });

    it('showPrices=false: admin-only price sources stay closed to regular users', async () => {
      for (const path of ['/products/admin', '/inquiries', `/solutions/admin/bundles/${bundleId}`]) {
        assert.equal((await get(path, userA)).status, 403, path);
        assert.equal((await get(path)).status, 401, path);
      }
    });

    it('showPrices=false: the key-authenticated 1C API still gets the real price', async () => {
      await setPrices(false);
      const { secret } = await apiKeys.CreateKey({ name: '1c', permissions: ['products:read'], allowedIps: [] }, admin.id);
      const list = await call('GET', '/api/v1/products', { 'X-API-Key': secret });
      assert.equal(list.status, 200);
      assert.ok(list.raw.includes(PRODUCT));
    });

    it('showPrices=false: the 1C API stays closed without a key, with a fake key and with a website token', async () => {
      for (const headers of [{}, { 'X-API-Key': `cs_test_${'a'.repeat(43)}` }, as(admin)]) {
        assert.equal((await call('GET', '/api/v1/products', headers)).status, 401);
      }
    });

    it('hiding prices does not touch the stored values', async () => {
      await setPrices(false);
      for (const path of publicPaths) await get(path);
      assert.equal(String((await prisma.product.findUnique({ where: { id: 'p1' } })).price), PRODUCT);
      assert.equal(String((await prisma.solutionBundle.findUnique({ where: { id: bundleId } })).price), BUNDLE);
    });

    for (const [name, prepare] of [
      ['showPrices=true', () => setPrices(true)],
      ['no setting stored', async () => undefined],
      ['showPrices switched back on', async () => { await setPrices(false); await setPrices(true); }],
    ] as const) {
      it(`${name}: public responses contain the expected prices`, async () => {
        await prepare();
        for (const path of ['/products', '/products/p1', '/products/shop?q=Alpha', '/products/shop?featured=true']) {
          assert.ok((await get(path)).raw.includes(PRODUCT), path);
        }
        const solution = await get('/solutions/categories/office');
        for (const price of [PRODUCT, BUNDLE, LINE]) assert.ok(solution.raw.includes(price), price);
      });
    }

    it('showPrices=true: price filters and price sorting keep working', async () => {
      await setPrices(true);
      const ids = async (path: string) => (await get(path)).body.data.map((p: any) => p.id);
      assert.deepEqual(await ids('/products?minPrice=7000'), ['p1']);
      assert.deepEqual(await ids('/products/shop?maxPrice=20'), ['p2']);
      assert.deepEqual(await ids('/products/shop?sort=priceAsc'), ['p2', 'p1']);
      assert.deepEqual(await ids('/products/shop?sort=priceDesc'), ['p1', 'p2']);
    });

    it('stock visibility applies to every public product response', async () => {
      assert.equal((await call('PATCH', '/api/settings/showStock', as(admin), { value: false })).status, 200);
      assert.equal((await get('/products/p1')).body.data.stock, null);
      for (const p of (await get('/products')).body.data) assert.equal(p.stock, null);
      for (const p of (await get('/products/shop')).body.data) assert.equal(p.stock, null);
    });
  });

  describe('related data exposure', () => {
    it('TRUST_PROXY=1 takes the client IP from the proxy, not from a spoofed X-Forwarded-For', () => {
      // app.ts reads the setting once at import, so load a fresh copy with TRUST_PROXY=1.
      const paths = ['../src/app', '../src/app/config'].map((p) => require.resolve(p));
      const cached = paths.map((p) => require.cache[p]);
      process.env.TRUST_PROXY = '1';
      try {
        paths.forEach((p) => delete require.cache[p]);
        const fresh = require('../src/app').default;
        assert.equal(fresh.get('trust proxy'), 1);
        const trust = fresh.get('trust proxy fn');
        assert.equal(trust('10.0.0.1', 0), true); // our proxy
        assert.equal(trust('203.0.113.9', 1), false); // whatever the client claims beyond it
      } finally {
        delete process.env.TRUST_PROXY;
        paths.forEach((p, i) => (require.cache[p] = cached[i]));
      }
    });

    it('a draft news article cannot be read by guessing its slug', async () => {
      await prisma.news.create({
        data: { slug: 'unannounced', status: 'DRAFT', translations: { create: { lang: 'EN', title: 'Secret launch', excerpt: 'x', body: 'x' } } },
      });
      const r = await get('/news/slug/unannounced');
      assert.equal(r.status, 404);
      assert.ok(!r.raw.includes('Secret launch'));
    });

    it('a published news article is still readable by slug', async () => {
      await prisma.news.create({
        data: { slug: 'out', status: 'PUBLISHED', translations: { create: { lang: 'EN', title: 'Out now', excerpt: 'x', body: 'x' } } },
      });
      assert.equal((await get('/news/slug/out')).status, 200);
    });

    it('a malformed body does not echo the database query back to the client', async () => {
      await prisma.product.create({ data: { id: 'p1', category: 'x', syncedAt: new Date() } });
      const r = await call('POST', '/api/inquiries', {}, { productId: 'p1' });
      assert.equal(r.status, 400);
      assert.doesNotMatch(r.raw, /prisma|invocation|Argument|submittedById/i);
    });
  });
});
