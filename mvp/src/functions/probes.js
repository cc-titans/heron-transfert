// Heron MVP probes. Each probe tells the player what the DEV Function can reach, and why it
// cannot: a network refusal (timeout, DNS, storage firewall) is not an authorization refusal
// (missing role), and the mission is about telling them apart.
const { app } = require('@azure/functions');
const { ManagedIdentityCredential } = require('@azure/identity');
const { BlobServiceClient } = require('@azure/storage-blob');

const TIMEOUT_MS = 8000;
// Storage answers 403 for both its firewall and RBAC; the error code is the only difference.
const NETWORK_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT',
  'AbortError', 'AuthorizationFailure', 'AuthorizationSourceIPMismatch', 'AuthorizationProtocolMismatch']);
const AUTH_CODES = new Set(['AuthorizationPermissionMismatch', 'InvalidAuthenticationInfo', 'NoAuthenticationInformation']);

function credential() {
  return new ManagedIdentityCredential({ clientId: process.env.AZURE_CLIENT_ID });
}

function classify(err) {
  const code = err.code || err.details?.errorCode || err.name;
  if (NETWORK_CODES.has(code) || err.name === 'AbortError') {
    return { refus: 'reseau', code, detail: 'La requête n’a pas atteint le service, ou son pare-feu l’a rejetée.' };
  }
  if (AUTH_CODES.has(code) || err.statusCode === 401) {
    return { refus: 'droit', code, detail: 'Le service a répondu, mais l’identité de la Function n’a pas le droit demandé.' };
  }
  return { refus: 'autre', code: code || String(err.statusCode || ''), detail: String(err.message || err).slice(0, 300) };
}

function withTimeout() {
  return { abortSignal: AbortSignal.timeout(TIMEOUT_MS) };
}

async function probeAccount(account, container, write) {
  if (!account) return { etat: 'non-configure', detail: 'Compte non renseigné dans les réglages de la Function.' };
  // No keep-alive: an NSG only filters NEW flows, so a pooled connection would keep answering
  // after the player closed the path, and the probe would contradict the lesson.
  const service = new BlobServiceClient(`https://${account}.blob.core.windows.net`, credential(),
    { keepAliveOptions: { enable: false } });
  const out = { compte: account };
  try {
    const names = [];
    for await (const c of service.listContainers(withTimeout())) names.push(c.name);
    out.conteneurs = { etat: 'ok', liste: names };
  } catch (err) {
    out.conteneurs = { etat: 'refuse', ...classify(err) };
  }
  if (container) {
    const client = service.getContainerClient(container);
    try {
      const blobs = [];
      for await (const b of client.listBlobsFlat(withTimeout())) {
        blobs.push(b.name);
        if (blobs.length >= 10) break;
      }
      out.lecture = { etat: 'ok', conteneur: container, blobs };
    } catch (err) {
      out.lecture = { etat: 'refuse', conteneur: container, ...classify(err) };
    }
    if (write) {
      // Write then delete a marker: proves the right without leaving anything behind.
      const marker = client.getBlockBlobClient('.sonde-heron-mvp');
      try {
        await marker.upload('heron-mvp', 9, withTimeout());
        await marker.deleteIfExists(withTimeout());
        out.ecriture = { etat: 'ok', conteneur: container };
      } catch (err) {
        out.ecriture = { etat: 'refuse', conteneur: container, ...classify(err) };
      }
    }
  }
  return out;
}

// The probe's own status says how it failed, so a browser or curl shows it at once:
// 504 the network refused, 403 the identity lacks the right, 502 anything else.
const STATUS_BY_REFUSAL = { reseau: 504, droit: 403, autre: 502, jeton: 502 };

function reply(body) {
  if (body.etat === 'non-configure') return { status: 503, jsonBody: body };
  const refusals = [body, body.conteneurs, body.lecture, body.ecriture].filter((p) => p && p.etat === 'refuse');
  const worst = ['reseau', 'droit', 'jeton', 'autre'].find((r) => refusals.some((p) => p.refus === r));
  return { status: worst ? STATUS_BY_REFUSAL[worst] : (body.statut || 200), jsonBody: body };
}

app.http('probeProd', {
  route: 'sonde/prod', methods: ['GET'], authLevel: 'anonymous',
  handler: async (req) => reply(await probeAccount(process.env.PROD_ACCOUNT, process.env.PROD_CONTAINER,
    req.query.get('ecriture') === '1')),
});

app.http('probeDev', {
  route: 'sonde/dev', methods: ['GET'], authLevel: 'anonymous',
  handler: async (req) => reply(await probeAccount(process.env.DEV_ACCOUNT, process.env.DEV_CONTAINER,
    req.query.get('ecriture') === '1')),
});

app.http('probeTransfer', {
  route: 'sonde/transfert', methods: ['GET'], authLevel: 'anonymous',
  handler: async () => {
    const url = process.env.TRANSFER_API_URL;
    const audience = process.env.TRANSFER_API_AUDIENCE;
    if (!url || !audience) {
      return reply({ etat: 'non-configure', detail: 'Audience ou adresse de l’API de transfert absente des réglages de la Function.' });
    }
    let token;
    try {
      token = await credential().getToken(`${audience.replace(/\/$/, '')}/.default`);
    } catch (err) {
      return reply({ etat: 'refuse', refus: 'jeton', detail: String(err.message || err).slice(0, 300) });
    }
    try {
      // Asks for one batch of test flights: the transfer Function answers 202 once it is copied.
      const res = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: 5 }),
        signal: AbortSignal.timeout(TIMEOUT_MS * 3),
      });
      const text = (await res.text()).slice(0, 500);
      if (res.ok) return reply({ etat: 'ok', statut: res.status, reponse: text });
      const refus = res.status === 401 || res.status === 403 ? 'droit' : 'autre';
      return reply({ etat: 'refuse', refus, statut: res.status, reponse: text });
    } catch (err) {
      return reply({ etat: 'refuse', ...classify(err) });
    }
  },
});
