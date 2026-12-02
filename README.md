# Tea Time Field Assist: field app

Officer-facing Next.js 15 (App Router, React 19, TypeScript strict) app, installable as a PWA. The admin repo holds the dashboard and database migrations.

## Setup

```
pnpm install --frozen-lockfile
cp .env.example .env.local   # fill in the values; never commit secrets
```

## Scripts

`pnpm dev`, `pnpm build`, `pnpm start`, `pnpm lint`, `pnpm typecheck`, `pnpm test` (Vitest), `pnpm e2e` (Playwright, installed Chrome).
