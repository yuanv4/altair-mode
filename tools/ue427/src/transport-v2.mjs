import { request as httpRequest } from 'node:http';
import { randomUUID } from 'node:crypto';
import { link, mkdir, open, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { CODES, fail } from './errors.mjs';
import { readBytes, utf8 } from './fs-safety.mjs';
import { assertNoPathLinks } from './path-safety.mjs';
import { encodeWire as encode } from './request-body.mjs';

const MAX_RESPONSE = 8 * 1024 * 1024 + 4096;
const normalize = (path) => resolve(path).replace(/\\/g, '/').toLowerCase();
const unsafePath = () => fail(CODES.unsafePath, 'Symbolic link or junction refused in Editor transport path');
const TRANSIENT_FS_CODES = new Set(['ENOENT', 'EBUSY', 'EPERM', 'EACCES']);

function pause(ms, signal) {
  return new Promise(resolveWait => {
    if (signal?.aborted) return resolveWait();
    const onAbort = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolveWait(); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolveWait(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function discoverEndpoint(dir, project) {
  let endpoint;
  try {
    const path = await assertNoPathLinks(resolve(dir, 'endpoint.json'), unsafePath, dirname(resolve(project)));
    endpoint = JSON.parse(utf8(await readBytes(path, 16384)));
    const http = new URL(endpoint.http_url), ws = new URL(endpoint.ws_url);
    const validUrl = (url, protocol) => url.protocol === protocol && url.hostname === '127.0.0.1' && Number(url.port) > 0 && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash;
    if (endpoint.schema !== 'ue427.endpoint.v2' || typeof endpoint.project !== 'string' || normalize(endpoint.project) !== normalize(project) || typeof endpoint.session !== 'string' || !endpoint.session || !Number.isSafeInteger(endpoint.pid) || endpoint.pid <= 0 || typeof endpoint.token !== 'string' || !/^[a-f0-9]{64}$/.test(endpoint.token) || !validUrl(http, 'http:') || !validUrl(ws, 'ws:') || http.port !== ws.port) throw new Error();
    return endpoint;
  } catch { throw Object.assign(new Error('Editor endpoint unavailable or invalid; start the project Editor with the current bridge'), { code: 'editor_endpoint_unavailable' }); }
}

function post(endpoint, path, body, signal) {
  return new Promise((resolvePost, reject) => {
    if (signal?.aborted) return reject(Object.assign(new Error('request wait cancelled'), { code: 'cancelled', publication: 'not_published' }));
    let connected = false, settled = false;
    const finish = (error, value) => { if (settled) return; settled = true; signal?.removeEventListener('abort', abort); if (error) reject(error); else resolvePost(value); };
    const req = httpRequest(new URL(path, endpoint.http_url), { method: 'POST', headers: { authorization: 'Bearer ' + endpoint.token, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, agent: false }, response => {
      const chunks = []; let length = 0;
      response.on('data', chunk => { length += chunk.length; if (length > MAX_RESPONSE) { req.destroy(); finish(Object.assign(new Error('Editor response exceeded limit'), { publication: 'uncertain' })); } else chunks.push(chunk); });
      response.on('end', () => {
        if (response.statusCode !== 200) return finish(Object.assign(new Error('Editor transport rejected the request'), { publication: 'uncertain' }));
        try { finish(null, JSON.parse(Buffer.concat(chunks, length).toString('utf8'))); } catch { finish(Object.assign(new Error('Editor transport returned invalid JSON'), { publication: 'uncertain' })); }
      });
      response.on('error', () => finish(Object.assign(new Error('Editor response interrupted'), { publication: 'uncertain' })));
    });
    const abort = () => { req.destroy(); finish(Object.assign(new Error('request wait cancelled'), { code: 'cancelled', publication: 'uncertain' })); };
    signal?.addEventListener('abort', abort, { once: true });
    req.on('socket', socket => { if (!socket.connecting) connected = true; else socket.once('connect', () => { connected = true; }); });
    req.on('error', error => finish(Object.assign(new Error('Editor transport unavailable'), { publication: error.code === 'ECONNREFUSED' && !connected ? 'not_published' : 'uncertain' })));
    req.setTimeout(2000, () => { req.destroy(); finish(Object.assign(new Error('Editor transport timed out'), { publication: 'uncertain' })); });
    if (signal?.aborted) return abort(); req.end(body);
  });
}

export async function submitHttp(endpoint, envelope, signal) { return post(endpoint, '/request', encode(envelope), signal); }
async function readResult(path, signal, checked) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && !signal?.aborted) {
    try {
      const verified = await checked(path);
      return JSON.parse(utf8(await readBytes(verified, MAX_RESPONSE, signal)));
    } catch (error) {
      if (signal?.aborted) break;
      if (error.code === CODES.unsafePath) throw error;
      if (!TRANSIENT_FS_CODES.has(error.code)) throw new Error('invalid Editor transport response');
    }
    await pause(50, signal);
  }
  throw Object.assign(new Error(signal?.aborted ? 'request wait cancelled' : 'Editor transport response unavailable'), { code: signal?.aborted ? 'cancelled' : 'timeout' });
}

async function cleanupMailboxFile(target, checked, suppressErrors) {
  try {
    const safeTarget = await checked(target);
    try { await rm(safeTarget, { force: true }); }
    catch (error) {
      if (suppressErrors || TRANSIENT_FS_CODES.has(error?.code)) return;
      throw error;
    }
  } catch (error) {
    if (suppressErrors) return;
    throw error;
  }
}

async function exchangeMailbox(dir, signal, { requests, results, id, nonce, data, removeRequest, onLinked }) {
  if (signal?.aborted) fail(CODES.cancelled, 'request cancelled before publication');
  const projectDir = dirname(dirname(resolve(dir)));
  const checked = target => assertNoPathLinks(target, unsafePath, projectDir);
  const path = resolve(dir, requests, id + '.json'), output = resolve(dir, results, nonce + '.json');
  if (dirname(path) !== resolve(dir, requests)) unsafePath();
  await mkdir(await checked(dirname(path)), { recursive: true });
  await mkdir(await checked(dirname(output)), { recursive: true });
  await checked(output);
  await checked(path);
  const temporary = path + '.tmp';
  const file = await open(await checked(temporary), 'wx');
  let publishFailed = false;
  try {
    try { await file.writeFile(data, 'utf8'); } finally { await file.close(); }
    const source = await checked(temporary);
    const destination = await checked(path);
    // No await between the final cancellation check and making the request visible.
    if (signal?.aborted) fail(CODES.cancelled, 'request cancelled before publication');
    await link(source, destination);
    onLinked?.();
  } catch (error) {
    publishFailed = true;
    throw error;
  } finally {
    await cleanupMailboxFile(temporary, checked, publishFailed);
  }
  let readFailed = false;
  try { return await readResult(output, signal, checked); }
  catch (error) {
    readFailed = true;
    throw error;
  } finally {
    let cleanupError;
    if (removeRequest) {
      try { await cleanupMailboxFile(path, checked, readFailed); }
      catch (error) { cleanupError = error; }
    }
    try { await cleanupMailboxFile(output, checked, readFailed); }
    catch (error) { cleanupError ??= error; }
    if (cleanupError && !readFailed) throw cleanupError;
  }
}
export async function submitMailbox(endpoint, dir, envelope, signal, onLinked) {
  const nonce = randomUUID();
  return exchangeMailbox(dir, signal, {
    requests: 'requests', results: 'submission-results', id: envelope.request.request_id, nonce, onLinked,
    data: encode({ ...envelope, submission_id: nonce, token: endpoint.token }), removeRequest: false,
  });
}
async function lookupMailbox(endpoint, dir, query, signal) {
  const nonce = randomUUID();
  return exchangeMailbox(dir, signal, {
    requests: 'lookups', results: 'lookup-results', id: nonce, nonce,
    data: encode({ ...query, token: endpoint.token }), removeRequest: true,
  });
}
export async function lookup(endpoint, dir, query, signal) {
  try { return await post(endpoint, '/lookup', encode(query), signal); }
  catch { if (signal?.aborted) throw Object.assign(new Error('request wait cancelled'), { code: 'cancelled' }); return lookupMailbox(endpoint, dir, query, signal); }
}
export function validateSnapshot(snapshot, project, session, id) {
  return snapshot && snapshot.schema === 'ue427.execution.v2' && typeof snapshot.project === 'string' && normalize(snapshot.project) === normalize(project) && snapshot.session === session && snapshot.request_id === id && ['accepted','running','completed','rejected','unknown','not_found'].includes(snapshot.state) && (snapshot.state !== 'completed' || (snapshot.receipt && typeof snapshot.receipt === 'object' && snapshot.receipt.schema === 'ue427-editor-receipt-v1' && typeof snapshot.receipt.project === 'string' && normalize(snapshot.receipt.project) === normalize(project) && snapshot.receipt.session === session && snapshot.receipt.request_id === id));
}
