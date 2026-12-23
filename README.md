# publish-artifact-catalog-action

GitHub Action that validates and publishes a product release entry to `catalog/<service_id>.json` in the Akeyless Artifacts GCS bucket (`artifacts.akeyless.io` / `artifacts.akeyless.dev`).

## Features

- **Keyless GCP OIDC** via Workload Identity Federation (`google-auth-library` `IdentityPoolClient`), with Application Default Credentials fallback if the job already authenticated.
- **Atomic optimistic concurrency** using GCS `ifGenerationMatch` (retries up to 3 times on HTTP 412).
- **Schema validation** against [`catalog.schema.json`](./catalog.schema.json) (`ajv`) plus undeclared-platform and `service_id` checks before upload.
- **Semver ordering & retention** — prepends or replaces matching `version`, sorts semver releases newest-first, enforces `max_releases` (1–80), and writes with `Cache-Control: no-cache`.

## Usage

Caller jobs using OIDC must grant `id-token: write`:

```yaml
permissions:
  contents: read
  id-token: write

jobs:
  publish-catalog:
    runs-on: ubuntu-latest
    steps:
      - name: Publish artifact catalog entry
        uses: akeylesslabs/publish-artifact-catalog-action@<commit-sha>
        with:
          bucket: gs://akeyless-mte-production-artifacts
          service_id: cli
          workload_identity_provider: projects/673698440647/locations/global/workloadIdentityPools/github-apps/providers/github
          service_account: mte-production-artifacts-ci@mte-production-391532.iam.gserviceaccount.com
          release_file: ./release.json
```

## Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `bucket` | Yes | — | Target GCS bucket URI (`gs://<bucket-name>`, no trailing path) |
| `service_id` | Yes | — | Catalog file ID without `.json` (`^[a-z0-9][a-z0-9-]{0,40}$`) |
| `release` | No* | `''` | JSON object for the release entry to prepend/replace |
| `release_file` | No* | `''` | Path to a JSON file containing the release entry |
| `product` | No | `''` | Product metadata JSON object (required when creating `catalog/<service_id>.json` for the first time) |
| `product_file` | No | `''` | Path to a JSON file containing product metadata |
| `max_releases` | No | `80` | Maximum number of releases to retain (1–80) |
| `workload_identity_provider` | No | `''` | GCP Workload Identity Provider resource name for OIDC auth |
| `service_account` | No | `''` | GCP service account email to impersonate via OIDC |

\* Either `release` or `release_file` must be provided.

## Outputs

| Output | Description |
| --- | --- |
| `object_uri` | Full `gs://` URI of the published catalog manifest |
| `generation` | GCS object generation after upload |

## Development

```bash
npm ci
npm run typecheck
npm test
npm run build
```

CI verifies that `dist/index.js` matches `npm run build`.

## License

[MIT](./LICENSE)
