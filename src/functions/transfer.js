// Copies blobs from SOURCE_ACCOUNT/SOURCE_CONTAINER to TARGET_ACCOUNT/TARGET_CONTAINER with the
// Function's managed identity. Meant to sit behind an API gateway that authenticates callers:
// the Function itself does not check who is calling.
const { app } = require('@azure/functions');
const { ManagedIdentityCredential } = require('@azure/identity');
const { BlobServiceClient } = require('@azure/storage-blob');

const MAX_BLOBS = 100;

function settings() {
  const s = {
    sourceAccount: process.env.SOURCE_ACCOUNT, sourceContainer: process.env.SOURCE_CONTAINER,
    targetAccount: process.env.TARGET_ACCOUNT, targetContainer: process.env.TARGET_CONTAINER,
  };
  const missing = Object.entries(s).filter(([, v]) => !v).map(([k]) => k);
  return { s, missing };
}

function container(account, name) {
  // AZURE_CLIENT_ID selects a user-assigned identity; empty means the system-assigned one.
  const credential = new ManagedIdentityCredential(process.env.AZURE_CLIENT_ID ? { clientId: process.env.AZURE_CLIENT_ID } : undefined);
  return new BlobServiceClient(`https://${account}.blob.core.windows.net`, credential).getContainerClient(name);
}

app.http('health', {
  route: 'transferts/sante', methods: ['GET'], authLevel: 'anonymous',
  handler: async () => {
    const { s, missing } = settings();
    if (missing.length) return { status: 503, jsonBody: { ok: false, missing } };
    return { jsonBody: { ok: true, source: `${s.sourceAccount}/${s.sourceContainer}`, target: `${s.targetAccount}/${s.targetContainer}` } };
  },
});

app.http('transfer', {
  route: 'transferts', methods: ['POST'], authLevel: 'anonymous',
  handler: async (req, context) => {
    const { s, missing } = settings();
    if (missing.length) return { status: 503, jsonBody: { ok: false, missing } };
    let body = {};
    try { body = await req.json(); } catch { /* an empty body copies everything, up to the limit */ }
    const prefix = typeof body.prefix === 'string' ? body.prefix : undefined;
    const limit = Math.min(Number.isInteger(body.limit) && body.limit > 0 ? body.limit : 20, MAX_BLOBS);

    const source = container(s.sourceAccount, s.sourceContainer);
    const target = container(s.targetAccount, s.targetContainer);
    const copied = [];
    const failed = [];
    for await (const blob of source.listBlobsFlat({ prefix })) {
      if (copied.length + failed.length >= limit) break;
      try {
        // Streamed through the Function: a server-side copy would need the target to read the
        // source, i.e. a second identity grant on the source account.
        const download = await source.getBlobClient(blob.name).download();
        await target.getBlockBlobClient(blob.name).uploadStream(download.readableStreamBody, 4 * 1024 * 1024, 4, {
          blobHTTPHeaders: { blobContentType: download.contentType },
        });
        copied.push(blob.name);
      } catch (err) {
        context.warn(`copy failed for ${blob.name}: ${err.code || err.message}`);
        failed.push({ name: blob.name, code: err.code || err.details?.errorCode || String(err.statusCode || '') });
      }
    }
    // 202: the batch was accepted and its copies are in the target container.
    return { status: failed.length && !copied.length ? 502 : 202, jsonBody: { ok: failed.length === 0, copied, failed } };
  },
});
