/**
 * End-to-end tests against a real PostgreSQL. They TRUNCATE tables, so they only run when
 * TEST_DATABASE_URL points at a database on localhost that already has the migrations applied.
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
describe('products (integration)', { skip: !url && 'set TEST_DATABASE_URL to run' }, () => {
  let prisma: any, server: Server, base: string, admin: string, key: string, auth: any, apiKeys: any;

  const call = async (method: string, path: string, headers: Record<string, string>, body?: unknown) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any, headers: res.headers };
  };
  const pub = (path: string) => call('GET', `/api${path}`, {});
  const adm = (method: string, path: string, body?: unknown) => call(method, `/api${path}`, { Authorization: `Bearer ${admin}` }, body);
  const ext = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    call(method, `/api/v1${path}`, { 'X-API-Key': key, ...headers }, body);

  const payload = (extra: Record<string, unknown> = {}) => ({
    category: 'laptops',
    translations: [{ lang: 'EN', name: 'Test laptop' }],
    ...extra,
  });
  const make = async (extra: Record<string, unknown> = {}) => {
    const r = await ext('POST', '/products', payload(extra));
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.data;
  };
  const deactivate = async (id: string) => assert.equal((await ext('PATCH', `/products/${id}`, { isActive: false })).status, 200);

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
      `TRUNCATE "Product","ProductTranslation","FeaturedProduct","Inquiry","Category","Setting","User","ApiKey","ApiRequestLog","ApiIdempotencyKey","SolutionCategory","SolutionSection","SolutionBundle","SolutionBundleItem" RESTART IDENTITY CASCADE`,
    );
    const user = await prisma.user.create({ data: { email: 'admin@test.local', password: 'x', role: 'ADMIN' } });
    admin = jwt.sign({ id: user.id }, 'test-jwt');
    auth = user;
    const created = await apiKeys.CreateKey(
      { name: 'test', permissions: ['products:read', 'products:create', 'products:update', 'products:delete'], allowedIps: [] },
      auth.id,
    );
    key = created.secret;
    await prisma.category.create({ data: { slug: 'laptops', nameEN: 'Laptops', nameAZ: '', nameRU: '' } });
  });

  describe('status', () => {
    it('products are active by default and publicly visible', async () => {
      const p = await make();
      assert.equal(p.isActive, true);
      assert.equal((await pub('/products')).body.data.length, 1);
      assert.equal((await pub(`/products/${p.id}`)).status, 200);
    });

    it('can be created already inactive', async () => {
      const p = await make({ isActive: false });
      assert.equal(p.isActive, false);
      assert.equal((await pub(`/products/${p.id}`)).status, 404);
    });

    it('inactive products are gone from list, filters, search and shop', async () => {
      const p = await make({ sku: 'HIDE-1', brand: 'Dell' });
      await deactivate(p.id);
      for (const path of ['/products', '/products?q=HIDE', '/products?brand=Dell', '/products?category=laptops']) {
        assert.deepEqual((await pub(path)).body.data, [], path);
      }
      for (const qs of ['', '?q=HIDE', '?sort=nameAsc', '?sort=priceAsc', '?sort=priceDesc', '?category=laptops']) {
        const r = await pub(`/products/shop${qs}`);
        assert.equal(r.status, 200);
        assert.deepEqual(r.body.data, [], qs);
        assert.equal(r.body.meta.total, 0, qs);
      }
    });

    it('facet counts and price bounds ignore inactive products', async () => {
      await make({ brand: 'Dell', price: 100, currency: 'USD' });
      const p = await make({ brand: 'HP', price: 9999, currency: 'USD' });
      await deactivate(p.id);
      const { facets } = (await pub('/products/shop')).body.meta;
      assert.deepEqual(facets.categories, { laptops: 1 });
      assert.deepEqual(facets.brands, { Dell: 1 });
      assert.deepEqual(facets.price, { min: 100, max: 100 });
    });

    it('inactive products leave the featured list and return after reactivation', async () => {
      const p = await make();
      assert.equal((await adm('PUT', `/products/${p.id}/featured`, { featured: true })).status, 200);
      assert.equal((await pub('/products/shop?featured=true')).body.meta.total, 1);
      await deactivate(p.id);
      assert.equal((await pub('/products/shop?featured=true')).body.meta.total, 0);
      await adm('PATCH', `/products/${p.id}`, { isActive: true });
      assert.equal((await pub('/products/shop?featured=true')).body.meta.total, 1);
    });

    it('public detail returns 404 for inactive and unknown ids', async () => {
      const p = await make();
      await deactivate(p.id);
      assert.equal((await pub(`/products/${p.id}`)).status, 404);
      assert.equal((await pub('/products/does-not-exist')).status, 404);
    });

    it('new inquiries are refused, existing ones stay intact', async () => {
      const p = await make();
      const first = await call('POST', '/api/inquiries', {}, { productId: p.id, name: 'Ann', phone: '+994501234567' });
      assert.equal(first.status, 201);
      await deactivate(p.id);
      const second = await call('POST', '/api/inquiries', {}, { productId: p.id, name: 'Bob', phone: '+994501234567' });
      assert.equal(second.status, 404);
      const list = await adm('GET', '/inquiries');
      assert.equal(list.body.data.length, 1);
      assert.equal(list.body.data[0].product.id, p.id);
      assert.equal(list.body.data[0].product.translations[0].name, 'Test laptop');
    });

    it('deleting a product with inquiries is still refused with IN_USE', async () => {
      const p = await make();
      await call('POST', '/api/inquiries', {}, { productId: p.id, name: 'Ann', phone: '+994501234567' });
      const r = await ext('DELETE', `/products/${p.id}`);
      assert.equal(r.status, 409);
      assert.equal(r.body.code, 'IN_USE');
    });

    // PostgreSQL 18 reports SQLSTATE 23001 instead of 23503 here. The trigger raises it on any server version,
    // so this is covered even when the test database is older; on 18+ the test above covers the real constraint.
    it('PostgreSQL 18: a RESTRICT violation (23001) is IN_USE, not a 500, and deletes nothing', async () => {
      const p = await make();
      await call('POST', '/api/inquiries', {}, { productId: p.id, name: 'Ann', phone: '+994501234567' });
      await prisma.$executeRawUnsafe(`
        CREATE FUNCTION test_restrict_violation() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'violates RESTRICT setting of foreign key constraint' USING ERRCODE = '23001'; END $$`);
      try {
        await prisma.$executeRawUnsafe(
          'CREATE TRIGGER test_restrict_violation BEFORE DELETE ON "Product" FOR EACH ROW EXECUTE FUNCTION test_restrict_violation()',
        );
        const r = await ext('DELETE', `/products/${p.id}`);
        assert.equal(r.status, 409);
        assert.equal(r.body.code, 'IN_USE');
      } finally {
        await prisma.$executeRawUnsafe('DROP FUNCTION test_restrict_violation() CASCADE');
      }
      assert.equal(await prisma.product.count({ where: { id: p.id } }), 1);
      assert.equal(await prisma.productTranslation.count({ where: { productId: p.id } }), 1);
      assert.equal(await prisma.inquiry.count({ where: { productId: p.id } }), 1);
    });

    it('solution bundles hide inactive products and do not count them', async () => {
      const shown = await make({ price: 10, currency: 'USD' });
      const hidden = await make({ price: 20, currency: 'USD' });
      const cat = await prisma.solutionCategory.create({ data: { slug: 'office', translations: { create: { lang: 'EN', name: 'Office' } } } });
      const section = await prisma.solutionSection.create({ data: { categoryId: cat.id } });
      const bundle = await prisma.solutionBundle.create({
        data: { sectionId: section.id, slug: 'b', items: { create: [{ productId: shown.id }, { productId: hidden.id }] } },
      });
      await deactivate(hidden.id);
      const detail = await pub('/solutions/categories/office');
      assert.deepEqual(detail.body.data.sections[0].bundles[0].items.map((i: any) => i.productId), [shown.id]);
      assert.equal((await pub('/solutions/categories')).body.data[0].productCount, 1);
      const adminView = await adm('GET', `/solutions/admin/bundles/${bundle.id}`);
      assert.equal(adminView.body.data.items.length, 2);
    });

    it('admin listing includes inactive products and requires an admin token', async () => {
      const p = await make();
      await deactivate(p.id);
      assert.equal((await pub('/products/admin')).status, 401);
      const r = await adm('GET', '/products/admin');
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.data.map((x: any) => [x.id, x.isActive]), [[p.id, false]]);
    });

    it('admin can reactivate, without moving the product in the "newest" ordering', async () => {
      const p = await make();
      await deactivate(p.id);
      const r = await adm('PATCH', `/products/${p.id}`, { isActive: true });
      assert.equal(r.status, 200);
      assert.equal(r.body.data.syncedAt, p.syncedAt);
      assert.equal((await pub(`/products/${p.id}`)).status, 200);
    });

    it('unrelated partial updates do not reactivate', async () => {
      const p = await make();
      await deactivate(p.id);
      for (const body of [{ stock: 5 }, { price: 5, currency: 'USD' }, { translations: [{ lang: 'EN', name: 'Renamed' }] }]) {
        const r = await ext('PATCH', `/products/${p.id}`, body);
        assert.equal(r.status, 200);
        assert.equal(r.body.data.isActive, false);
      }
      assert.equal((await adm('PATCH', `/products/${p.id}`, { brand: 'X' })).body.data.isActive, false);
    });

    it('rejects a non-boolean isActive on both APIs', async () => {
      const p = await make();
      assert.equal((await ext('PATCH', `/products/${p.id}`, { isActive: 'false' })).status, 400);
      assert.equal((await adm('PATCH', `/products/${p.id}`, { isActive: 'false' })).status, 400);
    });

    it('Developer API still sees inactive products and can filter by status', async () => {
      const a = await make();
      const b = await make();
      await deactivate(b.id);
      assert.equal((await ext('GET', '/products')).body.meta.total, 2);
      assert.deepEqual((await ext('GET', '/products?isActive=true')).body.data.map((x: any) => x.id), [a.id]);
      assert.deepEqual((await ext('GET', '/products?isActive=false')).body.data.map((x: any) => x.id), [b.id]);
      assert.equal((await ext('GET', `/products/${b.id}`)).body.data.isActive, false);
    });
  });

  describe('price', () => {
    for (const price of [1499.99, 250, 99.5, 1250.75, 0.01]) {
      it(`stores and returns ${price} without rounding`, async () => {
        const p = await make({ price, currency: 'USD' });
        const [row] = await prisma.$queryRaw`SELECT price::text AS price FROM "Product" WHERE id = ${p.id}`;
        assert.equal(row.price, price.toFixed(2));
        assert.equal(Number((await pub(`/products/${p.id}`)).body.data.price), price);
      });
    }

    it('null stays null, never 0', async () => {
      const p = await make({ price: null });
      assert.equal(p.price, null);
      assert.equal((await pub(`/products/${p.id}`)).body.data.price, null);
    });

    it('sorting puts missing prices last in both directions', async () => {
      const none = await make();
      const cheap = await make({ price: 10, currency: 'USD' });
      const dear = await make({ price: 500, currency: 'USD' });
      const ids = async (s: string) => (await pub(`/products/shop?sort=${s}`)).body.data.map((x: any) => x.id);
      assert.deepEqual(await ids('priceAsc'), [cheap.id, dear.id, none.id]);
      assert.deepEqual(await ids('priceDesc'), [dear.id, cheap.id, none.id]);
    });

    it('price filters exclude missing prices instead of treating them as 0', async () => {
      await make();
      const cheap = await make({ price: 10, currency: 'USD' });
      assert.deepEqual((await pub('/products/shop?maxPrice=100')).body.data.map((x: any) => x.id), [cheap.id]);
      assert.equal((await pub('/products/shop')).body.meta.facets.price.min, 10);
    });
  });

  describe('SKU and UUID', () => {
    it('creates with sku omitted, null, empty or whitespace, all stored as NULL', async () => {
      for (const extra of [{}, { sku: null }, { sku: '' }, { sku: '   ' }]) {
        assert.equal((await make(extra)).sku, null);
      }
      assert.equal(await prisma.product.count({ where: { sku: null } }), 4);
    });

    it('creates with a sku, trimmed', async () => {
      assert.equal((await make({ sku: '  ABC-1 ' })).sku, 'ABC-1');
    });

    it('still validates the characters of a sku', async () => {
      assert.equal((await ext('POST', '/products', payload({ sku: 'bad<sku>' }))).status, 400);
    });

    it('rejects a duplicate non-null sku on create and on update', async () => {
      await make({ sku: 'DUP' });
      assert.equal((await ext('POST', '/products', payload({ sku: 'DUP' }))).status, 409);
      const other = await make();
      assert.equal((await ext('PATCH', `/products/${other.id}`, { sku: 'DUP' })).status, 409);
    });

    it('updates by UUID; the UUID never changes; sku can be set and cleared', async () => {
      const p = await make();
      for (const sku of ['NEW-1', null]) {
        const r = await ext('PATCH', `/products/${p.id}`, { sku });
        assert.equal(r.status, 200);
        assert.equal(r.body.data.id, p.id);
        assert.equal(r.body.data.sku, sku);
      }
    });

    it('lookup by sku keeps working', async () => {
      const p = await make({ sku: 'FIND-ME' });
      assert.equal((await ext('GET', '/products/sku/FIND-ME')).body.data.id, p.id);
    });

    it('admin route stores a blank sku as NULL, twice', async () => {
      for (let i = 0; i < 2; i++) {
        const r = await adm('POST', '/products', { ...payload(), sku: '' });
        assert.equal(r.body.data?.sku, null, JSON.stringify(r.body));
      }
    });
  });

  describe('idempotency', () => {
    const post = (k: string, extra: Record<string, unknown> = {}) => ext('POST', '/products', payload(extra), { 'Idempotency-Key': k });

    it('a sequential retry replays the first response', async () => {
      const a = await post('k1');
      const b = await post('k1');
      assert.equal(a.status, 201);
      assert.equal(b.status, 201);
      assert.equal(b.headers.get('idempotent-replayed'), 'true');
      assert.equal(b.body.data.id, a.body.data.id);
      assert.equal(await prisma.product.count(), 1);
    });

    for (const [label, extra] of [['without sku', {}], ['with sku', { sku: 'RACE-1' }]] as const) {
      it(`10 concurrent retries create one product (${label})`, async () => {
        const all = await Promise.all(Array.from({ length: 10 }, () => post('race', extra)));
        assert.deepEqual([...new Set(all.map((r) => r.status))], [201]);
        assert.equal(new Set(all.map((r) => r.body.data.id)).size, 1);
        assert.equal(await prisma.product.count(), 1);
      });
    }

    it('a retry after a crash that lost the stored response does not duplicate', async () => {
      const a = await post('crash');
      await prisma.apiIdempotencyKey.deleteMany();
      const b = await post('crash');
      assert.equal(b.status, 201);
      assert.equal(b.body.data.id, a.body.data.id);
      assert.equal(await prisma.product.count(), 1);
    });

    it('same key with a different body is rejected', async () => {
      await post('k2');
      const r = await post('k2', { brand: 'Other' });
      assert.equal(r.status, 422);
      assert.equal(r.body.code, 'IDEMPOTENCY_KEY_REUSED');
    });

    it('different keys create different products', async () => {
      assert.notEqual((await post('k3')).body.data.id, (await post('k4')).body.data.id);
    });

    it('a failed request can be retried with the same key', async () => {
      await prisma.category.deleteMany();
      assert.equal((await post('k5')).status, 400);
      await prisma.category.create({ data: { slug: 'laptops', nameEN: 'Laptops', nameAZ: '', nameRU: '' } });
      assert.equal((await post('k5')).status, 201);
    });

    it('clients that send no header behave as before', async () => {
      assert.notEqual((await make()).id, (await make()).id);
    });
  });

  describe('API authentication', () => {
    it('accepts X-API-Key and Bearer, rejects a missing or unknown key', async () => {
      assert.equal((await ext('GET', '/products')).status, 200);
      assert.equal((await call('GET', '/api/v1/products', { Authorization: `Bearer ${key}` })).status, 200);
      assert.equal((await call('GET', '/api/v1/products', {})).body.code, 'MISSING_API_KEY');
      assert.equal((await call('GET', '/api/v1/products', { 'X-API-Key': `cs_test_${'a'.repeat(43)}` })).body.code, 'INVALID_API_KEY');
    });

    it('a server with API_KEY_ENV=live rejects an otherwise valid test key', async () => {
      process.env.NODE_ENV = 'production';
      process.env.API_KEY_ENV = 'live';
      try {
        assert.equal((await ext('GET', '/products')).body.code, 'INVALID_API_KEY');
      } finally {
        process.env.NODE_ENV = 'test';
        process.env.API_KEY_ENV = '';
      }
    });
  });
});
