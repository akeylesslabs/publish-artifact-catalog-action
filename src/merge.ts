import Ajv, { type ErrorObject } from 'ajv';
import catalogSchema from '../catalog.schema.json';

export interface PackageEntry {
  file: string;
  label: string;
  href: string;
  size: string | null;
  external?: boolean;
  store?: boolean;
}

export interface ReleaseEntry {
  version: string;
  date: string;
  summary: string;
  changes?: string[];
  sections?: Array<{ title: string; items: string[] }>;
  gateway?: { version: string; stated?: boolean; basis?: string };
  packages: Record<string, PackageEntry[]>;
}

export interface PlatformEntry {
  id: string;
  name: string;
  blurb: string;
  store?: { name: string; href: string; note: string };
}

export interface ProductMetadata {
  id?: string;
  name: string;
  short: string;
  group: string;
  kicker: string;
  summary: string;
  platforms: PlatformEntry[];
}

export interface CatalogManifest extends ProductMetadata {
  id: string;
  releases: ReleaseEntry[];
}

const SERVICE_ID_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([A-Za-z0-9._-]+))?(?:\+[A-Za-z0-9._-]+)?$/;
const BUCKET_NAME_RE = /^[a-z0-9][a-z0-9._-]*[a-z0-9]$/;

const ajv = new Ajv({ allErrors: true, strict: false });
const validateSchema = ajv.compile<CatalogManifest>(catalogSchema);

export function parseBucketUri(bucketUri: string): string {
  const trimmed = bucketUri.trim().replace(/\/+$/, '');
  const match = /^gs:\/\/([^/]+)$/.exec(trimmed);
  if (!match?.[1]) {
    throw new Error(`Invalid bucket URL '${bucketUri}'. Expected gs://<bucket-name> with no trailing path.`);
  }
  const name = match[1];
  if (name.length < 3 || name.length > 222 || !BUCKET_NAME_RE.test(name) || name.includes('..')) {
    throw new Error(`Invalid GCS bucket name '${name}'.`);
  }
  if (name.includes('.')) {
    for (const label of name.split('.')) {
      if (label.length < 1 || label.length > 63) {
        throw new Error(`Invalid GCS bucket label '${label}' in '${name}'.`);
      }
    }
  } else if (name.length > 63) {
    throw new Error(`GCS bucket name '${name}' exceeds 63 characters.`);
  }
  return name;
}

export function validateServiceId(serviceId: string): string {
  const trimmed = serviceId.trim();
  if (!SERVICE_ID_RE.test(trimmed)) {
    throw new Error(`Invalid service_id '${serviceId}'. Expected ${SERVICE_ID_RE.source}.`);
  }
  return trimmed;
}

export function parseMaxReleases(raw: string | number): number {
  const text = String(raw).trim();
  if (!/^[1-9][0-9]*$/.test(text)) {
    throw new Error(`Invalid max_releases '${raw}'. Expected integer between 1 and 80.`);
  }
  const value = Number.parseInt(text, 10);
  if (value < 1 || value > 80) {
    throw new Error(`Invalid max_releases '${raw}'. Expected integer between 1 and 80.`);
  }
  return value;
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string | null;
}

function parseSemver(version: string): ParsedSemver | null {
  const m = SEMVER_RE.exec(version);
  if (!m?.[1] || !m[2] || !m[3]) return null;
  return {
    major: Number.parseInt(m[1], 10),
    minor: Number.parseInt(m[2], 10),
    patch: Number.parseInt(m[3], 10),
    prerelease: m[4] ?? null,
  };
}

function comparePrereleaseAsc(a: string, b: string): number {
  const aParts = a.split('.');
  const bParts = b.split('.');
  const len = Math.min(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    const aPart = aParts[i] ?? '';
    const bPart = bParts[i] ?? '';
    if (aPart === bPart) continue;
    const aNum = /^\d+$/.test(aPart);
    const bNum = /^\d+$/.test(bPart);
    if (aNum && bNum) {
      const diff = Number(aPart) - Number(bPart);
      if (diff !== 0) return diff;
    } else if (aNum !== bNum) {
      // SemVer 2.0: numeric identifiers always have lower precedence than non-numeric.
      return aNum ? -1 : 1;
    } else {
      return aPart < bPart ? -1 : 1;
    }
  }
  return aParts.length - bParts.length;
}

