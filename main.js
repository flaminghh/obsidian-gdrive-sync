const {
  ItemView,
  Menu,
  Modal,
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  Setting,
  TFile,
  TFolder,
  normalizePath,
  requestUrl,
  setIcon,
} = require('obsidian');

const VIEW = 'drive-on-click';
const PROTOCOL_ACTION = 'drive-on-click';
const SECRET = 'drive-on-click-oauth';
const TRACKED = 'drive-on-click-files';
const LEGACY_MOUNTED = 'drive-on-click-mounted';
const SYNC_FOLDER = 'drive-on-click-sync-folder';
const SYNC_LOG = 'drive-on-click-sync-log';
const CLOUD_INDEX = 'drive-on-click-cloud-index';
const MAX_SYNC_LOGS = 200;
const DRIVE_ROOT = { id: 'root', name: 'My Drive' };
const DEFAULT_REDIRECT_URI = 'https://flaminghh.github.io/obsidian-gdrive-sync/oauth-callback.html';
const FOLDER_CHECK_MS = 5 * 60_000;
const FOCUS_SYNC_COOLDOWN_MS = 30_000;
const SELF_WRITE_GRACE_MS = 4_000;
const OAUTH_TIMEOUT_MS = 300_000;
const SCOPE = 'https://www.googleapis.com/auth/drive';
const FILES_API = 'https://www.googleapis.com/drive/v3/files';
const CHANGES_API = 'https://www.googleapis.com/drive/v3/changes';
const UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const FILE_FIELDS = 'id,name,mimeType,parents,size,md5Checksum,version,trashed,resourceKey,webViewLink,capabilities(canEdit,canDownload),shortcutDetails(targetId,targetResourceKey)';
const LOCAL_EXTENSIONS = /\.(md|canvas|base|txt|json|db|pdf|svg|apng|png|jpe?g|webp|gif|bmp|avif|ico|mp3|wav|m4a|ogg|flac|mp4|webm|mov)$/i;
const NOTE_EXTENSIONS = /\.(md|canvas|base)$/i;
const LIGHTWEIGHT_EXTENSIONS = /\.(md|canvas|base|db)$/i;
const IMAGE_EXTENSIONS = /\.(png|apng|jpe?g|webp|gif|bmp|avif|svg|ico)$/i;
const AUTO_IMAGE_MAX_BYTES = 20 * 1024 * 1024;
const AUTO_IMAGE_CONCURRENCY = 6;
const DEFAULT_MOBILE_CONCURRENCY = 6;
const DEFAULT_DESKTOP_CONCURRENCY = 8;
const MAX_SYNC_CONCURRENCY = 16;
const LARGE_FILE_SEMAPHORE_BYTES = 4 * 1024 * 1024;
const BATCH_FLUSH_EVERY = 25;
const FAST_MD5_THRESHOLD_BYTES = 8 * 1024 * 1024;
const MISSING_CACHE_TTL_MS = 5 * 60_000;
const PDF_EXTENSION = /\.pdf$/i;
const CONFIG_EXTENSIONS = /\.(json|js|mjs|cjs|css|wasm|txt|md|svg|png|jpe?g|webp|woff2?|ttf|otf|yaml|yml)$/i;
const CONFIG_ROOT_EXTENSIONS = /\.json$/i;
const ALLOWED_CONFIG_DIRS = new Set(['plugins', 'themes', 'snippets', 'icons']);
const EXCLUDED_CONFIG_ROOT_FILES = /^(?:workspace(?:-[^/]+)?\.json|data\.json)$/i;
const EXCLUDED_CONFIG_SUBDIRS = /^(?:node_modules|backups?|caches?|logs?|tmp|temp|scheduling|indexeddb)$/i;
const EXCLUDED_CONFIG_FILES = /\.(?:log|tmp|bak|db|db-wal|db-shm|db-journal|sqlite|node|dll|exe|so|dylib)$/i;
const CONFLICT_MARKER = /\[Drive (?:Conflict|冲突) [a-f0-9]{8}(?:-\d+)?\]/i;
const TEXT_DIFF_EXTENSIONS = /\.(md|canvas|base|txt|json|css|js|mjs|cjs|yaml|yml|svg|xml|html)$/i;
const MAX_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_RENDER_LINES = 600;
const MAX_PREVIEW_CHARS = 160_000;
const EXPORT_SCHEMA = 'drive-on-click-oauth-v1';

const DEFAULT_SETTINGS = {
  redirectUri: DEFAULT_REDIRECT_URI,
  oauthClientId: '',
  oauthClientSecret: '',
  keepHistory: true,
  historyFolder: '_history',
  syncOnStartup: true,
  syncOnFocus: true,
  syncOnModify: true,
  modifyDebounceSeconds: 5,
  autoSyncMinutes: 0,
  syncConfig: false,
  autoLoadImages: true,
  syncConcurrency: 0,
};

class AsyncSemaphore {
  constructor(max) {
    this.max = Math.max(1, max);
    this.active = 0;
    this.waiters = [];
  }

  async run(fn) {
    if (this.active >= this.max) {
      await new Promise(resolve => this.waiters.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      const next = this.waiters.shift();
      if (next) next();
    }
  }
}

async function runConcurrentPool(items, concurrency, signal, workerFn) {
  if (!items.length) return;
  const limit = Math.max(1, Math.min(Number(concurrency) || 1, items.length));
  let nextIndex = 0;
  let fatalAuth = false;

  async function worker() {
    while (true) {
      if (fatalAuth || signal?.aborted) return;
      const idx = nextIndex++;
      if (idx >= items.length) return;
      const outcome = await workerFn(items[idx], idx);
      if (outcome === 'abort-auth') {
        fatalAuth = true;
        return;
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');
const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

function maxBytes() {
  return Platform.isMobile ? 80 * 1024 * 1024 : 100 * 1024 * 1024;
}

function maxBytesLabel() {
  return Platform.isMobile ? '80 MB' : '100 MB';
}

class DriveError extends Error {
  constructor(message, status = 0, reason = '') {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

// ---------------------------------------------------------------------------
// Pure Web API binary / encoding / crypto helpers (100% cross-platform)
// ---------------------------------------------------------------------------

function toUint8(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (typeof input === 'string') return textEncoder.encode(input);
  throw new DriveError('Invalid binary payload.');
}

function toArrayBuffer(bytes) {
  const u8 = toUint8(bytes);
  if (u8.byteOffset === 0 && u8.byteLength === u8.buffer.byteLength) return u8.buffer;
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength);
}

function concatBytes(parts) {
  const arrays = parts.map(toUint8);
  let total = 0;
  for (const a of arrays) total += a.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.byteLength;
  }
  return out;
}

function bytesEqual(a, b) {
  const ua = toUint8(a);
  const ub = toUint8(b);
  if (ua.byteLength !== ub.byteLength) return false;
  for (let i = 0; i < ua.byteLength; i++) {
    if (ua[i] !== ub[i]) return false;
  }
  return true;
}

function utf8Encode(text) {
  return textEncoder.encode(text);
}

function utf8Decode(bytes) {
  return textDecoder.decode(toUint8(bytes));
}

function utf8DecodeStrict(bytes) {
  const u8 = toUint8(bytes);
  let text;
  try {
    text = strictUtf8Decoder.decode(u8);
  } catch {
    return null;
  }
  if (!bytesEqual(utf8Encode(text), u8)) return null;
  return text;
}

function toBase64(bytes) {
  const u8 = toUint8(bytes);
  let binaryStr = '';
  const chunk = 8192;
  for (let i = 0; i < u8.length; i += chunk) {
    binaryStr += String.fromCharCode(...u8.subarray(i, i + chunk));
  }
  return btoa(binaryStr);
}

function toBase64Url(bytes) {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function randomBase64Url(length) {
  const buf = new Uint8Array(length);
  crypto.getRandomValues(buf);
  return toBase64Url(buf);
}

function toHex(bytes) {
  const u8 = toUint8(bytes);
  let hex = '';
  for (let i = 0; i < u8.length; i++) {
    hex += u8[i].toString(16).padStart(2, '0');
  }
  return hex;
}

async function sha256Bytes(input) {
  const digest = await crypto.subtle.digest('SHA-256', toArrayBuffer(toUint8(input)));
  return new Uint8Array(digest);
}

async function sha256Hex(input) {
  return toHex(await sha256Bytes(input));
}

async function sha256Base64Url(input) {
  return toBase64Url(await sha256Bytes(input));
}

// Pure-JS RFC 1321 MD5 matching Google Drive md5Checksum on desktop & mobile
const MD5_S = new Uint8Array([
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5,  9, 14, 20, 5,  9, 14, 20, 5,  9, 14, 20, 5,  9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]);
const MD5_K = new Uint32Array(64);
for (let i = 0; i < 64; i++) {
  MD5_K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
}

function md5Hex(input) {
  const src = toUint8(input);
  const len = src.byteLength;
  const fullLen = len - (len % 64);
  const srcView = new DataView(src.buffer, src.byteOffset, len);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const M = new Uint32Array(16);

  const processBlock = (view, offset) => {
    for (let j = 0; j < 16; j++) M[j] = view.getUint32(offset + j * 4, true);
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      const sumVal = (A + F + MD5_K[i] + M[g]) | 0;
      const shift = MD5_S[i];
      A = D;
      D = C;
      C = B;
      B = (B + ((sumVal << shift) | (sumVal >>> (32 - shift)))) | 0;
    }
    a0 = (a0 + A) | 0;
    b0 = (b0 + B) | 0;
    c0 = (c0 + C) | 0;
    d0 = (d0 + D) | 0;
  };

  for (let offset = 0; offset < fullLen; offset += 64) {
    processBlock(srcView, offset);
  }

  const rem = len - fullLen;
  const tailLen = rem < 56 ? 64 : 128;
  const tail = new Uint8Array(tailLen);
  if (rem > 0) tail.set(src.subarray(fullLen), 0);
  tail[rem] = 0x80;
  const tailView = new DataView(tail.buffer);
  const bitLen = len * 8;
  tailView.setUint32(tailLen - 8, bitLen >>> 0, true);
  tailView.setUint32(tailLen - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  for (let offset = 0; offset < tailLen; offset += 64) {
    processBlock(tailView, offset);
  }

  const out = new Uint8Array(16);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, a0, true);
  ov.setUint32(4, b0, true);
  ov.setUint32(8, c0, true);
  ov.setUint32(12, d0, true);
  return toHex(out);
}

function sum(bytes) {
  return md5Hex(bytes);
}

function signature(file) {
  return file.md5Checksum || `version:${file.version}`;
}

function parseJsonBytes(bytes) {
  try {
    return JSON.parse(utf8Decode(bytes));
  } catch {
    throw new DriveError('Google returned invalid JSON.');
  }
}

function getHeader(headers, name) {
  if (!headers) return '';
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) return Array.isArray(v) ? v[0] : String(v ?? '');
  }
  return '';
}

function guessMimeType(name) {
  const ext = (name.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
  switch (ext) {
    case 'md': return 'text/markdown';
    case 'txt': return 'text/plain';
    case 'json':
    case 'canvas':
    case 'base': return 'application/json';
    case 'db': return 'application/x-sqlite3';
    case 'js':
    case 'mjs':
    case 'cjs': return 'application/javascript';
    case 'css': return 'text/css';
    case 'wasm': return 'application/wasm';
    case 'yaml':
    case 'yml': return 'text/yaml';
    case 'woff': return 'font/woff';
    case 'woff2': return 'font/woff2';
    case 'ttf': return 'font/ttf';
    case 'otf': return 'font/otf';
    case 'pdf': return 'application/pdf';
    case 'png':
    case 'apng': return 'image/png';
    case 'jpg':
    case 'jpeg': return 'image/jpeg';
    case 'webp': return 'image/webp';
    case 'gif': return 'image/gif';
    case 'bmp': return 'image/bmp';
    case 'avif': return 'image/avif';
    case 'svg': return 'image/svg+xml';
    case 'ico': return 'image/x-icon';
    case 'mp3': return 'audio/mpeg';
    case 'wav': return 'audio/wav';
    case 'm4a': return 'audio/mp4';
    case 'ogg': return 'audio/ogg';
    case 'flac': return 'audio/flac';
    case 'mp4': return 'video/mp4';
    case 'webm': return 'video/webm';
    case 'mov': return 'video/quicktime';
    default: return 'application/octet-stream';
  }
}

function formatTimestamp(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function formatLogTime(ts) {
  const d = new Date(ts);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatShortTime(ts) {
  const d = new Date(ts);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${n} B`;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DriveError('Sync canceled.'));
      return;
    }
    const timer = window.setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      window.clearTimeout(timer);
      reject(signal.reason || new DriveError('Sync canceled.'));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// ---------------------------------------------------------------------------
// Cross-Platform HTTP via Obsidian requestUrl (Desktop + Android + iOS)
// ---------------------------------------------------------------------------

async function googleRequest(url, { method = 'GET', headers = {}, body, limit = 4 * 1024 * 1024, signal } = {}) {
  const maxAttempts = 4;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    signal?.throwIfAborted();
    const reqHeaders = { ...headers };
    for (const key of Object.keys(reqHeaders)) {
      if (key.toLowerCase() === 'content-length') delete reqHeaders[key];
    }
    let payload = body;
    if (payload instanceof Uint8Array) payload = toArrayBuffer(payload);

    let response;
    try {
      response = await requestUrl({
        url: String(url),
        method,
        headers: reqHeaders,
        body: payload,
        throw: false,
      });
    } catch {
      signal?.throwIfAborted();
      if (attempt < maxAttempts - 1) {
        await sleep(800 * (2 ** attempt), signal);
        continue;
      }
      throw new DriveError('Failed to connect to Google. Check your network and try again.');
    }

    signal?.throwIfAborted();
    const status = response.status;
    if ((status === 429 || status === 500 || status === 502 || status === 503 || status === 504) && attempt < maxAttempts - 1) {
      const retryAfter = Number(getHeader(response.headers, 'retry-after'));
      const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(retryAfter * 1000, 15_000)
        : 1000 * (2 ** attempt);
      await sleep(waitMs, signal);
      continue;
    }

    const bytes = response.arrayBuffer
      ? new Uint8Array(response.arrayBuffer)
      : utf8Encode(response.text || '');

    if (status >= 200 && status < 300) {
      if (bytes.byteLength > limit) {
        throw new DriveError(`File exceeds the ${maxBytesLabel()} download limit.`);
      }
      return { bytes, headers: response.headers || {} };
    }

    let reason = '';
    try {
      const errObj = parseJsonBytes(bytes).error;
      reason = typeof errObj === 'string' ? errObj : errObj?.errors?.[0]?.reason || '';
    } catch { /* Non-JSON error body */ }
    throw new DriveError(`Google request failed (HTTP ${status}).`, status, reason);
  }
  throw new DriveError('Request to Google timed out. Please try again.');
}

// ---------------------------------------------------------------------------
// Cross-Platform OAuth 2.0 (PKCE + obsidian:// protocol callback + Import)
// ---------------------------------------------------------------------------

function validateClientPair(id, secret) {
  const cid = String(id || '').trim();
  const csec = String(secret || '').trim();
  if (!/^[a-zA-Z0-9._-]+\.apps\.googleusercontent\.com$/.test(cid) || !csec) {
    throw new DriveError('Enter a valid Google OAuth Client ID (*.apps.googleusercontent.com) and Client secret.');
  }
  return { id: cid, secret: csec };
}

function readImportedCredentials(raw) {
  let parsed;
  try {
    parsed = JSON.parse(String(raw || '').trim());
  } catch {
    throw new DriveError('Invalid JSON format. Copy the complete exported credentials.');
  }
  const { id, secret } = validateClientPair(parsed?.id || parsed?.client_id, parsed?.secret || parsed?.client_secret);
  const refresh = String(parsed?.refresh || parsed?.refresh_token || '').trim();
  if (!refresh) {
    throw new DriveError('Credentials are missing a refresh token. Please export again.');
  }
  return {
    id,
    secret,
    refresh,
    account: parsed?.account || '',
    redirectUri: parsed?.redirectUri || '',
  };
}

function validateRedirectUri(raw) {
  const val = String(raw || '').trim() || DEFAULT_REDIRECT_URI;
  let parsed;
  try {
    parsed = new URL(val);
  } catch {
    throw new DriveError('Invalid OAuth redirect URL.');
  }
  if (parsed.protocol !== 'https:' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new DriveError('OAuth redirect URL must use https://.');
  }
  return parsed.toString();
}

function buildGoogleAuthUrl({ clientId, redirectUri, state, challenge }) {
  const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: SCOPE,
    response_type: 'code',
    access_type: 'offline',
    prompt: 'consent',
    state,
    code_challenge_method: 'S256',
    code_challenge: challenge,
  });
  return url.toString();
}

async function tokenRequest(client, params, signal) {
  const body = new URLSearchParams({
    client_id: client.id,
    client_secret: client.secret,
    ...params,
  }).toString();
  const response = await googleRequest(TOKEN_URL, {
    method: 'POST',
    body,
    signal,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  const tokens = parseJsonBytes(response.bytes);
  if (!tokens.access_token || !Number.isFinite(tokens.expires_in)) {
    throw new DriveError('Google did not return a valid access token.');
  }
  if (tokens.scope && !tokens.scope.split(/\s+/).includes(SCOPE)) {
    throw new DriveError('Google Drive permission was not granted.');
  }
  return tokens;
}

function openExternalUrl(url) {
  window.open(url, '_blank', 'noopener,noreferrer');
}

function openDriveWeb(file) {
  let url;
  try {
    url = new URL(file.webViewLink);
  } catch { /* Build canonical URL below */ }
  if (!url || !['https://drive.google.com', 'https://docs.google.com'].includes(url.origin)) {
    url = new URL('https://drive.google.com/open');
    url.searchParams.set('id', file.id);
    if (file.resourceKey) url.searchParams.set('resourcekey', file.resourceKey);
  }
  openExternalUrl(url.toString());
}

function resourceHeaders(file) {
  return file?.resourceKey ? { 'X-Goog-Drive-Resource-Keys': `${file.id}/${file.resourceKey}` } : {};
}

// ---------------------------------------------------------------------------
// DriveApi: Google Drive v3 API (Read + Update + Create + Changes Incremental)
// ---------------------------------------------------------------------------

class DriveApi {
  constructor(credentials, signal, tokens) {
    this.kind = 'oauth';
    this.credentials = credentials;
    this.signal = signal;
    this.token = '';
    this.expires = 0;
    this.refresh = null;
    if (tokens) this.cache(tokens);
  }

  cache(tokens) {
    this.token = tokens.access_token;
    this.expires = Date.now() + Math.max(0, tokens.expires_in - 60) * 1000;
    return this.token;
  }

  access() {
    if (this.expires > Date.now() && this.token) return Promise.resolve(this.token);
    this.refresh ??= tokenRequest(this.credentials, {
      grant_type: 'refresh_token',
      refresh_token: this.credentials.refresh,
    }, this.signal).then(tokens => this.cache(tokens)).catch(error => {
      if (error.reason === 'invalid_grant' || error.reason === 'invalid_client') {
        throw new DriveError('Google authorization expired. Please sign in again.', 401, error.reason);
      }
      throw error;
    }).finally(() => {
      this.refresh = null;
    });
    return this.refresh;
  }

  async call(url, options = {}) {
    const headers = { ...options.headers };
    const run = async token => googleRequest(url, {
      ...options,
      signal: options.signal || this.signal,
      headers: { ...headers, Authorization: `Bearer ${token}` },
    });
    const token = await this.access();
    try {
      return await run(token);
    } catch (error) {
      if (error.status !== 401) throw error;
      if (this.token === token) this.expires = 0;
      return run(await this.access());
    }
  }

  async list(folder, page = '', pageSize = 100, signal) {
    const id = folder.id.replace(/['\\]/g, '\\$&');
    const url = new URL(FILES_API);
    url.search = new URLSearchParams({
      q: `trashed = false and '${id}' in parents`,
      orderBy: 'folder,name_natural',
      pageSize: String(pageSize),
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      fields: `nextPageToken,files(${FILE_FIELDS})`,
    });
    if (page) url.searchParams.set('pageToken', page);
    const response = await this.call(url, { headers: resourceHeaders(folder), limit: 8 * 1024 * 1024, signal });
    const data = parseJsonBytes(response.bytes);
    if (!Array.isArray(data.files)) throw new DriveError('Failed to read Google Drive file list.');
    return data;
  }

  async info(file, signal) {
    const url = new URL(`${FILES_API}/${encodeURIComponent(file.id)}`);
    url.search = new URLSearchParams({ fields: FILE_FIELDS, supportsAllDrives: 'true' });
    const response = await this.call(url, { headers: resourceHeaders(file), signal });
    return { file: parseJsonBytes(response.bytes), etag: getHeader(response.headers, 'etag') };
  }

  async getRelPathInScope(file, root, folderMetaCache = new Map(), signal) {
    const parts = [file.name];
    let parent = file.parents?.[0];
    const visited = new Set([file.id]);
    while (parent && !visited.has(parent)) {
      if (parent === root.id) return parts.reverse().join('/');
      visited.add(parent);
      let ancestor = folderMetaCache.get(parent);
      if (ancestor && typeof ancestor.then === 'function') {
        ancestor = await ancestor;
      }
      if (ancestor === undefined) {
        const url = new URL(`${FILES_API}/${encodeURIComponent(parent)}`);
        url.search = new URLSearchParams({ fields: 'id,name,parents,trashed', supportsAllDrives: 'true' });
        const pending = this.call(url, { signal })
          .then(res => parseJsonBytes(res.bytes))
          .catch(error => {
            if (error.status === 404) return null;
            folderMetaCache.delete(parent);
            throw error;
          });
        folderMetaCache.set(parent, pending);
        ancestor = await pending;
        folderMetaCache.set(parent, ancestor);
      }
      if (!ancestor || ancestor.trashed) return null;
      parts.push(ancestor.name);
      parent = ancestor.parents?.[0];
    }
    return null;
  }

  async isInside(file, root, signal) {
    const rel = await this.getRelPathInScope(file, root, new Map(), signal);
    return rel !== null;
  }

  async getStartPageToken(signal) {
    const url = new URL(`${CHANGES_API}/startPageToken`);
    url.search = new URLSearchParams({ supportsAllDrives: 'true' });
    const data = parseJsonBytes((await this.call(url, { signal })).bytes);
    if (!data.startPageToken) throw new DriveError('Failed to fetch Google Drive Changes API start token.');
    return data.startPageToken;
  }

  async listChanges(startToken, signal) {
    let pageToken = startToken;
    let newStartPageToken = startToken;
    const changes = [];
    while (pageToken) {
      signal?.throwIfAborted();
      const url = new URL(CHANGES_API);
      url.search = new URLSearchParams({
        pageToken,
        pageSize: '1000',
        includeRemoved: 'true',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
        fields: `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FILE_FIELDS}))`,
      });
      const data = parseJsonBytes((await this.call(url, { limit: 8 * 1024 * 1024, signal })).bytes);
      if (Array.isArray(data.changes)) changes.push(...data.changes);
      if (data.newStartPageToken) newStartPageToken = data.newStartPageToken;
      pageToken = data.nextPageToken || '';
    }
    return { changes, newStartPageToken };
  }

  async account() {
    const response = await this.call('https://www.googleapis.com/drive/v3/about?fields=user(permissionId,emailAddress)');
    const user = parseJsonBytes(response.bytes).user;
    if (!user?.permissionId) throw new DriveError('Could not identify Google Drive account.');
    return { id: user.permissionId, email: user.emailAddress || '' };
  }

  async download(file, signal, options = {}) {
    const limit = maxBytes();
    const expectedSize = Number(file.size || 0);
    if (expectedSize > limit) {
      throw new DriveError(`File exceeds ${maxBytesLabel()}. Open it in Google Drive web instead.`);
    }
    const url = `${FILES_API}/${encodeURIComponent(file.id)}?alt=media&supportsAllDrives=true`;
    const { bytes } = await this.call(url, { headers: resourceHeaders(file), limit, signal });
    if (file.md5Checksum) {
      const fastOk = Boolean(options.fastLargeCheck) &&
        bytes.byteLength > FAST_MD5_THRESHOLD_BYTES &&
        expectedSize > 0 &&
        bytes.byteLength === expectedSize;
      if (!fastOk && file.md5Checksum !== sum(bytes)) {
        throw new DriveError('Remote file changed during download. Please try again.', 412);
      }
    }
    return bytes;
  }

  async upload(file, etag, bytes, signal) {
    const u8 = toUint8(bytes);
    const url = new URL(`${UPLOAD_API}/${encodeURIComponent(file.id)}`);
    url.search = new URLSearchParams({
      uploadType: 'media',
      supportsAllDrives: 'true',
      fields: FILE_FIELDS,
    });
    const headers = {
      ...resourceHeaders(file),
      'Content-Type': file.mimeType || guessMimeType(file.name || ''),
    };
    if (etag) headers['If-Match'] = etag;
    const response = await this.call(url, { method: 'PATCH', headers, body: u8, signal });
    const updated = parseJsonBytes(response.bytes);
    if (updated.md5Checksum && updated.md5Checksum !== sum(u8)) {
      throw new DriveError('Remote file changed during upload. Please sync again.', 412);
    }
    return updated;
  }

  async createFolder(parentId, name, signal) {
    const safeParent = parentId.replace(/['\\]/g, '\\$&');
    const safeName = name.replace(/['\\]/g, '\\$&');
    const checkUrl = new URL(FILES_API);
    checkUrl.search = new URLSearchParams({
      q: `trashed = false and '${safeParent}' in parents and name = '${safeName}' and mimeType = '${FOLDER_MIME}'`,
      pageSize: '1',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      fields: `files(${FILE_FIELDS})`,
    });
    const existing = parseJsonBytes((await this.call(checkUrl, { signal })).bytes);
    if (existing.files?.length) return existing.files[0];

    const createUrl = new URL(FILES_API);
    createUrl.search = new URLSearchParams({ supportsAllDrives: 'true', fields: FILE_FIELDS });
    const body = JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] });
    const response = await this.call(createUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body,
      signal,
    });
    return parseJsonBytes(response.bytes);
  }

  async createFile(parentId, name, bytes, signal) {
    const u8 = toUint8(bytes);
    const limit = maxBytes();
    if (u8.byteLength > limit) {
      throw new DriveError(`Local file exceeds the ${maxBytesLabel()} upload limit.`);
    }
    const boundary = `drive_on_click_${randomBase64Url(12)}`;
    const mimeType = guessMimeType(name);
    const metadata = JSON.stringify({ name, parents: [parentId] });
    const body = concatBytes([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`,
      `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
      u8,
      `\r\n--${boundary}--`,
    ]);
    const url = new URL(UPLOAD_API);
    url.search = new URLSearchParams({
      uploadType: 'multipart',
      supportsAllDrives: 'true',
      fields: FILE_FIELDS,
    });
    const response = await this.call(url, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
      signal,
    });
    const created = parseJsonBytes(response.bytes);
    if (created.md5Checksum && created.md5Checksum !== sum(u8)) {
      throw new DriveError('Uploaded file checksum mismatch. Please sync again.', 412);
    }
    return created;
  }

  async trashFile(fileId, signal) {
    const url = new URL(`${FILES_API}/${encodeURIComponent(fileId)}`);
    url.search = new URLSearchParams({ supportsAllDrives: 'true', fields: 'id,trashed' });
    const response = await this.call(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ trashed: true }),
      signal,
    });
    return parseJsonBytes(response.bytes);
  }

  async findChild(parentId, name, wantFolder, signal) {
    const safeParent = String(parentId || '').replace(/['\\]/g, '\\$&');
    const safeName = String(name || '').replace(/['\\]/g, '\\$&');
    const mimeClause = wantFolder
      ? ` and mimeType = '${FOLDER_MIME}'`
      : ` and mimeType != '${FOLDER_MIME}'`;
    const url = new URL(FILES_API);
    url.search = new URLSearchParams({
      q: `trashed = false and '${safeParent}' in parents and name = '${safeName}'${mimeClause}`,
      pageSize: '5',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      fields: `files(${FILE_FIELDS})`,
    });
    const data = parseJsonBytes((await this.call(url, { signal })).bytes);
    return data.files?.[0] || null;
  }

  async resolveFolderPath(rootFolder, folderRel, folderCache = new Map(), pendingMap = null, signal) {
    const segments = String(folderRel || '').split('/').filter(Boolean);
    let parentId = rootFolder.id;
    let curRel = '';
    for (const seg of segments) {
      curRel = curRel ? `${curRel}/${seg}` : seg;
      if (folderCache.has(curRel)) {
        const cached = folderCache.get(curRel);
        if (!cached) return null;
        parentId = cached;
        continue;
      }
      const key = `${rootFolder.id}:${curRel}`;
      let promise = pendingMap?.get(key);
      if (!promise) {
        const pId = parentId;
        promise = this.findChild(pId, seg, true, signal).then(folder => {
          const fid = folder?.id || '';
          folderCache.set(curRel, fid);
          return fid;
        }).finally(() => {
          pendingMap?.delete(key);
        });
        pendingMap?.set(key, promise);
      }
      const resolvedId = await promise;
      if (!resolvedId) return null;
      parentId = resolvedId;
    }
    return parentId;
  }

  async findChildrenBatch(parentId, names, signal) {
    const out = new Map();
    const unique = Array.from(new Set(names.filter(Boolean)));
    if (!unique.length) return out;
    const safeParent = String(parentId || '').replace(/['\\]/g, '\\$&');
    const chunkSize = 20;
    for (let i = 0; i < unique.length; i += chunkSize) {
      const slice = unique.slice(i, i + chunkSize);
      const nameOr = slice.map(n => `name = '${String(n).replace(/['\\]/g, '\\$&')}'`).join(' or ');
      const url = new URL(FILES_API);
      url.search = new URLSearchParams({
        q: `trashed = false and '${safeParent}' in parents and mimeType != '${FOLDER_MIME}' and (${nameOr})`,
        pageSize: String(Math.min(100, slice.length * 2)),
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
        fields: `files(${FILE_FIELDS})`,
      });
      const data = parseJsonBytes((await this.call(url, { signal })).bytes);
      for (const f of data.files || []) {
        if (!out.has(f.name)) out.set(f.name, f);
      }
    }
    return out;
  }

  async findByRelPath(rootFolder, relPath, folderCache = new Map(), signal, pendingMap = null) {
    const segments = String(relPath || '').split('/').filter(Boolean);
    if (!segments.length) return null;
    const folderRel = segments.slice(0, -1).join('/');
    const parentId = await this.resolveFolderPath(rootFolder, folderRel, folderCache, pendingMap, signal);
    if (!parentId) return null;
    const fileName = segments[segments.length - 1];
    return this.findChild(parentId, fileName, false, signal);
  }

  async findFilesByName(name, signal) {
    const safeName = String(name || '').replace(/['\\]/g, '\\$&');
    const url = new URL(FILES_API);
    url.search = new URLSearchParams({
      q: `trashed = false and name = '${safeName}' and mimeType != '${FOLDER_MIME}'`,
      pageSize: '20',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      fields: `files(${FILE_FIELDS})`,
    });
    const data = parseJsonBytes((await this.call(url, { signal })).bytes);
    return Array.isArray(data.files) ? data.files : [];
  }

  openWeb(file) {
    openDriveWeb(file);
  }
}

// ---------------------------------------------------------------------------
// Path, Storage Telemetry & Filtering Helpers
// ---------------------------------------------------------------------------

function getConfigDir(vault) {
  return cleanLocalRoot(vault?.configDir || '');
}

function isConfigRelPath(relPath, configDir) {
  return Boolean(configDir && relPath && (relPath === configDir || relPath.startsWith(`${configDir}/`)));
}

function isCommunityPluginsRelPath(relPath, configDir) {
  return Boolean(configDir && relPath === `${configDir}/community-plugins.json`);
}

function pluginIdFromConfigPath(relPath, configDir) {
  if (!configDir || !relPath) return '';
  const prefix = `${configDir}/plugins/`;
  if (!relPath.startsWith(prefix)) return '';
  const rest = relPath.slice(prefix.length);
  const slash = rest.indexOf('/');
  return slash > 0 ? rest.slice(0, slash) : '';
}

function parsePluginIdList(bytes) {
  try {
    const parsed = JSON.parse(utf8Decode(bytes));
    if (!Array.isArray(parsed)) return null;
    return parsed.filter(id => typeof id === 'string' && id.trim());
  } catch {
    return null;
  }
}

function mergeCommunityPluginsBytes(localBytes, remoteBytes, baseIds = null, removedIds = null) {
  const localArr = parsePluginIdList(localBytes);
  const remoteArr = parsePluginIdList(remoteBytes);
  if (!localArr || !remoteArr) return null;

  const localSet = new Set(localArr);
  const remoteSet = new Set(remoteArr);
  const dropped = new Set(removedIds ? Array.from(removedIds) : []);
  if (Array.isArray(baseIds) && baseIds.length) {
    for (const id of baseIds) {
      if (!localSet.has(id) || !remoteSet.has(id)) {
        dropped.add(id);
      }
    }
  }

  const merged = [];
  for (const id of [...localArr, ...remoteArr]) {
    if (!dropped.has(id) && !merged.includes(id)) {
      merged.push(id);
    }
  }
  return {
    ids: merged,
    bytes: utf8Encode(`${JSON.stringify(merged, null, 2)}\n`),
  };
}

function hasUnsafeConfigSegment(parts) {
  return parts.some(p => !p || p === '.' || p === '..' || p.startsWith('.') || /[<>:"\\|?*\u0000-\u001f]/.test(p));
}

function isAllowedConfigFolderRel(relPath, configDir, selfPluginId = VIEW) {
  if (!isConfigRelPath(relPath, configDir)) return false;
  if (relPath === configDir) return true;
  const sub = relPath.slice(configDir.length + 1);
  const parts = sub.split('/');
  if (hasUnsafeConfigSegment(parts)) return false;
  if (!ALLOWED_CONFIG_DIRS.has(parts[0])) return false;
  if (parts[0] === 'plugins') {
    if (parts.length >= 2 && selfPluginId && parts[1].toLowerCase() === selfPluginId.toLowerCase()) return false;
    if (parts.slice(2).some(p => EXCLUDED_CONFIG_SUBDIRS.test(p))) return false;
  } else if (parts.slice(1).some(p => EXCLUDED_CONFIG_SUBDIRS.test(p))) {
    return false;
  }
  return true;
}

function isSyncableConfigRelPath(relPath, configDir, selfPluginId = VIEW) {
  if (!configDir || !relPath || !relPath.startsWith(`${configDir}/`)) return false;
  const sub = relPath.slice(configDir.length + 1);
  const parts = sub.split('/');
  if (hasUnsafeConfigSegment(parts)) return false;
  const fileName = parts[parts.length - 1];
  if (CONFLICT_MARKER.test(fileName) || EXCLUDED_CONFIG_FILES.test(fileName)) return false;
  if (parts.length === 1) {
    return CONFIG_ROOT_EXTENSIONS.test(fileName) && !EXCLUDED_CONFIG_ROOT_FILES.test(fileName);
  }
  const folderRel = `${configDir}/${parts.slice(0, -1).join('/')}`;
  if (!isAllowedConfigFolderRel(folderRel, configDir, selfPluginId)) return false;
  if (parts[0] === 'plugins' && parts.length < 3) return false;
  return CONFIG_EXTENSIONS.test(fileName);
}

function isSyncableCloud(file) {
  return LOCAL_EXTENSIONS.test(file.name) &&
    !String(file.mimeType || '').startsWith('application/vnd.google-apps.') &&
    file.capabilities?.canDownload !== false &&
    !(Number(file.size) > maxBytes());
}

function isSyncableCloudConfigFile(file) {
  return (CONFIG_EXTENSIONS.test(file.name) || CONFIG_ROOT_EXTENSIONS.test(file.name)) &&
    !EXCLUDED_CONFIG_FILES.test(file.name) &&
    !CONFLICT_MARKER.test(file.name) &&
    !String(file.mimeType || '').startsWith('application/vnd.google-apps.') &&
    file.capabilities?.canDownload !== false &&
    !(Number(file.size) > maxBytes());
}

function isHistoryRelPath(relPath, historyFolder = '_history') {
  const hf = cleanLocalRoot(historyFolder) || '_history';
  return relPath === hf || relPath.startsWith(`${hf}/`);
}

function isSyncableLocalFile(file, localRoot, historyFolder = '_history') {
  if (!(file instanceof TFile)) return false;
  if (!LOCAL_EXTENSIONS.test(file.name)) return false;
  if (CONFLICT_MARKER.test(file.name)) return false;
  const parts = file.path.split('/');
  if (parts.some(p => p.startsWith('.'))) return false;
  if (file.stat?.size > maxBytes()) return false;
  const rel = toRelPath(localRoot, file.path);
  if (!rel) return false;
  if (isHistoryRelPath(rel, historyFolder)) return false;
  return true;
}

function isLightweightSyncFile(relPath, configDir = '') {
  return LIGHTWEIGHT_EXTENSIONS.test(relPath) || isConfigRelPath(relPath, configDir);
}

function fileExtensionOf(pathOrName) {
  const base = String(pathOrName || '').split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

function computeVaultStorage(vault) {
  let totalBytes = 0;
  let totalFiles = 0;
  let noteBytes = 0;
  let noteCount = 0;
  let pdfBytes = 0;
  let pdfCount = 0;
  let mediaBytes = 0;
  let mediaCount = 0;

  for (const file of vault.getFiles()) {
    const sz = file.stat?.size || 0;
    totalBytes += sz;
    totalFiles++;
    if (NOTE_EXTENSIONS.test(file.name)) {
      noteBytes += sz;
      noteCount++;
    } else if (PDF_EXTENSION.test(file.name)) {
      pdfBytes += sz;
      pdfCount++;
    } else {
      mediaBytes += sz;
      mediaCount++;
    }
  }
  return { totalBytes, totalFiles, noteBytes, noteCount, pdfBytes, pdfCount, mediaBytes, mediaCount };
}

function localName(name) {
  let safe = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-').replace(/^\.+|[. ]+$/g, '').trim();
  if (!safe) safe = 'Untitled';
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(safe)) safe = `_${safe}`;
  const extension = safe.match(/\.[a-z\d]{1,10}$/i)?.[0] ?? '';
  return [...safe.slice(0, safe.length - extension.length)].slice(0, 220).join('') + extension;
}

function safeDecodeUriComponent(raw) {
  const s = String(raw ?? '');
  try {
    return decodeURIComponent(s);
  } catch {
    return s.replace(/%([0-9a-fA-F]{2})/g, (m, hex) => {
      try { return decodeURIComponent(m); } catch { return m; }
    });
  }
}

function parseLinkTarget(linktext) {
  const raw = String(linktext || '').trim();
  const pipeIdx = raw.indexOf('|');
  const str = pipeIdx >= 0 ? raw.slice(0, pipeIdx).trim() : raw;
  const hashIdx = str.indexOf('#');
  const rawPath = hashIdx >= 0 ? str.slice(0, hashIdx) : str;
  const subpath = hashIdx >= 0 ? str.slice(hashIdx) : '';
  const decodedPath = safeDecodeUriComponent(rawPath).replace(/\\/g, '/').trim();
  return { rawPath, decodedPath, subpath };
}

function resolveVaultLinkPath(decodedPath, sourcePath) {
  if (!decodedPath) return { vaultPath: '', escaped: false, fileName: '' };
  const clean = decodedPath.replace(/^\/+/, '');
  const parts = [];
  let escaped = false;

  if (decodedPath.startsWith('/')) {
    for (const seg of clean.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (parts.length) parts.pop();
        else escaped = true;
      } else {
        parts.push(seg);
      }
    }
  } else {
    const srcNorm = normalizePath(sourcePath || '');
    const slash = srcNorm.lastIndexOf('/');
    const baseParts = slash >= 0 ? srcNorm.slice(0, slash).split('/').filter(Boolean) : [];
    parts.push(...baseParts);
    for (const seg of decodedPath.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') {
        if (parts.length) parts.pop();
        else escaped = true;
      } else {
        parts.push(seg);
      }
    }
  }

  const vaultPath = parts.join('/');
  const fileName = parts.length ? parts[parts.length - 1] : decodedPath.split('/').pop() || '';
  return { vaultPath, escaped, fileName };
}

function isOnDemandAttachmentPath(decodedPath) {
  if (!decodedPath || /^[a-z][a-z0-9+.-]*:/i.test(decodedPath)) return false;
  return LOCAL_EXTENSIONS.test(decodedPath) && !NOTE_EXTENSIONS.test(decodedPath);
}

function extractEmbeddedImagePaths(markdownText) {
  const seen = new Set();
  const results = [];
  const text = String(markdownText || '');

  const pushTarget = raw => {
    let cleaned = String(raw || '').trim();
    if (!cleaned) return;
    if (cleaned.startsWith('<') && cleaned.endsWith('>')) {
      cleaned = cleaned.slice(1, -1).trim();
    }
    const hashIdx = cleaned.indexOf('#');
    if (hashIdx >= 0) cleaned = cleaned.slice(0, hashIdx);
    const pipeIdx = cleaned.indexOf('|');
    if (pipeIdx >= 0) cleaned = cleaned.slice(0, pipeIdx);
    const decoded = safeDecodeUriComponent(cleaned).replace(/\\/g, '/').trim();
    if (!decoded || /^[a-z][a-z0-9+.-]*:/i.test(decoded)) return;
    if (!IMAGE_EXTENSIONS.test(decoded)) return;
    if (seen.has(decoded)) return;
    seen.add(decoded);
    results.push(decoded);
  };

  // Markdown embeds: ![alt](path)
  for (const m of text.matchAll(/!\[[^\]]*\]\(([^)\r\n]+)\)/g)) {
    let target = m[1].trim();
    if (!target.startsWith('<')) {
      // Strip optional trailing Markdown title like "title" or 'title'
      const titleMatch = target.match(/^(.+?)\s+(?:"[^"]*"|'[^']*')\s*$/);
      if (titleMatch) target = titleMatch[1].trim();
    }
    pushTarget(target);
  }

  // Wikilink embeds: ![[path|size]]
  for (const m of text.matchAll(/!\[\[([^\]\r\n]+)\]\]/g)) {
    pushTarget(m[1]);
  }

  return results;
}

