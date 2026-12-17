import prisma from '../../utils/prisma';
import AppError from '../../errors/AppError';
import httpStatus from 'http-status';
import { randomUUID } from 'crypto';
import { Lang, Prisma } from '@prisma/client';
import type { ProductFilter, ShopQuery } from './product.query';
import { getVisibility, maskProduct } from '../setting/setting.visibility';

interface IProductTranslation {
  lang: Lang;
  name: string;
  description?: string;
}

interface ICreateProduct {
  sku?: string | null;
  isActive?: boolean;
  brand?: string | null;
  category: string;
  imageUrl?: string | null;
  price?: number | null;
  currency?: string | null;
  stock?: number | null;
  translations: IProductTranslation[];
}

interface IUpdateProduct {
  sku?: string | null;
  isActive?: boolean;
  brand?: string | null;
  category?: string;
  imageUrl?: string | null;
  price?: number | null;
  currency?: string | null;
  stock?: number | null;
  translations?: IProductTranslation[];
}

/**
 * Expands the selected category slugs/ids with ALL their descendants (any depth).
 * One query for the whole (small) category table + an in-memory walk: no N+1, no per-level queries.
 * Unknown slugs are kept as-is so legacy products that reference a removed category still match.
 */
const resolveCategorySlugs = async (slugs: string[], ids: string[]): Promise<string[] | null> => {
  if (slugs.length === 0 && ids.length === 0) return null;
  const all = await prisma.category.findMany({ select: { id: true, slug: true, parentId: true } });
  const children = new Map<number, number[]>();
  const byId = new Map(all.map((c) => [c.id, c]));
  const bySlug = new Map(all.map((c) => [c.slug, c]));
  for (const c of all) {
    if (c.parentId != null) children.set(c.parentId, [...(children.get(c.parentId) ?? []), c.id]);
  }
  const out = new Set<string>();
  const seen = new Set<number>();
  const stack: number[] = [];
  for (const slug of slugs) {
    const c = bySlug.get(slug);
    if (c) stack.push(c.id);
    else out.add(slug);
  }
  for (const raw of ids) {
    const id = Number(raw);
    if (Number.isInteger(id) && byId.has(id)) stack.push(id);
  }
  while (stack.length) {
    const id = stack.pop()!;
    if (seen.has(id)) continue; // also guards against any accidental cycle
    seen.add(id);
    out.add(byId.get(id)!.slug);
    stack.push(...(children.get(id) ?? []));
  }
  return [...out];
};

type Exclude = 'category' | 'brand' | 'price';

/**
 * Builds the WHERE clause; `exclude` drops one facet so its own counts ignore its own filter.
 * Every public query passes `isActive: true`; facets inherit it because it is never excluded.
 */
const buildWhere = (
  f: ProductFilter & { featured?: boolean; isActive?: boolean },
  categorySlugs: string[] | null,
  usePrice: boolean,
  exclude?: Exclude,
): Prisma.ProductWhereInput => {
  const and: Prisma.ProductWhereInput[] = [];
  if (f.isActive !== undefined) and.push({ isActive: f.isActive });
  if (f.featured) and.push({ featured: { isNot: null } });
  if (categorySlugs && exclude !== 'category') and.push({ category: { in: categorySlugs } });
  if (f.brand.length && exclude !== 'brand') and.push({ brand: { in: f.brand } });
  if (usePrice && exclude !== 'price' && (f.minPrice !== undefined || f.maxPrice !== undefined)) {
    and.push({ price: { gte: f.minPrice, lte: f.maxPrice } });
  }
  if (f.q) {
    and.push({
      OR: [
        { sku: { contains: f.q, mode: 'insensitive' } },
        { brand: { contains: f.q, mode: 'insensitive' } },
        { translations: { some: { name: { contains: f.q, mode: 'insensitive' } } } },
      ],
    });
  }
  return and.length ? { AND: and } : {};
};

/**
 * Public listing: active products only, with prices and stock masked according to the settings.
 * Price filters are ignored while prices are hidden, otherwise they would reveal prices by bisection.
 */
const GetAllProducts = async (filter?: ProductFilter) => {
  const [visibility, slugs] = await Promise.all([
    getVisibility(),
    filter ? resolveCategorySlugs(filter.category, filter.categoryId) : null,
  ]);
  const products = await prisma.product.findMany({
    where: filter ? buildWhere({ ...filter, isActive: true }, slugs, visibility.showPrices) : { isActive: true },
    include: { translations: true },
    orderBy: { syncedAt: 'desc' },
  });
  return products.map((p) => maskProduct(p, visibility));
};

/** Admin dashboard listing: includes inactive products. */
const GetAdminProducts = async () => {
  return prisma.product.findMany({ include: { translations: true }, orderBy: { syncedAt: 'desc' } });
};

