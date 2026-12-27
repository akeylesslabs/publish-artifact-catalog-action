import test from 'node:test';
import assert from 'node:assert/strict';
import {
  mergeCatalog,
  parseBucketUri,
  parseMaxReleases,
  validateCatalog,
  validateServiceId,
} from '../.test-dist/merge.mjs';
import { createOidcStorageClient, publishCatalog } from '../.test-dist/publish.mjs';

const product = {
  id: 'demo-tool',
  name: 'Demo Tool',
  short: 'Demo',
  group: 'Developer tools',
  kicker: 'Example CLI tool',
  summary: 'Example product for testing.',
  platforms: [{ id: 'linux', name: 'Linux', blurb: 'Linux binary.' }],
};

const r1 = {
  version: '1.9.0',
  date: '2026-12-01',
  summary: 'Initial release',
  changes: ['First cut'],
  packages: {
    linux: [
      {
        file: 'demo-linux',
        label: 'Linux x64',
        href: 'https://artifacts.example.com/demo/demo-linux-1.9.0',
      },
    ],
  },
};

const r2 = {
  version: '1.10.0',
  date: '2026-12-02',
  summary: 'Second release',
  packages: {
    linux: [
      {
        file: 'demo-linux',
        label: 'Linux x64',
        href: 'https://artifacts.example.com/demo/demo-linux-1.10.0',
        size: '12 MB',
      },
    ],
  },
};

test('creates initial manifest, normalizes null size, and sorts semver descending', () => {
  const first = mergeCatalog({
    serviceId: 'demo-tool',
    existing: null,
    product,
    release: r1,
    maxReleases: 80,
  });
  assert.equal(first.droppedSubmittedVersion, false);
  assert.equal(first.manifest.releases.length, 1);
  assert.equal(first.manifest.releases[0].packages.linux[0].size, null);

  const second = mergeCatalog({
    serviceId: 'demo-tool',
    existing: first.manifest,
    product: null,
    release: r2,
    maxReleases: 80,
  });
  assert.deepEqual(
    second.manifest.releases.map((r) => r.version),
    ['1.10.0', '1.9.0'],
  );
});

test('replaces existing release with same version without duplicating', () => {
  const first = mergeCatalog({
    serviceId: 'demo-tool',
    existing: null,
    product,
    release: r1,
    maxReleases: 80,
  });
  const replaced = mergeCatalog({
    serviceId: 'demo-tool',
    existing: first.manifest,
    product: null,
    release: { ...r1, summary: 'Updated summary' },
    maxReleases: 80,
  });
  assert.equal(replaced.manifest.releases.length, 1);
  assert.equal(replaced.manifest.releases[0].summary, 'Updated summary');
});

test('flags droppedSubmittedVersion when retention slices out an older incoming version', () => {
  const first = mergeCatalog({
    serviceId: 'demo-tool',
    existing: null,
    product,
    release: r2,
    maxReleases: 1,
  });
  const older = mergeCatalog({
    serviceId: 'demo-tool',
    existing: first.manifest,
    product: null,
    release: r1,
    maxReleases: 1,
  });
  assert.equal(older.droppedSubmittedVersion, true);
  assert.deepEqual(
    older.manifest.releases.map((r) => r.version),
    ['1.10.0'],
  );
});

test('rejects undeclared platforms and unsafe hrefs', () => {
  assert.throws(
    () =>
      mergeCatalog({
        serviceId: 'demo-tool',
        existing: null,
        product,
        release: {
          ...r1,
          packages: {
            macos: [{ file: 'a', label: 'macOS', href: 'https://artifacts.example.com/a' }],
          },
        },
        maxReleases: 80,
      }),
    /undeclared platform/i,
  );

  assert.throws(
    () =>
      mergeCatalog({
        serviceId: 'demo-tool',
        existing: null,
        product,
        release: {
          ...r1,
          packages: {
            linux: [{ file: 'a', label: 'Linux', href: 'https://user@evil.example/a' }],
          },
        },
        maxReleases: 80,
      }),
    /schema validation/i,
  );

  assert.throws(
    () =>
      mergeCatalog({
        serviceId: 'demo-tool',
        existing: null,
        product,
        release: {
          ...r1,
          packages: {
            linux: [{ file: 'a', label: 'Linux', href: 'http://artifacts.example.com/a' }],
          },
        },
        maxReleases: 80,
      }),
    /schema validation/i,
  );
});