function cleanLocalRoot(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || trimmed === '/' || trimmed === '.') return '';
  return normalizePath(trimmed).replace(/^\/+|\/+$/g, '');
}

function toVaultPath(localRoot, relPath) {
  const cleanRel = normalizePath(relPath).replace(/^\/+/, '');
  return localRoot ? normalizePath(`${localRoot}/${cleanRel}`) : cleanRel;
}

function toRelPath(localRoot, vaultPath) {
  const norm = normalizePath(vaultPath);
  if (!localRoot) return norm;
  const prefix = `${localRoot}/`;
  if (!norm.startsWith(prefix)) return null;
  return norm.slice(prefix.length);
}

function defaultLocalRoot(vault) {
  const garten = vault.getAbstractFileByPath('Garten');
  if (garten instanceof TFolder) return 'Garten';
  return '';
}

function folderLabel(trail) {
  return trail.map(item => (item.id === 'root' ? 'My Drive' : item.name)).join(' / ');
}

function insertSuffix(filePath, suffix) {
  const dot = filePath.lastIndexOf('.');
  if (dot <= filePath.lastIndexOf('/')) return `${filePath} ${suffix}`;
  return `${filePath.slice(0, dot)} ${suffix}${filePath.slice(dot)}`;
}

async function ensureFolders(vault, folderPath) {
  const clean = cleanLocalRoot(folderPath);
  if (!clean) return;
  let parent = '';
  for (const name of clean.split('/')) {
    parent = parent ? `${parent}/${name}` : name;
    const entry = vault.getAbstractFileByPath(parent);
    if (entry && !(entry instanceof TFolder)) throw new DriveError(`Local path conflicts with a file: ${parent}`);
    if (!entry) {
      try {
        await vault.createFolder(parent);
      } catch (error) {
        const retry = vault.getAbstractFileByPath(parent);
        if (!(retry instanceof TFolder)) throw error;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Pure-JS Text Diff Engine (Zero Dependencies, Cross-Platform)
// ---------------------------------------------------------------------------

function tryDecodeDiffableText(filePath, bytes) {
  if (!bytes || !TEXT_DIFF_EXTENSIONS.test(filePath || '')) return null;
  const u8 = toUint8(bytes);
  if (u8.byteLength > MAX_DIFF_BYTES) return null;
  const probeLen = Math.min(u8.byteLength, 8192);
  for (let i = 0; i < probeLen; i++) {
    if (u8[i] === 0) return null;
  }
  try {
    return strictUtf8Decoder.decode(u8);
  } catch {
    return null;
  }
}

function myersDiffLines(a, b, maxD = 400) {
  const n = a.length;
  const m = b.length;
  if (n === 0 && m === 0) return [];
  const limit = Math.min(n + m, maxD);
  const offset = limit;
  const v = new Int32Array(2 * limit + 1);
  const trace = [];

  let foundD = -1;
  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])) {
        x = v[k + 1 + offset];
      } else {
        x = v[k - 1 + offset] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[k + offset] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD >= 0) break;
  }

  if (foundD < 0) return null;

  const ops = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d--) {
    const prev = trace[d];
    const k = x - y;
    let prevK;
    if (k === -d || (k !== d && prev[k - 1 + offset] < prev[k + 1 + offset])) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prev[prevK + offset];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      ops.push({ type: 'eq', aIdx: x - 1, bIdx: y - 1 });
      x--;
      y--;
    }
    if (x === prevX) {
      ops.push({ type: 'ins', bIdx: y - 1 });
    } else {
      ops.push({ type: 'del', aIdx: x - 1 });
    }
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    ops.push({ type: 'eq', aIdx: x - 1, bIdx: y - 1 });
    x--;
    y--;
  }
  ops.reverse();
  return ops;
}

function computeLineDiffHunks(localText, cloudText, context = 2) {
  const normA = String(localText ?? '').replace(/\r\n/g, '\n');
  const normB = String(cloudText ?? '').replace(/\r\n/g, '\n');
  if (normA === normB) {
    return {
      identical: localText === cloudText,
      lineEndingOnly: localText !== cloudText,
      hunks: [],
      removed: 0,
      added: 0,
      truncated: false,
      tooLarge: false,
    };
  }

  const linesA = normA.length ? normA.split('\n') : [];
  const linesB = normB.length ? normB.split('\n') : [];

  let prefix = 0;
  while (prefix < linesA.length && prefix < linesB.length && linesA[prefix] === linesB[prefix]) {
    prefix++;
  }
  let aEnd = linesA.length;
  let bEnd = linesB.length;
  while (aEnd > prefix && bEnd > prefix && linesA[aEnd - 1] === linesB[bEnd - 1]) {
    aEnd--;
    bEnd--;
  }

  const midA = linesA.slice(prefix, aEnd);
  const midB = linesB.slice(prefix, bEnd);
  const rawOps = myersDiffLines(midA, midB, 400);

  if (!rawOps) {
    const previewLimit = Math.floor(MAX_DIFF_RENDER_LINES / 2);
    const rows = [];
    const preStart = Math.max(0, prefix - context);
    for (let i = preStart; i < prefix; i++) {
      rows.push({ type: 'eq', localLine: i + 1, cloudLine: i + 1, text: linesA[i] });
    }
    for (let i = 0; i < Math.min(midA.length, previewLimit); i++) {
      rows.push({ type: 'del', localLine: prefix + i + 1, cloudLine: null, text: midA[i] });
    }
    for (let i = 0; i < Math.min(midB.length, previewLimit); i++) {
      rows.push({ type: 'ins', localLine: null, cloudLine: prefix + i + 1, text: midB[i] });
    }
    return {
      identical: false,
      lineEndingOnly: false,
      hunks: [{ localStart: preStart + 1, cloudStart: preStart + 1, rows }],
      removed: midA.length,
      added: midB.length,
      truncated: midA.length > previewLimit || midB.length > previewLimit,
      tooLarge: true,
    };
  }

  // Build compact op stream including up to `context` prefix and suffix lines
  const fullOps = [];
  const preStart = Math.max(0, prefix - context);
  for (let i = preStart; i < prefix; i++) {
    fullOps.push({ type: 'eq', localLine: i + 1, cloudLine: i + 1, text: linesA[i] });
  }
  let removed = 0;
  let added = 0;
  for (const op of rawOps) {
    if (op.type === 'eq') {
      fullOps.push({
        type: 'eq',
        localLine: prefix + op.aIdx + 1,
        cloudLine: prefix + op.bIdx + 1,
        text: midA[op.aIdx],
      });
    } else if (op.type === 'del') {
      removed++;
      fullOps.push({ type: 'del', localLine: prefix + op.aIdx + 1, cloudLine: null, text: midA[op.aIdx] });
    } else {
      added++;
      fullOps.push({ type: 'ins', localLine: null, cloudLine: prefix + op.bIdx + 1, text: midB[op.bIdx] });
    }
  }
  const sufCount = Math.min(context, linesA.length - aEnd);
  for (let i = 0; i < sufCount; i++) {
    fullOps.push({
      type: 'eq',
      localLine: aEnd + i + 1,
      cloudLine: bEnd + i + 1,
      text: linesA[aEnd + i],
    });
  }

  // Group changed indices into unified hunks with `context` lines around changes
  const changeIndices = [];
  for (let i = 0; i < fullOps.length; i++) {
    if (fullOps[i].type !== 'eq') changeIndices.push(i);
  }
  const hunks = [];
  let renderedLines = 0;
  let truncated = false;

  let idx = 0;
  while (idx < changeIndices.length) {
    const start = Math.max(0, changeIndices[idx] - context);
    let end = Math.min(fullOps.length - 1, changeIndices[idx] + context);
    while (idx + 1 < changeIndices.length && changeIndices[idx + 1] - context <= end + 1) {
      idx++;
      end = Math.min(fullOps.length - 1, changeIndices[idx] + context);
    }
    const rows = [];
    for (let j = start; j <= end; j++) {
      if (renderedLines >= MAX_DIFF_RENDER_LINES) {
        truncated = true;
        break;
      }
      rows.push(fullOps[j]);
      renderedLines++;
    }
    if (rows.length) {
      const firstLocal = rows.find(r => r.localLine !== null)?.localLine ?? 1;
      const firstCloud = rows.find(r => r.cloudLine !== null)?.cloudLine ?? 1;
      hunks.push({ localStart: firstLocal, cloudStart: firstCloud, rows });
    }
    if (truncated) break;
    idx++;
  }

  return {
    identical: false,
    lineEndingOnly: false,
    hunks,
    removed,
    added,
    truncated,
    tooLarge: false,
  };
}

function conflictFileCategory(vaultPath, configDir) {
  if (isConfigRelPath(vaultPath, configDir)) return 'Config';
  if (NOTE_EXTENSIONS.test(vaultPath)) return 'Note';
  if (/\.db$/i.test(vaultPath)) return 'Database';
  return 'File';
}

// ---------------------------------------------------------------------------
// Bidirectional Scanner (Cloud + Local)
// ---------------------------------------------------------------------------

async function scanDrive(api, scope, signal, progress = () => {}, options = {}) {
  const {
    syncConfig = false,
    configDir = '',
    selfPluginId = VIEW,
    historyFolder = '_history',
    concurrency = 6,
  } = options;
  const folders = [{ ...scope.folder, rel: '' }];
  const seen = new Set([scope.folder.id]);
  const folderIds = new Map([['', scope.folder.id]]);
  const files = [];
  const byRel = new Map();
  let skipped = 0;
  let bytes = 0;
  let active = 0;
  let firstError = null;
  const waiters = [];
  const wakeAll = () => {
    while (waiters.length) waiters.shift()();
  };

  async function worker() {
    while (true) {
      if (firstError || signal.aborted) return;
      const folder = folders.pop();
      if (!folder) {
        if (active === 0) return;
        await new Promise(resolve => waiters.push(resolve));
        continue;
      }
      active++;
      try {
        let page = '';
        do {
          if (firstError) return;
          signal.throwIfAborted();
          const result = await api.list(folder, page, 1000, signal);
          for (const file of result.files) {
            if (seen.has(file.id)) continue;
            seen.add(file.id);
            if (file.mimeType === FOLDER_MIME) {
              const childRel = folder.rel ? `${folder.rel}/${file.name}` : file.name;
              if (isHistoryRelPath(childRel, historyFolder)) continue;
              if (folder.rel === '' && configDir && file.name === configDir) {
                if (!syncConfig) continue;
              } else if (isConfigRelPath(childRel, configDir)) {
                if (!syncConfig || !isAllowedConfigFolderRel(childRel, configDir, selfPluginId)) continue;
              } else if (file.name.startsWith('.')) {
                continue;
              }
              folderIds.set(childRel, file.id);
              folders.push({ ...file, rel: childRel });
              wakeAll();
            } else if (!file.shortcutDetails) {
              const rel = folder.rel ? `${folder.rel}/${file.name}` : file.name;
              const ok = isConfigRelPath(rel, configDir)
                ? (syncConfig && isSyncableConfigRelPath(rel, configDir, selfPluginId) && isSyncableCloudConfigFile(file))
                : (!isHistoryRelPath(rel, historyFolder) && !rel.split('/').some(p => p.startsWith('.')) && isSyncableCloud(file));
              if (ok) {
                const item = { file, rel, folderRel: folder.rel, parentId: folder.id };
                files.push(item);
                if (!byRel.has(rel)) byRel.set(rel, item);
                bytes += Number(file.size || 0);
              } else {
                skipped++;
              }
            } else {
              skipped++;
            }
          }
          progress(files.length);
          page = result.nextPageToken || '';
        } while (page);
      } catch (error) {
        if (!firstError) firstError = error;
        wakeAll();
        return;
      } finally {
        active--;
        if (active === 0 && folders.length === 0) wakeAll();
      }
    }
  }

  const poolSize = Math.max(1, Math.min(Number(concurrency) || 6, 8));
  await Promise.all(Array.from({ length: poolSize }, () => worker()));
  if (firstError) throw firstError;
  signal.throwIfAborted();
  return { api, scope, files, byRel, folderIds, skipped, bytes };
}

async function scanLocal(vault, localRoot, historyFolder = '_history', options = {}) {
  const { syncConfig = false, configDir = '', selfPluginId = VIEW } = options;
  const files = [];
  const byRel = new Map();
  let bytes = 0;

  for (const file of vault.getFiles()) {
    if (!isSyncableLocalFile(file, localRoot, historyFolder)) continue;
    const rel = toRelPath(localRoot, file.path);
    if (!rel) continue;
    const item = { file, rel };
    files.push(item);
    byRel.set(rel, item);
    bytes += file.stat?.size || 0;
  }

  if (syncConfig && configDir && vault.adapter?.list && vault.adapter?.stat) {
    const adapter = vault.adapter;
    const limit = maxBytes();
    const queue = [configDir];
    const visited = new Set([configDir]);
    while (queue.length) {
      const dir = queue.pop();
      let listed;
      try {
        listed = await adapter.list(dir);
      } catch {
        continue;
      }
      for (const subDir of listed?.folders || []) {
        const normSub = normalizePath(subDir);
        if (visited.has(normSub)) continue;
        if (!isAllowedConfigFolderRel(normSub, configDir, selfPluginId)) continue;
        visited.add(normSub);
        queue.push(normSub);
      }
      for (const filePath of listed?.files || []) {
        const normFile = normalizePath(filePath);
        if (!isSyncableConfigRelPath(normFile, configDir, selfPluginId)) continue;
        let st;
        try {
          st = await adapter.stat(normFile);
        } catch {
          continue;
        }
        if (!st || st.type !== 'file' || st.size > limit) continue;
        const name = normFile.split('/').pop();
        const entry = {
          path: normFile,
          name,
          extension: fileExtensionOf(name),
          stat: { size: st.size || 0, mtime: st.mtime || 0 },
          isConfig: true,
        };
        const item = { file: entry, rel: normFile };
        files.push(item);
        byRel.set(normFile, item);
        bytes += st.size || 0;
      }
    }
  }

  return { files, byRel, bytes };
}

// ---------------------------------------------------------------------------
// Modals: Conflict, Export, Connect, LocalRoot, Bulk, SyncLog
// ---------------------------------------------------------------------------

class ConflictModal extends Modal {
  constructor(plugin, record, options = {}) {
    super(plugin.app);
    this.plugin = plugin;
    this.record = record;
    this.options = options;
    this.activeTab = 'diff';
    this.deleteConflictCopy = true;
    this.comparison = null;
    this.loadError = '';
    this.busy = false;
  }

  async onOpen() {
    this.modalEl.addClass('drive-conflict-modal');
    this.setTitle('Resolve sync conflict');
    this.renderLoading();
    await this.reloadComparison();
  }

  onClose() {
    if (this.plugin.activeConflictModal === this) {
      this.plugin.activeConflictModal = null;
    }
    this.contentEl.empty();
  }

  renderLoading() {
    const el = this.contentEl;
    el.empty();
    el.createEl('p', { cls: 'drive-status', text: `Comparing local and cloud versions of ${this.record.path}…` });
  }

  async reloadComparison() {
    this.loadError = '';
    this.renderLoading();
    try {
      this.comparison = await this.plugin.readConflictComparison(this.record);
    } catch (error) {
      this.loadError = error?.message || 'Failed to inspect conflict versions.';
      this.comparison = null;
    }
    this.render();
  }

