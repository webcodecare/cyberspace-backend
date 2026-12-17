# Staging environment

Two hosts, one separate database. Nothing here is created automatically.

| | Production | Staging |
|---|---|---|
| Website | `www.cyberspace.az` | `staging.cyberspace.az` |
| API | production API host | `api-staging.cyberspace.az` |
| Database | production database | **its own database** (for example a new Neon project) |
| API keys | `cs_live_…` | `cs_test_…` |

## 1. Database

Create a new, empty database. Prefer a separate Neon **project** over a branch: a branch starts as a copy of production, including customer inquiries and users.

## 2. Backend `.env` on the staging server

```env
NODE_ENV=production
APP_ENV=staging
API_KEY_ENV=test
PORT=9100

DATABASE_URL="postgresql://USER:PASSWORD@STAGING-HOST-pooler/STAGING_DB?sslmode=require"
DIRECT_URL="postgresql://USER:PASSWORD@STAGING-HOST/STAGING_DB?sslmode=require"
# host/database that both URLs above must point at (no credentials, no "-pooler"). The server refuses to start otherwise.
STAGING_DATABASE="STAGING-HOST/STAGING_DB"

# Generate new values. Never copy these from production.
JWT_ACCESS_TOKEN_SECRET=
JWT_REFRESH_TOKEN_SECRET=
JWT_ACCESS_TOKEN_EXPIRES_IN=7d
JWT_REFRESH_TOKEN_EXPIRES_IN=90d
BCRYPT_SALT_ROUNDS=10
API_KEY_PEPPER=
API_KEY_ENCRYPTION_SECRET=

API_PUBLIC_URL=https://api-staging.cyberspace.az
# Number of reverse proxies in front of the backend. Never use "true": it trusts any client-sent
# X-Forwarded-For, which bypasses API key IP allow-lists and per-IP rate limits.
TRUST_PROXY=1
CV_STORAGE_DIR=/absolute/path/outside/production

# Use a separate Cloudinary account, or leave empty to disable uploads.
CLOUD_NAME=
API_KEY=
API_SECRET=

# Leave SMTP_* unset. APP_ENV=staging also disables sending in code.
```

## 3. Apply the schema

`prisma migrate` does not go through the server's startup check. Read the host it prints (`Datasource "db": ... at "..."`) and confirm it is the staging host before continuing.

```bash
npm ci
npx prisma generate
npx prisma migrate deploy
npm run seed      # optional; read seed/seed.ts first
npm run build
npm start
```

## 4. Frontend environment

Set these **before** `npm run build` (the noindex header is baked in at build time):

```env
APP_ENV=staging
BACKEND_URL=https://api-staging.cyberspace.az/api
# Leave NEXT_PUBLIC_EMAILJS_TEMPLATE_ID and NEXT_PUBLIC_EMAILJS_PUBLIC_KEY unset: the contact form sends from the browser.
```

## 5. DNS and TLS

1. Add `A`/`CNAME` records for `staging.cyberspace.az` and `api-staging.cyberspace.az`.
2. Issue TLS certificates for both.
3. Proxy the first to the Next.js port and the second to the backend port.
4. Recommended: put HTTP basic auth or an IP allow-list in front of the staging website.

## 6. Verify

1. Start the backend with the production `DATABASE_URL` temporarily in place: it must exit with `Refusing to start`.
2. `curl -I https://staging.cyberspace.az` shows `X-Robots-Tag: noindex, nofollow`.
3. In the staging admin panel, **Settings → Developer API**, generate a key: it starts with `cs_test_`.
4. `curl https://api-staging.cyberspace.az/api/v1/products -H "X-API-Key: <that key>"` returns 200.
5. The same key against the production API returns 401.
