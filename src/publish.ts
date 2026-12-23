import { Storage } from '@google-cloud/storage';
import { IdentityPoolClient } from 'google-auth-library';
import {
  mergeCatalog,
  parseBucketUri,
  parseMaxReleases,
  validateServiceId,
  type CatalogManifest,
  type ProductMetadata,
  type ReleaseEntry,
} from './merge.js';

const WIF_PROVIDER_RE =
  /^projects\/[0-9]+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]+\/providers\/[a-z0-9-]+$/;
const SA_EMAIL_RE = /^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+\.iam\.gserviceaccount\.com$/;

export interface CatalogObjectStore {
  read(objectPath: string): Promise<{ generation: string; data: CatalogManifest } | null>;
  write(objectPath: string, body: string, ifGenerationMatch: string): Promise<{ generation: string }>;
}

export function createOidcStorageClient(params: {
  workloadIdentityProvider: string;
  serviceAccount: string;
  getIdToken: (audience: string) => Promise<string>;
}): Storage {
  const provider = params.workloadIdentityProvider
    .trim()
    .replace(/^(?:https?:)?\/\/iam\.googleapis\.com\//, '');
  const sa = params.serviceAccount.trim();

  if (!WIF_PROVIDER_RE.test(provider)) {
    throw new Error(
      `Invalid workload_identity_provider '${params.workloadIdentityProvider}'. Expected projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>.`,
    );
  }
  if (!SA_EMAIL_RE.test(sa)) {
    throw new Error(`Invalid service_account '${params.serviceAccount}'. Expected a GCP service account email.`);
  }

  const audience = `//iam.googleapis.com/${provider}`;
  const oidcAudience = `https://iam.googleapis.com/${provider}`;

  const authClient = new IdentityPoolClient({
    type: 'external_account',
    audience,
    subject_token_type: 'urn:ietf:params:oauth:token-type:jwt',
    token_url: 'https://sts.googleapis.com/v1/token',
    service_account_impersonation_url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(sa)}:generateAccessToken`,
    scopes: ['https://www.googleapis.com/auth/devstorage.read_write'],
    subject_token_supplier: {
      getSubjectToken: () => params.getIdToken(oidcAudience),
    },
  });

  return new Storage({ authClient });
}

function getHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const record = err as { code?: unknown; status?: unknown; response?: { status?: unknown } };
  for (const candidate of [record.code, record.status, record.response?.status]) {
    if (typeof candidate === 'number') return candidate;
    if (typeof candidate === 'string' && /^\d{3}$/.test(candidate)) {
      return Number.parseInt(candidate, 10);
    }
  }
  return undefined;
}

export function createGcsObjectStore(storage: Storage, bucketName: string): CatalogObjectStore {
  const bucket = storage.bucket(bucketName);

  return {
    async read(objectPath: string) {
      const file = bucket.file(objectPath);
      try {
        const [metadata] = await file.getMetadata();
        const generation = metadata.generation !== undefined ? String(metadata.generation) : '';
        if (!generation) {
          throw new Error(`GCS returned empty generation for gs://${bucketName}/${objectPath}`);
        }
        const [buffer] = await file.download();
        const parsed: unknown = JSON.parse(buffer.toString('utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error(`Existing object gs://${bucketName}/${objectPath} is not a JSON object.`);
        }
        return { generation, data: parsed as CatalogManifest };
      } catch (err) {
        if (getHttpStatus(err) === 404) {
          return null;
        }
        throw err;
      }
    },

    async write(objectPath: string, body: string, ifGenerationMatch: string) {
      const file = bucket.file(objectPath);
      await file.save(body, {
        resumable: false,
        contentType: 'application/json',
        preconditionOpts: { ifGenerationMatch: Number(ifGenerationMatch) },
        metadata: {
          cacheControl: 'no-cache',
          contentType: 'application/json',
        },
      });
      const generation = file.metadata?.generation !== undefined ? String(file.metadata.generation) : '';
      return { generation };
    },
  };
}

export interface PublishOptions {
  bucketUri: string;
  serviceId: string;
  release: ReleaseEntry;
  product: ProductMetadata | null;
  maxReleases: number;
  maxRetries?: number;
  store: CatalogObjectStore;
  onInfo?: (message: string) => void;
  onWarning?: (message: string) => void;
}

export interface PublishResult {
  objectUri: string;
  generation: string;
  previousGeneration: string;
  droppedSubmittedVersion: boolean;
}

export async function publishCatalog(options: PublishOptions): Promise<PublishResult> {
  const bucketName = parseBucketUri(options.bucketUri);
  const serviceId = validateServiceId(options.serviceId);
  const maxReleases = parseMaxReleases(options.maxReleases);
  const maxRetries = options.maxRetries ?? 3;
  const objectPath = `catalog/${serviceId}.json`;
  const objectUri = `gs://${bucketName}/${objectPath}`;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    options.onInfo?.(`Publishing ${objectUri} (attempt ${attempt}/${maxRetries})...`);

    const current = await options.store.read(objectPath);
    const previousGeneration = current ? current.generation : '0';

    const { manifest, droppedSubmittedVersion } = mergeCatalog({
      serviceId,
      existing: current ? current.data : null,
      product: options.product,
      release: options.release,
      maxReleases,
    });

    if (droppedSubmittedVersion) {
      options.onWarning?.(
        `Submitted version '${options.release.version}' was dropped by max_releases=${maxReleases} retention policy.`,
      );
    }

    const body = `${JSON.stringify(manifest, null, 2)}\n`;

    try {
      const written = await options.store.write(objectPath, body, previousGeneration);
      options.onInfo?.(
        `Published ${objectUri} (previous generation=${previousGeneration}, new generation=${written.generation}).`,
      );
      return {
        objectUri,
        generation: written.generation,
        previousGeneration,
        droppedSubmittedVersion,
      };
    } catch (err) {
      if (getHttpStatus(err) === 412 && attempt < maxRetries) {
        options.onInfo?.(`Generation mismatch on ${objectUri}; retrying...`);
        continue;
      }
      throw err;
    }
  }

  throw new Error(`Exceeded ${maxRetries} retries updating ${objectUri}.`);
}
