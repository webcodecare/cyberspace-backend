import crypto from 'crypto';
import { Request } from 'express';
import { normalizeIp } from '../modules/apiKey/apiKey.utils';

const digest = (s: string) => crypto.createHash('sha256').update(s).digest();

/**
 * The visitor's IP address for rate limiting, or null when it cannot be known.
 *
 * Website traffic arrives from the Next.js server, which identifies itself with INTERNAL_PROXY_SECRET and
 * passes the visitor's address in X-Client-IP. Without the secret configured, `req.ip` may be the Next.js
 * server itself (one address shared by every visitor), so it must not be used as a per-visitor key.
 *
 * API key IP allow-lists do NOT use this function. They use `req.ip`, governed only by TRUST_PROXY.
 */
export const clientIp = (req: Request): string | null => {
  const secret = process.env.INTERNAL_PROXY_SECRET?.trim();
  if (!secret) return null;
  const presented = req.get('x-internal-proxy-secret');
  if (presented && crypto.timingSafeEqual(digest(presented), digest(secret))) {
    return normalizeIp(req.get('x-client-ip'));
  }
  // Not the Next.js server: a direct caller, identified by its own (TRUST_PROXY-resolved) address.
  return normalizeIp(req.ip);
};