  render() {
    const el = this.contentEl;
    el.empty();

    const scope = this.plugin.scope();
    const allConflicts = scope ? this.plugin.getConflicts(scope) : [];
    const showBack = Boolean(this.options.onBack || allConflicts.length > 1);
    const localPath = this.record.path;
    const conflictPath = this.record.conflict?.path || '';
    const category = conflictFileCategory(localPath, this.plugin.configDir());
    const fileName = localPath.split('/').pop() || localPath;

    const topBar = el.createDiv({ cls: 'drive-conflict-topbar' });
    if (showBack) {
      const backBtn = topBar.createEl('button', {
        text: `← All conflicts (${allConflicts.length})`,
        cls: 'drive-conflict-back-btn',
      });
      backBtn.disabled = this.busy;
      backBtn.addEventListener('click', () => {
        this.close();
        if (typeof this.options.onBack === 'function') this.options.onBack();
        else this.plugin.openConflictsList();
      });
    }
    const titleWrap = topBar.createDiv({ cls: 'drive-conflict-title-wrap' });
    const headingRow = titleWrap.createDiv({ cls: 'drive-conflict-heading-row' });
    headingRow.createSpan({ cls: `drive-conflict-badge is-${category.toLowerCase()}`, text: category });
    headingRow.createSpan({ cls: 'drive-conflict-filename', text: fileName });
    titleWrap.createDiv({ cls: 'drive-conflict-path', text: localPath });

    if (this.loadError) {
      el.createEl('p', { cls: 'drive-status', text: `Error: ${this.loadError}` });
      new Setting(el)
        .addButton(b => b.setButtonText('Retry').onClick(() => void this.reloadComparison()))
        .addButton(b => b.setButtonText('Close').onClick(() => this.close()));
      return;
    }

    const cmp = this.comparison;
    if (!cmp) return;

    // Metadata comparison cards
    const cards = el.createDiv({ cls: 'drive-conflict-cards' });
    const localCard = cards.createDiv({ cls: 'drive-conflict-card is-local' });
    localCard.createDiv({ cls: 'drive-conflict-card-title', text: 'Local (this device)' });
    if (cmp.localEntry) {
      localCard.createDiv({
        cls: 'drive-conflict-card-meta',
        text: `${formatSize(cmp.localBytes.byteLength)}${cmp.localEntry.stat?.mtime ? ` · Modified ${formatLogTime(cmp.localEntry.stat.mtime)}` : ''}`,
      });
      localCard.createDiv({ cls: 'drive-conflict-card-sub', text: localPath });
    } else {
      localCard.createDiv({ cls: 'drive-conflict-card-meta', text: 'File missing locally' });
    }

    const cloudCard = cards.createDiv({ cls: 'drive-conflict-card is-cloud' });
    cloudCard.createDiv({ cls: 'drive-conflict-card-title', text: 'Cloud (Google Drive)' });
    if (cmp.cloudBytes) {
      const cloudTime = cmp.conflictEntry?.stat?.mtime
        ? ` · Saved ${formatLogTime(cmp.conflictEntry.stat.mtime)}`
        : (cmp.fetchedFromDrive ? ' · Fetched live from Drive' : '');
      cloudCard.createDiv({
        cls: 'drive-conflict-card-meta',
        text: `${formatSize(cmp.cloudBytes.byteLength)}${cloudTime}`,
      });
      cloudCard.createDiv({
        cls: 'drive-conflict-card-sub',
        text: cmp.conflictEntry ? conflictPath : 'Live Google Drive copy',
      });
    } else {
      cloudCard.createDiv({ cls: 'drive-conflict-card-meta', text: 'Unavailable' });
    }

    // Inline diff & preview viewer
    const viewer = el.createDiv({ cls: 'drive-conflict-viewer' });
    const tabBar = viewer.createDiv({ cls: 'drive-conflict-tabs' });
    const tabs = [
      { id: 'diff', label: 'Changes' },
      { id: 'local', label: 'Local' },
      { id: 'cloud', label: 'Cloud' },
    ];
    for (const tab of tabs) {
      const btn = tabBar.createEl('button', {
        text: tab.label,
        cls: `drive-conflict-tab${this.activeTab === tab.id ? ' is-active' : ''}`,
      });
      btn.disabled = !cmp.isText;
      btn.addEventListener('click', () => {
        this.activeTab = tab.id;
        this.render();
      });
    }

    const summarySpan = tabBar.createSpan({ cls: 'drive-conflict-diff-summary' });
    if (cmp.identical) {
      summarySpan.setText('Versions are identical');
      summarySpan.addClass('is-match');
    } else if (cmp.diff?.lineEndingOnly) {
      summarySpan.setText('Only line endings (CRLF / LF) differ');
    } else if (cmp.isText && cmp.diff) {
      summarySpan.setText(`−${cmp.diff.removed} local · +${cmp.diff.added} cloud`);
    } else {
      summarySpan.setText('Binary or large file');
    }

    const refreshBtn = tabBar.createEl('button', {
      cls: 'drive-conflict-refresh-btn',
      attr: { 'aria-label': 'Refresh comparison' },
    });
    setIcon(refreshBtn, 'refresh-cw');
    refreshBtn.disabled = this.busy;
    refreshBtn.addEventListener('click', () => void this.reloadComparison());

    if (cmp.isText && this.activeTab === 'diff') {
      const legend = viewer.createDiv({ cls: 'drive-conflict-legend' });
      const legLocal = legend.createSpan({ cls: 'drive-conflict-legend-item is-del' });
      legLocal.setText('− Local (this device)');
      const legCloud = legend.createSpan({ cls: 'drive-conflict-legend-item is-ins' });
      legCloud.setText('+ Cloud (Google Drive)');
    }

    const pane = viewer.createDiv({ cls: 'drive-conflict-pane' });
    if (!cmp.isText) {
      pane.createDiv({
        cls: 'drive-conflict-empty',
        text: cmp.identical
          ? 'Both binary files have the exact same MD5 checksum. You can mark this conflict resolved.'
          : `Text diff is unavailable for this file. Local MD5: ${cmp.localHash.slice(0, 12)}… · Cloud MD5: ${cmp.cloudHash.slice(0, 12)}…`,
      });
    } else if (this.activeTab === 'diff') {
      if (cmp.identical) {
        pane.createDiv({
          cls: 'drive-conflict-empty is-match',
          text: 'Local and cloud versions have identical content. Click "Mark resolved" below to clear this conflict.',
        });
      } else if (cmp.diff?.lineEndingOnly) {
        pane.createDiv({
          cls: 'drive-conflict-empty',
          text: 'The text content is identical; only line endings (Windows CRLF vs Unix LF) differ. Choose either version to unify them.',
        });
      } else if (cmp.diff?.hunks?.length) {
        for (const hunk of cmp.diff.hunks) {
          pane.createDiv({
            cls: 'drive-diff-hunk-header',
            text: `@@ Line ${hunk.localStart} (local) / Line ${hunk.cloudStart} (cloud) @@`,
          });
          for (const row of hunk.rows) {
            const lineEl = pane.createDiv({ cls: `drive-diff-line is-${row.type}` });
            lineEl.createSpan({
              cls: 'drive-diff-lnum',
              text: row.localLine !== null ? String(row.localLine) : '',
            });
            lineEl.createSpan({
              cls: 'drive-diff-lnum',
              text: row.cloudLine !== null ? String(row.cloudLine) : '',
            });
            lineEl.createSpan({
              cls: 'drive-diff-sign',
              text: row.type === 'del' ? '−' : row.type === 'ins' ? '+' : ' ',
            });
            lineEl.createSpan({ cls: 'drive-diff-code', text: row.text || ' ' });
          }
        }
        if (cmp.diff.truncated || cmp.diff.tooLarge) {
          pane.createDiv({
            cls: 'drive-diff-hunk-header',
            text: 'Diff preview truncated for performance. Open both files or switch to Local / Cloud tabs to inspect more.',
          });
        }
      } else {
        pane.createDiv({ cls: 'drive-conflict-empty', text: 'No line differences found.' });
      }
    } else {
      const fullText = this.activeTab === 'local' ? (cmp.localText ?? '') : (cmp.cloudText ?? '');
      const clipped = fullText.length > MAX_PREVIEW_CHARS;
      const pre = pane.createEl('pre', { cls: 'drive-conflict-pre' });
      pre.setText(clipped ? `${fullText.slice(0, MAX_PREVIEW_CHARS)}\n\n… [Preview truncated at ${formatSize(MAX_PREVIEW_CHARS)}]` : fullText);
    }

    // Open in editor buttons for manual merge (regular vault files only)
    const canOpenInObsidian = !cmp.isConfig && !/\.db$/i.test(localPath);
    if (canOpenInObsidian) {
      const openRow = new Setting(el)
        .setName('Manual merge in editor')
        .setDesc('Open either file in Obsidian to merge changes into your local file, then reopen Resolve conflicts and keep local.');
      if (cmp.localEntry) {
        openRow.addButton(b => b.setButtonText('Open local file').onClick(() => {
          this.close();
          void this.plugin.openLocal(localPath);
        }));
      }
      if (cmp.conflictEntry) {
        openRow.addButton(b => b.setButtonText('Open cloud copy').onClick(() => {
          this.close();
          void this.plugin.openLocal(conflictPath);
        }));
      }
    } else if (cmp.isConfig) {
      el.createEl('p', {
        cls: 'drive-status',
        text: 'This is a hidden Obsidian config file (.obsidian/). Compare the JSON above and choose which version to apply.',
      });
    }

    // Optional cleanup toggle for [Drive Conflict] file
    if (cmp.conflictEntry) {
      const histNote = !cmp.isConfig && localPath.toLowerCase().endsWith('.md') && this.plugin.settings.keepHistory
        ? ` When choosing Cloud, your previous local note is still backed up to ${this.plugin.settings.historyFolder}/.`
        : '';
      new Setting(el)
        .setName('Remove [Drive Conflict] copy after resolving')
        .setDesc(`Cleans up the temporary conflict copy once resolved.${histNote}`)
        .addToggle(t => t
          .setValue(this.deleteConflictCopy)
          .setDisabled(this.busy)
          .onChange(v => { this.deleteConflictCopy = v; }));
    }

    if (!this.plugin.api) {
      el.createEl('p', { cls: 'drive-status', text: 'Sign in to Google Drive before resolving conflicts.' });
    }

    // Resolution action buttons
    const actions = el.createDiv({ cls: 'drive-conflict-actions' });
    const runAction = async (mode, statusLabel) => {
      if (this.busy) return;
      this.busy = true;
      this.render();
      const notice = new Notice(statusLabel, 0);
      try {
        let result = null;
        if (mode === 'cloud') {
          result = await this.plugin.enqueue(() => this.plugin.resolveConflictUseCloud(this.record, {
            deleteConflictCopy: this.deleteConflictCopy,
          }));
          new Notice(
            result?.appliedConfigMsg
              ? `Applied cloud version. ${result.appliedConfigMsg}`
              : 'Conflict resolved: applied cloud version to local file.'
          );
        } else {
          await this.plugin.enqueue(() => this.plugin.resolveConflict(this.record, {
            deleteConflictCopy: this.deleteConflictCopy,
          }));
          new Notice(
            cmp.identical
              ? 'Conflict resolved: local and cloud versions match.'
              : 'Conflict resolved: uploaded local version to Google Drive.'
          );
        }
        this.close();
        if (typeof this.options.onResolved === 'function') {
          this.options.onResolved();
        }
      } catch (error) {
        new Notice(error?.message || 'Failed to resolve conflict.');
        this.busy = false;
        await this.reloadComparison();
      } finally {
        notice.hide?.();
      }
    };

    const disabled = this.busy || !this.plugin.api;
    if (cmp.identical) {
      const markBtn = actions.createEl('button', {
        text: this.busy ? 'Resolving…' : 'Mark resolved (versions match)',
        cls: 'mod-cta',
      });
      markBtn.disabled = disabled;
      markBtn.addEventListener('click', () => void runAction('local', 'Marking conflict resolved…'));
    } else {
      const keepLocalBtn = actions.createEl('button', {
        text: this.busy ? 'Working…' : 'Keep local (upload to Drive)',
        cls: 'mod-cta',
      });
      keepLocalBtn.disabled = disabled || !cmp.localEntry;
      keepLocalBtn.addEventListener('click', () => void runAction('local', `Uploading local version of ${fileName}…`));

      const useCloudBtn = actions.createEl('button', {
        text: this.busy ? 'Working…' : 'Use cloud (overwrite local)',
        cls: 'drive-conflict-cloud-btn',
      });
      useCloudBtn.disabled = disabled;
      useCloudBtn.addEventListener('click', () => void runAction('cloud', `Applying cloud version of ${fileName}…`));
    }

    const cancelBtn = actions.createEl('button', { text: 'Cancel' });
    cancelBtn.disabled = this.busy;
    cancelBtn.addEventListener('click', () => this.close());
  }
}

class ConflictsModal extends Modal {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
  }

  onOpen() {
    this.modalEl.addClass('drive-conflicts-list-modal');
    this.setTitle('Sync conflicts');
    this.render();
  }

  onClose() {
    if (this.plugin.conflictsModal === this) {
      this.plugin.conflictsModal = null;
    }
    this.contentEl.empty();
  }

  render() {
    const el = this.contentEl;
    el.empty();

    const scope = this.plugin.scope();
    const conflicts = scope ? this.plugin.getConflicts(scope) : [];

    if (!scope) {
      el.createEl('p', { text: 'No Google Drive sync folder is selected.' });
      return;
    }

    if (!conflicts.length) {
      el.createDiv({
        cls: 'drive-sync-log-empty',
        text: 'No sync conflicts pending. Your vault is clean.',
      });
      new Setting(el)
        .addButton(b => b.setButtonText('Sync now').setDisabled(!this.plugin.api).onClick(async () => {
          b.setDisabled(true);
          await this.plugin.sync(true);
          this.render();
        }))
        .addButton(b => b.setButtonText('Close').setCta().onClick(() => this.close()));
      return;
    }

    el.createEl('p', {
      cls: 'drive-status',
      text: `${conflicts.length} file${conflicts.length > 1 ? 's' : ''} changed on both this device and Google Drive. Select any item to view the exact diff and choose whether to keep the local version or apply the cloud version.`,
    });

    const list = el.createDiv({ cls: 'drive-conflicts-list' });
    const cfgDir = this.plugin.configDir();
    for (const rec of conflicts) {
      const row = list.createDiv({ cls: 'drive-conflicts-item' });
      const info = row.createDiv({ cls: 'drive-conflicts-item-info' });
      const head = info.createDiv({ cls: 'drive-conflict-heading-row' });
      const cat = conflictFileCategory(rec.path, cfgDir);
      head.createSpan({ cls: `drive-conflict-badge is-${cat.toLowerCase()}`, text: cat });
      head.createSpan({ cls: 'drive-conflict-filename', text: rec.path.split('/').pop() || rec.path });
      info.createDiv({ cls: 'drive-conflict-path', text: rec.path });
      if (rec.conflict?.path) {
        info.createDiv({ cls: 'drive-conflict-copy-hint', text: `Cloud copy: ${rec.conflict.path.split('/').pop()}` });
      }
      const btn = row.createEl('button', { text: 'Inspect & resolve', cls: 'mod-cta' });
      btn.addEventListener('click', () => {
        this.close();
        this.plugin.openConflictModal(rec, {
          onBack: () => this.plugin.openConflictsList(),
          onResolved: () => {
            const activeScope = this.plugin.scope();
            if (activeScope && this.plugin.getConflicts(activeScope).length > 0) {
              this.plugin.openConflictsList();
            }
          },
        });
      });
    }

    new Setting(el)
      .addButton(b => b.setButtonText('Sync activity').onClick(() => {
        this.close();
        this.plugin.syncLogDialog();
      }))
      .addButton(b => b.setButtonText('Close').onClick(() => this.close()));
  }
}

class ExportCredentialsModal extends Modal {
  constructor(plugin, payload) {
    super(plugin.app);
    this.plugin = plugin;
    this.payload = payload;
  }

  onOpen() {
    this.setTitle('Export credentials');
    this.contentEl.createEl('p', {
      text: 'Send the JSON below to your phone or tablet and paste it in "Import credentials" to sign in immediately without re-entering Client ID and secret.',
    });
    this.contentEl.createEl('p', {
      cls: 'drive-status',
      text: 'Security note: This payload grants access to your Google Drive. Transfer it privately and clear your clipboard afterwards.',
    });
    const area = this.contentEl.createEl('textarea', {
      cls: 'drive-on-click-textarea',
      attr: { readonly: 'true', 'aria-label': 'Credentials JSON' },
    });
    area.value = this.payload;
    new Setting(this.contentEl)
      .addButton(b => b.setButtonText('Copy credentials').setCta().onClick(async () => {
        try {
          await navigator.clipboard.writeText(this.payload);
          new Notice('Credentials copied to clipboard.');
        } catch {
          area.select();
          new Notice('Select all and copy the JSON manually.');
        }
      }))
      .addButton(b => b.setButtonText('Close').onClick(() => this.close()));
  }

  onClose() {
    this.contentEl.empty();
  }
}

class ConnectModal extends Modal {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
  }

  onOpen() {
    this.setTitle('Connect Google Drive');
    const el = this.contentEl;
    const settings = this.plugin.settings;

    new Setting(el)
      .setName('Sign in with Google (desktop, Android, and iPad)')
      .setDesc(`Authorizes in your system browser via ${settings.redirectUri} and returns automatically to Obsidian.`)
      .setHeading();

    let clientIdVal = settings.oauthClientId || '';
    let clientSecretVal = settings.oauthClientSecret || '';
    let redirectVal = settings.redirectUri || DEFAULT_REDIRECT_URI;

    new Setting(el)
      .setName('Client ID')
      .addText(t => t.setPlaceholder('xxxx.apps.googleusercontent.com').setValue(clientIdVal).onChange(v => { clientIdVal = v.trim(); }));
    new Setting(el)
      .setName('Client secret')
      .addText(t => {
        t.inputEl.type = 'password';
        t.setPlaceholder('GOCSPX-...');
        t.setValue(clientSecretVal);
        t.onChange(v => { clientSecretVal = v.trim(); });
      });
    new Setting(el)
      .setName('OAuth redirect URL')
      .addText(t => t.setValue(redirectVal).onChange(v => { redirectVal = v.trim(); }));

    const webStatus = el.createEl('p', { cls: 'drive-status', attr: { role: 'status' } });
    new Setting(el).addButton(btn => btn.setButtonText('Sign in with Google').setCta().onClick(async () => {
      btn.setDisabled(true);
      webStatus.setText('Opening browser for Google sign-in…');
      try {
        const client = validateClientPair(clientIdVal, clientSecretVal);
        const redirectUri = validateRedirectUri(redirectVal);
        await this.plugin.saveOAuthConfig({ oauthClientId: client.id, oauthClientSecret: client.secret, redirectUri });
        this.controller = new AbortController();
        await this.plugin.connectViaProtocolOAuth(client, redirectUri, this.controller.signal);
        new Notice('Connected to Google Drive.');
        this.close();
      } catch (error) {
        webStatus.setText(error.message);
      } finally {
        btn.setDisabled(false);
      }
    }));

    new Setting(el)
      .setName('Import exported credentials')
      .setDesc('Paste the JSON exported from another signed-in device.')
      .setHeading();

    const area = el.createEl('textarea', {
      cls: 'drive-on-click-textarea',
      attr: { placeholder: '{"type":"drive-on-click-oauth-v1","id":"...","secret":"...","refresh":"..."}' },
    });
    const importStatus = el.createEl('p', { cls: 'drive-status', attr: { role: 'status' } });
    new Setting(el).addButton(button => button.setButtonText('Import and connect').onClick(async () => {
      button.setDisabled(true);
      importStatus.setText('Verifying credentials…');
      try {
        const creds = readImportedCredentials(area.value);
        await this.plugin.connectImported(creds);
        new Notice('Credentials verified. Connected to Google Drive.');
        this.close();
      } catch (error) {
        importStatus.setText(error.message);
      } finally {
        button.setDisabled(false);
      }
    }));
  }

  onClose() {
    this.controller?.abort();
    this.plugin.cancelPendingOAuth();
    this.contentEl.empty();
  }
}

class LocalRootModal extends Modal {
  constructor(plugin, scope) {
    super(plugin.app);
    this.plugin = plugin;
    this.scope = scope;
  }

  onOpen() {
    this.setTitle('Local folder & sync mode');
    const el = this.contentEl;
    let selectedRoot = this.scope.localRoot ?? defaultLocalRoot(this.app.vault);
    let selectedMode = this.scope.syncMode || (Platform.isMobile ? 'notes' : 'all');

    const rootFolders = this.app.vault.getRoot().children
      .filter(c => c instanceof TFolder && !c.name.startsWith('.'))
      .map(c => c.path)
      .sort((a, b) => a.localeCompare(b));

    new Setting(el)
      .setName('Local mapped folder')
      .setDesc('Maps this local folder 1-to-1 with the selected Google Drive folder (hidden folders and _history are excluded).')
      .addDropdown(dd => {
        dd.addOption('', 'Entire vault');
        for (const folder of rootFolders) dd.addOption(folder, folder);
        if (selectedRoot && !rootFolders.includes(selectedRoot)) {
          dd.addOption(selectedRoot, selectedRoot);
        }
        dd.setValue(selectedRoot);
        dd.onChange(val => { selectedRoot = val; });
      });

    new Setting(el)
      .setName('Sync mode')
      .setDesc('"All files" syncs notes, databases, images, and PDFs. "Lightweight" auto-downloads notes and .db study databases only; embedded images load automatically when you open a note, and PDFs download on demand when clicked.')
      .addDropdown(dd => {
        dd.addOption('all', 'All files (recommended for desktop)');
        dd.addOption('notes', 'Lightweight: notes & .db only (recommended for mobile)');
        dd.setValue(selectedMode);
        dd.onChange(val => { selectedMode = val; });
      });

    new Setting(el)
      .addButton(b => b.setButtonText('Cancel').onClick(() => this.close()))
      .addButton(b => b.setButtonText('Save').setCta().onClick(() => {
        this.plugin.updateScopeOptions(selectedRoot, selectedMode);
        new Notice(`Sync folder set to "${selectedRoot || 'Entire vault'}" (${selectedMode === 'notes' ? 'lightweight' : 'all files'}).`);
        this.close();
      }));
  }

  onClose() {
    this.contentEl.empty();
  }
}

class BulkModal extends Modal {
  constructor(plugin, scope) {
    super(plugin.app);
    this.plugin = plugin;
    this.scope = scope;
    this.controller = new AbortController();
  }

  async onOpen() {
    this.setTitle('Full sync & alignment');
    const { signal } = this.controller;
    const localLabel = this.scope.localRoot || 'Entire vault';
    const modeLabel = this.scope.syncMode === 'notes' ? 'Lightweight (notes & .db auto-download, local files upload)' : 'All files (notes, databases, images, and PDFs)';
    const cfgLabel = this.plugin.settings.syncConfig ? ' · Plugins & settings sync enabled' : '';
    this.contentEl.createEl('p', { text: `${localLabel} ⇄ ${folderLabel(this.scope.trail)}` });
    this.contentEl.createEl('p', {
      cls: 'drive-status',
      text: `Mode: ${modeLabel}${cfgLabel} · Safe mode: no auto-deletes, conflicts keep both copies, overwritten notes backed up to ${this.plugin.settings.historyFolder}/`,
    });
    const status = this.contentEl.createEl('p', { text: 'Scanning cloud and local folders…', attr: { role: 'status' } });
    const buttons = new Setting(this.contentEl);
    let closeBtn;
    buttons.addButton(b => {
      closeBtn = b;
      b.setButtonText('Close').onClick(() => this.close());
    });

    try {
      this.plugin.recentUninstalledPlugins.clear();
      if (this.plugin.settings.syncConfig) {
        try { await this.plugin.reconcileLocalPluginUninstalls(this.scope, signal); } catch { /* Non-fatal */ }
      }
      const scanOpts = this.plugin.scanOptions();
      const cloud = await scanDrive(this.plugin.api, this.scope, signal, found => {
        status.setText(`Scanning Google Drive (${found} syncable files found)…`);
      }, scanOpts);
      if (signal.aborted) return;
      this.plugin.saveCloudIndexFromScan(this.scope, cloud);
      const local = await scanLocal(this.app.vault, this.scope.localRoot, this.plugin.settings.historyFolder, scanOpts);
      const plan = this.plugin.buildBidirectionalPlan(this.scope, cloud, local);

      status.setText(
        `Ready: ${plan.toUpload.length} to upload (${formatSize(plan.uploadBytes)}), ` +
        `${plan.toDownload.length} to download (${formatSize(plan.downloadBytes)}), ` +
        `${plan.both.length} to verify/align` +
        (plan.skippedNotesMode ? `, ${plan.skippedNotesMode} cloud attachments skipped in lightweight mode` : '') + '.'
      );

      this.contentEl.createEl('p', {
        text: `Per-file limit: ${maxBytesLabel()} · Concurrency: ${this.plugin.downloadConcurrency()}x. Enables fast Changes API incremental sync on completion. Progress is checkpointed if stopped.`,
      });

      buttons.addButton(startBtn => startBtn.setButtonText('Start bidirectional sync').setCta().onClick(async () => {
        startBtn.setDisabled(true);
        closeBtn.setButtonText('Stop & close');
        try {
          const result = await this.plugin.executeBidirectionalPlan(plan, signal, info => {
            status.setText(
              `Syncing ${info.done} / ${info.total}: ${info.uploaded} uploaded, ${info.downloaded} downloaded, ` +
              `${info.updated} updated, ${info.aligned} aligned, ${info.conflicts} conflicts, ${info.failed} failed`
            );
          });
          const restartHint = result.configUpdated > 0
            ? (result.pluginsApplied && (result.pluginsApplied.enabled.length || result.pluginsApplied.disabled.length || result.pluginsApplied.reloaded.length) && !result.otherConfigChanged
              ? ' Synced plugins applied live.'
              : ' Restart Obsidian to apply remaining setting changes.')
            : '';
          status.setText(
            `Complete: ${result.uploaded} uploaded, ${result.downloaded} downloaded, ${result.updated} updated, ` +
            `${result.aligned} aligned, ${result.conflicts} conflicts, ${result.failed} failed.${restartHint} ${result.problem}`.trim()
          );
          closeBtn.setButtonText('Close');
          if (result.conflicts > 0) {
            buttons.addButton(cb => cb.setButtonText(`Resolve conflicts (${result.conflicts})`).setWarning().onClick(() => {
              this.close();
              this.plugin.conflictsDialog();
            }));
          }
        } catch (error) {
          if (!signal.aborted) status.setText(error.message);
        }
      }));
    } catch (error) {
      if (!signal.aborted) status.setText(error.message);
    }
  }

  onClose() {
    this.controller.abort();
    this.contentEl.empty();
  }
}

class SyncLogModal extends Modal {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
  }

  onOpen() {
    this.setTitle('Sync activity');
    this.render();
  }

  render() {
    const el = this.contentEl;
    el.empty();

    const scope = this.plugin.scope();
    const storage = computeVaultStorage(this.app.vault);
    const summary = el.createDiv({ cls: 'drive-sync-log-summary' });

    const accountLine = summary.createDiv();
    accountLine.createEl('strong', { text: 'Account: ' });
    accountLine.appendText(this.plugin.api ? (this.plugin.accountEmail || 'Connected to Google Drive') : 'Disconnected');

    const mapLine = summary.createDiv();
    mapLine.createEl('strong', { text: 'Mapping: ' });
    mapLine.appendText(scope
      ? `${scope.localRoot || 'Entire vault'} ⇄ ${folderLabel(scope.trail)}`
      : 'No sync folder selected');

    const storageLine = summary.createDiv();
    storageLine.createEl('strong', { text: 'Vault storage: ' });
    storageLine.appendText(
      `${formatSize(storage.totalBytes)} (${storage.totalFiles.toLocaleString()} files) — ` +
      `Notes ${formatSize(storage.noteBytes)} · PDFs ${formatSize(storage.pdfBytes)} · Media ${formatSize(storage.mediaBytes)}`
    );

    const statusLine = summary.createDiv();
    statusLine.createEl('strong', { text: 'Status: ' });
    const modeDesc = scope ? (scope.syncMode === 'notes' ? 'Lightweight' : 'All files') : '';
    const cfgDesc = this.plugin.settings.syncConfig ? 'Plugins & settings' : '';
    const autoDesc = this.plugin.autoSyncSummary();
    const lastDesc = this.plugin.lastSyncedAt ? `Last sync ${formatLogTime(this.plugin.lastSyncedAt)}` : 'Not synced yet';
    statusLine.appendText([modeDesc, cfgDesc, autoDesc, lastDesc].filter(Boolean).join(' · '));

    const conflicts = scope ? this.plugin.getConflicts(scope) : [];
    if (conflicts.length) {
      const cBox = el.createDiv({ cls: 'drive-conflict-banner' });
      const head = cBox.createDiv({ cls: 'drive-meta-row' });
      head.createEl('strong', {
        text: `${conflicts.length} unresolved sync conflict${conflicts.length > 1 ? 's' : ''}`,
      });
      head.createEl('button', {
        text: conflicts.length === 1 ? 'Inspect & resolve' : `Review all (${conflicts.length})`,
        cls: 'drive-conflict-btn',
      }).addEventListener('click', () => {
        this.close();
        this.plugin.conflictsDialog();
      });
      const sub = cBox.createDiv({ cls: 'drive-conflict-banner-list' });
      for (const rec of conflicts.slice(0, 5)) {
        const row = sub.createDiv({ cls: 'drive-meta-row' });
        row.createSpan({ cls: 'drive-conflict-path', text: rec.path });
        row.createEl('button', { text: 'Resolve' }).addEventListener('click', () => {
          this.close();
          this.plugin.openConflictModal(rec, {
            onBack: conflicts.length > 1 ? () => this.plugin.openConflictsList() : undefined,
            onResolved: () => {
              const s = this.plugin.scope();
              if (s && this.plugin.getConflicts(s).length > 0) this.plugin.openConflictsList();
            },
          });
        });
      }
      if (conflicts.length > 5) {
        sub.createDiv({ cls: 'drive-status', text: `… and ${conflicts.length - 5} more.` });
      }
    }

    new Setting(el)
      .setName('Actions')
      .addButton(b => b.setButtonText('Sync now').setCta().setDisabled(!this.plugin.api || !scope).onClick(async () => {
        b.setDisabled(true);
        await this.plugin.sync(true);
        this.render();
      }))
      .addButton(b => b.setButtonText('Plugin settings').onClick(() => {
        this.close();
        this.plugin.openSettings();
      }))
      .addButton(b => b.setButtonText('Clear log').setDisabled(!this.plugin.syncLogs.length).onClick(() => {
        this.plugin.clearSyncLogs();
        this.render();
      }));

    const list = el.createDiv({ cls: 'drive-sync-log-list' });
    if (!this.plugin.syncLogs.length) {
      list.createDiv({
        cls: 'drive-sync-log-empty',
        text: 'No sync activity recorded yet. Uploads, downloads, updates, and conflicts will appear here.',
      });
      return;
    }

    const iconMap = {
      upload: 'upload',
      download: 'download',
      update: 'refresh-cw',
      conflict: 'alert-triangle',
      error: 'alert-circle',
      ok: 'check-circle',
      info: 'info',
    };

    for (const item of this.plugin.syncLogs) {
      const row = list.createDiv({ cls: `drive-sync-log-item is-${item.level || 'info'}` });
      setIcon(row.createSpan({ cls: 'drive-sync-log-icon' }), iconMap[item.level] || 'info');
      row.createSpan({ cls: 'drive-sync-log-time', text: formatLogTime(item.ts) });
      row.createSpan({ cls: 'drive-sync-log-text', text: item.message });
    }
  }

  onClose() {
    this.contentEl.empty();
  }
}