function compareSemverDesc(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return b.major - a.major;
  if (a.minor !== b.minor) return b.minor - a.minor;
  if (a.patch !== b.patch) return b.patch - a.patch;
  // Stable releases sort ahead of prereleases of the same version.
  const aStable = a.prerelease === null ? 1 : 0;
  const bStable = b.prerelease === null ? 1 : 0;
  if (aStable !== bStable) return bStable - aStable;
  if (a.prerelease !== null && b.prerelease !== null) {
    return comparePrereleaseAsc(b.prerelease, a.prerelease);
  }
  return 0;
}

function normalizeRelease(raw: ReleaseEntry): ReleaseEntry {
  const packages: Record<string, PackageEntry[]> = {};
  for (const [platform, entries] of Object.entries(raw.packages ?? {})) {
    packages[platform] = Array.isArray(entries)
      ? entries.map((entry) => ({
          ...entry,
          size: entry.size === undefined ? null : entry.size,
        }))
      : entries;
  }
  const changes = raw.changes ?? [];
  const sections =
    raw.sections && raw.sections.length > 0
      ? raw.sections
      : changes.length > 0
        ? [{ title: 'Changes', items: changes }]
        : undefined;
  return {
    ...raw,
    changes,
    ...(sections ? { sections } : {}),
    packages,
  };
}

function formatAjvErrors(errors: ErrorObject[] | null | undefined): string {
  if (!errors?.length) return 'Unknown schema validation error';
  return errors
    .map((err) => `${err.instancePath || '/'}: ${err.message ?? 'invalid'}`)
    .join('; ');
}

export function validateCatalog(manifest: unknown, expectedServiceId: string): CatalogManifest {
  if (!validateSchema(manifest)) {
    throw new Error(`Catalog manifest failed schema validation: ${formatAjvErrors(validateSchema.errors)}`);
  }
  if (manifest.id !== expectedServiceId) {
    throw new Error(`Catalog id '${manifest.id}' does not match service_id '${expectedServiceId}'.`);
  }
  const knownPlatforms = new Set(manifest.platforms.map((p) => p.id));
  const unknownPlatforms = new Set<string>();
  for (const release of manifest.releases) {
    for (const platformKey of Object.keys(release.packages)) {
      if (!knownPlatforms.has(platformKey)) {
        unknownPlatforms.add(platformKey);
      }
    }
  }
  if (unknownPlatforms.size > 0) {
    throw new Error(`Release references undeclared platform(s): ${[...unknownPlatforms].sort().join(', ')}`);
  }
  return manifest;
}

export interface MergeResult {
  manifest: CatalogManifest;
  droppedSubmittedVersion: boolean;
}

export function mergeCatalog(params: {
  serviceId: string;
  existing: CatalogManifest | null;
  product: ProductMetadata | null;
  release: ReleaseEntry;
  maxReleases: number;
}): MergeResult {
  const { serviceId, existing, product, release, maxReleases } = params;

  if (!release || typeof release !== 'object' || Array.isArray(release)) {
    throw new Error('release must be a JSON object.');
  }
  if (typeof release.version !== 'string' || release.version.length === 0) {
    throw new Error('release.version is required.');
  }

  let base: ProductMetadata;
  if (product !== null) {
    if (typeof product !== 'object' || Array.isArray(product)) {
      throw new Error('product must be a JSON object when provided.');
    }
    base = { ...product, id: serviceId };
  } else if (existing !== null) {
    const { releases: _ignored, ...existingMeta } = existing;
    base = { ...existingMeta, id: serviceId };
  } else {
    throw new Error(`Catalog '${serviceId}' does not exist yet; provide product or product_file.`);
  }

  const incoming = normalizeRelease(release);
  const existingReleases = existing?.releases ?? [];
  const deduped = [incoming, ...existingReleases.filter((r) => r.version !== incoming.version)];

  const parsed = deduped.map((r) => ({ release: r, semver: parseSemver(r.version) }));
  const allSemver = parsed.every((entry) => entry.semver !== null);

  const ordered = allSemver
    ? parsed
        .sort((a, b) => compareSemverDesc(a.semver!, b.semver!))
        .map((entry) => entry.release)
    : deduped;

  const trimmed = ordered.slice(0, maxReleases);
  const candidate: CatalogManifest = {
    ...base,
    id: serviceId,
    releases: trimmed,
  };

  const manifest = validateCatalog(candidate, serviceId);
  const droppedSubmittedVersion = !manifest.releases.some((r) => r.version === incoming.version);
  return { manifest, droppedSubmittedVersion };
}
