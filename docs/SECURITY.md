# Security architecture

## Review (2026-12-17, before the production hardening work)

### Request paths

```
browser ──> [proxies, unknown] ──> Next.js (cyberspace-web) ──> [proxies, unknown] ──> Express (this app)
1C      ──> [proxies, unknown] ─────────────────────────────────────────────────────> Express /api/v1
```

The repository contains no deployment manifest, so the number and addresses of the proxies are **unknown**. Nothing in the code may assume them.

### Findings

| # | Area | Finding |
|---|---|---|
| 1 | Login | No attempt limit. Unknown email answers 404, wrong password 401, deactivated account 403 before the password is checked: three ways to enumerate accounts. |
| 2 | Client IP | Website traffic reaches Express from the Next.js server, so `req.ip` is the same for every visitor. A naive per-IP limit would lock out all users at once. |
| 3 | Client IP | `lib/proxy.ts` forwards the browser's own `X-Forwarded-For`, and the job application limiter keys on its first entry. A new header value per request bypasses the limit. |
| 4 | Client IP | `TRUST_PROXY` accepts any string, including `true`, which makes `req.ip` client-controlled and therefore bypasses API key IP allow-lists. |
| 5 | Submissions | `POST /inquiries` and `POST /auth/register` have no limit at all. |
| 6 | Sessions | JWTs are verified by signature, expiry and user existence only. A password change does not revoke them. |
| 7 | Sessions | The web middleware decodes the session cookie without asking the backend. Once tokens can be revoked, a revoked cookie would bounce between `/login` and the dashboard unless the middleware verifies it. |
| 8 | Cookies | `REFRESH_TOKEN` is `HttpOnly; Secure; SameSite=Strict` on login and has no flags at all on register. No endpoint consumes it: there is no refresh flow. |
| 9 | Public data | `GET /banners`, `GET /partners`, `GET /categories` and `GET /categories/:id` return inactive records to anonymous callers. |
| 10 | Proxy routes | Several Next.js route handlers interpolate `id` or `key` into the backend URL unencoded. Others use `encodeURIComponent`, which leaves `.` and `..` intact, and URL parsing resolves those as path traversal. |

### Decisions

- Rate-limit counters live in PostgreSQL, so they hold across restarts and multiple instances. Keys are stored as HMACs, not as raw emails or IP addresses.
- The Next.js server passes the visitor's IP to Express in a dedicated header that is honoured only together with a shared secret. The browser's own `X-Forwarded-For` is never relayed.
- Session revocation uses a per-user `tokenVersion`. Tokens issued before the change carry no version and count as version 0, so deploying does not sign anyone out.
- The existing architecture (bearer JWT, held by Next.js in an HttpOnly cookie) is kept.

## What is enforced

Limits are fixed windows stored in the `RateLimit` table and expire by themselves. A blocked request gets `429` with `Retry-After`.

| Endpoint | Visitor IP known | Visitor IP unknown |
|---|---|---|
| `POST /auth/login` | 5 failures / 15 min per email + IP, 30 / 15 min per IP, 30 / 15 min per email | 10 failures / 15 min per email |
| `POST /auth/register` | 10 / hour per IP | 100 / hour in total |
| `POST /inquiries` | 10 / 10 min per IP | 300 / 10 min in total |
| `POST /job-applications` | 10 / hour per IP | 100 / hour in total |
| `PATCH /auth/change-password` | 5 failures / 15 min per user | same |

A successful login clears the counters it was charged against.

The contact form is sent from the browser through EmailJS and never reaches this backend, so none of these limits apply to it.

## Production configuration

| Variable | Where | Meaning |
|---|---|---|
| `TRUST_PROXY` | backend | Empty if clients connect directly. Otherwise the exact number of proxies in front of Express, or their IPs / CIDR ranges. Decides `req.ip`, which API key IP allow-lists are checked against. `true` is refused and **the server will not start**. |
| `INTERNAL_PROXY_SECRET` | backend **and** web (server-side only, never `NEXT_PUBLIC_`) | Same long random value on both, e.g. `openssl rand -base64 48`. Lets Next.js tell the backend the visitor's IP. |
| `TRUSTED_PROXY_HOPS` | web | Number of proxies in front of Next.js that append to `X-Forwarded-For`. Leave unset until confirmed. |

With `INTERNAL_PROXY_SECRET` or `TRUSTED_PROXY_HOPS` unset the application works and uses the "visitor IP unknown" limits for website traffic.

Getting the hop counts wrong matters in both directions:

- **Too high:** clients can choose their own address. They can bypass per-IP limits and, for `TRUST_PROXY`, API key IP allow-lists.
- **Too low:** every visitor appears as the same proxy, shares one per-IP allowance, and legitimate users get 429.

### Questions for whoever runs the infrastructure

The answers cannot be determined from the repository.

