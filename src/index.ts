import * as fs from 'node:fs';
import * as core from '@actions/core';
import { Storage } from '@google-cloud/storage';
import { parseBucketUri, parseMaxReleases, type ProductMetadata, type ReleaseEntry } from './merge.js';
import { createGcsObjectStore, createOidcStorageClient, publishCatalog } from './publish.js';

function parseJsonObject(raw: string, label: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${label} is not valid JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

function loadOptionalObject(jsonInput: string, fileInput: string, label: string): Record<string, unknown> | null {
  if (fileInput) {
    if (!fs.existsSync(fileInput)) {
      throw new Error(`${label}_file '${fileInput}' does not exist.`);
    }
    return parseJsonObject(fs.readFileSync(fileInput, 'utf8'), `${label}_file`);
  }
  if (jsonInput) {
    return parseJsonObject(jsonInput, label);
  }
  return null;
}

async function run(): Promise<void> {
  const bucketUri = core.getInput('bucket', { required: true });
  const serviceId = core.getInput('service_id', { required: true });
  const releaseJson = core.getInput('release');
  const releaseFile = core.getInput('release_file');
  const productJson = core.getInput('product');
  const productFile = core.getInput('product_file');
  const maxReleases = parseMaxReleases(core.getInput('max_releases') || '80');
  const workloadIdentityProvider = core.getInput('workload_identity_provider');
  const serviceAccount = core.getInput('service_account');

  const releaseObj = loadOptionalObject(releaseJson, releaseFile, 'release');
  if (!releaseObj) {
    throw new Error('Either release or release_file must be provided.');
  }
  const productObj = loadOptionalObject(productJson, productFile, 'product');

  if ((workloadIdentityProvider && !serviceAccount) || (!workloadIdentityProvider && serviceAccount)) {
    throw new Error('Both workload_identity_provider and service_account must be set together for OIDC auth.');
  }

  const bucketName = parseBucketUri(bucketUri);
  const storage = workloadIdentityProvider
    ? createOidcStorageClient({
        workloadIdentityProvider,
        serviceAccount,
        getIdToken: (audience) => core.getIDToken(audience),
      })
    : new Storage();

  const result = await publishCatalog({
    bucketUri,
    serviceId,
    release: releaseObj as unknown as ReleaseEntry,
    product: productObj as unknown as ProductMetadata | null,
    maxReleases,
    store: createGcsObjectStore(storage, bucketName),
    onInfo: (msg) => core.info(msg),
    onWarning: (msg) => core.warning(msg),
  });

  core.setOutput('object_uri', result.objectUri);
  core.setOutput('generation', result.generation);
}

run().catch((err: unknown) => {
  core.setFailed(err instanceof Error ? err.message : String(err));
});
