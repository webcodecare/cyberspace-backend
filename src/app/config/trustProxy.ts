import net from 'net';

export type TrustProxy = false | number | string[];

const NAMED = ['loopback', 'linklocal', 'uniquelocal'];

const isAddressRule = (rule: string): boolean => {
  if (NAMED.includes(rule)) return true;
  const [addr, bits, ...rest] = rule.split('/');
  const family = net.isIP(addr);
  if (!family || rest.length) return false;
  if (bits === undefined) return true;
  // /0 would trust every address, which is the same as TRUST_PROXY=true.
  return /^\d{1,3}$/.test(bits) && Number(bits) >= 1 && Number(bits) <= (family === 4 ? 32 : 128);
};

/**
 * Validates TRUST_PROXY for Express's `trust proxy` setting. Accepted:
 *   unset, "", "false", "0"               no proxy is trusted, X-Forwarded-For is ignored
 *   "1" .. "10"                           number of proxies in front of this server
 *   "10.0.0.5, 172.16.0.0/12, loopback"   addresses of the proxies
 * Anything else throws. In particular "true" would let any client choose its own `req.ip`.
 */
export const parseTrustProxy = (raw: string | undefined): TrustProxy => {
  const value = raw?.trim().toLowerCase() ?? '';
  if (value === '' || value === 'false' || value === '0') return false;
  if (/^\d+$/.test(value)) {
    const hops = Number(value);
    if (hops <= 10) return hops;
  } else {
    const rules = value.split(',').map((r) => r.trim());
    if (rules.every(isAddressRule)) return rules;
  }
  throw new Error(
    'Invalid TRUST_PROXY. Use the number of reverse proxies in front of this server (e.g. 1), ' +
      'or their IP addresses / CIDR ranges. "true" is not allowed: it trusts client-supplied X-Forwarded-For.',
  );
};