// ---------------------------------------------------------------------------
// Native Obsidian Settings Tab (Setting.setHeading + Sentence case English)
// ---------------------------------------------------------------------------

class DriveSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    const storage = computeVaultStorage(this.app.vault);
    const connectedText = this.plugin.api
      ? `Connected${this.plugin.accountEmail ? ` as ${this.plugin.accountEmail}` : ''} · Vault storage: ${formatSize(storage.totalBytes)} (${storage.totalFiles.toLocaleString()} files)`
      : `Disconnected · Vault storage: ${formatSize(storage.totalBytes)} (${storage.totalFiles.toLocaleString()} files)`;

    const connSetting = new Setting(containerEl)
      .setName('Connection status')
      .setDesc(connectedText)
      .addButton(b => b.setButtonText('Sync activity').onClick(() => this.plugin.syncLogDialog()))
      .addButton(b => b.setButtonText('Open Drive panel').onClick(() => void this.plugin.show()));

    if (this.plugin.api) {
      connSetting.addButton(b => b.setButtonText('Export credentials').onClick(() => this.plugin.exportCredentialsDialog()));
      connSetting.addButton(b => b.setButtonText('Disconnect').onClick(async () => {
        await this.plugin.disconnect();
        this.display();
      }));
    } else {
      connSetting.addButton(b => b.setButtonText('Sign in').setCta().onClick(() => this.plugin.connectDialog()));
    }

    const activeScope = this.plugin.scope();
    const pendingConflicts = activeScope ? this.plugin.getConflicts(activeScope) : [];
    if (pendingConflicts.length) {
      const preview = pendingConflicts.slice(0, 3).map(c => c.path).join(', ');
      const extra = pendingConflicts.length > 3 ? ` (+${pendingConflicts.length - 3} more)` : '';
      new Setting(containerEl)
        .setName(`Pending sync conflicts (${pendingConflicts.length})`)
        .setDesc(`${preview}${extra}`)
        .addButton(b => b.setButtonText('Review & resolve').setWarning().onClick(() => this.plugin.conflictsDialog()));
    }

    new Setting(containerEl)
      .setName('OAuth login')
      .setHeading();

    new Setting(containerEl)
      .setName('OAuth redirect URL')
      .setDesc('Must match your Google Cloud Web application client Authorised redirect URIs.')
      .addText(t => t
        .setPlaceholder(DEFAULT_REDIRECT_URI)
        .setValue(this.plugin.settings.redirectUri)
        .onChange(async val => {
          this.plugin.settings.redirectUri = val.trim() || DEFAULT_REDIRECT_URI;
          await this.plugin.persistSettings();
        }));

    new Setting(containerEl)
      .setName('Google OAuth Client ID')
      .setDesc('Stored locally on this device only.')
      .addText(t => t
        .setPlaceholder('xxxx.apps.googleusercontent.com')
        .setValue(this.plugin.settings.oauthClientId)
        .onChange(async val => {
          this.plugin.settings.oauthClientId = val.trim();
          await this.plugin.persistSettings();
        }));

    new Setting(containerEl)
      .setName('Google OAuth Client secret')
      .setDesc('Secret paired with your Client ID.')
      .addText(t => {
        t.inputEl.type = 'password';
        t.setPlaceholder('GOCSPX-...');
        t.setValue(this.plugin.settings.oauthClientSecret);
        t.onChange(async val => {
          this.plugin.settings.oauthClientSecret = val.trim();
          await this.plugin.persistSettings();
        });
      });

    new Setting(containerEl)
      .setName('Browser sign-in')
      .setDesc('Opens your system browser to sign in with Google on desktop, Android, or iPad.')
      .addButton(b => b.setButtonText('Sign in with Google').setCta().onClick(async () => {
        b.setDisabled(true);
        try {
          const client = validateClientPair(this.plugin.settings.oauthClientId, this.plugin.settings.oauthClientSecret);
          const redirectUri = validateRedirectUri(this.plugin.settings.redirectUri);
          new Notice('Opening browser for Google sign-in…');
          await this.plugin.connectViaProtocolOAuth(client, redirectUri, this.plugin.controller.signal);
          new Notice('Connected to Google Drive.');
          this.display();
        } catch (error) {
          new Notice(error.message);
        } finally {
          b.setDisabled(false);
        }
      }));

    new Setting(containerEl)
      .setName('Sync settings & safety')
      .setHeading();

    const scope = this.plugin.scope();
    new Setting(containerEl)
      .setName('Local folder & sync mode')
      .setDesc(scope
        ? `Current: ${scope.localRoot || 'Entire vault'} ⇄ ${folderLabel(scope.trail)} (${scope.syncMode === 'notes' ? 'Lightweight' : 'All files'})`
        : 'Open the Google Drive panel, navigate to a folder, and click "Set as sync folder".')
      .addButton(b => b.setButtonText('Change folder/mode').setDisabled(!scope).onClick(() => this.plugin.localRootDialog()));

    new Setting(containerEl)
      .setName('Auto-push local edits (on modify)')
      .setDesc('Event-driven upload: only syncs when you edit, create, or rename a file—pushes changed files automatically after you pause typing (zero idle requests).')
      .addToggle(t => t
        .setValue(this.plugin.settings.syncOnModify !== false)
        .onChange(async val => {
          this.plugin.settings.syncOnModify = val;
          await this.plugin.persistSettings();
          this.plugin.updateStatusBar();
        }));

    new Setting(containerEl)
      .setName('Edit sync delay')
      .setDesc('Wait time after your last keystroke before auto-pushing modified files.')
      .addDropdown(dd => {
        dd.addOption('3', '3 seconds');
        dd.addOption('5', '5 seconds (recommended)');
        dd.addOption('10', '10 seconds');
        dd.addOption('30', '30 seconds');
        dd.setValue(String(this.plugin.settings.modifyDebounceSeconds || 5));
        dd.onChange(async val => {
          this.plugin.settings.modifyDebounceSeconds = Number(val) || 5;
          await this.plugin.persistSettings();
        });
      });

    new Setting(containerEl)
      .setName('Sync on startup')
      .setDesc('Automatically runs one incremental sync when Obsidian opens.')
      .addToggle(t => t
        .setValue(this.plugin.settings.syncOnStartup !== false)
        .onChange(async val => {
          this.plugin.settings.syncOnStartup = val;
          await this.plugin.persistSettings();
        }));

    new Setting(containerEl)
      .setName('Sync on app resume / window focus')
      .setDesc('Automatically pulls cloud changes when switching back to Obsidian from the background (30-second cooldown).')
      .addToggle(t => t
        .setValue(this.plugin.settings.syncOnFocus !== false)
        .onChange(async val => {
          this.plugin.settings.syncOnFocus = val;
          await this.plugin.persistSettings();
        }));

    new Setting(containerEl)
      .setName('Background poll interval')
      .setDesc('Optional periodic Changes API check while Obsidian stays open continuously. Can be left Off when event-driven edit push and resume sync are enabled.')
      .addDropdown(dd => {
        dd.addOption('0', 'Off (recommended with event-driven sync)');
        dd.addOption('2', 'Every 2 minutes');
        dd.addOption('5', 'Every 5 minutes');
        dd.addOption('10', 'Every 10 minutes');
        dd.addOption('30', 'Every 30 minutes');
        dd.setValue(String(this.plugin.settings.autoSyncMinutes));
        dd.onChange(async val => {
          this.plugin.settings.autoSyncMinutes = Number(val) || 0;
          await this.plugin.persistSettings();
          this.plugin.resetAutoSyncTimer();
          this.plugin.updateStatusBar();
        });
      });

    new Setting(containerEl)
      .setName('Auto-download embedded images when opening notes')
      .setDesc('In lightweight mode, automatically downloads missing embedded images (PNG, JPG, WebP, SVG) from Google Drive when you open a note. PDFs remain click-to-download on demand.')
      .addToggle(t => t
        .setValue(this.plugin.settings.autoLoadImages !== false)
        .onChange(async val => {
          this.plugin.settings.autoLoadImages = val;
          await this.plugin.persistSettings();
          if (val) {
            const active = this.app.workspace.getActiveFile?.();
            if (active) void this.plugin.hydrateNoteImages(active);
          }
        }));

    new Setting(containerEl)
      .setName('Download concurrency')
      .setDesc('Parallel file transfers during full sync, incremental pull, and image loading. Large files (>4 MB) are automatically capped to protect mobile memory.')
      .addDropdown(dd => {
        dd.addOption('0', `Auto (${DEFAULT_MOBILE_CONCURRENCY} on mobile / ${DEFAULT_DESKTOP_CONCURRENCY} on desktop)`);
        dd.addOption('2', '2 (Low bandwidth)');
        dd.addOption('4', '4 (Balanced)');
        dd.addOption('6', '6 (Fast — iPad recommended)');
        dd.addOption('8', '8 (Very fast — desktop recommended)');
        dd.addOption('12', '12 (High speed)');
        dd.addOption('16', '16 (Turbo)');
        dd.setValue(String(Number(this.plugin.settings.syncConcurrency) || 0));
        dd.onChange(async val => {
          this.plugin.settings.syncConcurrency = Number(val) || 0;
          await this.plugin.persistSettings();
        });
      });

    new Setting(containerEl)
      .setName('Sync plugins and settings')
      .setDesc('Syncs Obsidian settings, themes, CSS snippets, community plugins, and plugin ON/OFF states across devices. Newly synced plugins auto-enable live (skipping desktop-only plugins on mobile), while excluding workspace layouts, caches, and Drive on Click itself.')
      .addToggle(t => t
        .setValue(Boolean(this.plugin.settings.syncConfig))
        .onChange(async val => {
          this.plugin.settings.syncConfig = val;
          await this.plugin.persistSettings();
          const activeScope = this.plugin.scope();
          if (val && activeScope) {
            activeScope.changesToken = '';
            activeScope.scannedAt = 0;
            this.app.saveLocalStorage(SYNC_FOLDER, activeScope);
          }
          this.plugin.refreshViews();
          new Notice(val
            ? 'Plugin and settings sync enabled. Run "Sync now" or "Full sync" to align.'
            : 'Plugin and settings sync disabled.');
        }));

    new Setting(containerEl)
      .setName('Back up previous notes before overwrite')
      .setDesc('Saves previous local Markdown notes to _history/ before applying a newer cloud revision (never uploaded to Drive).')
      .addToggle(t => t
        .setValue(this.plugin.settings.keepHistory)
        .onChange(async val => {
          this.plugin.settings.keepHistory = val;
          await this.plugin.persistSettings();
        }));

    new Setting(containerEl)
      .setName('Delete protection & conflict copies')
      .setDesc('Local or cloud files are never auto-deleted. Concurrent edits always keep both versions with a [Drive Conflict] copy.');
  }
}

// ---------------------------------------------------------------------------
// Sidebar View: DriveView (Desktop + Android + iPad Touch Friendly)
// ---------------------------------------------------------------------------

class DriveView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    this.folders = [DRIVE_ROOT];
    this.entries = [];
    this.sequence = 0;
    this.loading = false;
    this.error = '';
    this.page = '';
  }

  getViewType() { return VIEW; }
  getDisplayText() { return 'Google Drive'; }
  getIcon() { return 'hard-drive'; }

  async onOpen() {
    this.folders = [...(this.plugin.scope()?.trail || [DRIVE_ROOT])];
    this.render();
    if (this.plugin.api) await this.load();
  }

  async onClose() { this.sequence++; }

  async load(more = false) {
    if (!this.plugin.api) return;
    const ticket = ++this.sequence;
    this.loading = true;
    this.error = '';
    if (!more) {
      this.entries = [];
      this.page = '';
    }
    this.render();
    try {
      const result = await this.plugin.api.list(this.folders.at(-1), more ? this.page : '', 100);
      if (ticket !== this.sequence) return;
      this.entries.push(...result.files);
      this.page = result.nextPageToken || '';
    } catch (error) {
      if (ticket === this.sequence) this.error = error.message;
    } finally {
      if (ticket === this.sequence) {
        this.loading = false;
        this.render();
      }
    }
  }

  relFolderForCurrentView(scope) {
    const idx = this.folders.findIndex(f => f.id === scope.folder.id);
    if (idx === -1) return null;
    return this.folders.slice(idx + 1).map(f => f.name).join('/');
  }

  async choose(file) {
    try {
      const api = this.plugin.api;
      if (file.shortcutDetails?.targetId) {
        file = (await api.info({ id: file.shortcutDetails.targetId, resourceKey: file.shortcutDetails.targetResourceKey })).file;
      }
      if (api !== this.plugin.api) return;
      if (file.mimeType === FOLDER_MIME) {
        this.folders.push(file);
        await this.load();
      } else {
        const scope = this.plugin.scope();
        const relFolder = scope ? this.relFolderForCurrentView(scope) : null;
        const relPath = relFolder !== null ? (relFolder ? `${relFolder}/${file.name}` : file.name) : '';
        if (!scope || relFolder === null || !this.plugin.isSyncableCloudEntry(file, relPath)) {
          api.openWeb(file);
          return;
        }
        const record = await this.plugin.enqueue(() => this.plugin.openOrTrack(file, relPath, scope));
        await this.plugin.openLocal(record.path);
        if (record.conflict) new Notice('Sync conflict detected. Click the Conflict button to review both versions.');
      }
    } catch (error) {
      new Notice(error.message);
    }
    this.render();
  }

  render() {
    const el = this.contentEl;
    el.empty();
    el.addClass('drive-on-click');
    el.createDiv({ text: 'Google Drive', cls: 'drive-heading' });

    const storage = computeVaultStorage(this.app.vault);

    if (!this.plugin.api) {
      el.createEl('p', {
        text: 'Sign in with Google to sync your vault across desktop, Android, and iPad.',
      });
      el.createEl('p', {
        cls: 'drive-status',
        text: `Vault storage: ${formatSize(storage.totalBytes)} (${storage.totalFiles.toLocaleString()} files)`,
      });
      const stack = el.createDiv({ cls: 'drive-on-click-login-stack' });
      const loginBtn = stack.createEl('button', { text: 'Sign in / import credentials', cls: 'mod-cta' });
      loginBtn.addEventListener('click', () => this.plugin.connectDialog());
      return;
    }

    const scope = this.plugin.scope();
    const meta = el.createDiv({ cls: 'drive-meta' });
    meta.createDiv({ text: `Account: ${this.plugin.accountEmail || 'Google Drive OAuth'}` });
    meta.createDiv({
      text: `Vault storage: ${formatSize(storage.totalBytes)} (${storage.totalFiles.toLocaleString()} files · Notes ${formatSize(storage.noteBytes)})`,
    });
    if (scope) {
      const localNameText = scope.localRoot || 'Entire vault';
      const syncModeText = scope.syncMode === 'notes' ? 'Lightweight' : 'All files';
      const cfgTag = this.plugin.settings.syncConfig ? ' · Plugins & settings' : '';
      const incTag = scope.changesToken ? ' · Changes API active' : '';
      meta.createDiv({ text: `Mapping: ${localNameText} ⇄ ${folderLabel(scope.trail)}` });
      meta.createDiv({ text: `Mode: ${syncModeText}${cfgTag} · ${this.plugin.countTracked(scope).toLocaleString()} tracked${incTag}` });
    } else {
      meta.createDiv({ text: 'No sync folder selected. Open a folder below and click "Set as sync folder".' });
    }

    const toolbar = el.createDiv({ cls: 'drive-toolbar' });
    const back = toolbar.createEl('button', { text: 'Up' });
    back.disabled = this.folders.length === 1;
    back.addEventListener('click', () => { this.folders.pop(); void this.load(); });

    toolbar.createEl('button', { text: 'Refresh' }).addEventListener('click', () => void this.load());

    const pick = toolbar.createEl('button', { text: 'Set as sync folder' });
    pick.disabled = this.folders.length === 1 || this.loading || !!this.error || scope?.folder.id === this.folders.at(-1).id;
    pick.addEventListener('click', () => this.plugin.setScope(this.folders));

    if (scope) {
      toolbar.createEl('button', { text: 'Sync now', cls: 'mod-cta' }).addEventListener('click', () => void this.plugin.sync(true));
      toolbar.createEl('button', { text: 'Full sync' }).addEventListener('click', () => this.plugin.bulkDialog());
      toolbar.createEl('button', { text: 'Folder/mode' }).addEventListener('click', () => this.plugin.localRootDialog());
      if (scope.folder.id !== this.folders.at(-1).id) {
        toolbar.createEl('button', { text: 'Go to sync folder' }).addEventListener('click', () => {
          this.folders = [...scope.trail];
          void this.load();
        });
      }
    }

    el.createEl('p', { cls: 'drive-location', text: `Browsing: ${folderLabel(this.folders)}` });
    const hint = scope
      ? 'Run "Full sync" once to align files and enable incremental sync; use "Sync now" afterwards.'
      : 'Navigate into your target Drive folder and click "Set as sync folder".';
    const status = this.loading ? 'Loading folder…' : this.error || this.plugin.syncStatus || hint;
    el.createEl('p', { cls: 'drive-status', text: status, attr: { role: 'status' } });

    if (scope) {
      const conflicts = this.plugin.getConflicts(scope);
      if (conflicts.length) {
        const cBox = el.createDiv({ cls: 'drive-conflict-banner' });
        const head = cBox.createDiv({ cls: 'drive-meta-row' });
        head.createEl('strong', {
          text: `${conflicts.length} sync conflict${conflicts.length > 1 ? 's' : ''}`,
        });
        if (conflicts.length > 1) {
          head.createEl('button', { text: 'Review all', cls: 'drive-conflict-btn' }).addEventListener('click', () => {
            this.plugin.openConflictsList();
          });
        }
        const list = cBox.createDiv({ cls: 'drive-conflict-banner-list' });
        for (const rec of conflicts) {
          const row = list.createDiv({ cls: 'drive-meta-row' });
          row.createSpan({ cls: 'drive-conflict-path', text: rec.path });
          row.createEl('button', { text: 'Resolve', cls: 'drive-conflict-btn' }).addEventListener('click', () => {
            this.plugin.openConflictModal(rec, {
              onBack: conflicts.length > 1 ? () => this.plugin.openConflictsList() : undefined,
              onResolved: () => {
                const s = this.plugin.scope();
                if (s && this.plugin.getConflicts(s).length > 0) this.plugin.openConflictsList();
              },
            });
          });
        }
      }
    }

    if (!this.entries.length && !this.loading && !this.error) {
      el.createEl('p', { text: 'This folder is empty. Click "Full sync" to upload your local files.' });
    }

    for (const file of this.entries) {
      const row = el.createDiv({ cls: 'drive-entry-row' });
      const button = row.createEl('button', { cls: 'drive-entry' });
      const isFolder = file.mimeType === FOLDER_MIME;
      const tracked = this.plugin.record(file.shortcutDetails?.targetId || file.id);
      const record = scope && tracked?.scopeId === scope.folder.id ? tracked : null;
      setIcon(button.createSpan(), isFolder ? 'folder' : 'file');
      button.createSpan({ cls: 'drive-entry-name', text: file.name });
      if (record && !record.conflict) {
        button.createSpan({ cls: 'drive-entry-state', text: 'Synced' });
      }
      button.addEventListener('click', () => void this.choose(file));
      if (record?.conflict) {
        row.createEl('button', { text: 'Conflict', cls: 'drive-conflict-btn' }).addEventListener('click', () => {
          this.plugin.openConflictModal(record);
        });
        button.addEventListener('contextmenu', event => {
          event.preventDefault();
          this.plugin.openConflictModal(record);
        });
      }
    }

    if (this.page && !this.loading) {
      el.createEl('button', { text: 'Load more' }).addEventListener('click', () => void this.load(true));
    }

    const footer = el.createDiv({ cls: 'drive-actions-footer' });
    footer.createEl('button', { text: 'Sync activity' }).addEventListener('click', () => this.plugin.syncLogDialog());
    footer.createEl('button', { text: 'Export credentials' }).addEventListener('click', () => this.plugin.exportCredentialsDialog());
    footer.createEl('button', { text: 'Settings' }).addEventListener('click', () => this.plugin.openSettings());
    footer.createEl('button', { text: 'Disconnect' }).addEventListener('click', () => void this.plugin.disconnect());
  }
}

// ---------------------------------------------------------------------------
// Main Plugin Class: DriveOnClick v3.8.0
// ---------------------------------------------------------------------------