/** Server-side filtered, sorted and paginated listing for the public shop, with facet counts. */
const SearchShopProducts = async (shopQuery: ShopQuery) => {
  const query = { ...shopQuery, isActive: true };
  const [visibility, categorySlugs] = await Promise.all([
    getVisibility(),
    resolveCategorySlugs(query.category, query.categoryId),
  ]);
  const { showPrices } = visibility;

  const where = buildWhere(query, categorySlugs, showPrices);
  const sort = !showPrices && (query.sort === 'priceAsc' || query.sort === 'priceDesc') ? 'relevance' : query.sort;
  const skip = (query.page - 1) * query.limit;

  const nulls = 'last' as const;
  const orderBy: Prisma.ProductOrderByWithRelationInput[] =
    sort === 'priceAsc'
      ? [{ price: { sort: 'asc', nulls } }, { id: 'asc' }]
      : sort === 'priceDesc'
        ? [{ price: { sort: 'desc', nulls } }, { id: 'asc' }]
        : [{ syncedAt: 'desc' }, { id: 'asc' }];

  const itemsPromise = async () => {
    if (sort !== 'nameAsc') {
      return prisma.product.findMany({ where, orderBy, skip, take: query.limit, include: { translations: true } });
    }
    // Names live in a translation table, so order by the display name in two cheap steps:
    // 1) light projection of every match, sorted in memory; 2) fetch just the requested page.
    const light = await prisma.product.findMany({
      where,
      select: { id: true, translations: { select: { lang: true, name: true } } },
    });
    const collator = new Intl.Collator(query.lang.toLowerCase());
    const nameOf = (t: { lang: Lang; name: string }[]) =>
      (t.find((x) => x.lang === query.lang) ?? t.find((x) => x.lang === 'EN') ?? t[0])?.name ?? '';
    const pageIds = light
      .sort((a, b) => collator.compare(nameOf(a.translations), nameOf(b.translations)) || a.id.localeCompare(b.id))
      .slice(skip, skip + query.limit)
      .map((p) => p.id);
    const rows = await prisma.product.findMany({ where: { id: { in: pageIds } }, include: { translations: true } });
    const order = new Map(pageIds.map((id, i) => [id, i]));
    return rows.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
  };

  const [items, total, catGroups, brandGroups, priceAgg] = await Promise.all([
    itemsPromise(),
    prisma.product.count({ where }),
    prisma.product.groupBy({
      by: ['category'],
      where: buildWhere(query, categorySlugs, showPrices, 'category'),
      _count: { _all: true },
    }),
    prisma.product.groupBy({
      by: ['brand'],
      where: buildWhere(query, categorySlugs, showPrices, 'brand'),
      _count: { _all: true },
    }),
    showPrices
      ? prisma.product.aggregate({
          where: { AND: [buildWhere(query, categorySlugs, showPrices, 'price'), { price: { not: null } }] },
          _min: { price: true },
          _max: { price: true },
        })
      : Promise.resolve(null),
  ]);

  const categories: Record<string, number> = {};
  for (const g of catGroups) categories[g.category] = g._count._all;
  const brands: Record<string, number> = {};
  for (const g of brandGroups) if (g.brand) brands[g.brand] = g._count._all;
  const min = priceAgg?._min.price;
  const max = priceAgg?._max.price;

  return {
    items: items.map((p) => maskProduct(p, visibility)),
    meta: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
      facets: {
        categories,
        brands,
        price: min != null && max != null ? { min: Math.floor(Number(min)), max: Math.ceil(Number(max)) } : null,
      },
    },
  };
};

/** Paginated, unmasked listing for the key-authenticated Developer API (same filters as GetAllProducts). */
const ListProductsPaged = async (filter: ProductFilter & { isActive?: boolean }, page: number, limit: number) => {
  const slugs = await resolveCategorySlugs(filter.category, filter.categoryId);
  const where = buildWhere(filter, slugs, true);
  const [items, total] = await Promise.all([
    prisma.product.findMany({
      where,
      include: { translations: true },
      orderBy: [{ syncedAt: 'desc' }, { id: 'asc' }],
      skip: (page - 1) * limit,
      take: limit,
    }),
    prisma.product.count({ where }),
  ]);
  return { items, meta: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) } };
};

const GetProductBySku = async (sku: string) => {
  return prisma.product.findUnique({ where: { sku }, include: { translations: true } });
};

const GetProductById = async (id: string) => {
  return prisma.product.findUnique({
    where: { id },
    include: { translations: true },
  });
};

/** Public detail lookup: an inactive product is indistinguishable from a missing one. */
const GetPublicProductById = async (id: string) => {
  const product = await prisma.product.findFirst({
    where: { id, isActive: true },
    include: { translations: true },
  });
  if (!product) throw new AppError(httpStatus.NOT_FOUND, 'Product not found');
  return maskProduct(product, await getVisibility());
};

/**
 * A missing part number is stored as NULL, never as "" (the unique index would reject a second "").
 * The admin routes pass their JSON body through, so `isActive` is type-checked here too.
 */