1. What sits between the internet and Next.js (nginx, Cloudflare, a load balancer, a hosting platform's edge, nothing)? How many of them append to `X-Forwarded-For`?
2. The same question for Express, including the hostname 1C calls.
3. Can Next.js or Express be reached directly, bypassing those proxies? If so, block that at the firewall before trusting any hop count.
4. What is `TRUST_PROXY` set to in production today? If it is `true` or any other value the parser refuses, fix it **before** deploying.
5. Do any API keys have IP allow-lists today? If so, test one 1C request right after deploying.

### Verifying the values after deploying (on staging first)

1. From a machine whose public IP you know, create a temporary API key allow-listed to that IP and call `GET /api/v1/products`: expect `200`.
2. Allow-list the key to `203.0.113.1` instead and repeat with `-H "X-Forwarded-For: 203.0.113.1"`: expect `403 IP_NOT_ALLOWED`. A `200` means `TRUST_PROXY` trusts too much.
3. Submit six wrong passwords for a test account from one network: the sixth is `429`. Sign in to the same account from a different network (e.g. a phone on mobile data): it succeeds. If it does not, the visitor IP is not arriving or `TRUSTED_PROXY_HOPS` is too low.
4. Delete the temporary key.

## Deploying this change

1. Back up the database. Apply and test on staging first.
2. Check `TRUST_PROXY` (question 4 above).
3. **Run the migration before starting the new backend:** `npx prisma migrate deploy` applies `20261218000000_auth_hardening` (one column with a default, one new table, nothing altered or removed). The new code reads `User.tokenVersion` and fails on every authenticated request without it. The old code works fine with the migrated schema.
4. Deploy the backend, then the web app. Deploy them together: the old web app does not store the replacement token after a password change, so that user would have to sign in again.
5. Rolling back the code does not require reverting this migration, with two caveats. The old code does not check `tokenVersion`, so revoked tokens become valid again until they expire. And if `20261217000000_product_is_active_nullable_sku` was released at the same time: once any product has a `NULL` sku, the old code fails to read products (`Error converting field "sku" of expected non-nullable type "String"`). Give those products a sku before rolling back. The old code also ignores `isActive`, so deactivated products become public again.

Nobody is signed out by the deployment itself.

## Sessions

- A password change increments `User.tokenVersion`; all JWTs issued earlier are refused. The device that made the change receives a new token.
- Logging out only deletes the cookie. It does not revoke the token; a token copied beforehand stays valid until it expires or the password changes.
- To force one user out of all sessions without changing their password: `UPDATE "User" SET "tokenVersion" = "tokenVersion" + 1 WHERE id = <id>;`
- `REFRESH_TOKEN` is issued with `HttpOnly; SameSite=Strict` (and `Secure` in production) but no endpoint consumes it.

## Investigating historical access to inquiries

Before the ownership fix, `GET /api/inquiries/:id` could return another customer's inquiry to any signed-in user. Whether that was ever used is **not known**. Nothing in this repository is evidence that it was or that it was not. This section is for an operator who is authorised to look at production.

### What the application logs

Verified against this code: `morgan('dev')` writes one line per request to stdout, for example

```
GET /api/inquiries/101 404 13.790 ms - 99
```

| Question | Can the application log answer it? |
|---|---|
| Were inquiry ids requested one after another? | Partly. Path, status and line order are present, if stdout was retained. |
| When? | No. The line has no timestamp. Only if the process manager or platform added one. |
| From which IP address? | No. |
| By which user? | No. |
| Was the inquiry someone else's? | No. Before the fix a successful cross-customer read logged `200`, exactly like a legitimate one. |

There is no audit table for these reads. `ApiRequestLog` covers only the key-authenticated `/api/v1` API, which is a different code path. The website has no proxy route for `GET /inquiries/:id`, so such requests would normally have been sent to the backend directly.

### What to review

1. **Preserve first** (below). Short retention periods can delete the evidence while it is being discussed.
2. Reverse proxy / CDN / load balancer access logs for `GET` requests matching `^/api/inquiries/[0-9]+`. These are the most likely source of timestamp and source IP.
3. Backend stdout from the process manager or hosting platform, for the same paths.
4. In either source look for: many distinct ids from one source; ascending or descending runs; a mix of `200` and `404` across a range; direct API traffic without the website as the client; unusual user agents or hours.
5. Correlate candidate times and addresses with `POST /api/auth/login` and `POST /api/auth/register` lines (a new account shortly before a run is relevant) and with `User.createdAt`.
6. Compare the ids that returned `200` with `Inquiry.submittedById`, using a read-only connection or a restored backup, to see whose records they were.
7. Establish the retention period of every source. **The absence of suspicious lines only means something for the period and the fields that were actually logged.**

### Preserving evidence

- Export copies; do not edit, filter in place or rotate the originals. Suspend automatic deletion where possible.
- Record who exported what, from where, when, and with which command. Store a SHA-256 of each export.
- Take a database snapshot and label it with its time.
- Logs and snapshots contain personal data, and error logs contain stack traces. Keep them in access-controlled storage. Do not paste them into tickets, chat or AI tools.
- If cross-customer access is indicated, involve whoever is responsible for data protection before contacting anyone or drawing conclusions; notification deadlines may apply.

## Known remaining risks

- A determined attacker can still lock a known email address out of login for up to 15 minutes at a time (10 failures when visitor IPs are unknown, 30 failures from at least six addresses when they are known). There is no CAPTCHA or second factor.
- Registration answers `409` for an email that already has an account, so it can still be used to test whether an address is registered (rate limited).
- Logout does not revoke tokens, and there is no refresh-token rotation.
- Passwords need only 6 characters.
- Request logs have no timestamp, IP or user id, and there is no audit log for reads of customer data.
- The JSON body limit is 50 MB on public endpoints.
