# Tea Time Field Assist: field app

Officer-facing Next.js 15 (App Router, React 19, TypeScript strict) app, installable as a PWA. The admin repo holds the dashboard and database migrations.

## Setup

```
pnpm install --frozen-lockfile
cp .env.example .env.local   # fill in the values; never commit secrets
```

## Scripts

`pnpm dev`, `pnpm build`, `pnpm start`, `pnpm lint`, `pnpm typecheck`, `pnpm test` (Vitest), `pnpm e2e` (Playwright, installed Chrome).

## Deploy to Cloud Run

Region `asia-south1`, one always-on instance (`--min-instances=1 --max-instances=1`). Replace `$PROJECT` and `$REPO` (`owner/name`).

One-time setup:

```
gcloud services enable run.googleapis.com artifactregistry.googleapis.com secretmanager.googleapis.com iamcredentials.googleapis.com --project $PROJECT
gcloud artifacts repositories create fa --repository-format=docker --location=asia-south1 --project $PROJECT

# secrets (create, then add the value from stdin, never on the command line)
for s in fa-field-supabase-url fa-field-supabase-anon-key fa-field-csrf-secret fa-field-data-key fa-field-hash-key; do
  gcloud secrets create $s --replication-policy=automatic --project $PROJECT
done
printf '%s' "$VALUE" | gcloud secrets versions add fa-field-supabase-url --data-file=- --project $PROJECT   # repeat per secret
# generate the three keys with: openssl rand -base64 32

# runtime service account: secretAccessor on its own secrets only
gcloud iam service-accounts create fa-field-run --project $PROJECT
for s in fa-field-supabase-url fa-field-supabase-anon-key fa-field-csrf-secret fa-field-data-key fa-field-hash-key; do
  gcloud secrets add-iam-policy-binding $s --member=serviceAccount:fa-field-run@$PROJECT.iam.gserviceaccount.com --role=roles/secretmanager.secretAccessor --project $PROJECT
done

# Workload Identity pool and provider, restricted to this repo
gcloud iam workload-identity-pools create gh --location=global --project $PROJECT
gcloud iam workload-identity-pools providers create-oidc gh-field --location=global --workload-identity-pool=gh \
  --issuer-uri=https://token.actions.githubusercontent.com \
  --attribute-mapping=google.subject=assertion.sub,attribute.repository=assertion.repository \
  --attribute-condition="assertion.repository=='$REPO'" --project $PROJECT
```

Create a deploy service account (`run.admin`, `artifactregistry.writer`, and `iam.serviceAccountUser` on `fa-field-run`) and grant it `roles/iam.workloadIdentityUser` for `principalSet://iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/gh/attribute.repository/$REPO`. Set the repository variables `GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_DEPLOY_SERVICE_ACCOUNT`, `GCP_PROJECT_ID`, `FIELD_PUBLIC_ORIGIN`. No JSON key files.

Deploy: run the `deploy-field` workflow from `main` (other refs are skipped; there is no tag trigger). GitHub needs required reviewers on the `production` environment. Never raise Cloud Run `--max-instances` above 1 while rate limits are in memory. Manual alternative:

```
gcloud run deploy fa-field --source . --region asia-south1 --allow-unauthenticated \
  --min-instances=1 --max-instances=1 --memory=1Gi --cpu=1 --concurrency=80 \
  --service-account=fa-field-run@$PROJECT.iam.gserviceaccount.com \
  --set-env-vars=PUBLIC_ORIGIN=https://field.example.com \
  --set-secrets=SUPABASE_URL=fa-field-supabase-url:latest,SUPABASE_ANON_KEY=fa-field-supabase-anon-key:latest,CSRF_SECRET=fa-field-csrf-secret:latest,FIELD_ASSIST_DATA_KEY=fa-field-data-key:latest,FIELD_ASSIST_HASH_KEY=fa-field-hash-key:latest
```

Custom domain (optional): `gcloud beta run domain-mappings create --service fa-field --domain field.example.com --region asia-south1`. If mappings are unavailable in asia-south1, use a global external HTTPS load balancer with a serverless NEG. Set `PUBLIC_ORIGIN` to the final origin.

Smoke test after deploy: `curl -sI $URL/login` returns 200 with the security headers (`Strict-Transport-Security`, `Cache-Control: no-store`); log in as a test officer, check in, and confirm a ping returns 200.