const normalizeInput = <T extends { sku?: string | null; isActive?: unknown }>(data: T): T => {
  if (data.isActive !== undefined && typeof data.isActive !== 'boolean') {
    throw new AppError(httpStatus.BAD_REQUEST, 'isActive must be true or false');
  }
  if (data.sku === undefined) return data;
  return { ...data, sku: typeof data.sku === 'string' ? data.sku.trim() || null : data.sku };
};

/** Products reference categories by slug; any category at any nesting depth is valid. */
const assertCategoryExists = async (slug: unknown) => {
  if (typeof slug !== 'string' || !slug.trim()) throw new AppError(httpStatus.BAD_REQUEST, 'Category is required');
  const category = await prisma.category.findUnique({ where: { slug }, select: { id: true } });
  if (!category) throw new AppError(httpStatus.BAD_REQUEST, `Category "${slug}" does not exist`);
};

/**
 * `id` is only passed for Developer API requests carrying an Idempotency-Key, and is derived from that
 * request. A retry therefore targets the same primary key: it returns the product the first attempt
 * created, even if that attempt is still running or died before its response was stored.
 */
const CreateProduct = async (input: ICreateProduct, id?: string) => {
  const data = normalizeInput(input);
  const findPrior = () => (id ? GetProductById(id) : Promise.resolve(null));

  const prior = await findPrior();
  if (prior) return prior;
  try {
    await assertCategoryExists(data.category);
    if (data.sku) {
      const existing = await prisma.product.findUnique({ where: { sku: data.sku } });
      if (existing) throw new AppError(httpStatus.CONFLICT, 'A product with this SKU already exists');
    }
    const { translations, ...productData } = data;
    return await prisma.product.create({
      data: {
        ...productData,
        id: id ?? randomUUID(),
        syncedAt: new Date(),
        translations: { create: translations },
      },
      include: { translations: true },
    });
  } catch (e) {
    // A concurrent attempt of the same request may have committed between our check and our insert.
    const winner = await findPrior();
    if (winner) return winner;
    throw e;
  }
};

const UpdateProduct = async (id: string, input: IUpdateProduct) => {
  const data = normalizeInput(input);
  const product = await prisma.product.findUnique({ where: { id } });
  if (!product) throw new AppError(httpStatus.NOT_FOUND, 'Product not found');
  // Only re-validate when the category actually changes, so legacy products stay editable.
  if (data.category !== undefined && data.category !== product.category) await assertCategoryExists(data.category);
  const { translations, ...productData } = data;
  if (translations && translations.length > 0) {
    await prisma.$transaction(async (tx) => {
      await tx.productTranslation.deleteMany({ where: { productId: id } });
      await tx.productTranslation.createMany({
        data: translations.map((t) => ({ ...t, productId: id })),
      });
    });
  }
  return prisma.product.update({
    where: { id },
    // Hiding or restoring a product is not a catalogue change: keep its place in the "newest" ordering.
    data: Object.keys(data).every((k) => k === 'isActive') ? productData : { ...productData, syncedAt: new Date() },
    include: { translations: true },
  });
};

const DeleteProduct = async (id: string) => {
  const product = await prisma.product.findUnique({ where: { id } });
  if (!product) throw new AppError(httpStatus.NOT_FOUND, 'Product not found');
  // ProductTranslation.productId is ON DELETE RESTRICT, so translations must go first. One transaction keeps
  // the product intact if the delete is refused (e.g. customer inquiries still reference it).
  await prisma.$transaction([
    prisma.productTranslation.deleteMany({ where: { productId: id } }),
    prisma.product.delete({ where: { id } }),
  ]);
};

/** The homepage slider loads one shop page, so the selection may not exceed the shop page limit. */
const MAX_FEATURED = 60;

const GetFeaturedProductIds = async () => {
  const rows = await prisma.featuredProduct.findMany({
    select: { productId: true },
    orderBy: { createdAt: 'asc' },
  });
  return rows.map((r) => r.productId);
};

const SetProductFeatured = async (id: string, featured: boolean) => {
  if (!featured) {
    // deleteMany: removing an unselected product is a no-op, not an error.
    await prisma.featuredProduct.deleteMany({ where: { productId: id } });
    return { productId: id, featured };
  }
  const product = await prisma.product.findUnique({ where: { id }, select: { id: true } });
  if (!product) throw new AppError(httpStatus.NOT_FOUND, 'Product not found');
  const others = await prisma.featuredProduct.count({ where: { productId: { not: id } } });
  if (others >= MAX_FEATURED) {
    throw new AppError(httpStatus.BAD_REQUEST, `You can feature at most ${MAX_FEATURED} products`);
  }
  await prisma.featuredProduct.upsert({ where: { productId: id }, update: {}, create: { productId: id } });
  return { productId: id, featured };
};

export const ProductService = {
  GetAllProducts,
  GetAdminProducts,
  GetPublicProductById,
  SearchShopProducts,
  ListProductsPaged,
  GetProductBySku,
  GetProductById,
  CreateProduct,
  UpdateProduct,
  DeleteProduct,
  GetFeaturedProductIds,
  SetProductFeatured,
};