class DriveOnClick extends Plugin {
  async onload() {
    this.controller = new AbortController();
    this.queue = Promise.resolve();
    this.syncStatus = '';
    this.syncState = 'idle';
    this.syncDetail = '';
    this.lastSyncedAt = 0;
    this.syncLogs = Array.isArray(this.app.loadLocalStorage(SYNC_LOG)) ? this.app.loadLocalStorage(SYNC_LOG) : [];
    if (this.syncLogs.length && this.syncLogs[0]?.ts) this.lastSyncedAt = this.syncLogs[0].ts;
    this.syncPending = null;
    this.pendingOAuth = null;
    this.autoSyncTimerId = null;
    this.accountEmail = '';
    this.statusBarEl = null;
    this.onDemandDownloads = new Map();
    this.noteHydrations = new Map();
    this.missingCloudCache = new Map();
    this.cloudFolderCache = new Map();
    this.cloudFolderPending = new Map();
    this.cloudIndexSaveTimer = null;
    this.startupSyncTimer = null;
    this.modifyDebounceTimer = null;
    this.focusSyncTimer = null;
    this.lastFocusSyncAt = 0;
    this.dirtyPaths = new Set();
    this.selfWritingPaths = new Map();
    this.inflightDownloadPaths = new Set();
    this.localFolderPending = new Map();
    this.recentUninstalledPlugins = new Set();
    this.largeDownloadGate = new AsyncSemaphore(Platform.isMobile ? 2 : 3);
    this.batchDepth = 0;
    this.trackedDirty = false;
    this.syncLogDirty = false;
    this._origOpenLinkText = null;

    const rawData = (await this.loadData()) || {};
    this.data = rawData;
    this.settings = { ...DEFAULT_SETTINGS, ...(rawData.settings || {}) };
    if (!this.settings.redirectUri) this.settings.redirectUri = DEFAULT_REDIRECT_URI;

    this.tracked = this.app.loadLocalStorage(TRACKED) || [];
    this.selectedFolder = this.app.loadLocalStorage(SYNC_FOLDER);
    this.cloudIndex = this.app.loadLocalStorage(CLOUD_INDEX) || null;
    if (this.selectedFolder && typeof this.selectedFolder.localRoot === 'undefined') {
      this.selectedFolder.localRoot = defaultLocalRoot(this.app.vault);
      this.selectedFolder.syncMode = Platform.isMobile ? 'notes' : 'all';
    }

    if (this.app.loadLocalStorage(LEGACY_MOUNTED)) {
      this.app.saveLocalStorage(LEGACY_MOUNTED, null);
    }

    const secretRaw = this.readStoredSecret();
    if (secretRaw) {
      try {
        const credentials = JSON.parse(secretRaw);
        this.account = credentials.account;
        this.accountEmail = credentials.email || '';
        this.api = new DriveApi(credentials, this.controller.signal);
      } catch { /* Damaged credentials can be replaced from ConnectModal */ }
    }

    this.registerObsidianProtocolHandler(PROTOCOL_ACTION, params => {
      void this.handleOAuthProtocolCallback(params);
    });

    this.addSettingTab(new DriveSettingTab(this.app, this));
    this.registerView(VIEW, leaf => new DriveView(leaf, this));
    this.addRibbonIcon('hard-drive', 'Open Google Drive sync', () => void this.show());
    if (!Platform.isMobile && typeof this.addStatusBarItem === 'function') {
      this.statusBarEl = this.addStatusBarItem();
      this.statusBarEl.addClass('mod-clickable', 'drive-statusbar');
      this.statusBarEl.addEventListener('click', evt => this.showStatusBarMenu(evt));
      this.updateStatusBar();
    }

    this.addCommand({ id: 'open', name: 'Open Google Drive panel', callback: () => void this.show() });
    this.addCommand({ id: 'connect', name: 'Sign in or import Google Drive credentials', callback: () => this.connectDialog() });
    this.addCommand({ id: 'export-creds', name: 'Export Google Drive credentials', callback: () => this.exportCredentialsDialog() });
    this.addCommand({ id: 'local-root', name: 'Configure local folder and sync mode', callback: () => this.localRootDialog() });
    this.addCommand({ id: 'sync', name: 'Sync now (incremental)', callback: () => void this.sync(true) });
    this.addCommand({ id: 'sync-all', name: 'Open full sync and alignment', callback: () => this.bulkDialog() });
    this.addCommand({ id: 'sync-log', name: 'View sync activity', callback: () => this.syncLogDialog() });
    this.addCommand({ id: 'resolve-conflicts', name: 'Review and resolve sync conflicts', callback: () => this.conflictsDialog() });

    this.installOnDemandLinkHook();
    this.registerEvent(this.app.vault.on('delete', file => this.detachLocal(file.path)));
    if (typeof this.app.workspace.on === 'function') {
      this.registerEvent(this.app.workspace.on('file-open', file => {
        if (file instanceof TFile && file.extension === 'md') void this.hydrateNoteImages(file);
      }));
      this.registerEvent(this.app.workspace.on('active-leaf-change', leaf => {
        const file = leaf?.view?.file;
        if (file instanceof TFile && file.extension === 'md') void this.hydrateNoteImages(file);
      }));
    }
    if (typeof this.registerDomEvent === 'function') {
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        this.registerDomEvent(document, 'visibilitychange', () => {
          if (document.visibilityState === 'visible') this.triggerFocusSync();
        });
      }
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        this.registerDomEvent(window, 'focus', () => this.triggerFocusSync());
      }
    }
    this.resetAutoSyncTimer();
    this.app.workspace.onLayoutReady(() => {
      // Register create/modify/rename AFTER initial vault indexing to avoid startup event storms
      this.registerEvent(this.app.vault.on('create', file => this.queueLocalChange(file)));
      this.registerEvent(this.app.vault.on('modify', file => this.queueLocalChange(file)));
      this.registerEvent(this.app.vault.on('rename', (file, previousPath) => {
        this.detachLocal(previousPath);
        this.queueLocalChange(file);
      }));

      const active = this.app.workspace.getActiveFile?.();
      if (active instanceof TFile && active.extension === 'md') void this.hydrateNoteImages(active);

      if (this.settings.syncOnStartup !== false) {
        // Give initial active note images a short head start on mobile before startup sync
        const delayMs = Platform.isMobile ? 2500 : 800;
        this.startupSyncTimer = window.setTimeout(() => {
          this.startupSyncTimer = null;
          if (!this.controller.signal.aborted) void this.sync(false);
        }, delayMs);
      }
    });
  }

  onunload() {
    if (this._origOpenLinkText && this.app?.workspace) {
      this.app.workspace.openLinkText = this._origOpenLinkText;
      this._origOpenLinkText = null;
    }
    this.controller?.abort();
    this.cancelPendingOAuth();
    if (this.autoSyncTimerId !== null) {
      window.clearInterval(this.autoSyncTimerId);
      this.autoSyncTimerId = null;
    }
    if (this.startupSyncTimer !== null) {
      window.clearTimeout(this.startupSyncTimer);
      this.startupSyncTimer = null;
    }
    if (this.modifyDebounceTimer !== null) {
      window.clearTimeout(this.modifyDebounceTimer);
      this.modifyDebounceTimer = null;
    }
    if (this.focusSyncTimer !== null) {
      window.clearTimeout(this.focusSyncTimer);
      this.focusSyncTimer = null;
    }
    this.dirtyPaths.clear();
    this.selfWritingPaths.clear();
    if (this.cloudIndexSaveTimer !== null) {
      window.clearTimeout(this.cloudIndexSaveTimer);
      this.cloudIndexSaveTimer = null;
      if (this.cloudIndex) this.app.saveLocalStorage(CLOUD_INDEX, this.cloudIndex);
    }
    this.connectModal?.close();
    this.bulkModal?.close();
    this.localRootModal?.close();
    this.exportModal?.close();
    this.syncLogModal?.close();
    this.conflictsModal?.close();
    this.activeConflictModal?.close();
  }

  resetAutoSyncTimer() {
    if (this.autoSyncTimerId !== null) {
      window.clearInterval(this.autoSyncTimerId);
      this.autoSyncTimerId = null;
    }
    const mins = Number(this.settings.autoSyncMinutes);
    if (mins > 0) {
      this.autoSyncTimerId = window.setInterval(() => void this.sync(false), mins * 60_000);
    }
  }

  async persistSettings() {
    this.data = this.data || {};
    this.data.settings = { ...this.settings };
    await this.saveData(this.data);
  }

  async saveOAuthConfig({ oauthClientId, oauthClientSecret, redirectUri }) {
    if (oauthClientId) this.settings.oauthClientId = oauthClientId;
    if (oauthClientSecret) this.settings.oauthClientSecret = oauthClientSecret;
    if (redirectUri) this.settings.redirectUri = redirectUri;
    await this.persistSettings();
  }

  readStoredSecret() {
    try {
      const s = this.app.secretStorage?.getSecret?.(SECRET);
      if (s) return s;
    } catch { /* Fallback to plugin data.json */ }
    return this.data?.oauthSecret || '';
  }

  async writeStoredSecret(value) {
    let savedInSecretStorage = false;
    try {
      if (this.app.secretStorage?.setSecret) {
        this.app.secretStorage.setSecret(SECRET, value || '');
        savedInSecretStorage = true;
      }
    } catch { /* Fallback below */ }
    if (!savedInSecretStorage || !value) {
      this.data = this.data || {};
      if (value) this.data.oauthSecret = value;
      else delete this.data.oauthSecret;
      await this.saveData(this.data);
    }
  }

  // -------------------------------------------------------------------------
  // Cross-Platform Protocol OAuth
  // -------------------------------------------------------------------------

  cancelPendingOAuth(reason = 'Google sign-in canceled.') {
    if (!this.pendingOAuth) return;
    const p = this.pendingOAuth;
    this.pendingOAuth = null;
    window.clearTimeout(p.timer);
    p.signal?.removeEventListener('abort', p.onAbort);
    p.reject(new DriveError(reason));
  }

  async connectViaProtocolOAuth(client, redirectUri, signal) {
    signal?.throwIfAborted();
    this.cancelPendingOAuth();

    const verifier = randomBase64Url(32);
    const state = randomBase64Url(24);
    const challenge = await sha256Base64Url(verifier);
    const authUrl = buildGoogleAuthUrl({ clientId: client.id, redirectUri, state, challenge });

    const code = await new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        if (this.pendingOAuth?.state === state) {
          this.pendingOAuth = null;
          reject(new DriveError('Google sign-in timed out after 5 minutes. Please try again.'));
        }
      }, OAUTH_TIMEOUT_MS);

      const onAbort = () => {
        if (this.pendingOAuth?.state === state) {
          window.clearTimeout(timer);
          this.pendingOAuth = null;
          reject(new DriveError('Google sign-in canceled.'));
        }
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pendingOAuth = { state, verifier, redirectUri, client, resolve, reject, timer, signal, onAbort };
      openExternalUrl(authUrl);
    });

    const tokens = await tokenRequest(client, {
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    }, signal);
    if (!tokens.refresh_token) throw new DriveError('Google did not return a refresh token. Grant full permission and try again.');
    await this.activateOAuthCredentials({ ...client, refresh: tokens.refresh_token }, tokens, signal);
  }

  handleOAuthProtocolCallback(params) {
    const pending = this.pendingOAuth;
    if (!pending) {
      if (params?.code || params?.error) {
        new Notice('Received an expired Google sign-in callback. Please sign in again.');
      }
      return;
    }
    if (params?.state !== pending.state) {
      new Notice('Google sign-in state mismatch. Callback ignored.');
      return;
    }
    this.pendingOAuth = null;
    window.clearTimeout(pending.timer);
    pending.signal?.removeEventListener('abort', pending.onAbort);
    if (params.error || !params.code) {
      pending.reject(new DriveError(`Google sign-in failed${params.error ? ` (${params.error})` : ''}.`));
      return;
    }
    pending.resolve(params.code);
  }

  // -------------------------------------------------------------------------
  // Account, Scope, Settings & Native Status Bar Menu
  // -------------------------------------------------------------------------

  record(id) {
    return this.tracked.find(entry => entry.id === id && entry.account === this.account);
  }

  countTracked(scope) {
    return this.tracked.filter(e => e.account === this.account && e.scopeId === scope.folder.id && !e.detached).length;
  }

  getConflicts(scope) {
    return this.tracked.filter(
      e => e.account === this.account &&
        e.scopeId === scope.folder.id &&
        !e.detached &&
        e.conflict &&
        (this.settings.syncConfig || !this.isConfigPath(e.path))
    );
  }

  scope() {
    const selected = this.selectedFolder;
    return selected?.account === this.account && selected?.folder?.id && selected.folder.id !== 'root' ? selected : null;
  }

  setScope(trail) {
    const folder = trail.at(-1);
    if (!folder || folder.id === 'root' || folder.id === this.scope()?.folder.id) return;
    this.bulkModal?.close();
    this.bulkModal = null;
    const savedTrail = trail.map(({ id, name, resourceKey }) => ({ id, name, resourceKey }));
    const prevLocalRoot = this.selectedFolder?.localRoot;
    const prevSyncMode = this.selectedFolder?.syncMode;
    this.selectedFolder = {
      account: this.account,
      folder: savedTrail.at(-1),
      trail: savedTrail,
      localRoot: typeof prevLocalRoot === 'string' ? prevLocalRoot : defaultLocalRoot(this.app.vault),
      syncMode: prevSyncMode || (Platform.isMobile ? 'notes' : 'all'),
      followNew: true,
      changesToken: '',
    };
    this.app.saveLocalStorage(SYNC_FOLDER, this.selectedFolder);
    this.clearCloudIndex();
    this.syncStatus = '';
    this.refreshViews();
    new Notice(`Linked "${this.selectedFolder.localRoot || 'Entire vault'}" with Drive folder "${folder.name}".`);
  }

  updateScopeOptions(localRoot, syncMode) {
    const scope = this.scope();
    if (!scope) return;
    const nextRoot = cleanLocalRoot(localRoot);
    const nextMode = syncMode === 'notes' ? 'notes' : 'all';
    if (scope.localRoot !== nextRoot || scope.syncMode !== nextMode) {
      scope.changesToken = '';
    }
    scope.localRoot = nextRoot;
    scope.syncMode = nextMode;
    this.app.saveLocalStorage(SYNC_FOLDER, scope);
    this.refreshViews();
  }

  requireScope(scope) {
    this.controller.signal.throwIfAborted();
    if (!scope || scope !== this.scope()) throw new DriveError('Sync folder changed. Please try again.');
  }

  async inScope(file, scope, signal) {
    this.requireScope(scope);
    const inside = await this.api.isInside(file, scope.folder, signal);
    this.requireScope(scope);
    return inside;
  }

  downloadConcurrency() {
    const cfg = Number(this.settings?.syncConcurrency) || 0;
    if (cfg > 0) return Math.max(1, Math.min(MAX_SYNC_CONCURRENCY, Math.round(cfg)));
    return Platform.isMobile ? DEFAULT_MOBILE_CONCURRENCY : DEFAULT_DESKTOP_CONCURRENCY;
  }

  uploadConcurrency() {
    return Math.max(1, Math.min(this.downloadConcurrency(), 4));
  }

  beginBatch() {
    this.batchDepth++;
  }

  flushBatch() {
    if (this.trackedDirty) {
      this.trackedDirty = false;
      this.app.saveLocalStorage(TRACKED, this.tracked);
    }
    if (this.syncLogDirty) {
      this.syncLogDirty = false;
      this.app.saveLocalStorage(SYNC_LOG, this.syncLogs);
    }
  }

  endBatch() {
    this.batchDepth = Math.max(0, this.batchDepth - 1);
    if (this.batchDepth === 0) this.flushBatch();
  }

  saveTracked() {
    if (this.batchDepth > 0) {
      this.trackedDirty = true;
      return;
    }
    this.trackedDirty = false;
    this.app.saveLocalStorage(TRACKED, this.tracked);
  }

  detachLocal(vaultPath) {
    const affected = this.tracked.filter(
      entry => !entry.detached && (entry.path === vaultPath || entry.path.startsWith(`${vaultPath}/`))
    );
    if (!affected.length) return;
    for (const entry of affected) entry.detached = true;
    this.saveTracked();
  }

  enqueue(task) {
    const next = this.queue.then(() => {
      this.controller.signal.throwIfAborted();
      return task();
    });
    this.queue = next.catch(() => {});
    return next;
  }

  async show() {
    const workspace = this.app.workspace;
    let leaf = workspace.getLeavesOfType(VIEW)[0];
    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      if (!leaf) return;
      await leaf.setViewState({ type: VIEW, active: true });
    }
    await workspace.revealLeaf(leaf);
  }

  openSettings() {
    this.app.setting?.open?.();
    this.app.setting?.openTabById?.(this.manifest?.id || VIEW);
  }

  syncLogDialog() {
    this.syncLogModal?.close();
    this.syncLogModal = new SyncLogModal(this);
    this.syncLogModal.open();
  }

  openConflictsList() {
    this.activeConflictModal?.close();
    this.conflictsModal?.close();
    this.conflictsModal = new ConflictsModal(this);
    this.conflictsModal.open();
  }

  openConflictModal(record, options = {}) {
    if (!record?.conflict) {
      this.openConflictsList();
      return;
    }
    this.conflictsModal?.close();
    this.activeConflictModal?.close();
    this.activeConflictModal = new ConflictModal(this, record, options);
    this.activeConflictModal.open();
  }

  conflictsDialog(preferredRecord = null) {
    const scope = this.scope();
    if (!scope) {
      new Notice('Select a sync folder in the Google Drive panel first.');
      return;
    }
    if (preferredRecord?.conflict) {
      this.openConflictModal(preferredRecord);
      return;
    }
    const conflicts = this.getConflicts(scope);
    if (conflicts.length === 1) {
      this.openConflictModal(conflicts[0]);
      return;
    }
    this.openConflictsList();
  }

  addSyncLog(level, message) {
    this.syncLogs.unshift({ ts: Date.now(), level, message });
    if (this.syncLogs.length > MAX_SYNC_LOGS) this.syncLogs.length = MAX_SYNC_LOGS;
    if (this.batchDepth > 0) {
      this.syncLogDirty = true;
      return;
    }
    this.syncLogDirty = false;
    this.app.saveLocalStorage(SYNC_LOG, this.syncLogs);
  }

  clearSyncLogs() {
    this.syncLogs = [];
    this.app.saveLocalStorage(SYNC_LOG, this.syncLogs);
  }

  showStatusBarMenu(evt) {
    const menu = new Menu();
    const scope = this.scope();
    const conflicts = scope ? this.getConflicts(scope).length : 0;
    const storage = computeVaultStorage(this.app.vault);

    menu.addItem(item => {
      let summary = 'Drive on Click · Disconnected';
      if (this.api && !scope) {
        summary = 'Drive on Click · No sync folder selected';
      } else if (this.api && scope) {
        const stateText = this.syncState === 'syncing'
          ? (this.syncDetail || 'Syncing…')
          : conflicts > 0
            ? `${conflicts} conflict${conflicts > 1 ? 's' : ''}`
            : this.syncState === 'error'
              ? 'Last sync failed'
              : `Synced · ${this.countTracked(scope).toLocaleString()} tracked`;
        summary = `Drive on Click · ${stateText}`;
      }
      item.setTitle(summary).setIcon('hard-drive').setDisabled(true);
    });

    menu.addItem(item => item
      .setTitle(`Vault storage: ${formatSize(storage.totalBytes)} (${storage.totalFiles.toLocaleString()} files)`)
      .setIcon('database')
      .setDisabled(true));

    if (this.api && scope) {
      menu.addItem(item => {
        const modeText = scope.syncMode === 'notes' ? 'Lightweight' : 'All files';
        const incText = scope.changesToken ? 'Changes API' : 'Full scan pending';
        item.setTitle(`${scope.localRoot || 'Entire vault'} ⇄ ${scope.folder.name} (${modeText} · ${incText})`).setDisabled(true);
      });
    }

    menu.addSeparator();

    if (!this.api) {
      menu.addItem(item => item
        .setTitle('Sign in to Google Drive')
        .setIcon('log-in')
        .onClick(() => this.connectDialog()));
    } else {
      if (conflicts > 0) {
        menu.addItem(item => item
          .setTitle(`Resolve conflicts (${conflicts})`)
          .setIcon('alert-triangle')
          .onClick(() => this.conflictsDialog()));
        menu.addSeparator();
      }

      menu.addItem(item => item
        .setTitle(this.syncState === 'syncing' ? 'Syncing…' : 'Sync now')
        .setIcon('refresh-cw')
        .setDisabled(!scope || this.syncState === 'syncing')
        .onClick(() => void this.sync(true)));

      menu.addItem(item => item
        .setTitle('Sync activity')
        .setIcon('scroll-text')
        .onClick(() => this.syncLogDialog()));

      menu.addItem(item => item
        .setTitle('Open Google Drive panel')
        .setIcon('folder-open')
        .onClick(() => void this.show()));

      if (scope) {
        menu.addItem(item => item
          .setTitle('Full sync & alignment')
          .setIcon('folder-sync')
          .onClick(() => this.bulkDialog()));

        menu.addItem(item => item
          .setTitle('Change local folder & mode')
          .setIcon('sliders-horizontal')
          .onClick(() => this.localRootDialog()));
      }

      menu.addSeparator();

      const onEditOn = this.settings.syncOnModify !== false;
      menu.addItem(item => item
        .setTitle(onEditOn ? 'Auto-push on edit: On (click to pause)' : 'Auto-push on edit: Off (click to enable)')
        .setIcon(onEditOn ? 'zap' : 'pause')
        .onClick(async () => {
          this.settings.syncOnModify = !onEditOn;
          await this.persistSettings();
          this.updateStatusBar();
          new Notice(this.settings.syncOnModify ? 'Auto-push on edit enabled.' : 'Auto-push on edit paused.');
        }));

      const pollMins = Number(this.settings.autoSyncMinutes) || 0;
      menu.addItem(item => item
        .setTitle(pollMins > 0 ? `Background poll: every ${pollMins} min (click to turn off)` : 'Background poll: Off (click for 5 min)')
        .setIcon(pollMins > 0 ? 'clock' : 'play')
        .onClick(async () => {
          this.settings.autoSyncMinutes = pollMins > 0 ? 0 : 5;
          await this.persistSettings();
          this.resetAutoSyncTimer();
          this.updateStatusBar();
          new Notice(this.settings.autoSyncMinutes > 0 ? 'Background poll enabled (every 5 minutes).' : 'Background poll turned off.');
        }));
    }

    menu.addSeparator();
    menu.addItem(item => item
      .setTitle('Plugin settings')
      .setIcon('settings')
      .onClick(() => this.openSettings()));

    if (evt && typeof menu.showAtMouseEvent === 'function') {
      menu.showAtMouseEvent(evt);
    } else if (this.statusBarEl && typeof menu.showAtPosition === 'function') {
      const rect = this.statusBarEl.getBoundingClientRect();
      menu.showAtPosition({ x: rect.left, y: rect.top });
    }
  }

  updateStatusBar(overrideState, overrideText) {
    if (overrideState) this.syncState = overrideState;
    if (typeof overrideText === 'string') this.syncDetail = overrideText;
    if (!this.statusBarEl) return;

    const el = this.statusBarEl;
    el.empty();
    el.removeClass('is-syncing', 'is-synced', 'is-conflict', 'is-error');

    const scope = this.scope();
    const conflicts = scope ? this.getConflicts(scope).length : 0;
    const timeStr = this.lastSyncedAt ? formatShortTime(this.lastSyncedAt) : '';

    let icon = 'cloud';
    let label = '';
    let tooltip = 'Drive on Click';

    if (!this.api) {
      icon = 'cloud-off';
      tooltip = 'Drive on Click: Disconnected (click for menu)';
    } else if (!scope) {
      icon = 'folder-sync';
      tooltip = 'Drive on Click: No sync folder selected (click for menu)';
    } else if (this.syncState === 'syncing') {
      icon = 'refresh-cw';
      label = this.syncDetail || 'Syncing…';
      tooltip = `Drive on Click: ${label}`;
      el.addClass('is-syncing');
    } else if (conflicts > 0) {
      icon = 'alert-triangle';
      label = `${conflicts}`;
      tooltip = `Drive on Click: ${conflicts} conflict${conflicts > 1 ? 's' : ''} pending (click for menu)`;
      el.addClass('is-conflict');
    } else if (this.syncState === 'error') {
      icon = 'alert-circle';
      tooltip = `Drive on Click: ${this.syncStatus || 'Sync failed'} (click for menu)`;
      el.addClass('is-error');
    } else if (this.syncState === 'synced') {
      icon = 'check-circle';
      tooltip = `Drive on Click: ${this.syncStatus || 'Synced'}${timeStr ? ` · ${timeStr}` : ''} (click for activity & settings)`;
      el.addClass('is-synced');
    } else {
      icon = 'cloud';
      tooltip = 'Drive on Click: Ready (click for activity & settings)';
    }

    setIcon(el.createSpan(), icon);
    if (label) el.createSpan({ text: label });
    el.setAttribute('aria-label', tooltip);
  }

  connectDialog() {
    this.connectModal?.close();
    this.connectModal = new ConnectModal(this);
    this.connectModal.open();
  }

  localRootDialog() {
    const scope = this.scope();
    if (!scope) {
      new Notice('Select a sync folder in the Google Drive panel first.');
      return;
    }
    this.localRootModal?.close();
    this.localRootModal = new LocalRootModal(this, scope);
    this.localRootModal.open();
  }

  exportCredentialsDialog() {
    if (!this.api) {
      new Notice('Sign in to Google Drive before exporting credentials.');
      return;
    }
    const { id, secret, refresh, account } = this.api.credentials;
    const payload = JSON.stringify({
      type: EXPORT_SCHEMA,
      id,
      secret,
      refresh,
      account,
      redirectUri: this.settings.redirectUri,
    }, null, 2);
    this.exportModal?.close();
    this.exportModal = new ExportCredentialsModal(this, payload);
    this.exportModal.open();
  }

  async disconnect() {
    await this.enqueue(async () => {
      await this.writeStoredSecret('');
      this.api = null;
      this.account = '';
      this.accountEmail = '';
      this.syncStatus = '';
      this.syncState = 'idle';
      this.syncDetail = '';
      this.clearCloudIndex();
    });
    this.refreshViews();
    new Notice('Disconnected from Google Drive.');
  }

  async connectImported(credentials) {
    await this.saveOAuthConfig({
      oauthClientId: credentials.id,
      oauthClientSecret: credentials.secret,
      redirectUri: credentials.redirectUri || this.settings.redirectUri,
    });
    await this.activateOAuthCredentials(credentials, null, this.controller.signal);
  }

  async activateOAuthCredentials(credentials, tokens, signal) {
    const api = new DriveApi(credentials, this.controller.signal, tokens);
    const acct = await api.account();
    credentials.account = acct.id;
    credentials.email = acct.email;
    signal?.throwIfAborted();
    await this.enqueue(async () => {
      signal?.throwIfAborted();
      await this.writeStoredSecret(JSON.stringify(credentials));
      this.account = acct.id;
      this.accountEmail = acct.email;
      this.api = api;
      this.syncStatus = '';
      this.syncState = 'idle';
      this.syncDetail = '';
    });
    await this.reloadViews();
  }

  bulkDialog() {
    if (!this.api) { void this.show(); return; }
    const scope = this.scope();
    if (!scope) { new Notice('Open a folder in the Google Drive panel and click "Set as sync folder".'); return; }
    this.bulkModal?.close();
    this.bulkModal = new BulkModal(this, scope);
    this.bulkModal.open();
  }

  async reloadViews() {
    await this.show();
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW)) {
      leaf.view.folders = [...(this.scope()?.trail || [DRIVE_ROOT])];
      await leaf.view.load();
    }
    this.updateStatusBar();
  }

  selfPluginId() {
    return this.manifest?.id || VIEW;
  }

  configDir() {
    return getConfigDir(this.app.vault);
  }

  isConfigPath(vaultPath) {
    return isConfigRelPath(vaultPath, this.configDir());
  }

  scanOptions() {
    return {
      syncConfig: Boolean(this.settings.syncConfig),
      configDir: this.configDir(),
      selfPluginId: this.selfPluginId(),
      historyFolder: this.settings.historyFolder,
      concurrency: this.downloadConcurrency(),
    };
  }

  isSyncableCloudEntry(file, relPath) {
    const cfgDir = this.configDir();
    if (isConfigRelPath(relPath, cfgDir)) {
      return Boolean(this.settings.syncConfig) &&
        isSyncableConfigRelPath(relPath, cfgDir, this.selfPluginId()) &&
        isSyncableCloudConfigFile(file);
    }
    if (isHistoryRelPath(relPath, this.settings.historyFolder)) return false;
    if (relPath.split('/').some(p => p.startsWith('.'))) return false;
    return isSyncableCloud(file);
  }

  async getLocalEntry(vaultPath) {
    if (!vaultPath) return null;
    if (this.isConfigPath(vaultPath)) {
      const adapter = this.app.vault.adapter;
      if (!adapter?.exists || !adapter?.stat) return null;
      if (!await adapter.exists(vaultPath)) return null;
      const st = await adapter.stat(vaultPath);
      if (!st || st.type !== 'file') return null;
      const name = vaultPath.split('/').pop();
      return {
        path: vaultPath,
        name,
        extension: fileExtensionOf(name),
        stat: { size: st.size || 0, mtime: st.mtime || 0 },
        isConfig: true,
      };
    }
    const file = this.app.vault.getAbstractFileByPath(vaultPath);
    return file instanceof TFile ? file : null;
  }

  async localPathExists(vaultPath) {
    if (!vaultPath) return false;
    if (this.isConfigPath(vaultPath)) {
      const adapter = this.app.vault.adapter;
      if (!adapter?.exists) return false;
      return Boolean(await adapter.exists(vaultPath));
    }
    return Boolean(this.app.vault.getAbstractFileByPath(vaultPath));
  }

  async readLocalBytes(local) {
    if (local?.isConfig) {
      return new Uint8Array(await this.app.vault.adapter.readBinary(local.path));
    }
    return new Uint8Array(await this.app.vault.readBinary(local));
  }

  async ensureLocalFolders(folderPath, isCfg) {
    const clean = cleanLocalRoot(folderPath);
    if (!clean) return;
    const key = `${isCfg ? 'cfg:' : 'vault:'}${clean}`;
    const existing = this.localFolderPending.get(key);
    if (existing) {
      await existing;
      return;
    }
    const task = (async () => {
      if (!isCfg) {
        await ensureFolders(this.app.vault, clean);
        return;
      }
      const adapter = this.app.vault.adapter;
      if (!adapter?.exists || !adapter?.mkdir) return;
      let parent = '';
      for (const seg of clean.split('/')) {
        parent = parent ? `${parent}/${seg}` : seg;
        if (!await adapter.exists(parent)) {
          try {
            await adapter.mkdir(parent);
          } catch (error) {
            if (!await adapter.exists(parent)) throw error;
          }
        }
      }
    })();
    this.localFolderPending.set(key, task);
    try {
      await task;
    } finally {
      if (this.localFolderPending.get(key) === task) this.localFolderPending.delete(key);
    }
  }

  autoSyncSummary() {
    const parts = [];
    if (this.settings.syncOnModify !== false) parts.push(`Auto-push (${this.settings.modifyDebounceSeconds || 5}s)`);
    if (this.settings.syncOnStartup !== false) parts.push('Startup');
    if (this.settings.syncOnFocus !== false) parts.push('On resume');
    if (Number(this.settings.autoSyncMinutes) > 0) parts.push(`Poll ${this.settings.autoSyncMinutes}m`);
    return parts.length ? parts.join(' + ') : 'Manual only';
  }

  markSelfWriting(vaultPath) {
    if (!vaultPath) return;
    this.selfWritingPaths.set(vaultPath, Date.now() + SELF_WRITE_GRACE_MS);
  }

  isSelfWriting(vaultPath) {
    const exp = this.selfWritingPaths.get(vaultPath);
    if (!exp) return false;
    if (Date.now() > exp) {
      this.selfWritingPaths.delete(vaultPath);
      return false;
    }
    return true;
  }

  queueLocalChange(file) {
    if (this.settings.syncOnModify === false) return;
    if (!this.api) return;
    const scope = this.scope();
    if (!scope) return;
    if (!(file instanceof TFile)) return;
    if (this.isSelfWriting(file.path)) return;
    if (!isSyncableLocalFile(file, scope.localRoot, this.settings.historyFolder)) return;

    const existing = this.tracked.find(
      e => e.account === this.account && e.scopeId === scope.folder.id && !e.detached && e.path === file.path
    );
    if (existing && existing.localMtime && file.stat?.mtime === existing.localMtime && file.stat?.size === existing.localSize && !existing.conflict) {
      return;
    }

    this.dirtyPaths.add(file.path);
    if (this.modifyDebounceTimer !== null) {
      window.clearTimeout(this.modifyDebounceTimer);
    }
    const delayMs = Math.max(2, Number(this.settings.modifyDebounceSeconds) || 5) * 1000;
    this.modifyDebounceTimer = window.setTimeout(() => {
      this.modifyDebounceTimer = null;
      void this.flushDirtyFiles();
    }, delayMs);
  }

  async flushDirtyFiles() {
    if (!this.dirtyPaths.size || !this.api) return;
    const scope = this.scope();
    if (!scope) {
      this.dirtyPaths.clear();
      return;
    }
    const paths = Array.from(this.dirtyPaths);
    this.dirtyPaths.clear();

    await this.enqueue(async () => {
      const signal = this.controller.signal;
      if (signal.aborted || this.scope() !== scope) return;

      const trackedByPath = new Map();
      for (const e of this.tracked) {
        if (e.account === this.account && e.scopeId === scope.folder.id && !e.detached) {
          trackedByPath.set(e.path, e);
        }
      }

      const folderIdsCache = new Map([['', scope.folder.id]]);
      for (const [k, v] of this.cloudFolderCache.entries()) {
        if (v) folderIdsCache.set(k, v);
      }

      const stats = { uploaded: 0, updated: 0, conflict: 0, failed: 0 };
      let problem = '';
      this.updateStatusBar('syncing', paths.length === 1 ? 'Saving…' : `Saving ${paths.length}…`);

      for (const vaultPath of paths) {
        if (signal.aborted || this.scope() !== scope) return;
        const local = this.app.vault.getAbstractFileByPath(vaultPath);
        if (!isSyncableLocalFile(local, scope.localRoot, this.settings.historyFolder)) continue;

        const rec = trackedByPath.get(vaultPath);
        try {
          if (rec) {
            const statUnchanged = rec.localMtime && local.stat?.mtime === rec.localMtime && local.stat?.size === rec.localSize;
            if (statUnchanged && !rec.conflict) continue;
            const st = await this.syncOne(rec, scope, null, signal);
            if (st === 'conflict') stats.conflict++;
            else if (st === 'pulled' || st === 'pushed' || st === 'updated') stats.updated++;
          } else {
            const rel = toRelPath(scope.localRoot, local.path);
            if (!rel) continue;
            const createdRec = await this.uploadNewLocal(local, rel, scope, folderIdsCache, signal);
            this.upsertCloudIndexEntry(scope, rel, {
              id: createdRec.id,
              resourceKey: createdRec.resourceKey,
              size: createdRec.localSize,
              md5Checksum: createdRec.localHash,
              version: '1',
            });
            stats.uploaded++;
          }
        } catch (error) {
          stats.failed++;
          problem ||= error.message;
          if (error.status === 401) break;
        }
      }

      this.saveTracked();
      const changed = stats.uploaded + stats.updated + stats.conflict;
      if (stats.failed) {
        this.syncStatus = `Auto-push error: ${problem}`;
        this.syncState = 'error';
        this.addSyncLog('error', this.syncStatus);
      } else if (changed > 0) {
        this.lastSyncedAt = Date.now();
        const parts = [];
        if (stats.uploaded) parts.push(`${stats.uploaded} uploaded`);
        if (stats.updated) parts.push(`${stats.updated} updated`);
        if (stats.conflict) parts.push(`${stats.conflict} conflicts`);
        this.syncStatus = `Auto-pushed (${parts.join(' · ')})`;
        this.syncState = stats.conflict ? 'conflict' : 'synced';
      } else {
        this.syncState = this.lastSyncedAt ? 'synced' : 'idle';
      }
      this.syncDetail = '';
      this.refreshViews();
    }).catch(() => {
      this.syncDetail = '';
      this.updateStatusBar();
    });
  }

  triggerFocusSync() {
    if (this.settings.syncOnFocus === false) return;
    if (!this.api || !this.scope() || this.syncPending) return;
    const now = Date.now();
    const lastActivity = Math.max(this.lastSyncedAt || 0, this.lastFocusSyncAt || 0);
    if (now - lastActivity < FOCUS_SYNC_COOLDOWN_MS) return;
    this.lastFocusSyncAt = now;
    if (this.focusSyncTimer !== null) window.clearTimeout(this.focusSyncTimer);
    this.focusSyncTimer = window.setTimeout(() => {
      this.focusSyncTimer = null;
      if (!this.controller.signal.aborted && this.api && this.scope() && !this.syncPending) {
        void this.sync(false);
      }
    }, 500);
  }

  async createLocalFile(vaultPath, bytes, isCfg) {
    const parentFolder = vaultPath.includes('/') ? vaultPath.slice(0, vaultPath.lastIndexOf('/')) : '';
    await this.ensureLocalFolders(parentFolder, isCfg);
    this.markSelfWriting(vaultPath);
    if (isCfg) {
      await this.app.vault.adapter.writeBinary(vaultPath, toArrayBuffer(bytes));
      this.markSelfWriting(vaultPath);
      return (await this.getLocalEntry(vaultPath)) || {
        path: vaultPath,
        name: vaultPath.split('/').pop(),
        extension: fileExtensionOf(vaultPath),
        stat: { size: toUint8(bytes).byteLength, mtime: Date.now() },
        isConfig: true,
      };
    }
    const created = await this.app.vault.createBinary(vaultPath, toArrayBuffer(bytes));
    this.markSelfWriting(vaultPath);
    return created;
  }

  recordConfigChange(tracker, relOrPath) {
    const cfgDir = this.configDir();
    if (!isConfigRelPath(relOrPath, cfgDir)) return;
    tracker.configUpdated++;
    if (isCommunityPluginsRelPath(relOrPath, cfgDir)) {
      tracker.communityPluginsChanged = true;
      return;
    }
    const pid = pluginIdFromConfigPath(relOrPath, cfgDir);
    if (pid && pid.toLowerCase() !== this.selfPluginId().toLowerCase()) {
      tracker.changedPluginIds.add(pid);
    } else {
      tracker.otherConfigChanged = true;
    }
  }

  clearNegativeCloudFolderCache(relPath) {
    const segments = String(relPath || '').split('/').filter(Boolean);
    let cur = '';
    for (const seg of segments) {
      cur = cur ? `${cur}/${seg}` : seg;
      if (!this.cloudFolderCache.get(cur)) this.cloudFolderCache.delete(cur);
    }
  }

  async removeLocalConfigFolder(folderPath) {
    const adapter = this.app.vault.adapter;
    if (!adapter?.exists) return false;
    const clean = cleanLocalRoot(folderPath);
    if (!clean || !this.isConfigPath(clean)) return false;
    if (!await adapter.exists(clean)) return false;
    try {
      if (typeof adapter.rmdir === 'function') {
        await adapter.rmdir(clean, true);
        return true;
      }
    } catch { /* Fallback to recursive manual deletion below */ }
    if (typeof adapter.list !== 'function' || typeof adapter.remove !== 'function') return false;
    const walkRemove = async dir => {
      let listed;
      try { listed = await adapter.list(dir); } catch { return; }
      for (const f of listed?.files || []) {
        try { await adapter.remove(normalizePath(f)); } catch { /* Ignore */ }
      }
      for (const sub of listed?.folders || []) {
        await walkRemove(normalizePath(sub));
      }
      try { if (typeof adapter.rmdir === 'function') await adapter.rmdir(dir, false); } catch { /* Ignore */ }
    };
    await walkRemove(clean);
    return true;
  }

  detachPluginTrackedRecords(scope, pluginId) {
    const cfgDir = this.configDir();
    if (!cfgDir || !scope || !pluginId) return 0;
    const prefix = `${cfgDir}/plugins/${pluginId}/`;
    let count = 0;
    for (const entry of this.tracked) {
      if (entry.account === this.account && entry.scopeId === scope.folder.id && !entry.detached && entry.path.startsWith(prefix)) {
        entry.detached = true;
        count++;
      }
    }
    if (count > 0) this.saveTracked();
    return count;
  }

  async reconcileLocalPluginUninstalls(scope, signal) {
    const uninstalled = new Set();
    if (!this.settings.syncConfig || !scope || !this.api) return uninstalled;
    const cfgDir = this.configDir();
    const selfId = this.selfPluginId();
    if (!cfgDir) return uninstalled;

    let localEnabled = null;
    const communityPath = `${cfgDir}/community-plugins.json`;
    try {
      if (await this.localPathExists(communityPath)) {
        const raw = await this.app.vault.adapter.readBinary(communityPath);
        const parsed = parsePluginIdList(new Uint8Array(raw));
        if (parsed) localEnabled = new Set(parsed);
      }
    } catch { /* Ignore unreadable community-plugins.json */ }

    const trackedPluginIds = new Set();
    const prefix = `${cfgDir}/plugins/`;
    for (const entry of this.tracked) {
      if (entry.account !== this.account || entry.scopeId !== scope.folder.id || entry.detached) continue;
      if (!entry.path.startsWith(prefix)) continue;
      const pid = pluginIdFromConfigPath(entry.path, cfgDir);
      if (!pid || pid.toLowerCase() === selfId.toLowerCase()) continue;
      const tail = entry.path.slice(prefix.length + pid.length + 1);
      if (tail === 'manifest.json' || tail === 'main.js') {
        trackedPluginIds.add(pid);
      }
    }

    for (const pid of trackedPluginIds) {
      signal?.throwIfAborted();
      if (localEnabled && localEnabled.has(pid)) continue;
      const hasManifest = await this.localPathExists(`${cfgDir}/plugins/${pid}/manifest.json`);
      const hasMain = await this.localPathExists(`${cfgDir}/plugins/${pid}/main.js`);
      if (hasManifest || hasMain) continue;

      // Plugin was previously synced on this device, removed from community-plugins.json, and uninstalled from disk.
      uninstalled.add(pid);
      this.recentUninstalledPlugins.add(pid);
      this.detachPluginTrackedRecords(scope, pid);

      const pluginRel = `${cfgDir}/plugins/${pid}`;
      if (typeof this.api.resolveFolderPath === 'function' && typeof this.api.trashFile === 'function') {
        try {
          this.clearNegativeCloudFolderCache(pluginRel);
          const folderId = await this.api.resolveFolderPath(scope.folder, pluginRel, this.cloudFolderCache, this.cloudFolderPending, signal);
          if (folderId) {
            await this.api.trashFile(folderId, signal);
            this.cloudFolderCache.delete(pluginRel);
            this.addSyncLog('update', `Uninstalled plugin "${pid}" -> moved cloud plugin folder to Drive Trash`);
          }
        } catch (err) {
          this.addSyncLog('error', `Failed to trash uninstalled plugin "${pid}" on Drive: ${err?.message || err}`);
        }
      }
    }
    return uninstalled;
  }

  async syncCloudCommunityPlugins(scope, signal) {
    const cfgDir = this.configDir();
    if (!cfgDir || !scope || !this.api) return false;
    if (typeof this.api.resolveFolderPath !== 'function' || typeof this.api.findChild !== 'function') return false;

    this.clearNegativeCloudFolderCache(cfgDir);
    const cfgFolderId = await this.api.resolveFolderPath(scope.folder, cfgDir, this.cloudFolderCache, this.cloudFolderPending, signal);
    if (!cfgFolderId) return false;

    const remoteFile = await this.api.findChild(cfgFolderId, 'community-plugins.json', false, signal);
    if (!remoteFile || remoteFile.trashed || remoteFile.capabilities?.canDownload === false) return false;

    const communityPath = `${cfgDir}/community-plugins.json`;
    const localEntry = await this.getLocalEntry(communityPath);
    if (!localEntry) {
      const createdRec = await this.openOrTrack(remoteFile, communityPath, scope, signal, null, { fastLargeCheck: true });
      try {
        const raw = await this.app.vault.adapter.readBinary(communityPath);
        const ids = parsePluginIdList(new Uint8Array(raw));
        if (ids && createdRec) {
          createdRec.lastPluginIds = ids;
          this.saveTracked();
        }
      } catch { /* Non-fatal */ }
      return true;
    }

    const localBytes = await this.readLocalBytes(localEntry);
    const localHash = sum(localBytes);
    const existingRec = this.record(remoteFile.id);
    const localModified = Boolean(existingRec && !existingRec.detached && existingRec.scopeId === scope.folder.id && localHash !== existingRec.localHash);

    // If the user just modified local community-plugins.json (e.g. uninstalled/disabled a plugin), do not clobber with stale cloud data.
    if (localModified) return false;
    if (remoteFile.md5Checksum && remoteFile.md5Checksum === localHash) {
      if (existingRec && !existingRec.lastPluginIds) {
        existingRec.lastPluginIds = parsePluginIdList(localBytes) || undefined;
        this.saveTracked();
      }
      return false;
    }

    const remoteBytes = await this.api.download(remoteFile, signal);
    const remoteHash = sum(remoteBytes);
    if (remoteHash === localHash) return false;

    let nextBytes;
    let nextIds;
    if (existingRec && !existingRec.detached && existingRec.scopeId === scope.folder.id) {
      // Local was unmodified since last sync -> adopt cloud community-plugins.json directly so remote disables/uninstalls propagate!
      nextIds = parsePluginIdList(remoteBytes);
      if (!nextIds) return false;
      nextBytes = remoteBytes;
    } else {
      // First-time alignment on a new device -> 3-way merge (excluding any locally uninstalled plugins).
      const merged = mergeCommunityPluginsBytes(localBytes, remoteBytes, existingRec?.lastPluginIds, this.recentUninstalledPlugins);
      if (!merged) return false;
      nextBytes = merged.bytes;
      nextIds = merged.ids;
    }

    const nextHash = sum(nextBytes);
    if (nextHash === localHash) return false;

    await this.app.vault.adapter.writeBinary(communityPath, toArrayBuffer(nextBytes));
    const refreshed = await this.getLocalEntry(communityPath);
    const rec = existingRec || {};
    Object.assign(rec, {
      account: this.account,
      id: remoteFile.id,
      resourceKey: remoteFile.resourceKey || '',
      path: communityPath,
      scopeId: scope.folder.id,
      localHash: nextHash,
      localMtime: refreshed?.stat?.mtime || Date.now(),
      localSize: refreshed?.stat?.size ?? nextBytes.byteLength,
      driveRevision: signature(remoteFile),
      lastPluginIds: nextIds,
      pending: false,
      detached: false,
      conflict: null,
    });
    if (!existingRec) this.tracked.push(rec);
    this.saveTracked();
    this.addSyncLog('update', `Reconciled community-plugins.json from Google Drive (${nextIds.length} plugins)`);
    return true;
  }

  async pullMissingPluginFromDrive(scope, pluginId, signal) {
    const cfgDir = this.configDir();
    const selfId = this.selfPluginId();
    if (!cfgDir || !pluginId || pluginId.toLowerCase() === selfId.toLowerCase()) return 0;
    if (!this.api || typeof this.api.resolveFolderPath !== 'function') return 0;

    const pluginRel = `${cfgDir}/plugins/${pluginId}`;
    this.clearNegativeCloudFolderCache(pluginRel);
    const folderId = await this.api.resolveFolderPath(scope.folder, pluginRel, this.cloudFolderCache, this.cloudFolderPending, signal);
    if (!folderId) {
      this.addSyncLog('info', `Plugin "${pluginId}" is enabled in community-plugins.json but not yet uploaded on Google Drive.`);
      return 0;
    }

    // Recursively list all syncable files inside this plugin folder, then download concurrently
    const queue = [{ id: folderId, rel: pluginRel }];
    const visited = new Set([folderId]);
    const filesToDownload = [];

    while (queue.length) {
      const folder = queue.pop();
      let page = '';
      do {
        signal?.throwIfAborted();
        const res = await this.api.list(folder, page, 200, signal);
        for (const f of res.files || []) {
          if (visited.has(f.id)) continue;
          visited.add(f.id);
          const childRel = `${folder.rel}/${f.name}`;
          if (f.mimeType === FOLDER_MIME) {
            if (isAllowedConfigFolderRel(childRel, cfgDir, selfId)) {
              queue.push({ ...f, rel: childRel });
            }
          } else if (!f.shortcutDetails && isSyncableConfigRelPath(childRel, cfgDir, selfId) && isSyncableCloudConfigFile(f)) {
            if (!await this.localPathExists(childRel)) {
              filesToDownload.push({ file: f, rel: childRel });
            }
          }
        }
        page = res.nextPageToken || '';
      } while (page);
    }

    let downloaded = 0;
    if (filesToDownload.length) {
      this.beginBatch();
      try {
        await runConcurrentPool(filesToDownload, this.downloadConcurrency(), signal, async item => {
          await this.openOrTrack(item.file, item.rel, scope, signal, null, {
            deferSaveTracked: true,
            fastLargeCheck: true,
          });
          downloaded++;
        });
      } finally {
        this.endBatch();
      }
    }

    if (downloaded > 0) {
      this.addSyncLog('download', `Auto-installed missing plugin "${pluginId}" (${downloaded} files) from Google Drive`);
    }
    return downloaded;
  }

  async applySyncedPluginStates(tracker, forceReconcile = false) {
    const summary = { downloaded: [], enabled: [], disabled: [], uninstalled: [], reloaded: [], failed: [] };
    if (!this.settings.syncConfig) return summary;
    const cfgDir = this.configDir();
    if (!cfgDir) return summary;

    const scope = this.scope();
    if (forceReconcile && scope && this.api) {
      try {
        if (await this.syncCloudCommunityPlugins(scope, this.controller.signal)) {
          if (tracker) tracker.communityPluginsChanged = true;
        }
      } catch { /* Best-effort cloud community-plugins reconciliation */ }
    }

    const selfId = this.selfPluginId();
    const communityPath = `${cfgDir}/community-plugins.json`;
    let desiredIds = null;
    try {
      if (await this.localPathExists(communityPath)) {
        const raw = await this.app.vault.adapter.readBinary(communityPath);
        const parsed = parsePluginIdList(new Uint8Array(raw));
        if (parsed) desiredIds = parsed;
      }
    } catch { /* Ignore unreadable community-plugins.json */ }

    const trashedIds = tracker?.trashedPluginIds instanceof Set ? tracker.trashedPluginIds : new Set();

    // Check if any plugin listed in community-plugins.json is missing from local disk (even if Changes API skipped older uploads!)
    const missingPluginIds = [];
    if (Array.isArray(desiredIds)) {
      for (const id of desiredIds) {
        if (id.toLowerCase() === selfId.toLowerCase()) continue;
        if (this.recentUninstalledPlugins.has(id)) continue;
        const hasManifest = await this.localPathExists(`${cfgDir}/plugins/${id}/manifest.json`);
        const hasMain = await this.localPathExists(`${cfgDir}/plugins/${id}/main.js`);
        if (!hasManifest || !hasMain) {
          missingPluginIds.push(id);
        }
      }
    }

    const shouldCheckPlugins = Boolean(
      forceReconcile ||
      tracker?.communityPluginsChanged ||
      tracker?.changedPluginIds?.size ||
      trashedIds.size ||
      missingPluginIds.length
    );
    if (!shouldCheckPlugins) return summary;

    if (missingPluginIds.length && scope && this.api) {
      for (const id of missingPluginIds) {
        try {
          const cnt = await this.pullMissingPluginFromDrive(scope, id, this.controller.signal);
          if (cnt > 0) summary.downloaded.push(id);
        } catch (err) {
          this.addSyncLog('error', `Failed to download plugin "${id}": ${err?.message || err}`);
          summary.failed.push(id);
        }
      }
    }

    const pm = this.app?.plugins;
    if (!pm) return summary;

    try {
      if (typeof pm.loadManifests === 'function') {
        await pm.loadManifests();
      }
    } catch { /* Best-effort manifest refresh */ }

    const enabledSet = pm.enabledPlugins instanceof Set ? pm.enabledPlugins : null;
    const loadedMap = pm.plugins && typeof pm.plugins === 'object' ? pm.plugins : null;
    const manifests = pm.manifests || {};
    const changedSet = tracker?.changedPluginIds instanceof Set ? tracker.changedPluginIds : new Set();

    const isPluginRunning = id => (loadedMap ? Boolean(loadedMap[id]) : Boolean(enabledSet?.has(id)));
    const startPluginLive = async id => {
      if (typeof pm.enablePlugin === 'function') {
        await pm.enablePlugin(id);
      }
      if (loadedMap && !loadedMap[id] && typeof pm.loadPlugin === 'function') {
        await pm.loadPlugin(id);
      }
      enabledSet?.add(id);
    };

    if (Array.isArray(desiredIds)) {
      const desiredSet = new Set(desiredIds);
      desiredSet.add(selfId);

      // 1. Live-disable plugins turned OFF on another device (never disable self!)
      if (enabledSet) {
        for (const id of Array.from(enabledSet)) {
          if (id === selfId || desiredSet.has(id)) continue;
          try {
            if (typeof pm.disablePlugin === 'function') {
              await pm.disablePlugin(id);
            }
            enabledSet.delete(id);
            summary.disabled.push(id);
          } catch (err) {
            this.addSyncLog('error', `Failed to disable plugin "${id}": ${err?.message || err}`);
            summary.failed.push(id);
          }
        }
      }

      // 2. Live-enable newly synced/enabled plugins (checking real running state, respecting isDesktopOnly on mobile!)
      for (const id of desiredIds) {
        if (id === selfId) continue;
        const manifest = manifests[id];
        if (!manifest) continue;
        if (Platform.isMobile && manifest.isDesktopOnly) {
          // Preserve in enabledPlugins set so Mobile will not strip Desktop's plugin on later saveConfig, without loading it
          enabledSet?.add(id);
          continue;
        }
        const running = isPluginRunning(id);
        if (!running) {
          try {
            await startPluginLive(id);
            summary.enabled.push(id);
          } catch (err) {
            this.addSyncLog('error', `Failed to enable plugin "${id}": ${err?.message || err}`);
            summary.failed.push(id);
          }
        } else if (changedSet.has(id)) {
          try {
            if (typeof pm.disablePlugin === 'function') await pm.disablePlugin(id);
            await startPluginLive(id);
            summary.reloaded.push(id);
          } catch (err) {
            this.addSyncLog('error', `Failed to reload plugin "${id}": ${err?.message || err}`);
            summary.failed.push(id);
          }
        }
      }
    } else if (changedSet.size) {
      for (const id of changedSet) {
        if (id === selfId) continue;
        const manifest = manifests[id];
        if (!manifest || (Platform.isMobile && manifest.isDesktopOnly)) continue;
        if (isPluginRunning(id)) {
          try {
            if (typeof pm.disablePlugin === 'function') await pm.disablePlugin(id);
            await startPluginLive(id);
            summary.reloaded.push(id);
          } catch (err) {
            this.addSyncLog('error', `Failed to reload plugin "${id}": ${err?.message || err}`);
            summary.failed.push(id);
          }
        }
      }
    }

    // 3. Remove local plugin folders that were uninstalled (trashed) on another device!
    if (scope && this.api && Array.isArray(desiredIds)) {
      const desiredSet = new Set(desiredIds);
      desiredSet.add(selfId);
      const candidateUninstallIds = new Set(trashedIds);
      if (forceReconcile || tracker?.communityPluginsChanged) {
        const prefix = `${cfgDir}/plugins/`;
        for (const entry of this.tracked) {
          if (entry.account !== this.account || entry.scopeId !== scope.folder.id || entry.detached) continue;
          if (!entry.path.startsWith(prefix)) continue;
          const pid = pluginIdFromConfigPath(entry.path, cfgDir);
          if (pid && !desiredSet.has(pid) && pid.toLowerCase() !== selfId.toLowerCase()) {
            candidateUninstallIds.add(pid);
          }
        }
      }
      for (const id of candidateUninstallIds) {
        if (id.toLowerCase() === selfId.toLowerCase() || desiredSet.has(id)) continue;
        const pluginRel = `${cfgDir}/plugins/${id}`;
        let stillOnDrive = true;
        if (trashedIds.has(id)) {
          stillOnDrive = false;
        } else if (typeof this.api.resolveFolderPath === 'function') {
          try {
            this.cloudFolderCache.delete(pluginRel);
            this.clearNegativeCloudFolderCache(`${cfgDir}/plugins`);
            const fid = await this.api.resolveFolderPath(scope.folder, pluginRel, this.cloudFolderCache, this.cloudFolderPending, this.controller.signal);
            stillOnDrive = Boolean(fid);
          } catch {
            stillOnDrive = true;
          }
        }
        if (stillOnDrive) continue;
        try {
          if (isPluginRunning(id) && typeof pm.disablePlugin === 'function') {
            await pm.disablePlugin(id);
            enabledSet?.delete(id);
            if (!summary.disabled.includes(id)) summary.disabled.push(id);
          }
          this.detachPluginTrackedRecords(scope, id);
          if (await this.removeLocalConfigFolder(pluginRel)) {
            summary.uninstalled.push(id);
            this.addSyncLog('update', `Uninstalled plugin "${id}" (removed on another device)`);
          }
        } catch (err) {
          this.addSyncLog('error', `Failed to remove uninstalled plugin "${id}": ${err?.message || err}`);
          summary.failed.push(id);
        }
      }
      if (summary.uninstalled.length && typeof pm.loadManifests === 'function') {
        try { await pm.loadManifests(); } catch { /* Best effort */ }
      }
    }

    if (summary.downloaded.length || summary.enabled.length || summary.disabled.length || summary.uninstalled.length || summary.reloaded.length) {
      const msgParts = [];
      if (summary.downloaded.length) msgParts.push(`installed ${summary.downloaded.join(', ')}`);
      if (summary.enabled.length) msgParts.push(`enabled ${summary.enabled.join(', ')}`);
      if (summary.disabled.length) msgParts.push(`disabled ${summary.disabled.join(', ')}`);
      if (summary.uninstalled.length) msgParts.push(`uninstalled ${summary.uninstalled.join(', ')}`);
      if (summary.reloaded.length) msgParts.push(`reloaded ${summary.reloaded.join(', ')}`);
      this.addSyncLog('ok', `Live-synced plugins: ${msgParts.join('; ')}`);
    }
    return summary;
  }

  formatPluginApplyNotice(tracker, applied) {
    const parts = [];
    if (applied.downloaded?.length) parts.push(`installed ${applied.downloaded.join(', ')}`);
    if (applied.enabled?.length) parts.push(`enabled ${applied.enabled.join(', ')}`);
    if (applied.disabled?.length) parts.push(`disabled ${applied.disabled.join(', ')}`);
    if (applied.uninstalled?.length) parts.push(`uninstalled ${applied.uninstalled.join(', ')}`);
    if (applied.reloaded?.length) parts.push(`reloaded ${applied.reloaded.join(', ')}`);
    if (parts.length && !tracker.otherConfigChanged) {
      return `Plugins synced live (${parts.join('; ')}).`;
    }
    if (parts.length && tracker.otherConfigChanged) {
      return `Plugins synced live (${parts.join('; ')}); restart Obsidian for other setting changes.`;
    }
    if (applied.failed?.length) {
      return `Plugin sync encountered errors (${applied.failed.join(', ')}). Check Sync activity for details.`;
    }
    return `Synced ${tracker.configUpdated} plugin/setting file(s). Restart Obsidian to apply changes.`;
  }

  async openLocal(vaultPath) {
    if (this.isConfigPath(vaultPath)) {
      new Notice(`Config file stored at ${vaultPath}. Restart Obsidian to apply changes.`);
      return;
    }
    if (/\.db$/i.test(vaultPath)) {
      new Notice(`Database file synced at ${vaultPath}.`);
      return;
    }
    const file = this.app.vault.getAbstractFileByPath(vaultPath);
    if (file instanceof TFile) await this.app.workspace.getLeaf('tab').openFile(file);
  }

  // -------------------------------------------------------------------------
  // Cloud Catalog & On-Demand Attachment Download (Click PDF/Image in Note)
  // -------------------------------------------------------------------------

  clearCloudIndex() {
    this.cloudIndex = null;
    this.cloudFolderCache.clear();
    this.cloudFolderPending.clear();
    this.missingCloudCache.clear();
    if (this.cloudIndexSaveTimer !== null) {
      window.clearTimeout(this.cloudIndexSaveTimer);
      this.cloudIndexSaveTimer = null;
    }
    this.app.saveLocalStorage(CLOUD_INDEX, null);
  }

  scheduleSaveCloudIndex() {
    if (this.cloudIndexSaveTimer !== null) return;
    this.cloudIndexSaveTimer = window.setTimeout(() => {
      this.cloudIndexSaveTimer = null;
      if (this.cloudIndex) this.app.saveLocalStorage(CLOUD_INDEX, this.cloudIndex);
    }, 500);
  }

  saveCloudIndexFromScan(scope, cloud) {
    const byRel = {};
    for (const item of cloud.files) {
      const f = item.file;
      byRel[item.rel] = [f.id, f.resourceKey || '', Number(f.size || 0), f.md5Checksum || '', f.version || ''];
    }
    this.cloudIndex = { account: this.account, scopeId: scope.folder.id, byRel };
    this.cloudFolderCache = new Map(cloud.folderIds || []);
    if (this.cloudIndexSaveTimer !== null) {
      window.clearTimeout(this.cloudIndexSaveTimer);
      this.cloudIndexSaveTimer = null;
    }
    this.app.saveLocalStorage(CLOUD_INDEX, this.cloudIndex);
  }

  upsertCloudIndexEntry(scope, rel, file) {
    if (!scope || !rel || !file?.id) return;
    if (!this.cloudIndex || this.cloudIndex.account !== this.account || this.cloudIndex.scopeId !== scope.folder.id) {
      this.cloudIndex = { account: this.account, scopeId: scope.folder.id, byRel: {} };
    }
    this.cloudIndex.byRel[rel] = [
      file.id,
      file.resourceKey || '',
      Number(file.size || 0),
      file.md5Checksum || '',
      file.version || '',
    ];
    this.scheduleSaveCloudIndex();
  }

  lookupCloudIndex(scope, relPath, fileName) {
    if (!this.cloudIndex || this.cloudIndex.account !== this.account || this.cloudIndex.scopeId !== scope.folder.id) {
      return null;
    }
    const byRel = this.cloudIndex.byRel || {};
    const toFileObj = (rel, row) => ({
      rel,
      file: {
        id: row[0],
        resourceKey: row[1] || '',
        size: String(row[2] || 0),
        md5Checksum: row[3] || '',
        version: row[4] || '',
        name: rel.split('/').pop(),
        capabilities: { canDownload: true, canEdit: true },
      },
    });
    if (relPath && byRel[relPath]) {
      return toFileObj(relPath, byRel[relPath]);
    }
    if (fileName) {
      const suffix = `/${fileName}`;
      for (const [rel, row] of Object.entries(byRel)) {
        if (rel === fileName || rel.endsWith(suffix)) {
          return toFileObj(rel, row);
        }
      }
    }
    return null;
  }

  async findCloudFileForOnDemand(scope, relPath, fileName, signal) {
    // Tier 1: Instant local cloud catalog (0 API calls)
    const indexed = this.lookupCloudIndex(scope, relPath, fileName);
    if (indexed) return indexed;

    // Tier 2: Direct path walk in Drive sync folder (deduplicated folder lookups)
    if (relPath && typeof this.api.findByRelPath === 'function') {
      const direct = await this.api.findByRelPath(scope.folder, relPath, this.cloudFolderCache, signal, this.cloudFolderPending);
      if (direct && !direct.trashed && isSyncableCloud(direct)) {
        this.upsertCloudIndexEntry(scope, relPath, direct);
        return { rel: relPath, file: direct };
      }
    }

    // Tier 3: Search by exact filename inside the sync folder (handles wikilinks or moved notes)
    if (fileName && typeof this.api.findFilesByName === 'function') {
      const candidates = await this.api.findFilesByName(fileName, signal);
      const metaCache = new Map();
      for (const cand of candidates) {
        if (cand.trashed || !isSyncableCloud(cand)) continue;
        const foundRel = await this.api.getRelPathInScope(cand, scope.folder, metaCache, signal);
        if (!foundRel || isHistoryRelPath(foundRel, this.settings.historyFolder)) continue;
        this.upsertCloudIndexEntry(scope, foundRel, cand);
        return { rel: foundRel, file: cand };
      }
    }

    return null;
  }

  installOnDemandLinkHook() {
    if (!this.app?.workspace || typeof this.app.workspace.openLinkText !== 'function') return;
    if (this._origOpenLinkText) return;
    const orig = this.app.workspace.openLinkText;
    this._origOpenLinkText = orig;
    this.app.workspace.openLinkText = (linktext, sourcePath, newLeaf, openViewState) =>
      this.handleOpenLinkText(orig, linktext, sourcePath, newLeaf, openViewState);
  }

  async openFileWithSubpath(file, subpath, newLeaf, openViewState) {
    const leaf = this.app.workspace.getLeaf(newLeaf);
    if (!leaf) return;
    const state = openViewState ? { ...openViewState } : {};
    if (subpath) {
      state.eState = { ...(state.eState || {}), subpath };
    }
    await leaf.openFile(file, state);
  }

  async handleOpenLinkText(origOpenLinkText, linktext, sourcePath, newLeaf, openViewState) {
    const workspace = this.app.workspace;
    const { rawPath, decodedPath, subpath } = parseLinkTarget(linktext);
    const effectiveSource = sourcePath || workspace.getActiveFile?.()?.path || '';

    // Fast pass-through for external links, notes, or disconnected state
    const scope = this.api ? this.scope() : null;
    if (!scope || !isOnDemandAttachmentPath(decodedPath)) {
      return origOpenLinkText.call(workspace, linktext, sourcePath, newLeaf, openViewState);
    }

    // Fast pass-through if attachment already exists locally
    const metaDest = this.app.metadataCache?.getFirstLinkpathDest?.(decodedPath, effectiveSource) ||
      (rawPath !== decodedPath ? this.app.metadataCache?.getFirstLinkpathDest?.(rawPath, effectiveSource) : null);
    if (metaDest instanceof TFile) {
      return origOpenLinkText.call(workspace, linktext, sourcePath, newLeaf, openViewState);
    }

    const { vaultPath, escaped, fileName } = resolveVaultLinkPath(decodedPath, effectiveSource);
    if (!escaped && vaultPath) {
      const directLocal = this.app.vault.getAbstractFileByPath(vaultPath);
      if (directLocal instanceof TFile) {
        return this.openFileWithSubpath(directLocal, subpath, newLeaf, openViewState);
      }
    }

    // Not found locally -> download on demand from Google Drive!
    const relPath = !escaped && vaultPath ? (toRelPath(scope.localRoot, vaultPath) || '') : '';
    const dedupKey = `${scope.folder.id}:${relPath || fileName}`;
    let task = this.onDemandDownloads.get(dedupKey);
    if (!task) {
      const loadingNotice = new Notice(`Locating "${fileName || decodedPath}" on Google Drive…`, 0);
      task = (async () => {
        try {
          const signal = this.controller.signal;
          const found = await this.findCloudFileForOnDemand(scope, relPath, fileName, signal);
          if (!found) {
            throw new DriveError(`Attachment not found in Google Drive sync folder: ${fileName || decodedPath}`);
          }
          const sz = Number(found.file.size || 0);
          loadingNotice.setMessage?.(
            `Downloading "${fileName || decodedPath}"${sz > 0 ? ` (${formatSize(sz)})` : ''}…`
          );
          // Run directly without waiting behind background sync queue!
          const record = await this.openOrTrack(found.file, found.rel, scope, signal, null, { fastLargeCheck: true });
          this.refreshViews();
          return record;
        } finally {
          loadingNotice.hide?.();
          this.onDemandDownloads.delete(dedupKey);
        }
      })();
      this.onDemandDownloads.set(dedupKey, task);
    }

    try {
      const record = await task;
      const downloaded = this.app.vault.getAbstractFileByPath(record.path);
      if (downloaded instanceof TFile) {
        await this.openFileWithSubpath(downloaded, subpath, newLeaf, openViewState);
      } else {
        await origOpenLinkText.call(workspace, `${record.path}${subpath}`, effectiveSource, newLeaf, openViewState);
      }
    } catch (error) {
      new Notice(error?.message || `Failed to download ${fileName || decodedPath}.`);
    }
  }

  isNoteStillOpen(notePath) {
    const leaves = this.app.workspace.getLeavesOfType?.('markdown') || [];
    if (!leaves.length) return this.app.workspace.getActiveFile?.()?.path === notePath;
    return leaves.some(leaf => leaf?.view?.file?.path === notePath);
  }

  refreshOpenNoteEmbeds(notePath, downloadedByPath, domOnly = false) {
    if (!downloadedByPath.size) return;
    const leaves = this.app.workspace.getLeavesOfType?.('markdown') || [];
    for (const leaf of leaves) {
      const view = leaf?.view;
      if (view?.file?.path !== notePath) continue;
      const mode = typeof view.getMode === 'function' ? view.getMode() : '';
      if (!domOnly && mode === 'preview' && typeof view.previewMode?.rerender === 'function') {
        try { view.previewMode.rerender(true); } catch { /* Best-effort rerender */ }
      }
      // Also hydrate any broken embed placeholders in place (Live Preview or Reading View) without scroll jump
      const rootEl = view.contentEl || view.containerEl;
      if (!rootEl || typeof rootEl.querySelectorAll !== 'function') continue;
      for (const embedEl of rootEl.querySelectorAll('.internal-embed')) {
        if (embedEl.querySelector?.('img')) continue;
        const srcAttr = embedEl.getAttribute?.('src') || embedEl.getAttribute?.('data-href') || '';
        if (!srcAttr) continue;
        const { decodedPath } = parseLinkTarget(srcAttr);
        if (!IMAGE_EXTENSIONS.test(decodedPath)) continue;
        const { vaultPath, fileName } = resolveVaultLinkPath(decodedPath, notePath);
        let tfile = downloadedByPath.get(vaultPath);
        if (!tfile && fileName) {
          for (const [p, f] of downloadedByPath.entries()) {
            if (p === fileName || p.endsWith(`/${fileName}`)) { tfile = f; break; }
          }
        }
        if (!(tfile instanceof TFile)) continue;
        const resourceUrl = this.app.vault.getResourcePath?.(tfile);
        if (!resourceUrl) continue;
        const alt = embedEl.getAttribute?.('alt') || tfile.name;
        embedEl.empty?.();
        embedEl.addClass?.('media-embed', 'image-embed', 'is-loaded');
        embedEl.removeClass?.('is-unresolved');
        embedEl.createEl?.('img', { attr: { src: resourceUrl, alt } });
      }
    }
  }

  async resolveEmbeddedImagesBatch(scope, missingItems, signal) {
    const resolved = new Map();
    const byFolder = new Map();

    for (const item of missingItems) {
      const key = item.relPath || item.fileName;
      const indexed = this.lookupCloudIndex(scope, item.relPath, item.fileName);
      if (indexed) {
        resolved.set(key, indexed);
        continue;
      }
      if (item.relPath && item.relPath.includes('/')) {
        const slash = item.relPath.lastIndexOf('/');
        const folderRel = item.relPath.slice(0, slash);
        const name = item.relPath.slice(slash + 1);
        if (!byFolder.has(folderRel)) byFolder.set(folderRel, []);
        byFolder.get(folderRel).push({ key, relPath: item.relPath, name });
      }
    }

    // Batch-query each shared folder ONCE instead of N separate round-trips!
    if (byFolder.size && typeof this.api.resolveFolderPath === 'function' && typeof this.api.findChildrenBatch === 'function') {
      await Promise.all(Array.from(byFolder.entries()).map(async ([folderRel, entries]) => {
        try {
          const folderId = await this.api.resolveFolderPath(scope.folder, folderRel, this.cloudFolderCache, this.cloudFolderPending, signal);
          if (!folderId) return;
          const foundMap = await this.api.findChildrenBatch(folderId, entries.map(e => e.name), signal);
          for (const entry of entries) {
            const f = foundMap.get(entry.name);
            if (f && !f.trashed && isSyncableCloud(f)) {
              this.upsertCloudIndexEntry(scope, entry.relPath, f);
              resolved.set(entry.key, { rel: entry.relPath, file: f });
            }
          }
        } catch { /* Fall back per-item below */ }
      }));
    }

    return resolved;
  }

  async downloadEmbeddedImage(scope, relPath, fileName, signal, preResolved = null) {
    const cacheKey = `${scope.folder.id}:${relPath || fileName}`;
    const missingTs = this.missingCloudCache.get(cacheKey);
    if (missingTs && Date.now() - missingTs < MISSING_CACHE_TTL_MS) return null;

    let task = this.onDemandDownloads.get(cacheKey);
    if (!task) {
      task = (async () => {
        try {
          const found = preResolved || await this.findCloudFileForOnDemand(scope, relPath, fileName, signal);
          if (!found) {
            this.missingCloudCache.set(cacheKey, Date.now());
            return null;
          }
          if (Number(found.file.size) > AUTO_IMAGE_MAX_BYTES) return null;
          const fileMeta = found.file.md5Checksum || found.file.version
            ? found.file
            : (await this.api.info(found.file, signal)).file;
          if (fileMeta.trashed || !isSyncableCloud(fileMeta) || Number(fileMeta.size) > AUTO_IMAGE_MAX_BYTES) {
            return null;
          }
          const bytes = await this.api.download(fileMeta, signal, { fastLargeCheck: true });
          // Commit directly without blocking behind the background sync queue!
          return await this.openOrTrack(fileMeta, found.rel, scope, signal, bytes, {
            fastLargeCheck: true,
            deferSaveTracked: true,
          });
        } finally {
          this.onDemandDownloads.delete(cacheKey);
        }
      })();
      this.onDemandDownloads.set(cacheKey, task);
    }
    return task;
  }

  async hydrateNoteImages(noteFile) {
    if (!(noteFile instanceof TFile) || noteFile.extension !== 'md') return;
    if (this.settings.autoLoadImages === false) return;
    if (!this.api) return;
    const scope = this.scope();
    if (!scope) return;
    if (this.noteHydrations.has(noteFile.path)) return this.noteHydrations.get(noteFile.path);

    const run = (async () => {
      try {
        const text = typeof this.app.vault.cachedRead === 'function'
          ? await this.app.vault.cachedRead(noteFile)
          : utf8Decode(new Uint8Array(await this.app.vault.readBinary(noteFile)));
        const imageLinks = extractEmbeddedImagePaths(text);
        if (!imageLinks.length) return;

        const missing = [];
        const seenKeys = new Set();
        for (const decodedPath of imageLinks) {
          const metaDest = this.app.metadataCache?.getFirstLinkpathDest?.(decodedPath, noteFile.path);
          if (metaDest instanceof TFile) continue;
          const { vaultPath, escaped, fileName } = resolveVaultLinkPath(decodedPath, noteFile.path);
          if (!escaped && vaultPath && this.app.vault.getAbstractFileByPath(vaultPath) instanceof TFile) continue;
          const relPath = !escaped && vaultPath ? (toRelPath(scope.localRoot, vaultPath) || '') : '';
          const indexed = this.lookupCloudIndex(scope, relPath, fileName);
          if (indexed && this.app.vault.getAbstractFileByPath(toVaultPath(scope.localRoot, indexed.rel)) instanceof TFile) continue;
          const key = relPath || fileName;
          if (!key || seenKeys.has(key)) continue;
          const missingTs = this.missingCloudCache.get(`${scope.folder.id}:${key}`);
          if (missingTs && Date.now() - missingTs < MISSING_CACHE_TTL_MS) continue;
          seenKeys.add(key);
          missing.push({ key, relPath, fileName });
        }

        if (!missing.length) return;
        const signal = this.controller.signal;
        const total = missing.length;
        const notice = new Notice(
          total === 1
            ? `Loading image "${missing[0].fileName}"…`
            : `Loading images (0/${total})…`,
          0
        );
        const downloadedByPath = new Map();
        let finished = 0;
        let nextIdx = 0;

        try {
          const preResolvedMap = await this.resolveEmbeddedImagesBatch(scope, missing, signal);

          const worker = async () => {
            while (nextIdx < total) {
              if (signal.aborted || this.scope() !== scope || !this.isNoteStillOpen(noteFile.path)) return;
              const item = missing[nextIdx++];
              try {
                const record = await this.downloadEmbeddedImage(
                  scope,
                  item.relPath,
                  item.fileName,
                  signal,
                  preResolvedMap.get(item.key) || null
                );
                if (record?.path) {
                  const tfile = this.app.vault.getAbstractFileByPath(record.path);
                  if (tfile instanceof TFile) {
                    downloadedByPath.set(tfile.path, tfile);
                    // Progressive in-place pop-in as each individual image arrives!
                    this.refreshOpenNoteEmbeds(noteFile.path, new Map([[tfile.path, tfile]]), true);
                  }
                }
              } catch { /* Individual missing image is non-fatal */ }
              finished++;
              if (total > 1) notice.setMessage?.(`Loading images (${finished}/${total})…`);
            }
          };

          const poolSize = Math.min(Math.max(AUTO_IMAGE_CONCURRENCY, this.downloadConcurrency()), total);
          await Promise.all(Array.from({ length: poolSize }, () => worker()));
        } finally {
          notice.hide?.();
        }

        if (downloadedByPath.size) {
          this.saveTracked();
          this.refreshOpenNoteEmbeds(noteFile.path, downloadedByPath, false);
          window.setTimeout(() => {
            if (!signal.aborted && this.isNoteStillOpen(noteFile.path)) {
              this.refreshOpenNoteEmbeds(noteFile.path, downloadedByPath, true);
            }
          }, 120);
          this.refreshViews();
        }
      } catch { /* Non-fatal background hydration */ }
    })().finally(() => {
      this.noteHydrations.delete(noteFile.path);
    });

    this.noteHydrations.set(noteFile.path, run);
    return run;
  }

  // -------------------------------------------------------------------------
  // History Backup (_history/) Before Cloud Overwrite
  // -------------------------------------------------------------------------

  async backupLocalNoteToHistory(localFile, currentText, scope) {
    if (!this.settings.keepHistory || localFile.extension !== 'md') return;
    const histRoot = toVaultPath(scope.localRoot, cleanLocalRoot(this.settings.historyFolder) || '_history');
    const rel = toRelPath(scope.localRoot, localFile.path) || localFile.name;
    const flatName = localName(rel.replace(/\//g, '__'));
    const stamped = `${formatTimestamp()}_${flatName}`;
    await ensureFolders(this.app.vault, histRoot);
    let target = normalizePath(`${histRoot}/${stamped}`);
    for (let i = 2; this.app.vault.getAbstractFileByPath(target); i++) {
      target = insertSuffix(normalizePath(`${histRoot}/${stamped}`), `(${i})`);
    }
    this.markSelfWriting(target);
    await this.app.vault.createBinary(target, toArrayBuffer(utf8Encode(currentText)));
    this.markSelfWriting(target);
  }

  // -------------------------------------------------------------------------
  // Bidirectional Sync Primitives
  // -------------------------------------------------------------------------

  async ensureRemoteFolderPath(folderIdsCache, folderRel, signal, pendingMap = null) {
    const clean = cleanLocalRoot(folderRel);
    if (!clean) return folderIdsCache.get('');
    if (folderIdsCache.has(clean)) return folderIdsCache.get(clean);
    const parts = clean.split('/');
    let curRel = '';
    let parentId = folderIdsCache.get('');
    for (const seg of parts) {
      curRel = curRel ? `${curRel}/${seg}` : seg;
      if (folderIdsCache.has(curRel)) {
        parentId = folderIdsCache.get(curRel);
        continue;
      }
      if (pendingMap?.has(curRel)) {
        parentId = await pendingMap.get(curRel);
        continue;
      }
      const creating = this.api.createFolder(parentId, seg, signal).then(created => {
        folderIdsCache.set(curRel, created.id);
        return created.id;
      });
      if (pendingMap) pendingMap.set(curRel, creating);
      try {
        parentId = await creating;
      } finally {
        if (pendingMap?.get(curRel) === creating) pendingMap.delete(curRel);
      }
    }
    return parentId;
  }

  async uploadNewLocal(localFile, relPath, scope, folderIdsCache, signal, remoteFolderPending = null) {
    this.requireScope(scope);
    if (localFile.stat?.size > maxBytes()) {
      throw new DriveError(`Local file exceeds ${maxBytesLabel()}: ${localFile.path}`);
    }
    const bytes = await this.readLocalBytes(localFile);
    if (bytes.byteLength > maxBytes()) {
      throw new DriveError(`Local file exceeds ${maxBytesLabel()}: ${localFile.path}`);
    }
    const localHash = sum(bytes);
    const slash = relPath.lastIndexOf('/');
    const folderRel = slash >= 0 ? relPath.slice(0, slash) : '';
    const fileName = slash >= 0 ? relPath.slice(slash + 1) : relPath;
    const parentId = await this.ensureRemoteFolderPath(folderIdsCache, folderRel, signal, remoteFolderPending);
    this.requireScope(scope);
    const created = await this.api.createFile(parentId, fileName, bytes, signal);
    const record = {
      account: this.account,
      id: created.id,
      resourceKey: created.resourceKey || '',
      path: localFile.path,
      scopeId: scope.folder.id,
      localHash,
      localMtime: localFile.stat?.mtime || 0,
      localSize: localFile.stat?.size ?? bytes.byteLength,
      driveRevision: signature(created),
      pending: false,
      detached: false,
      conflict: null,
    };
    this.tracked.push(record);
    this.saveTracked();
    this.addSyncLog('upload', `Uploaded new file: ${localFile.path}`);
    return record;
  }

  async alignExistingPair(localFile, cloudFile, scope, signal) {
    this.requireScope(scope);
    const existingById = this.record(cloudFile.id);
    if (existingById && !existingById.detached && existingById.path === localFile.path && existingById.scopeId === scope.folder.id) {
      return this.syncOne(existingById, scope, cloudFile, signal);
    }
    const localBytes = await this.readLocalBytes(localFile);
    const localHash = sum(localBytes);
    let remoteHash = cloudFile.md5Checksum || '';
    let remoteBytes = null;
    if (!remoteHash) {
      remoteBytes = await this.api.download(cloudFile, signal);
      remoteHash = sum(remoteBytes);
    }
    const record = existingById || {};
    Object.assign(record, {
      account: this.account,
      id: cloudFile.id,
      resourceKey: cloudFile.resourceKey || '',
      path: localFile.path,
      scopeId: scope.folder.id,
      localHash,
      localMtime: localFile.stat?.mtime || 0,
      localSize: localFile.stat?.size ?? localBytes.byteLength,
      driveRevision: signature(cloudFile),
      pending: false,
      detached: false,
      conflict: null,
    });
    if (!existingById) this.tracked.push(record);

    if (localHash === remoteHash) {
      if (isCommunityPluginsRelPath(localFile.path, this.configDir())) {
        record.lastPluginIds = parsePluginIdList(localBytes) || record.lastPluginIds;
      }
      return 'aligned';
    }
    if (!remoteBytes) remoteBytes = await this.api.download(cloudFile, signal);
    if (isCommunityPluginsRelPath(localFile.path, this.configDir())) {
      const mergedState = await this.tryMergeCommunityPlugins(record, localFile, localBytes, cloudFile, remoteBytes, scope, signal);
      if (mergedState) return mergedState;
    }
    await this.preserveConflict(record, cloudFile, remoteBytes);
    return 'conflict';
  }

  async tryMergeCommunityPlugins(record, localFile, localBytes, cloudFile, remoteBytes, scope, signal) {
    const merged = mergeCommunityPluginsBytes(localBytes, remoteBytes, record?.lastPluginIds, this.recentUninstalledPlugins);
    if (!merged) return null;
    const localHash = sum(localBytes);
    const remoteHash = sum(remoteBytes);
    const mergedHash = sum(merged.bytes);
    const localChangedByMerge = mergedHash !== localHash;

    if (localChangedByMerge) {
      await this.app.vault.adapter.writeBinary(localFile.path, toArrayBuffer(merged.bytes));
    }

    let finalCloud = cloudFile;
    if (mergedHash !== remoteHash) {
      const latest = await this.api.info(record, signal);
      if (!latest.file.trashed && latest.file.capabilities?.canEdit !== false && await this.inScope(latest.file, scope, signal)) {
        finalCloud = await this.api.upload(latest.file, latest.etag, merged.bytes, signal);
      }
    }

    const refreshedLocal = await this.getLocalEntry(localFile.path);
    record.lastPluginIds = merged.ids;
    this.accept(record, finalCloud, mergedHash, refreshedLocal || localFile);
    this.addSyncLog('update', `Auto-merged community-plugins.json (${merged.ids.length} plugins enabled)`);
    return localChangedByMerge ? 'pulled' : 'pushed';
  }

  async openOrTrack(requested, relPath, scope, signal, prefetchedBytes = null, options = {}) {
    this.requireScope(scope);
    const existing = this.record(requested.id);
    let local;
    if (existing && !existing.detached) {
      const candidate = await this.getLocalEntry(existing.path);
      if (candidate && await this.confirmDownload(existing, candidate)) {
        if (existing.scopeId === scope.folder.id) return existing;
        local = candidate;
      }
    }
    const file = requested.md5Checksum || requested.version ? requested : (await this.api.info(requested, signal)).file;
    if (file.trashed || !this.isSyncableCloudEntry(file, relPath)) {
      throw new DriveError('This file cannot be synced into Obsidian. Open it in Google Drive web instead.');
    }
    if (local) {
      existing.scopeId = scope.folder.id;
      this.saveTracked();
      return existing;
    }
    const runDownload = () => this.api.download(file, signal, { fastLargeCheck: Boolean(options.fastLargeCheck) });
    const bytes = prefetchedBytes
      ? toUint8(prefetchedBytes)
      : (Number(file.size || 0) > LARGE_FILE_SEMAPHORE_BYTES && this.largeDownloadGate
        ? await this.largeDownloadGate.run(runDownload)
        : await runDownload());
    this.requireScope(scope);

    // Reuse Drive's already-verified md5Checksum instead of re-hashing the whole buffer!
    const localHash = file.md5Checksum ? file.md5Checksum : sum(bytes);

    const isCfg = isConfigRelPath(relPath, this.configDir());
    let basePath;
    if (isCfg) {
      basePath = normalizePath(relPath);
    } else {
      const safeSegments = relPath.split('/').filter(Boolean).map(localName);
      basePath = toVaultPath(scope.localRoot, safeSegments.join('/'));
    }
    this.requireScope(scope);

    let destPath = basePath;
    let suffix = '';
    let suffixIdx = 0;
    while (true) {
      const taken = this.inflightDownloadPaths.has(destPath) ||
        this.tracked.some(entry => entry !== existing && !entry.detached && entry.path === destPath) ||
        await this.localPathExists(destPath);
      if (!taken && !this.inflightDownloadPaths.has(destPath)) {
        this.inflightDownloadPaths.add(destPath);
        break;
      }
      if (!suffix) suffix = (await sha256Hex(`${this.account}/${file.id}`)).slice(0, 10);
      destPath = insertSuffix(basePath, `[${suffix}${suffixIdx ? `-${suffixIdx}` : ''}]`);
      suffixIdx++;
    }

    try {
      const record = existing || {};
      Object.assign(record, {
        account: this.account,
        id: file.id,
        resourceKey: file.resourceKey || requested.resourceKey || '',
        path: destPath,
        scopeId: scope.folder.id,
        localHash,
        localMtime: 0,
        localSize: bytes.byteLength,
        driveRevision: signature(file),
        pending: true,
        detached: false,
        conflict: null,
      });
      if (!existing) this.tracked.push(record);
      if (options.deferSaveTracked) this.trackedDirty = true;
      else this.saveTracked();
      const createdFile = await this.createLocalFile(destPath, bytes, isCfg);
      record.pending = false;
      record.localMtime = createdFile.stat?.mtime || 0;
      record.localSize = createdFile.stat?.size ?? bytes.byteLength;
      if (options.deferSaveTracked) this.trackedDirty = true;
      else this.saveTracked();
      this.addSyncLog('download', `Downloaded file: ${destPath}`);
      return record;
    } finally {
      this.inflightDownloadPaths.delete(destPath);
    }
  }

  async confirmDownload(record, file) {
    if (!record.pending) return true;
    const bytes = await this.readLocalBytes(file);
    if (sum(bytes) !== record.localHash) return false;
    record.pending = false;
    record.localMtime = file.stat?.mtime || 0;
    record.localSize = file.stat?.size ?? bytes.byteLength;
    this.saveTracked();
    return true;
  }

  async preserveConflict(record, file, bytes) {
    const u8 = toUint8(bytes);
    const remote = signature(file);
    if (record.conflict?.revision === remote && await this.localPathExists(record.conflict.path)) return;
    const checksum = sum(u8);
    const label = checksum.slice(0, 8);
    const isCfg = this.isConfigPath(record.path);
    let conflictPath = insertSuffix(record.path, `[Drive Conflict ${label}]`);
    for (let i = 2; await this.localPathExists(conflictPath); i++) {
      const copy = await this.getLocalEntry(conflictPath);
      if (copy && sum(await this.readLocalBytes(copy)) === checksum) break;
      conflictPath = insertSuffix(record.path, `[Drive Conflict ${label}-${i}]`);
    }
    if (!await this.localPathExists(conflictPath)) {
      await this.createLocalFile(conflictPath, u8, isCfg);
    }
    record.conflict = { path: conflictPath, revision: remote };
    this.saveTracked();
    this.addSyncLog('conflict', `Conflict preserved (${conflictPath}): ${record.path}`);
  }

  async replaceLocal(local, beforeHash, bytes, scope) {
    const vault = this.app.vault;
    const u8 = toUint8(bytes);
    this.controller.signal.throwIfAborted();
    if (local.isConfig) {
      if (sum(await this.readLocalBytes(local)) !== beforeHash) return false;
      await vault.adapter.writeBinary(local.path, toArrayBuffer(u8));
      return true;
    }
    if (local.extension !== 'md') {
      if (sum(await this.readLocalBytes(local)) !== beforeHash) return false;
      this.markSelfWriting(local.path);
      await vault.modifyBinary(local, toArrayBuffer(u8));
      this.markSelfWriting(local.path);
      return true;
    }
    const text = utf8DecodeStrict(u8);
    if (text === null) throw new DriveError('Remote Markdown file is not valid UTF-8.');
    let previousText = null;
    let replaced = false;
    this.markSelfWriting(local.path);
    await vault.process(local, current => {
      if (sum(utf8Encode(current)) !== beforeHash) return current;
      previousText = current;
      replaced = true;
      return text;
    });
    if (replaced) this.markSelfWriting(local.path);
    if (replaced && previousText !== null && previousText !== text) {
      try {
        await this.backupLocalNoteToHistory(local, previousText, scope);
      } catch { /* Non-fatal */ }
    }
    return replaced;
  }

  accept(record, file, localHash, localFile) {
    record.localHash = localHash;
    record.driveRevision = signature(file);
    record.conflict = null;
    if (localFile?.stat) {
      record.localMtime = localFile.stat.mtime || 0;
      record.localSize = localFile.stat.size ?? record.localSize;
    }
    this.saveTracked();
  }

  async push(record, beforeRevision, local, bytes, scope, signal) {
    const u8 = toUint8(bytes);
    const latest = await this.api.info(record, signal);
    if (latest.file.trashed || latest.file.capabilities?.canEdit === false || !await this.inScope(latest.file, scope, signal)) {
      throw new DriveError('Cannot update this cloud file in the current sync folder.');
    }
    const myHash = sum(u8);
    if (latest.file.md5Checksum === myHash) return latest.file;
    if (signature(latest.file) !== beforeRevision || record.detached || local.path !== record.path ||
        sum(await this.readLocalBytes(local)) !== myHash) {
      throw new DriveError('File changed during sync. Please sync again.', 412);
    }
    this.requireScope(scope);
    return this.api.upload(latest.file, latest.etag, u8, signal);
  }

  async syncOne(record, scope, prefetchedCloud = null, signal = null) {
    this.requireScope(scope);
    if (!this.settings.syncConfig && this.isConfigPath(record.path)) return 'clean';
    const local = await this.getLocalEntry(record.path);
    if (record.detached || !local || !await this.confirmDownload(record, local)) return 'missing';

    const statUnchanged = Boolean(
      record.localMtime &&
      local.stat?.mtime === record.localMtime &&
      local.stat?.size === record.localSize
    );
    if (prefetchedCloud && !record.conflict && statUnchanged && signature(prefetchedCloud) === record.driveRevision) {
      return 'clean';
    }

    let file = prefetchedCloud;
    if (!file) {
      try {
        ({ file } = await this.api.info(record, signal));
      } catch (error) {
        if (error.status === 404) return 'missing';
        throw error;
      }
    }
    if (file.trashed || file.capabilities?.canDownload === false || record.detached) return 'missing';
    if (!prefetchedCloud && !await this.inScope(file, scope, signal)) return 'missing';

    const driveRevision = signature(file);
    const cloudChanged = driveRevision !== record.driveRevision;
    if (!cloudChanged && !record.conflict && statUnchanged) return 'clean';

    const limit = maxBytes();
    if (local.stat?.size > limit) throw new DriveError(`Local file exceeds ${maxBytesLabel()}.`);
    const bytes = await this.readLocalBytes(local);
    if (bytes.byteLength > limit) throw new DriveError(`Local file exceeds ${maxBytesLabel()}.`);
    const localHash = sum(bytes);

    if (localHash === file.md5Checksum) {
      if (record.conflict || localHash !== record.localHash || driveRevision !== record.driveRevision || !statUnchanged) {
        this.accept(record, file, localHash, local);
      }
      return 'clean';
    }

    const localChanged = localHash !== record.localHash;
    if (!cloudChanged && !localChanged && !record.conflict) {
      if (!statUnchanged) this.accept(record, file, localHash, local);
      return 'clean';
    }

    if (cloudChanged || record.conflict) {
      const isCommunityList = isCommunityPluginsRelPath(record.path, this.configDir());
      if (!isCommunityList && record.conflict?.revision === driveRevision && await this.localPathExists(record.conflict.path)) {
        return 'conflict';
      }
      const remote = await this.api.download(file, signal);
      this.requireScope(scope);
      if (record.detached || local.path !== record.path) return 'missing';
      const remoteHash = sum(remote);
      if (remoteHash === localHash) {
        this.accept(record, file, localHash, local);
        return 'clean';
      }
      if (localChanged || record.conflict) {
        if (isCommunityList) {
          const mergedState = await this.tryMergeCommunityPlugins(record, local, bytes, file, remote, scope, signal);
          if (mergedState) return mergedState;
        }
        await this.preserveConflict(record, file, remote);
        return 'conflict';
      }
      if (!await this.replaceLocal(local, localHash, remote, scope)) {
        await this.preserveConflict(record, file, remote);
        return 'conflict';
      }
      const refreshedLocal = await this.getLocalEntry(record.path);
      if (isCommunityList) {
        record.lastPluginIds = parsePluginIdList(remote) || record.lastPluginIds;
      }
      this.accept(record, file, remoteHash, refreshedLocal || local);
      this.addSyncLog('update', `Pulled cloud update: ${record.path}`);
      return 'pulled';
    }

    const updated = await this.push(record, driveRevision, local, bytes, scope, signal);
    if (isCommunityPluginsRelPath(record.path, this.configDir())) {
      record.lastPluginIds = parsePluginIdList(bytes) || record.lastPluginIds;
    }
    this.accept(record, updated, localHash, local);
    this.addSyncLog('upload', `Pushed local update: ${record.path}`);
    return 'pushed';
  }

  async deleteLocalConflictCopy(conflictPath) {
    if (!conflictPath || !CONFLICT_MARKER.test(conflictPath)) return false;
    try {
      if (this.isConfigPath(conflictPath)) {
        const adapter = this.app.vault.adapter;
        if (adapter?.exists && adapter?.remove && await adapter.exists(conflictPath)) {
          await adapter.remove(conflictPath);
          return true;
        }
        return false;
      }
      const existing = this.app.vault.getAbstractFileByPath(conflictPath);
      if (existing instanceof TFile) {
        if (typeof this.app.vault.trash === 'function') {
          await this.app.vault.trash(existing, true);
        } else {
          await this.app.vault.delete(existing);
        }
        return true;
      }
      const adapter = this.app.vault.adapter;
      if (adapter?.exists && adapter?.remove && await adapter.exists(conflictPath)) {
        await adapter.remove(conflictPath);
        return true;
      }
    } catch { /* Non-fatal cleanup failure */ }
    return false;
  }

  refreshConflictStateAfterResolve(scope) {
    if (!scope) return;
    const remaining = this.getConflicts(scope).length;
    if (remaining === 0) {
      if (this.syncState === 'conflict') this.syncState = 'synced';
      if (/conflict/i.test(this.syncStatus || '')) this.syncStatus = 'All conflicts resolved';
    } else {
      this.syncState = 'conflict';
      this.syncStatus = `${remaining} conflict${remaining > 1 ? 's' : ''} remaining`;
    }
  }

  async readConflictComparison(record) {
    if (!record?.conflict) throw new DriveError('No active conflict found for this file.');
    const isConfig = this.isConfigPath(record.path);
    const localEntry = await this.getLocalEntry(record.path);
    const localBytes = localEntry ? await this.readLocalBytes(localEntry) : null;

    let conflictEntry = record.conflict.path ? await this.getLocalEntry(record.conflict.path) : null;
    let cloudBytes = conflictEntry ? await this.readLocalBytes(conflictEntry) : null;
    let fetchedFromDrive = false;

    if (!cloudBytes && this.api) {
      const { file } = await this.api.info(record, this.controller.signal);
      if (!file.trashed && file.capabilities?.canDownload !== false) {
        cloudBytes = await this.api.download(file, this.controller.signal);
        fetchedFromDrive = true;
      }
    }

    const localHash = localBytes ? sum(localBytes) : '';
    const cloudHash = cloudBytes ? sum(cloudBytes) : '';
    const identical = Boolean(localBytes && cloudBytes && localHash === cloudHash);

    const localText = localBytes ? tryDecodeDiffableText(record.path, localBytes) : (localEntry ? null : '');
    const cloudText = cloudBytes ? tryDecodeDiffableText(record.path, cloudBytes) : null;
    const isText = localText !== null && cloudText !== null;
    const diff = isText ? computeLineDiffHunks(localText, cloudText, 2) : null;

    return {
      isConfig,
      localEntry,
      conflictEntry,
      localBytes,
      cloudBytes,
      localHash,
      cloudHash,
      identical,
      localText,
      cloudText,
      isText,
      diff,
      fetchedFromDrive,
    };
  }

  async resolveConflict(record, options = {}) {
    const { deleteConflictCopy = true } = options;
    const scope = this.scope();
    if (!record.conflict || this.record(record.id) !== record || !scope || record.scopeId !== scope.folder.id) {
      throw new DriveError('This file is not in the current sync folder.');
    }
    const local = await this.getLocalEntry(record.path);
    if (!local || record.detached) throw new DriveError('Local file not found.');
    const bytes = await this.readLocalBytes(local);
    if (bytes.byteLength > maxBytes()) throw new DriveError(`Local file exceeds ${maxBytesLabel()}.`);
    const conflictPath = record.conflict.path;
    const updated = await this.push(record, record.conflict.revision, local, bytes, scope, this.controller.signal);
    this.accept(record, updated, sum(bytes), local);
    if (deleteConflictCopy && conflictPath && conflictPath !== record.path) {
      await this.deleteLocalConflictCopy(conflictPath);
    }
    this.refreshConflictStateAfterResolve(scope);
    this.addSyncLog('ok', `Resolved conflict (kept local -> uploaded): ${record.path}`);
    this.refreshViews();
  }

  async resolveConflictUseCloud(record, options = {}) {
    const { deleteConflictCopy = true } = options;
    const scope = this.scope();
    if (!record.conflict || this.record(record.id) !== record || !scope || record.scopeId !== scope.folder.id) {
      throw new DriveError('This file is not in the current sync folder.');
    }
    const signal = this.controller.signal;
    const conflictPath = record.conflict.path;
    const expectedRevision = record.conflict.revision;

    const { file } = await this.api.info(record, signal);
    if (file.trashed || file.capabilities?.canDownload === false || !await this.inScope(file, scope, signal)) {
      throw new DriveError('Cloud file is no longer available in the current sync folder.');
    }

    const latestRevision = signature(file);
    if (latestRevision !== expectedRevision) {
      const freshRemote = await this.api.download(file, signal);
      await this.preserveConflict(record, file, freshRemote);
      this.refreshViews();
      throw new DriveError('Cloud file changed again since this conflict was detected. Review the updated diff and try again.', 412);
    }

    let remoteBytes = null;
    if (conflictPath && file.md5Checksum) {
      const copyEntry = await this.getLocalEntry(conflictPath);
      if (copyEntry) {
        const copyBytes = await this.readLocalBytes(copyEntry);
        if (sum(copyBytes) === file.md5Checksum) {
          remoteBytes = copyBytes;
        }
      }
    }
    if (!remoteBytes) {
      remoteBytes = await this.api.download(file, signal);
    }
    this.requireScope(scope);

    const remoteHash = sum(remoteBytes);
    const isCfg = this.isConfigPath(record.path);
    const local = await this.getLocalEntry(record.path);
    if (local) {
      const localBytes = await this.readLocalBytes(local);
      const beforeHash = sum(localBytes);
      if (beforeHash !== remoteHash) {
        const replaced = await this.replaceLocal(local, beforeHash, remoteBytes, scope);
        if (!replaced) {
          throw new DriveError('Local file changed while resolving. Please review the updated diff and try again.', 412);
        }
      }
    } else {
      await this.createLocalFile(record.path, remoteBytes, isCfg);
    }

    const refreshedLocal = await this.getLocalEntry(record.path);
    this.accept(record, file, remoteHash, refreshedLocal || local);
    if (deleteConflictCopy && conflictPath && conflictPath !== record.path) {
      await this.deleteLocalConflictCopy(conflictPath);
    }

    let appliedConfigMsg = '';
    if (isCfg) {
      const tracker = {
        configUpdated: 0,
        communityPluginsChanged: false,
        otherConfigChanged: false,
        changedPluginIds: new Set(),
      };
      this.recordConfigChange(tracker, record.path);
      const applied = await this.applySyncedPluginStates(tracker);
      appliedConfigMsg = this.formatPluginApplyNotice(tracker, applied);
    }

    this.refreshConflictStateAfterResolve(scope);
    this.addSyncLog('ok', `Resolved conflict (used cloud -> updated local): ${record.path}`);
    this.refreshViews();
    return { appliedConfigMsg };
  }

  buildBidirectionalPlan(scope, cloud, local) {
    const notesOnly = scope.syncMode === 'notes';
    const toUpload = [];
    const toDownload = [];
    const both = [];
    let uploadBytes = 0;
    let downloadBytes = 0;
    let skippedNotesMode = 0;

    for (const loc of local.files) {
      const cld = cloud.byRel.get(loc.rel);
      if (cld) {
        both.push({ local: loc.file, cloud: cld.file, rel: loc.rel });
      } else {
        toUpload.push(loc);
        uploadBytes += loc.file.stat?.size || 0;
      }
    }

    const cfgDir = this.configDir();
    for (const cld of cloud.files) {
      if (local.byRel.has(cld.rel)) continue;
      const existing = this.record(cld.file.id);
      if (existing && existing.detached && existing.scopeId === scope.folder.id) continue;
      if (notesOnly && !isLightweightSyncFile(cld.rel, cfgDir)) {
        skippedNotesMode++;
        continue;
      }
      toDownload.push(cld);
      downloadBytes += Number(cld.file.size || 0);
    }

    // Prioritize .obsidian/ config & plugins (community-plugins.json first) so plugins sync within seconds before large note sets.
    const cfgPriority = rel => (
      isCommunityPluginsRelPath(rel, cfgDir) ? 0
        : isConfigRelPath(rel, cfgDir) ? 1
          : 2
    );
    const byConfigFirst = (a, b) => cfgPriority(a.rel) - cfgPriority(b.rel);
    both.sort(byConfigFirst);
    toUpload.sort(byConfigFirst);
    toDownload.sort(byConfigFirst);

    return {
      api: cloud.api,
      scope,
      folderIds: cloud.folderIds,
      toUpload,
      toDownload,
      both,
      uploadBytes,
      downloadBytes,
      skippedNotesMode,
      total: toUpload.length + toDownload.length + both.length,
    };
  }

  async executeBidirectionalPlan(plan, signal, progress = () => {}) {
    return this.enqueue(async () => {
      if (this.api !== plan.api) throw new DriveError('Google Drive account changed. Please rescan.');
      const scope = plan.scope;
      this.requireScope(scope);
      let startToken = '';
      if (typeof this.api.getStartPageToken === 'function') {
        try { startToken = await this.api.getStartPageToken(signal); } catch { /* Optional */ }
      }

      const res = {
        done: 0,
        total: plan.total,
        uploaded: 0,
        downloaded: 0,
        updated: 0,
        aligned: 0,
        conflicts: 0,
        failed: 0,
        configUpdated: 0,
        communityPluginsChanged: false,
        otherConfigChanged: false,
        changedPluginIds: new Set(),
        problem: '',
      };

      const dlConcurrency = this.downloadConcurrency();
      const ulConcurrency = this.uploadConcurrency();
      const remoteFolderPending = new Map();

      this.updateStatusBar('syncing', `Syncing 0/${plan.total}`);
      const checkpoint = () => {
        if (res.done % BATCH_FLUSH_EVERY === 0) this.flushBatch();
        this.updateStatusBar('syncing', `Syncing ${res.done}/${plan.total}`);
        progress({ ...res });
      };

      this.beginBatch();
      try {
        await runConcurrentPool(plan.both, dlConcurrency, signal, async item => {
          this.requireScope(scope);
          try {
            const state = await this.alignExistingPair(item.local, item.cloud, scope, signal);
            if (state === 'conflict') res.conflicts++;
            else if (state === 'pulled' || state === 'pushed' || state === 'updated') {
              res.updated++;
              if (state === 'pulled') this.recordConfigChange(res, item.rel);
            } else if (state === 'clean' || state === 'aligned') res.aligned++;
            else res.failed++;
          } catch (error) {
            res.failed++;
            res.problem ||= error.message;
            if (error.status === 401) return 'abort-auth';
          }
          res.done++;
          checkpoint();
        });

        await runConcurrentPool(plan.toUpload, ulConcurrency, signal, async loc => {
          this.requireScope(scope);
          try {
            await this.uploadNewLocal(loc.file, loc.rel, scope, plan.folderIds, signal, remoteFolderPending);
            res.uploaded++;
          } catch (error) {
            res.failed++;
            res.problem ||= error.message;
            if (error.status === 401) return 'abort-auth';
          }
          res.done++;
          checkpoint();
        });

        await runConcurrentPool(plan.toDownload, dlConcurrency, signal, async cld => {
          this.requireScope(scope);
          try {
            await this.openOrTrack(cld.file, cld.rel, scope, signal, null, {
              deferSaveTracked: true,
              fastLargeCheck: true,
            });
            res.downloaded++;
            this.recordConfigChange(res, cld.rel);
          } catch (error) {
            res.failed++;
            res.problem ||= error.message;
            if (error.status === 401) return 'abort-auth';
          }
          res.done++;
          checkpoint();
        });
      } finally {
        this.endBatch();
      }

      if (!signal.aborted && scope === this.scope()) {
        scope.followNew = true;
        scope.scannedAt = Date.now();
        if (startToken && res.failed === 0) {
          try { scope.changesToken = await this.api.getStartPageToken(signal); }
          catch { scope.changesToken = startToken; }
        }
        this.app.saveLocalStorage(SYNC_FOLDER, scope);
        this.lastSyncedAt = Date.now();
        this.syncState = res.failed ? 'error' : (res.conflicts ? 'conflict' : 'synced');
        this.syncDetail = '';
        if (res.configUpdated > 0) {
          res.pluginsApplied = await this.applySyncedPluginStates(res);
          new Notice(this.formatPluginApplyNotice(res, res.pluginsApplied));
        }
        this.addSyncLog(
          res.failed ? 'error' : (res.conflicts ? 'conflict' : 'ok'),
          `Full sync finished: ${res.uploaded} uploaded, ${res.downloaded} downloaded, ${res.updated} updated, ${res.aligned} aligned, ${res.conflicts} conflicts, ${res.failed} failed`
        );
        this.refreshViews();
      } else {
        if (res.configUpdated > 0 && scope === this.scope() && !this.controller.signal.aborted) {
          try {
            res.pluginsApplied = await this.applySyncedPluginStates(res);
          } catch { /* Non-fatal on canceled full sync */ }
        }
        this.updateStatusBar('idle', '');
      }
      return res;
    });
  }

  async syncIncrementalViaChanges(scope, signal, stats) {
    let problem = '';
    const cfgDir = this.configDir();
    const { changes, newStartPageToken } = await this.api.listChanges(scope.changesToken, signal);
    const folderMetaCache = new Map();
    const handledCloudIds = new Set();
    const dlConcurrency = this.downloadConcurrency();
    const ulConcurrency = this.uploadConcurrency();

    // Deduplicate multiple change records for the same file ID (keep latest) so parallel workers never collide.
    const latestChangeById = new Map();
    for (const ch of changes) {
      const file = ch.file;
      if (ch.removed || !file || file.trashed) {
        if (ch.fileId) {
          latestChangeById.delete(ch.fileId);
          if (this.settings.syncConfig) {
            const rec = this.record(ch.fileId);
            if (rec && !rec.detached && rec.scopeId === scope.folder.id) {
              const pid = pluginIdFromConfigPath(rec.path, cfgDir);
              if (pid && pid.toLowerCase() !== this.selfPluginId().toLowerCase()) {
                stats.trashedPluginIds?.add(pid);
              }
            } else if (file?.mimeType === FOLDER_MIME && file.name && this.cloudFolderCache.get(`${cfgDir}/plugins/${file.name}`) === file.id) {
              if (file.name.toLowerCase() !== this.selfPluginId().toLowerCase()) {
                stats.trashedPluginIds?.add(file.name);
              }
            }
          }
        }
        continue;
      }
      if (file.mimeType === FOLDER_MIME || file.shortcutDetails) continue;
      const maybeNormal = isSyncableCloud(file);
      const maybeConfig = Boolean(this.settings.syncConfig) && isSyncableCloudConfigFile(file);
      if (!maybeNormal && !maybeConfig) continue;
      latestChangeById.set(file.id, file);
    }

    const changeFiles = Array.from(latestChangeById.values());
    let processed = 0;

    this.beginBatch();
    try {
      await runConcurrentPool(changeFiles, dlConcurrency, signal, async file => {
        if (this.scope() !== scope) return 'abort-auth';
        handledCloudIds.add(file.id);
        const tracked = this.record(file.id);
        if (tracked && !tracked.detached && tracked.scopeId === scope.folder.id) {
          if (!this.settings.syncConfig && this.isConfigPath(tracked.path)) return;
          try {
            const st = await this.syncOne(tracked, scope, file, signal);
            if (st === 'conflict') stats.conflict++;
            else if (st === 'pulled' || st === 'pushed' || st === 'updated') {
              stats.updated++;
              if (st === 'pulled') this.recordConfigChange(stats, tracked.path);
            } else stats.clean++;
          } catch (error) {
            stats.failed++;
            problem ||= error.message;
            if (error.status === 401) return 'abort-auth';
          }
        } else {
          try {
            const rel = await this.api.getRelPathInScope(file, scope.folder, folderMetaCache, signal);
            if (!rel || !this.isSyncableCloudEntry(file, rel)) return;
            if (tracked && tracked.detached && tracked.scopeId === scope.folder.id) return;
            const isCfg = isConfigRelPath(rel, cfgDir);
            const localPath = isCfg
              ? normalizePath(rel)
              : toVaultPath(scope.localRoot, rel.split('/').filter(Boolean).map(localName).join('/'));
            const localFile = await this.getLocalEntry(localPath);
            if (!isCfg) this.upsertCloudIndexEntry(scope, rel, file);
            if (localFile) {
              const st = await this.alignExistingPair(localFile, file, scope, signal);
              if (st === 'conflict') stats.conflict++;
              else if (st === 'pulled' || st === 'pushed' || st === 'updated') {
                stats.updated++;
                if (st === 'pulled') this.recordConfigChange(stats, rel);
              } else stats.clean++;
            } else {
              if (scope.syncMode === 'notes' && !isLightweightSyncFile(rel, cfgDir)) return;
              await this.openOrTrack(file, rel, scope, signal, null, {
                deferSaveTracked: true,
                fastLargeCheck: true,
              });
              stats.downloaded++;
              this.recordConfigChange(stats, rel);
            }
          } catch (error) {
            stats.failed++;
            problem ||= error.message;
            if (error.status === 401) return 'abort-auth';
          }
        }
        processed++;
        if (processed % BATCH_FLUSH_EVERY === 0) this.flushBatch();
        if (changeFiles.length > 3) {
          this.updateStatusBar('syncing', `Pulling ${processed}/${changeFiles.length}`);
        }
      });

      const trackedByPath = new Map();
      for (const e of this.tracked) {
        if (e.account === this.account && e.scopeId === scope.folder.id && !e.detached) {
          trackedByPath.set(e.path, e);
        }
      }
      const localScan = await scanLocal(this.app.vault, scope.localRoot, this.settings.historyFolder, this.scanOptions());
      const folderIdsCache = new Map([['', scope.folder.id]]);
      const remoteFolderPending = new Map();
      const localToSync = [];
      const localToUpload = [];

      for (const loc of localScan.files) {
        if (signal.aborted || this.scope() !== scope) return problem;
        const rec = trackedByPath.get(loc.file.path);
        if (rec) {
          if (handledCloudIds.has(rec.id)) continue;
          const statUnchanged = rec.localMtime && loc.file.stat?.mtime === rec.localMtime && loc.file.stat?.size === rec.localSize;
          if (statUnchanged && !rec.conflict) {
            stats.clean++;
            continue;
          }
          localToSync.push(rec);
        } else {
          localToUpload.push(loc);
        }
      }

      await runConcurrentPool(localToSync, ulConcurrency, signal, async rec => {
        if (this.scope() !== scope) return 'abort-auth';
        try {
          const st = await this.syncOne(rec, scope, null, signal);
          if (st === 'conflict') stats.conflict++;
          else if (st === 'pulled' || st === 'pushed' || st === 'updated') {
            stats.updated++;
            if (st === 'pulled') this.recordConfigChange(stats, rec.path);
          } else stats.clean++;
        } catch (error) {
          stats.failed++;
          problem ||= error.message;
          if (error.status === 401) return 'abort-auth';
        }
      });

      await runConcurrentPool(localToUpload, ulConcurrency, signal, async loc => {
        if (this.scope() !== scope) return 'abort-auth';
        try {
          await this.uploadNewLocal(loc.file, loc.rel, scope, folderIdsCache, signal, remoteFolderPending);
          stats.uploaded++;
        } catch (error) {
          stats.failed++;
          problem ||= error.message;
          if (error.status === 401) return 'abort-auth';
        }
      });
    } finally {
      this.endBatch();
    }
    if (!stats.failed && newStartPageToken) {
      if (stats.uploaded || stats.updated) {
        try { scope.changesToken = await this.api.getStartPageToken(signal); }
        catch { scope.changesToken = newStartPageToken; }
      } else {
        scope.changesToken = newStartPageToken;
      }
      scope.scannedAt = Date.now();
      this.app.saveLocalStorage(SYNC_FOLDER, scope);
    }
    return problem;
  }

  refreshViews() {
    this.updateStatusBar();
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW)) leaf.view.render();
  }

  async sync(manual) {
    if (!this.api) {
      if (manual) this.connectDialog();
      return;
    }
    const scope = this.scope();
    if (!scope) {
      if (manual) new Notice('Select a sync folder in the Google Drive panel first.');
      return;
    }
    if (this.syncPending) return this.syncPending;

    this.syncPending = this.enqueue(async () => {
      const signal = this.controller.signal;
      const stats = {
        clean: 0,
        uploaded: 0,
        downloaded: 0,
        updated: 0,
        conflict: 0,
        failed: 0,
        configUpdated: 0,
        communityPluginsChanged: false,
        otherConfigChanged: false,
        changedPluginIds: new Set(),
        trashedPluginIds: new Set(),
      };
      let problem = '';
      this.updateStatusBar('syncing', 'Syncing…');
      this.recentUninstalledPlugins.clear();
      if (this.settings.syncConfig) {
        try {
          await this.reconcileLocalPluginUninstalls(scope, signal);
        } catch { /* Non-fatal uninstall propagation */ }
      }

      if (scope.changesToken && typeof this.api.listChanges === 'function') {
        try {
          problem = await this.syncIncrementalViaChanges(scope, signal, stats);
        } catch (error) {
          if (error.status === 400 || error.status === 410) {
            scope.changesToken = '';
            this.app.saveLocalStorage(SYNC_FOLDER, scope);
          } else {
            stats.failed++;
            problem = error.message;
          }
        }
      }

      if (!scope.changesToken && stats.failed === 0) {
        const shouldFullScan = manual || (scope.followNew && Date.now() - (scope.scannedAt || 0) >= FOLDER_CHECK_MS);
        if (shouldFullScan) {
          try {
            const scanOpts = this.scanOptions();
            const cloud = await scanDrive(this.api, scope, signal, () => {}, scanOpts);
            this.saveCloudIndexFromScan(scope, cloud);
            const local = await scanLocal(this.app.vault, scope.localRoot, this.settings.historyFolder, scanOpts);
            const plan = this.buildBidirectionalPlan(scope, cloud, local);
            const dlConcurrency = this.downloadConcurrency();
            const ulConcurrency = this.uploadConcurrency();
            const remoteFolderPending = new Map();
            let doneCount = 0;
            const totalCount = plan.total;
            const tick = () => {
              doneCount++;
              if (doneCount % BATCH_FLUSH_EVERY === 0) this.flushBatch();
              if (totalCount > 5) this.updateStatusBar('syncing', `Syncing ${doneCount}/${totalCount}`);
            };

            this.beginBatch();
            try {
              await runConcurrentPool(plan.both, dlConcurrency, signal, async item => {
                if (this.scope() !== scope) return 'abort-auth';
                try {
                  const st = await this.alignExistingPair(item.local, item.cloud, scope, signal);
                  if (st === 'conflict') stats.conflict++;
                  else if (st === 'pulled' || st === 'pushed' || st === 'updated') {
                    stats.updated++;
                    if (st === 'pulled') this.recordConfigChange(stats, item.rel);
                  } else stats.clean++;
                } catch (error) {
                  stats.failed++;
                  problem ||= error.message;
                  if (error.status === 401) return 'abort-auth';
                }
                tick();
              });
              await runConcurrentPool(plan.toUpload, ulConcurrency, signal, async loc => {
                if (this.scope() !== scope) return 'abort-auth';
                try {
                  await this.uploadNewLocal(loc.file, loc.rel, scope, plan.folderIds, signal, remoteFolderPending);
                  stats.uploaded++;
                } catch (error) {
                  stats.failed++;
                  problem ||= error.message;
                  if (error.status === 401) return 'abort-auth';
                }
                tick();
              });
              await runConcurrentPool(plan.toDownload, dlConcurrency, signal, async cld => {
                if (this.scope() !== scope) return 'abort-auth';
                try {
                  await this.openOrTrack(cld.file, cld.rel, scope, signal, null, {
                    deferSaveTracked: true,
                    fastLargeCheck: true,
                  });
                  stats.downloaded++;
                  this.recordConfigChange(stats, cld.rel);
                } catch (error) {
                  stats.failed++;
                  problem ||= error.message;
                  if (error.status === 401) return 'abort-auth';
                }
                tick();
              });
            } finally {
              this.endBatch();
            }
            scope.scannedAt = Date.now();
            if (stats.failed === 0 && typeof this.api.getStartPageToken === 'function') {
              try { scope.changesToken = await this.api.getStartPageToken(signal); } catch { /* Optional */ }
            }
            this.app.saveLocalStorage(SYNC_FOLDER, scope);
          } catch (error) {
            stats.failed++;
            problem = error.message;
          }
        } else {
          const known = this.tracked.filter(e => e.account === this.account && e.scopeId === scope.folder.id && !e.detached);
          this.beginBatch();
          try {
            await runConcurrentPool(known, this.downloadConcurrency(), signal, async record => {
              if (this.scope() !== scope) return 'abort-auth';
              if (!this.settings.syncConfig && this.isConfigPath(record.path)) return;
              const local = await this.getLocalEntry(record.path);
              if (!local) return;
              const statUnchanged = record.localMtime && local.stat?.mtime === record.localMtime && local.stat?.size === record.localSize;
              if (statUnchanged && !record.conflict) {
                stats.clean++;
                return;
              }
              try {
                const st = await this.syncOne(record, scope, null, signal);
                if (st === 'conflict') stats.conflict++;
                else if (st === 'pulled' || st === 'pushed' || st === 'updated') {
                  stats.updated++;
                  if (st === 'pulled') this.recordConfigChange(stats, record.path);
                } else stats.clean++;
              } catch (error) {
                stats.failed++;
                problem ||= error.message;
                if (error.status === 401) return 'abort-auth';
              }
            });
          } finally {
            this.endBatch();
          }
        }
      }

      if (signal.aborted || this.scope() !== scope) return;
      const checked = stats.clean + stats.updated + stats.uploaded + stats.downloaded;
      const parts = [`Checked ${checked.toLocaleString()}`];
      if (stats.uploaded) parts.push(`${stats.uploaded} uploaded`);
      if (stats.downloaded) parts.push(`${stats.downloaded} downloaded`);
      if (stats.updated) parts.push(`${stats.updated} updated`);
      if (stats.conflict) parts.push(`${stats.conflict} conflicts`);
      if (stats.failed) parts.push(`${stats.failed} failed: ${problem}`);
      this.syncStatus = parts.join(' · ');

      if (stats.failed) {
        this.syncState = 'error';
        this.addSyncLog('error', `Sync error: ${this.syncStatus}`);
      } else {
        this.lastSyncedAt = Date.now();
        this.syncState = stats.conflict ? 'conflict' : 'synced';
        if (manual || stats.uploaded || stats.downloaded || stats.updated || stats.conflict) {
          this.addSyncLog(
            stats.conflict ? 'conflict' : 'ok',
            `${manual ? 'Manual sync' : 'Auto-sync'}: ${this.syncStatus}`
          );
        }
      }
      this.syncDetail = '';
      this.refreshViews();
      if (stats.configUpdated > 0 || stats.trashedPluginIds.size > 0) {
        const applied = await this.applySyncedPluginStates(stats, Boolean(manual));
        const msg = this.formatPluginApplyNotice(stats, applied);
        this.addSyncLog('info', msg);
        new Notice(msg);
      } else if (this.settings.syncConfig) {
        const applied = await this.applySyncedPluginStates(stats, Boolean(manual));
        const anyPluginAction = applied.downloaded.length || applied.enabled.length || applied.disabled.length || applied.uninstalled.length || applied.reloaded.length;
        if (anyPluginAction) {
          new Notice(this.formatPluginApplyNotice(stats, applied));
        } else if (manual) {
          new Notice(`Drive on Click · ${this.syncStatus}`);
        }
      } else if (manual) {
        new Notice(`Drive on Click · ${this.syncStatus}`);
      }
    }).catch(error => {
      this.syncStatus = error.message || 'Sync failed.';
      this.syncState = 'error';
      this.syncDetail = '';
      this.addSyncLog('error', `Sync failed: ${this.syncStatus}`);
      this.updateStatusBar();
      if (manual && !this.controller.signal.aborted) new Notice(error.message);
    }).finally(() => {
      this.syncPending = null;
    });

    return this.syncPending;
  }
}

module.exports = DriveOnClick;
