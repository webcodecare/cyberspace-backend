/**
 * Server-side enforcement of the "Show prices" / "Show stock" settings.
 * Every response that can reach a non-admin client and contains product or bundle data goes through here.
 * Admin endpoints and the key-authenticated Developer API (1C) do not.
 */
import prisma from '../../utils/prisma';

export type Visibility = { showPrices: boolean; showStock: boolean };

export const getVisibility = async (): Promise<Visibility> => {
  const rows = await prisma.setting.findMany({ where: { key: { in: ['showPrices', 'showStock'] } } });
  const flag = (key: string) => rows.find((r) => r.key === key)?.value ?? true;
  return { showPrices: flag('showPrices'), showStock: flag('showStock') };
};

export const maskProduct = <T extends object | null>(product: T, v: Visibility): T => {
  if (!product) return product;
  const out: Record<string, unknown> = { ...product };
  if (!v.showPrices) {
    if ('price' in out) out.price = null;
    if ('currency' in out) out.currency = null;
  }
  if (!v.showStock && 'stock' in out) out.stock = null;
  return out as T;
};

/** A bundle exposes prices in three places: its own price, each line's price and each linked product. */
export const maskBundle = <
  T extends { price: unknown; items: { price: unknown; product: object | null }[] },
>(
  bundle: T,
  v: Visibility,
): T => ({
  ...bundle,
  price: v.showPrices ? bundle.price : null,
  items: bundle.items.map((item) => ({
    ...item,
    price: v.showPrices ? item.price : null,
    product: maskProduct(item.product, v),
  })),
});