test('validates bucket URI, service_id, max_releases, and OIDC inputs', () => {
  assert.equal(parseBucketUri('gs://example-artifacts-bucket'), 'example-artifacts-bucket');
  assert.throws(() => parseBucketUri('gs://bucket/subpath'), /Invalid bucket URL/);
  assert.throws(() => validateServiceId('../etc'), /Invalid service_id/);
  assert.equal(parseMaxReleases('80'), 80);
  assert.throws(() => parseMaxReleases('81'), /Invalid max_releases/);
  assert.throws(
    () =>
      createOidcStorageClient({
        workloadIdentityProvider: 'https://evil.example/projects/1/locations/global/workloadIdentityPools/p/providers/g',
        serviceAccount: 'sa@proj.iam.gserviceaccount.com',
        getIdToken: async () => 'tok',
      }),
    /Invalid workload_identity_provider/,
  );
  assert.throws(
    () =>
      createOidcStorageClient({
        workloadIdentityProvider: 'projects/123456789012/locations/global/workloadIdentityPools/github/providers/github',
        serviceAccount: 'not-an-sa',
        getIdToken: async () => 'tok',
      }),
    /Invalid service_account/,
  );

  const storage = createOidcStorageClient({
    workloadIdentityProvider: 'projects/123456789012/locations/global/workloadIdentityPools/github/providers/github',
    serviceAccount: 'catalog-pub@example-project-123.iam.gserviceaccount.com',
    getIdToken: async () => 'tok',
  });
  assert.equal(storage.projectId, 'example-project-123');
});

test('publishCatalog retries on 412 precondition failure and surfaces non-404 read errors', async () => {
  let writeAttempts = 0;
  let stored = null;

  const store = {
    async read() {
      return stored;
    },
    async write(_path, body, ifGen) {
      writeAttempts++;
      if (writeAttempts === 1) {
        stored = { generation: '10', data: JSON.parse(body) };
        const err = new Error('Precondition failed');
        err.code = 412;
        throw err;
      }
      assert.equal(ifGen, '10');
      stored = { generation: '11', data: JSON.parse(body) };
      return { generation: '11' };
    },
  };

  const res = await publishCatalog({
    bucketUri: 'gs://example-artifacts-bucket',
    serviceId: 'demo-tool',
    release: r1,
    product,
    maxReleases: 80,
    store,
  });
  assert.equal(writeAttempts, 2);
  assert.equal(res.generation, '11');
  assert.equal(res.previousGeneration, '10');

  const failingStore = {
    async read() {
      const err = new Error('Permission denied');
      err.code = 403;
      throw err;
    },
    async write() {
      throw new Error('should not be called');
    },
  };

  await assert.rejects(
    () =>
      publishCatalog({
        bucketUri: 'gs://example-artifacts-bucket',
        serviceId: 'demo-tool',
        release: r1,
        product,
        maxReleases: 80,
        store: failingStore,
      }),
    /Permission denied/,
  );
});

test('validateCatalog rejects id mismatch', () => {
  const { manifest } = mergeCatalog({
    serviceId: 'demo-tool',
    existing: null,
    product,
    release: r1,
    maxReleases: 80,
  });
  assert.throws(() => validateCatalog(manifest, 'other-tool'), /does not match service_id/);
});

test('handles semver build metadata, numeric prereleases, and derived Changes section', () => {
  const rc2 = mergeCatalog({
    serviceId: 'demo-tool',
    existing: null,
    product,
    release: { ...r1, version: '2.0.0-rc.2' },
    maxReleases: 80,
  });
  assert.deepEqual(rc2.manifest.releases[0].sections, [{ title: 'Changes', items: ['First cut'] }]);

  const rc10 = mergeCatalog({
    serviceId: 'demo-tool',
    existing: rc2.manifest,
    product: null,
    release: { ...r2, version: '2.0.0-rc.10' },
    maxReleases: 80,
  });
  assert.deepEqual(
    rc10.manifest.releases.map((r) => r.version),
    ['2.0.0-rc.10', '2.0.0-rc.2'],
  );

  const olderBuild = mergeCatalog({
    serviceId: 'demo-tool',
    existing: rc10.manifest,
    product: null,
    release: { ...r1, version: '1.0.0+build.1' },
    maxReleases: 2,
  });
  assert.equal(olderBuild.droppedSubmittedVersion, true);
  assert.deepEqual(
    olderBuild.manifest.releases.map((r) => r.version),
    ['2.0.0-rc.10', '2.0.0-rc.2'],
  );
});
