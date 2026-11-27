const {
  ItemView,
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
const MOUNTED = 'drive-on-click-mounted';
const SYNC_FOLDER = 'drive-on-click-sync-folder';
const DRIVE_ROOT = { id: 'root', name: '我的云端硬盘' };
const DEFAULT_REDIRECT_URI = 'https://flaminghh.github.io/obsidian-gdrive-sync/oauth-callback.html';
const FOLDER_CHECK_MS = 5 * 60_000;
const OAUTH_TIMEOUT_MS = 300_000;
const SCOPE = 'https://www.googleapis.com/auth/drive';
const FILES_API = 'https://www.googleapis.com/drive/v3/files';
const CHANGES_API = 'https://www.googleapis.com/drive/v3/changes';
const UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const FILE_FIELDS = 'id,name,mimeType,parents,size,md5Checksum,version,trashed,resourceKey,webViewLink,capabilities(canEdit,canDownload),shortcutDetails(targetId,targetResourceKey)';
const LOCAL_EXTENSIONS = /\.(md|canvas|base|txt|json|pdf|svg|apng|png|jpe?g|webp|gif|bmp|avif|ico|mp3|wav|m4a|ogg|flac|mp4|webm|mov)$/i;
const NOTE_EXTENSIONS = /\.(md|canvas|base)$/i;
const CONFLICT_MARKER = /\[Drive 冲突 [a-f0-9]{8}(?:-\d+)?\]/i;
const EXPORT_SCHEMA = 'drive-on-click-oauth-v1';

const DEFAULT_SETTINGS = {
  redirectUri: DEFAULT_REDIRECT_URI,
  oauthClientId: '',
  oauthClientSecret: '',
  keepHistory: true,
  historyFolder: '_history',
  autoSyncMinutes: 2,
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');
const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

function maxBytes() {
  return Platform.isMobile ? 32 * 1024 * 1024 : 64 * 1024 * 1024;
}

function maxBytesLabel() {
  return Platform.isMobile ? '32 MB' : '64 MB';
}

class DriveError extends Error {
  constructor(message, status = 0, reason = '') {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

// ---------------------------------------------------------------------------
// Pure Web API binary / encoding / crypto helpers (ZERO Node/global-buf usage)
// ---------------------------------------------------------------------------

function toUint8(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (typeof input === 'string') return textEncoder.encode(input);
  throw new DriveError('内部二进制数据格式错误。');
}

function toArrayBuffer(bytes) {
  const u8 = toUint8(bytes);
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

function fromBase64Url(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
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

// Pure-JS RFC 1321 MD5 matching Google Drive md5Checksum on Desktop, Android, and iPad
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
  const bitLen = len * 8;
  const padLen = ((55 - (len % 64)) + 64) % 64;
  const total = len + 1 + padLen + 8;
  const buf = new Uint8Array(total);
  buf.set(src, 0);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(total - 8, bitLen >>> 0, true);
  view.setUint32(total - 4, Math.floor(bitLen / 0x100000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const M = new Uint32Array(16);

  for (let offset = 0; offset < total; offset += 64) {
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
    throw new DriveError('Google 返回的数据格式有误。');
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

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DriveError('同步已取消。'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      reject(signal.reason || new DriveError('同步已取消。'));
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// ---------------------------------------------------------------------------
// Lazy Desktop-Only Node / Electron loader (never invoked on Android / iPad)
// ---------------------------------------------------------------------------

let cachedDesktop = null;
function desktopModules() {
  if (Platform.isMobile) {
    throw new DriveError('当前操作仅支持电脑端。');
  }
  if (!cachedDesktop) {
    cachedDesktop = {
      http: require('node:http'),
      fs: require('node:fs/promises'),
      path: require('node:path'),
      electron: require('electron'),
    };
  }
  return cachedDesktop;
}

// ---------------------------------------------------------------------------
// Cross-Platform HTTP via Obsidian requestUrl (Windows/macOS/Android/iPad)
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
      throw new DriveError('连接 Google 失败，请检查网络或代理后重试。');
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
        throw new DriveError(`文件太大，超出插件的 ${maxBytesLabel()} 下载上限。`);
      }
      return { bytes, headers: response.headers || {} };
    }

    let reason = '';
    try {
      const errObj = parseJsonBytes(bytes).error;
      reason = typeof errObj === 'string' ? errObj : errObj?.errors?.[0]?.reason || '';
    } catch { /* Non-JSON error body */ }
    throw new DriveError(`Google 请求失败（HTTP ${status}）。`, status, reason);
  }
  throw new DriveError('连接 Google 超时，请重试。');
}

// ---------------------------------------------------------------------------
// OAuth: Cross-Platform Protocol Callback (GitHub Pages) + Desktop Loopback + Import
// ---------------------------------------------------------------------------

function validateClientPair(id, secret) {
  const cid = String(id || '').trim();
  const csec = String(secret || '').trim();
  if (!/^[a-zA-Z0-9._-]+\.apps\.googleusercontent\.com$/.test(cid) || !csec) {
    throw new DriveError('请填写有效的 Google OAuth Client ID（*.apps.googleusercontent.com）和 Client Secret。');
  }
  return { id: cid, secret: csec };
}

function readClient(raw) {
  let client;
  try {
    const parsed = JSON.parse(raw);
    client = parsed.installed || parsed.web;
  } catch { /* Handled below */ }
  if (!client) throw new DriveError('请选择 Google Cloud 下载的 OAuth 客户端 JSON 文件。');
  return validateClientPair(client.client_id, client.client_secret);
}

function readImportedCredentials(raw) {
  let parsed;
  try {
    parsed = JSON.parse(String(raw || '').trim());
  } catch {
    throw new DriveError('凭证不是有效的 JSON 格式，请完整复制电脑端导出的内容。');
  }
  const { id, secret } = validateClientPair(parsed?.id || parsed?.client_id, parsed?.secret || parsed?.client_secret);
  const refresh = String(parsed?.refresh || parsed?.refresh_token || '').trim();
  if (!refresh) {
    throw new DriveError('同步凭证缺少 refresh 令牌，请从电脑端重新导出。');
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
    throw new DriveError('回调地址格式无效，请填写 https:// 开头的 GitHub Pages 回调 URL。');
  }
  if (parsed.protocol !== 'https:' && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new DriveError('Google OAuth 回调地址必须使用 https:// 协议。');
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

function loopbackDesktop(state, signal) {
  const { http } = desktopModules();
  const server = http.createServer();
  let timer;
  let finish;
  let rejectReady;
  let settled = false;
  const result = new Promise((resolve, reject) => {
    finish = (error, code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      server.close();
      if (error) {
        rejectReady?.(error);
        reject(error);
      } else {
        resolve(code);
      }
    };
    function cancel() { finish(new DriveError('Google 授权已取消。')); }
    signal.addEventListener('abort', cancel, { once: true });
    timer = setTimeout(() => finish(new DriveError('Google 授权已超时，请重试。')), OAUTH_TIMEOUT_MS);
    server.on('request', (req, res) => {
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      const params = new URLSearchParams(req.url?.startsWith('/oauth?') ? req.url.slice(7) : '');
      if (req.method !== 'GET' || params.get('state') !== state) {
        res.writeHead(404).end('Not found');
        return;
      }
      const code = params.get('code');
      if (!code || params.has('error')) {
        res.writeHead(400).end('授权未完成。可以返回 Obsidian 重试。');
        finish(new DriveError('Google 授权未完成。'));
        return;
      }
      res.end('已收到 Google 授权。可以关闭这个页面，返回 Obsidian。');
      finish(null, code);
    });
  });
  result.catch(() => {});
  const ready = new Promise((resolve, reject) => {
    rejectReady = reject;
    server.on('error', () => finish(new DriveError('无法开启本机授权回调。')));
    server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}/oauth`));
  });
  return { ready, result, close: () => finish(new DriveError('Google 授权已取消。')) };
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
    throw new DriveError('Google 未返回可用的访问令牌。');
  }
  if (tokens.scope && !tokens.scope.split(/\s+/).includes(SCOPE)) {
    throw new DriveError('Google Drive 同步权限未授予。');
  }
  return tokens;
}

async function authorizeDesktopLoopback(client, signal) {
  signal.throwIfAborted();
  const verifier = randomBase64Url(32);
  const state = randomBase64Url(24);
  const challenge = await sha256Base64Url(verifier);
  const callback = loopbackDesktop(state, signal);
  try {
    const redirectUri = await callback.ready;
    signal.throwIfAborted();
    openExternalUrl(buildGoogleAuthUrl({ clientId: client.id, redirectUri, state, challenge }));
    const code = await callback.result;
    return await tokenRequest(client, {
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    }, signal);
  } finally {
    callback.close();
  }
}

function openExternalUrl(url) {
  if (!Platform.isMobile) {
    try {
      return desktopModules().electron.shell.openExternal(url);
    } catch { /* Fallback to window.open */ }
  }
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
  return openExternalUrl(url.toString());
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
        throw new DriveError('Google 授权已失效，请重新一键登录（若 Google Cloud 处于测试模式，令牌每 7 天过期）。', 401, error.reason);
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
    if (!Array.isArray(data.files)) throw new DriveError('未能读取 Google Drive 文件列表。');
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
      if (!ancestor) {
        const url = new URL(`${FILES_API}/${encodeURIComponent(parent)}`);
        url.search = new URLSearchParams({ fields: 'id,name,parents,trashed', supportsAllDrives: 'true' });
        try {
          ancestor = parseJsonBytes((await this.call(url, { signal })).bytes);
          folderMetaCache.set(parent, ancestor);
        } catch (error) {
          if (error.status === 404) return null;
          throw error;
        }
      }
      if (ancestor.trashed) return null;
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
    if (!data.startPageToken) throw new DriveError('未能获取 Google Drive 增量同步令牌。');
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
    if (!user?.permissionId) throw new DriveError('未能识别 Google Drive 帐号。');
    return { id: user.permissionId, email: user.emailAddress || '' };
  }

  async download(file, signal) {
    const limit = maxBytes();
    if (Number(file.size) > limit) {
      throw new DriveError(`文件超过 ${maxBytesLabel()}，请在 Google Drive 网页中打开。`);
    }
    const url = `${FILES_API}/${encodeURIComponent(file.id)}?alt=media&supportsAllDrives=true`;
    const { bytes } = await this.call(url, { headers: resourceHeaders(file), limit, signal });
    if (file.md5Checksum && file.md5Checksum !== sum(bytes)) {
      throw new DriveError('下载时云端文件发生变化，请重试。', 412);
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
      throw new DriveError('上传后云端文件发生变化，请重新同步。', 412);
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
      throw new DriveError(`本地文件超过 ${maxBytesLabel()}，暂不自动上传。`);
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
      throw new DriveError('新建文件上传校验不一致，请重新同步。', 412);
    }
    return created;
  }

  openWeb(file) {
    return openDriveWeb(file);
  }
}

// ---------------------------------------------------------------------------
// MountedDrive: Desktop-only Google Drive for Desktop mount (G:\My Drive)
// ---------------------------------------------------------------------------

function mountVersion(stat) {
  return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

class MountedDrive {
  constructor(root) {
    this.kind = 'mounted';
    this.root = root;
  }

  static async find() {
    const { fs } = desktopModules();
    for (const letter of 'GHIJKLMNOPQRSTUVWXYZ') {
      for (const name of ['My Drive', 'Meine Ablage', '我的云端硬盘', 'Mon Drive']) {
        const root = `${letter}:\\${name}`;
        try {
          if ((await fs.stat(root)).isDirectory()) return new MountedDrive(await fs.realpath(root));
        } catch { /* Try next drive letter */ }
      }
    }
    throw new DriveError('没有找到 Google Drive。请先在 Windows 打开 Google Drive 并登录，看到「我的云端硬盘」后再试。');
  }

  async account() {
    return { id: `desktop:${this.root.toLowerCase()}`, email: this.root };
  }

  decodeId(id) {
    return id === 'root' ? '' : utf8Decode(fromBase64Url(id));
  }

  encodeRel(rel) {
    return rel ? toBase64Url(utf8Encode(rel)) : 'root';
  }

  isInside(file, root) {
    const { path } = desktopModules();
    const relative = path.relative(
      path.join(this.root, this.decodeId(root.id)),
      path.join(this.root, this.decodeId(file.id))
    );
    return !!relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  }

  assertWithinRoot(targetPath) {
    const { path } = desktopModules();
    const within = path.relative(this.root, targetPath);
    if (path.isAbsolute(within) || within === '..' || within.startsWith(`..${path.sep}`)) {
      throw new DriveError('该位置超出了 Google Drive 文件夹。');
    }
  }

  async resolve(id) {
    const { fs, path } = desktopModules();
    const relative = this.decodeId(id);
    const absolute = path.join(this.root, relative);
    this.assertWithinRoot(absolute);
    try {
      const actual = await fs.realpath(absolute);
      this.assertWithinRoot(actual);
      return actual;
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENODEV') {
        throw new DriveError('找不到 Google Drive 文件。请查看桌面版是否已连接。', 404);
      }
      throw error;
    }
  }

  entry(absolute, stat) {
    const { path } = desktopModules();
    const rel = path.relative(this.root, absolute);
    return {
      id: this.encodeRel(rel),
      name: path.basename(absolute),
      mimeType: stat.isDirectory() ? FOLDER_MIME : guessMimeType(path.basename(absolute)),
      size: String(stat.size),
      version: mountVersion(stat),
    };
  }

  async list(folder, page = '', pageSize = 100) {
    const { fs, path } = desktopModules();
    const directory = await this.resolve(folder.id);
    const entries = (await fs.readdir(directory, { withFileTypes: true }))
      .filter(entry => !entry.name.startsWith('.') && (entry.isFile() || entry.isDirectory()))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    const offset = Number(page || 0);
    const files = await Promise.all(entries.slice(offset, offset + pageSize).map(async entry => {
      const absolute = path.join(directory, entry.name);
      const file = {
        id: this.encodeRel(path.relative(this.root, absolute)),
        name: entry.name,
        mimeType: entry.isDirectory() ? FOLDER_MIME : guessMimeType(entry.name),
      };
      if (entry.isFile() && LOCAL_EXTENSIONS.test(entry.name)) {
        try {
          const st = await fs.stat(absolute);
          file.size = String(st.size);
          file.version = mountVersion(st);
        } catch (error) {
          if (error.code !== 'ENOENT') throw error;
        }
      }
      return file;
    }));
    return { files, nextPageToken: offset + pageSize < entries.length ? String(offset + pageSize) : '' };
  }

  async info(record) {
    const { fs } = desktopModules();
    const absolute = await this.resolve(record.id);
    const file = this.entry(absolute, await fs.stat(absolute));
    if (file.id !== record.id) throw new DriveError('Google Drive 文件位置已改变，请重新打开。');
    return { file, etag: file.version };
  }

  async download(file) {
    const { fs } = desktopModules();
    const limit = maxBytes();
    if (Number(file.size) > limit) throw new DriveError(`文件超过 ${maxBytesLabel()}，请在 Google Drive 中打开。`);
    const absolute = await this.resolve(file.id);
    const handle = await fs.open(absolute, 'r');
    try {
      const stat = await handle.stat();
      if (stat.size > limit) throw new DriveError(`文件超过 ${maxBytesLabel()}，请在 Google Drive 中打开。`);
      const buf = await handle.readFile();
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      if (bytes.byteLength > limit || (file.version && mountVersion(await handle.stat()) !== file.version)) {
        throw new DriveError('下载时云端文件发生变化，请重试。', 412);
      }
      return bytes;
    } finally {
      await handle.close();
    }
  }

  async upload(file, etag, bytes) {
    const { fs } = desktopModules();
    const u8 = toUint8(bytes);
    const limit = maxBytes();
    const absolute = await this.resolve(file.id);
    const handle = await fs.open(absolute, 'r+');
    const writeAll = async content => {
      let offset = 0;
      while (offset < content.byteLength) {
        const { bytesWritten } = await handle.write(content, offset, content.byteLength - offset, offset);
        if (!bytesWritten) throw new DriveError('Google Drive 拒绝写入。');
        offset += bytesWritten;
      }
      await handle.truncate(content.byteLength);
      await handle.sync();
    };
    try {
      const before = await handle.stat();
      if (before.size > limit || (etag && mountVersion(before) !== etag)) {
        throw new DriveError('云端文件有新改动，请重试。', 412);
      }
      const origBuf = await handle.readFile();
      const original = new Uint8Array(origBuf.buffer, origBuf.byteOffset, origBuf.byteLength);
      if (etag && mountVersion(await handle.stat()) !== etag) {
        throw new DriveError('云端文件有新改动，请重试。', 412);
      }
      try {
        await writeAll(u8);
      } catch (error) {
        try {
          await writeAll(original);
        } catch {
          error.driveCopy = original;
        }
        throw error;
      }
      return this.entry(absolute, await handle.stat());
    } finally {
      await handle.close();
    }
  }

  async createFolder(parentId, name) {
    const { fs, path } = desktopModules();
    if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) {
      throw new DriveError(`非法文件夹名：${name}`);
    }
    const parentAbs = await this.resolve(parentId);
    const targetAbs = path.join(parentAbs, name);
    this.assertWithinRoot(targetAbs);
    await fs.mkdir(targetAbs, { recursive: true });
    const actual = await fs.realpath(targetAbs);
    this.assertWithinRoot(actual);
    return this.entry(actual, await fs.stat(actual));
  }

  async createFile(parentId, name, bytes) {
    const { fs, path } = desktopModules();
    if (!name || name === '.' || name === '..' || /[\\/]/.test(name)) {
      throw new DriveError(`非法文件名：${name}`);
    }
    const u8 = toUint8(bytes);
    const limit = maxBytes();
    if (u8.byteLength > limit) {
      throw new DriveError(`本地文件超过 ${maxBytesLabel()}，暂不自动上传。`);
    }
    const parentAbs = await this.resolve(parentId);
    const targetAbs = path.join(parentAbs, name);
    this.assertWithinRoot(targetAbs);
    const handle = await fs.open(targetAbs, 'wx');
    try {
      let offset = 0;
      while (offset < u8.byteLength) {
        const { bytesWritten } = await handle.write(u8, offset, u8.byteLength - offset, offset);
        if (!bytesWritten) throw new DriveError('Google Drive 拒绝写入新文件。');
        offset += bytesWritten;
      }
      await handle.sync();
      const stat = await handle.stat();
      const actual = await fs.realpath(targetAbs);
      this.assertWithinRoot(actual);
      return this.entry(actual, stat);
    } finally {
      await handle.close();
    }
  }

  async openWeb(file) {
    const { electron } = desktopModules();
    electron.shell.showItemInFolder(await this.resolve(file.id));
  }
}

// ---------------------------------------------------------------------------
// Path, History & Filtering Helpers
// ---------------------------------------------------------------------------

function isSyncableCloud(file) {
  return LOCAL_EXTENSIONS.test(file.name) &&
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

function isNoteFile(nameOrPath) {
  return NOTE_EXTENSIONS.test(nameOrPath);
}

function localName(name) {
  let safe = name.replace(/[<>:"/\\|?*\u0000-\u001f#[\]^]/g, '-').replace(/^\.+|[. ]+$/g, '').trim();
  if (!safe) safe = '未命名';
  if (/^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(safe)) safe = `_${safe}`;
  const extension = safe.match(/\.[a-z\d]{1,10}$/i)?.[0] ?? '';
  return [...safe.slice(0, safe.length - extension.length)].slice(0, 72).join('') + extension;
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
  return trail.map(item => item.name).join(' / ');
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
    if (entry && !(entry instanceof TFolder)) throw new DriveError(`本地路径和文件同名：${parent}`);
    if (!entry) await vault.createFolder(parent);
  }
}

function formatSize(bytes) {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

// ---------------------------------------------------------------------------
// Bidirectional Scanner (Cloud + Local)
// ---------------------------------------------------------------------------

async function scanDrive(api, scope, signal, progress = () => {}) {
  const folders = [{ ...scope.folder, rel: '' }];
  const seen = new Set([scope.folder.id]);
  const folderIds = new Map([['', scope.folder.id]]);
  const files = [];
  const byRel = new Map();
  let skipped = 0;
  let bytes = 0;

  while (folders.length) {
    const folder = folders.pop();
    let page = '';
    do {
      signal.throwIfAborted();
      const result = await api.list(folder, page, 1000, signal);
      for (const file of result.files) {
        if (seen.has(file.id)) continue;
        seen.add(file.id);
        if (file.mimeType === FOLDER_MIME) {
          const childRel = folder.rel ? `${folder.rel}/${file.name}` : file.name;
          folderIds.set(childRel, file.id);
          folders.push({ ...file, rel: childRel });
        } else if (!file.shortcutDetails && isSyncableCloud(file)) {
          const rel = folder.rel ? `${folder.rel}/${file.name}` : file.name;
          const item = { file, rel, folderRel: folder.rel, parentId: folder.id };
          files.push(item);
          if (!byRel.has(rel)) byRel.set(rel, item);
          bytes += Number(file.size || 0);
        } else {
          skipped++;
        }
      }
      progress(files.length);
      page = result.nextPageToken || '';
    } while (page);
  }
  return { api, scope, files, byRel, folderIds, skipped, bytes };
}

function scanLocal(vault, localRoot, historyFolder = '_history') {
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
  return { files, byRel, bytes };
}

// ---------------------------------------------------------------------------
// Modals: Conflict, Export, Connect (3-Platform One-Click + Loopback + Import), LocalRoot, Bulk
// ---------------------------------------------------------------------------

class ConflictModal extends Modal {
  constructor(plugin, record) {
    super(plugin.app);
    this.plugin = plugin;
    this.record = record;
  }

  onOpen() {
    this.setTitle('Google Drive 同步冲突');
    this.contentEl.createEl('p', {
      text: '本地和云端都修改过此文件，已保留两个历史版本（不会自动覆盖）。请检查两个版本并把需要的内容合并到本地文件，再确认更新云端。',
    });
    const { path: localPath, conflict } = this.record;
    new Setting(this.contentEl)
      .setName('检查两个版本')
      .addButton(b => b.setButtonText('打开本地文件').onClick(() => {
        this.close();
        void this.plugin.openLocal(localPath);
      }))
      .addButton(b => b.setButtonText('打开云端副本').onClick(() => {
        this.close();
        void this.plugin.openLocal(conflict.path);
      }));
    new Setting(this.contentEl).addButton(b => b.setButtonText('用本地文件更新 Drive').setCta().onClick(async () => {
      b.setDisabled(true);
      try {
        await this.plugin.enqueue(() => this.plugin.resolveConflict(this.record));
        new Notice('已解决 Google Drive 同步冲突（云端副本文件已保留，可自行决定是否删掉）。');
        this.close();
      } catch (error) {
        new Notice(error.message);
      } finally {
        b.setDisabled(false);
      }
    }));
  }
}

class ExportCredentialsModal extends Modal {
  constructor(plugin, payload) {
    super(plugin.app);
    this.plugin = plugin;
    this.payload = payload;
  }

  onOpen() {
    this.setTitle('导出跨设备同步凭证');
    this.contentEl.createEl('p', {
      text: '把下方凭证发送到你的 Android 手机或 iPad，在插件里点「粘贴同步凭证连接」即可直接使用（连 Client ID/Secret 也会一并填入）。',
    });
    this.contentEl.createEl('p', {
      cls: 'drive-status',
      text: '安全提示：此凭证包含 Google Drive 授权，请仅通过私人加密渠道发给自己，粘贴后请清空剪贴板。',
    });
    const area = this.contentEl.createEl('textarea', {
      cls: 'drive-on-click-textarea',
      attr: { readonly: 'true', 'aria-label': '同步凭证 JSON' },
    });
    area.value = this.payload;
    new Setting(this.contentEl)
      .addButton(b => b.setButtonText('一键复制凭证').setCta().onClick(async () => {
        try {
          await navigator.clipboard.writeText(this.payload);
          new Notice('已复制同步凭证，请粘贴到手机或 iPad 的 Obsidian。');
        } catch {
          area.select();
          new Notice('请手动全选复制文本框中的内容。');
        }
      }))
      .addButton(b => b.setButtonText('关闭').onClick(() => this.close()));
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
    this.setTitle('连接 Google Drive');
    const el = this.contentEl;
    const settings = this.plugin.settings;

    // Method 1: Cross-Platform One-Click Browser Login via GitHub Pages + obsidian:// protocol!
    el.createEl('h3', { text: '方式一：三端一键浏览器登录（推荐 · Windows / Android / iPad 通用）' });
    el.createEl('p', {
      cls: 'drive-status',
      text: `通过你的 GitHub Pages 回调页（${settings.redirectUri}）授权后自动跳回 Obsidian，无需拷贝令牌。`,
    });

    let clientIdVal = settings.oauthClientId || '';
    let clientSecretVal = settings.oauthClientSecret || '';
    let redirectVal = settings.redirectUri || DEFAULT_REDIRECT_URI;

    new Setting(el)
      .setName('Client ID')
      .addText(t => t.setPlaceholder('xxxx.apps.googleusercontent.com').setValue(clientIdVal).onChange(v => { clientIdVal = v.trim(); }));
    new Setting(el)
      .setName('Client Secret')
      .addText(t => {
        t.inputEl.type = 'password';
        t.setPlaceholder('GOCSPX-...');
        t.setValue(clientSecretVal);
        t.onChange(v => { clientSecretVal = v.trim(); });
      });
    new Setting(el)
      .setName('GitHub Pages 回调地址')
      .addText(t => t.setValue(redirectVal).onChange(v => { redirectVal = v.trim(); }));

    const webStatus = el.createEl('p', { cls: 'drive-status', attr: { role: 'status' } });
    new Setting(el).addButton(btn => btn.setButtonText('一键登录 Google 账号').setCta().onClick(async () => {
      btn.setDisabled(true);
      webStatus.setText('正在打开系统浏览器，请在 Google 授权后返回 Obsidian…');
      try {
        const client = validateClientPair(clientIdVal, clientSecretVal);
        const redirectUri = validateRedirectUri(redirectVal);
        await this.plugin.saveOAuthConfig({ oauthClientId: client.id, oauthClientSecret: client.secret, redirectUri });
        this.controller = new AbortController();
        await this.plugin.connectViaProtocolOAuth(client, redirectUri, this.controller.signal);
        new Notice('Google 账号一键登录成功！');
        this.close();
      } catch (error) {
        webStatus.setText(error.message);
      } finally {
        btn.setDisabled(false);
      }
    }));

    el.createEl('hr');

    // Method 2: Paste exported credential JSON (quick multi-device setup)
    el.createEl('h3', { text: '方式二：粘贴同步凭证连接（免输 Client ID/Secret）' });
    el.createEl('p', {
      cls: 'drive-status',
      text: '在已登录的电脑端点击「导出跨设备凭证」，粘贴到下方即可直接同步。',
    });
    const area = el.createEl('textarea', {
      cls: 'drive-on-click-textarea',
      attr: { placeholder: '{"type":"drive-on-click-oauth-v1","id":"...","secret":"...","refresh":"..."}' },
    });
    const importStatus = el.createEl('p', { cls: 'drive-status', attr: { role: 'status' } });
    new Setting(el).addButton(button => button.setButtonText('导入凭证并连接').onClick(async () => {
      button.setDisabled(true);
      importStatus.setText('正在验证凭证并连接 Google Drive…');
      try {
        const creds = readImportedCredentials(area.value);
        await this.plugin.connectImported(creds);
        new Notice('同步凭证验证成功，已连接 Google Drive！');
        this.close();
      } catch (error) {
        importStatus.setText(error.message);
      } finally {
        button.setDisabled(false);
      }
    }));

    // Method 3 (Desktop-only): Classic Desktop App JSON loopback
    if (!Platform.isMobile) {
      el.createEl('hr');
      el.createEl('h3', { text: '方式三：电脑端选择桌面 OAuth JSON（本机回环授权）' });
      const field = el.createEl('input', {
        attr: { type: 'file', accept: '.json,application/json', 'aria-label': 'OAuth 客户端 JSON' },
      });
      const deskStatus = el.createEl('p', { cls: 'drive-status', attr: { role: 'status' } });
      new Setting(el).addButton(button => button.setButtonText('用桌面 JSON 在浏览器授权').onClick(async () => {
        const file = field.files?.[0];
        if (!file || file.size > 65_536) {
          deskStatus.setText('请选择 OAuth 客户端 JSON 文件。');
          return;
        }
        button.setDisabled(true);
        deskStatus.setText('请在系统浏览器里完成授权…');
        try {
          this.controller = new AbortController();
          await this.plugin.connectDesktopOAuth(readClient(await file.text()), this.controller.signal);
          new Notice('已通过 Google 桌面 OAuth 连接。');
          this.close();
        } catch (error) {
          deskStatus.setText(error.message);
        } finally {
          button.setDisabled(false);
        }
      }));
    }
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
    this.setTitle('设置本地同步目录与模式');
    const el = this.contentEl;
    let selectedRoot = this.scope.localRoot ?? defaultLocalRoot(this.app.vault);
    let selectedMode = this.scope.syncMode || (Platform.isMobile ? 'notes' : 'all');

    const rootFolders = this.app.vault.getRoot().children
      .filter(c => c instanceof TFolder && !c.name.startsWith('.'))
      .map(c => c.path)
      .sort((a, b) => a.localeCompare(b));

    new Setting(el)
      .setName('本地映射文件夹')
      .setDesc('将该本地文件夹与当前选定的 Google Drive 目录一一对应双向同步（自动忽略 .obsidian 与 _history）。')
      .addDropdown(dd => {
        dd.addOption('', '整个 Vault 根目录（不含 .obsidian）');
        for (const folder of rootFolders) dd.addOption(folder, folder);
        if (selectedRoot && !rootFolders.includes(selectedRoot)) {
          dd.addOption(selectedRoot, selectedRoot);
        }
        dd.setValue(selectedRoot);
        dd.onChange(val => { selectedRoot = val; });
      });

    new Setting(el)
      .setName('同步模式')
      .setDesc('「全部文件」同步所有笔记、图片和 PDF；「轻量模式」仅自动下载笔记（.md/.canvas/.base），云端附件可在列表按需点开下载，本地新建文件照常上传。')
      .addDropdown(dd => {
        dd.addOption('all', '全部文件（电脑推荐）');
        dd.addOption('notes', '轻量模式：仅自动下载笔记（手机/iPad 推荐）');
        dd.setValue(selectedMode);
        dd.onChange(val => { selectedMode = val; });
      });

    new Setting(el)
      .addButton(b => b.setButtonText('取消').onClick(() => this.close()))
      .addButton(b => b.setButtonText('保存设置').setCta().onClick(() => {
        this.plugin.updateScopeOptions(selectedRoot, selectedMode);
        new Notice(`已更新本地同步目录为「${selectedRoot || '整个库'}」（${selectedMode === 'notes' ? '轻量模式' : '全部文件'}）。`);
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
    this.setTitle('双向全量同步与初始化对齐');
    const { signal } = this.controller;
    const localLabel = this.scope.localRoot || '整个 Vault';
    const modeLabel = this.scope.syncMode === 'notes' ? '轻量模式（仅自动下载笔记，本地新增均上传）' : '全部文件（含图片与 PDF）';
    this.contentEl.createEl('p', { text: `本地「${localLabel}」 ⇄ 云端「${folderLabel(this.scope.trail)}」` });
    this.contentEl.createEl('p', {
      cls: 'drive-status',
      text: `模式：${modeLabel} · 安全策略：绝不自动删除文件，冲突保留双版本，覆盖前自动留档到 ${this.plugin.settings.historyFolder}/`,
    });
    const status = this.contentEl.createEl('p', { text: '正在扫描云端与本地目录…', attr: { role: 'status' } });
    const buttons = new Setting(this.contentEl);
    let closeBtn;
    buttons.addButton(b => {
      closeBtn = b;
      b.setButtonText('关闭').onClick(() => this.close());
    });

    try {
      const cloud = await scanDrive(this.plugin.api, this.scope, signal, found => {
        status.setText(`正在扫描云端目录，已找到 ${found} 个可同步文件…`);
      });
      if (signal.aborted) return;
      const local = scanLocal(this.app.vault, this.scope.localRoot, this.plugin.settings.historyFolder);
      const plan = this.plugin.buildBidirectionalPlan(this.scope, cloud, local);

      status.setText(
        `扫描完成：本地待上传新文件 ${plan.toUpload.length} 个（${formatSize(plan.uploadBytes)}），` +
        `云端待下载新文件 ${plan.toDownload.length} 个（${formatSize(plan.downloadBytes)}），` +
        `两端共有待校验 ${plan.both.length} 个` +
        (plan.skippedNotesMode ? `，轻量模式跳过云端附件 ${plan.skippedNotesMode} 个` : '') + '。'
      );

      this.contentEl.createEl('p', {
        text: `单文件上限 ${maxBytesLabel()}。完成后会自动开启 Google Drive Changes 秒级增量同步；中途随时可停止并续传。`,
      });

      buttons.addButton(startBtn => startBtn.setButtonText('开始双向同步').setCta().onClick(async () => {
        startBtn.setDisabled(true);
        closeBtn.setButtonText('停止并关闭');
        try {
          const result = await this.plugin.executeBidirectionalPlan(plan, signal, info => {
            status.setText(
              `同步中 ${info.done} / ${info.total}：上传 ${info.uploaded}，下载 ${info.downloaded}，` +
              `更新 ${info.updated}，对齐 ${info.aligned}，冲突 ${info.conflicts}，失败 ${info.failed}`
            );
          });
          status.setText(
            `同步完成！上传 ${result.uploaded}，下载 ${result.downloaded}，更新 ${result.updated}，` +
            `一致/对齐 ${result.aligned}，冲突 ${result.conflicts}，未完成 ${result.failed}。${result.problem}`
          );
          closeBtn.setButtonText('关闭');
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

// ---------------------------------------------------------------------------
// Native Obsidian Settings Tab (Remotely Save-style clean settings experience)
// ---------------------------------------------------------------------------

class DriveSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl('h2', { text: 'Google Drive 双向与按需同步' });

    const connectedText = this.plugin.api
      ? (this.plugin.api.kind === 'oauth'
        ? `已连接 Google Drive API${this.plugin.accountEmail ? `（${this.plugin.accountEmail}）` : ''}`
        : `已连接 Windows 桌面版挂载盘（${this.plugin.api.root}）`)
      : '未连接';

    const connSetting = new Setting(containerEl)
      .setName('当前连接状态')
      .setDesc(connectedText)
      .addButton(b => b.setButtonText('打开同步面板').onClick(() => void this.plugin.show()));

    if (this.plugin.api) {
      if (this.plugin.api.kind === 'oauth') {
        connSetting.addButton(b => b.setButtonText('导出跨设备凭证').onClick(() => this.plugin.exportCredentialsDialog()));
      }
      connSetting.addButton(b => b.setButtonText('断开连接').onClick(async () => {
        await this.plugin.disconnect();
        this.display();
      }));
    } else {
      connSetting.addButton(b => b.setButtonText('连接 / 登录').setCta().onClick(() => this.plugin.connectDialog()));
    }

    containerEl.createEl('h3', { text: '三端一键 OAuth 登录配置（GitHub Pages 回调）' });

    new Setting(containerEl)
      .setName('OAuth 回调地址（GitHub Pages）')
      .setDesc('需与 Google Cloud Web OAuth 客户端的 Authorized redirect URIs 完全一致。')
      .addText(t => t
        .setPlaceholder(DEFAULT_REDIRECT_URI)
        .setValue(this.plugin.settings.redirectUri)
        .onChange(async val => {
          this.plugin.settings.redirectUri = val.trim() || DEFAULT_REDIRECT_URI;
          await this.plugin.persistSettings();
        }));

    new Setting(containerEl)
      .setName('Google OAuth Client ID')
      .setDesc('保存在本机插件配置中（已加入 .gitignore，不会上传到 GitHub 或云盘）。')
      .addText(t => t
        .setPlaceholder('xxxx.apps.googleusercontent.com')
        .setValue(this.plugin.settings.oauthClientId)
        .onChange(async val => {
          this.plugin.settings.oauthClientId = val.trim();
          await this.plugin.persistSettings();
        }));

    new Setting(containerEl)
      .setName('Google OAuth Client Secret')
      .setDesc('与上方 Client ID 配套的密钥。')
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
      .setName('一键登录 Google 账号')
      .setDesc('填好上方 Client ID 和 Secret 后，在 Windows / Android / iPad 上直接点此按钮走系统浏览器登录。')
      .addButton(b => b.setButtonText('浏览器一键登录').setCta().onClick(async () => {
        b.setDisabled(true);
        try {
          const client = validateClientPair(this.plugin.settings.oauthClientId, this.plugin.settings.oauthClientSecret);
          const redirectUri = validateRedirectUri(this.plugin.settings.redirectUri);
          new Notice('正在打开浏览器，请在 Google 完成授权后返回 Obsidian…');
          await this.plugin.connectViaProtocolOAuth(client, redirectUri, this.plugin.controller.signal);
          new Notice('Google 账号一键登录成功！');
          this.display();
        } catch (error) {
          new Notice(error.message);
        } finally {
          b.setDisabled(false);
        }
      }));

    containerEl.createEl('h3', { text: '同步策略与历史版本保护' });

    const scope = this.plugin.scope();
    new Setting(containerEl)
      .setName('本地映射目录与同步模式')
      .setDesc(scope
        ? `当前：本地「${scope.localRoot || '整个 Vault'}」⇄ 云端「${folderLabel(scope.trail)}」（${scope.syncMode === 'notes' ? '轻量模式' : '全部文件'}）`
        : '请先在右侧 Google Drive 面板选择一个云端目录并点击「设为同步目录」。')
      .addButton(b => b.setButtonText('修改本地目录/模式').setDisabled(!scope).onClick(() => this.plugin.localRootDialog()));

    new Setting(containerEl)
      .setName('后台自动增量同步间隔')
      .setDesc('通过 Google Drive Changes API 仅拉取变更项，轻量省电。')
      .addDropdown(dd => {
        dd.addOption('0', '关闭（仅手动同步）');
        dd.addOption('1', '每 1 分钟');
        dd.addOption('2', '每 2 分钟（推荐）');
        dd.addOption('5', '每 5 分钟');
        dd.addOption('10', '每 10 分钟');
        dd.setValue(String(this.plugin.settings.autoSyncMinutes));
        dd.onChange(async val => {
          this.plugin.settings.autoSyncMinutes = Number(val) || 0;
          await this.plugin.persistSettings();
          this.plugin.resetAutoSyncTimer();
        });
      });

    new Setting(containerEl)
      .setName('云端覆盖前自动备份本地旧版（_history）')
      .setDesc('当云端新版本即将更新本地 .md 笔记时，先自动把本地旧内容留档到 _history/ 文件夹（不会反向上传到云盘）。')
      .addToggle(t => t
        .setValue(this.plugin.settings.keepHistory)
        .onChange(async val => {
          this.plugin.settings.keepHistory = val;
          await this.plugin.persistSettings();
        }));

    new Setting(containerEl)
      .setName('删除保护与冲突双版本')
      .setDesc('本插件默认绝不自动删除云端或本地任何文件；两端同时修改时永远保留本地文件 + [Drive 冲突] 云端副本。');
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
        if (!scope || relFolder === null || !isSyncableCloud(file)) {
          await api.openWeb(file);
          return;
        }
        const relPath = relFolder ? `${relFolder}/${file.name}` : file.name;
        const record = await this.plugin.enqueue(() => this.plugin.openOrTrack(file, relPath, scope));
        await this.plugin.openLocal(record.path);
        if (record.conflict) new Notice('检测到同步冲突，请点击条目旁的「冲突」按钮查看两个版本。');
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
    el.createEl('h2', { text: 'Google Drive 同步', cls: 'drive-heading' });

    if (!this.plugin.api) {
      el.createEl('p', {
        text: '使用你的 Google 账号一键登录，即可在 Windows / Android / iPad 间双向同步整个 Garten 知识库。',
      });
      const stack = el.createDiv({ cls: 'drive-on-click-login-stack' });
      const loginBtn = stack.createEl('button', { text: '一键登录 / 导入凭证', cls: 'mod-cta' });
      loginBtn.addEventListener('click', () => this.plugin.connectDialog());
      if (!Platform.isMobile) {
        const mountBtn = stack.createEl('button', { text: '使用 Windows Google Drive 桌面版 (G: 盘)' });
        mountBtn.addEventListener('click', async () => {
          mountBtn.disabled = true;
          try { await this.plugin.connectMounted(); }
          catch (error) { new Notice(error.message); }
          finally { mountBtn.disabled = false; }
        });
      }
      return;
    }

    const scope = this.plugin.scope();
    const modeName = this.plugin.api.kind === 'oauth'
      ? `OAuth API${this.plugin.accountEmail ? ` · ${this.plugin.accountEmail}` : ''}`
      : 'Windows 桌面版挂载盘';
    const meta = el.createDiv({ cls: 'drive-meta' });
    meta.createDiv({ text: `连接：${modeName}` });
    if (scope) {
      const localNameText = scope.localRoot || '整个 Vault';
      const syncModeText = scope.syncMode === 'notes' ? '轻量模式（仅自动下笔记）' : '全部文件';
      const incTag = scope.changesToken ? ' · Changes 增量已就绪' : '';
      meta.createDiv({ text: `映射：本地「${localNameText}」⇄ 云端「${folderLabel(scope.trail)}」` });
      meta.createDiv({ text: `模式：${syncModeText} · 已追踪 ${this.plugin.countTracked(scope)} 项${incTag}` });
    } else {
      meta.createDiv({ text: '尚未绑定同步目录：请进入一个云端文件夹后点击「设为同步目录」。' });
    }

    const toolbar = el.createDiv({ cls: 'drive-toolbar' });
    const back = toolbar.createEl('button', { text: '上一级' });
    back.disabled = this.folders.length === 1;
    back.addEventListener('click', () => { this.folders.pop(); void this.load(); });

    toolbar.createEl('button', { text: '刷新' }).addEventListener('click', () => void this.load());

    const pick = toolbar.createEl('button', { text: '设为同步目录' });
    pick.disabled = this.folders.length === 1 || this.loading || !!this.error || scope?.folder.id === this.folders.at(-1).id;
    pick.addEventListener('click', () => this.plugin.setScope(this.folders));

    if (scope) {
      toolbar.createEl('button', { text: '立即同步', cls: 'mod-cta' }).addEventListener('click', () => void this.plugin.sync(true));
      toolbar.createEl('button', { text: '全量对齐' }).addEventListener('click', () => this.plugin.bulkDialog());
      toolbar.createEl('button', { text: '目录/模式' }).addEventListener('click', () => this.plugin.localRootDialog());
      if (scope.folder.id !== this.folders.at(-1).id) {
        toolbar.createEl('button', { text: '回到同步目录' }).addEventListener('click', () => {
          this.folders = [...scope.trail];
          void this.load();
        });
      }
    }

    el.createEl('p', { cls: 'drive-location', text: `当前浏览：${folderLabel(this.folders)}` });
    const hint = scope
      ? '首次请点「全量对齐」完成双向同步并启用秒级增量；平时点「立即同步」即可。'
      : '请先进入你要同步的云端文件夹，再点「设为同步目录」。';
    const status = this.loading ? '正在读取文件列表…' : this.error || this.plugin.syncStatus || hint;
    el.createEl('p', { cls: 'drive-status', text: status, attr: { role: 'status' } });

    if (scope) {
      const conflicts = this.plugin.getConflicts(scope);
      if (conflicts.length) {
        const cBox = el.createDiv({ cls: 'drive-meta' });
        cBox.createDiv({ text: `⚠ 有 ${conflicts.length} 个同步冲突待确认（已保留双版本）：` });
        for (const rec of conflicts.slice(0, 10)) {
          const row = cBox.createDiv({ cls: 'drive-meta-row' });
          row.createSpan({ text: rec.path });
          row.createEl('button', { text: '处理冲突', cls: 'drive-conflict-btn' }).addEventListener('click', () => {
            new ConflictModal(this.plugin, rec).open();
          });
        }
      }
    }

    if (!this.entries.length && !this.loading && !this.error) {
      el.createEl('p', { text: '此云端文件夹为空。可点「全量对齐」把本地 Garten 笔记上传到这里。' });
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
        button.createSpan({ cls: 'drive-entry-state', text: '已同步' });
      }
      button.addEventListener('click', () => void this.choose(file));
      if (record?.conflict) {
        row.createEl('button', { text: '冲突', cls: 'drive-conflict-btn' }).addEventListener('click', () => {
          new ConflictModal(this.plugin, record).open();
        });
        button.addEventListener('contextmenu', event => {
          event.preventDefault();
          new ConflictModal(this.plugin, record).open();
        });
      }
    }

    if (this.page && !this.loading) {
      el.createEl('button', { text: '加载更多' }).addEventListener('click', () => void this.load(true));
    }

    const footer = el.createDiv({ cls: 'drive-actions-footer' });
    if (this.plugin.api.kind === 'oauth') {
      footer.createEl('button', { text: '导出跨设备凭证' }).addEventListener('click', () => this.plugin.exportCredentialsDialog());
    } else if (!Platform.isMobile) {
      footer.createEl('button', { text: '切换为 OAuth（三端互通）' }).addEventListener('click', () => this.plugin.connectDialog());
    }
    footer.createEl('button', { text: '断开/切换账号' }).addEventListener('click', () => void this.plugin.disconnect());
  }
}

// ---------------------------------------------------------------------------
// Main Plugin Class: DriveOnClick v3.0.0
// ---------------------------------------------------------------------------

class DriveOnClick extends Plugin {
  async onload() {
    this.controller = new AbortController();
    this.queue = Promise.resolve();
    this.syncStatus = '';
    this.syncPending = null;
    this.pendingOAuth = null;
    this.autoSyncTimerId = null;
    this.accountEmail = '';

    const rawData = (await this.loadData()) || {};
    this.data = rawData;
    this.settings = { ...DEFAULT_SETTINGS, ...(rawData.settings || {}) };
    if (!this.settings.redirectUri) this.settings.redirectUri = DEFAULT_REDIRECT_URI;

    this.tracked = this.app.loadLocalStorage(TRACKED) || [];
    this.selectedFolder = this.app.loadLocalStorage(SYNC_FOLDER);
    if (this.selectedFolder && typeof this.selectedFolder.localRoot === 'undefined') {
      this.selectedFolder.localRoot = defaultLocalRoot(this.app.vault);
      this.selectedFolder.syncMode = Platform.isMobile ? 'notes' : 'all';
    }

    const secretRaw = this.readStoredSecret();
    const mounted = !Platform.isMobile ? this.app.loadLocalStorage(MOUNTED) : null;
    if (mounted) {
      this.api = new MountedDrive(mounted);
      this.account = `desktop:${mounted.toLowerCase()}`;
      this.accountEmail = mounted;
    } else if (secretRaw) {
      try {
        const credentials = JSON.parse(secretRaw);
        this.account = credentials.account;
        this.accountEmail = credentials.email || '';
        this.api = new DriveApi(credentials, this.controller.signal);
      } catch { /* Damaged credentials can be replaced from ConnectModal */ }
    }

    // Register obsidian://drive-on-click deep-link handler for Windows / Android / iPad OAuth!
    this.registerObsidianProtocolHandler(PROTOCOL_ACTION, params => {
      void this.handleOAuthProtocolCallback(params);
    });

    this.addSettingTab(new DriveSettingTab(this.app, this));
    this.registerView(VIEW, leaf => new DriveView(leaf, this));
    this.addRibbonIcon('hard-drive', '打开 Google Drive 同步', () => void this.show());
    this.addCommand({ id: 'open', name: '打开 Google Drive 面板', callback: () => void this.show() });
    this.addCommand({ id: 'connect', name: '一键登录 / 导入 Google Drive 凭证', callback: () => this.connectDialog() });
    this.addCommand({ id: 'export-creds', name: '导出跨设备同步凭证', callback: () => this.exportCredentialsDialog() });
    this.addCommand({ id: 'local-root', name: '设置本地同步目录与模式', callback: () => this.localRootDialog() });
    this.addCommand({ id: 'sync', name: '立即双向同步（Changes 增量）', callback: () => void this.sync(true) });
    this.addCommand({ id: 'sync-all', name: '打开双向全量对齐窗口', callback: () => this.bulkDialog() });

    this.registerEvent(this.app.vault.on('delete', file => this.detachLocal(file.path)));
    this.registerEvent(this.app.vault.on('rename', (_file, previousPath) => this.detachLocal(previousPath)));
    this.resetAutoSyncTimer();
    this.app.workspace.onLayoutReady(() => void this.sync(false));
  }

  onunload() {
    this.controller?.abort();
    this.cancelPendingOAuth();
    if (this.autoSyncTimerId !== null) {
      window.clearInterval(this.autoSyncTimerId);
      this.autoSyncTimerId = null;
    }
    this.connectModal?.close();
    this.bulkModal?.close();
    this.localRootModal?.close();
    this.exportModal?.close();
  }

  resetAutoSyncTimer() {
    if (this.autoSyncTimerId !== null) {
      window.clearInterval(this.autoSyncTimerId);
      this.autoSyncTimerId = null;
    }
    const mins = Number(this.settings.autoSyncMinutes);
    if (mins > 0) {
      this.autoSyncTimerId = window.setInterval(() => void this.sync(false), mins * 60_000);
      this.registerInterval(this.autoSyncTimerId);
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
  // Cross-Platform Protocol OAuth (GitHub Pages -> obsidian://drive-on-click)
  // -------------------------------------------------------------------------

  cancelPendingOAuth(reason = 'Google 授权已取消。') {
    if (!this.pendingOAuth) return;
    const p = this.pendingOAuth;
    this.pendingOAuth = null;
    clearTimeout(p.timer);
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
      const timer = setTimeout(() => {
        if (this.pendingOAuth?.state === state) {
          this.pendingOAuth = null;
          reject(new DriveError('Google 授权超时（5 分钟未返回 Obsidian），请重试。'));
        }
      }, OAUTH_TIMEOUT_MS);

      const onAbort = () => {
        if (this.pendingOAuth?.state === state) {
          clearTimeout(timer);
          this.pendingOAuth = null;
          reject(new DriveError('Google 授权已取消。'));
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
    if (!tokens.refresh_token) throw new DriveError('Google 未返回长期同步令牌，请在授权页勾选全部权限后重试。');
    await this.activateOAuthCredentials({ ...client, refresh: tokens.refresh_token }, tokens, signal);
  }

  handleOAuthProtocolCallback(params) {
    const pending = this.pendingOAuth;
    if (!pending) {
      if (params?.code || params?.error) {
        new Notice('收到过期的 Google 授权回调，请重新点击登录。');
      }
      return;
    }
    if (params?.state !== pending.state) {
      new Notice('Google 授权校验（state）不匹配，已忽略此回调。');
      return;
    }
    this.pendingOAuth = null;
    clearTimeout(pending.timer);
    pending.signal?.removeEventListener('abort', pending.onAbort);
    if (params.error || !params.code) {
      pending.reject(new DriveError(`Google 授权未完成${params.error ? `（${params.error}）` : ''}。`));
      return;
    }
    pending.resolve(params.code);
  }

  // -------------------------------------------------------------------------
  // Account & Scope Management
  // -------------------------------------------------------------------------

  record(id) {
    return this.tracked.find(entry => entry.id === id && entry.account === this.account);
  }

  countTracked(scope) {
    return this.tracked.filter(e => e.account === this.account && e.scopeId === scope.folder.id && !e.detached).length;
  }

  getConflicts(scope) {
    return this.tracked.filter(
      e => e.account === this.account && e.scopeId === scope.folder.id && !e.detached && e.conflict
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
    this.syncStatus = '';
    this.refreshViews();
    new Notice(`已将云端「${folder.name}」与本地「${this.selectedFolder.localRoot || '整个 Vault'}」绑定。`);
  }

  updateScopeOptions(localRoot, syncMode) {
    const scope = this.scope();
    if (!scope) return;
    const nextRoot = cleanLocalRoot(localRoot);
    const nextMode = syncMode === 'notes' ? 'notes' : 'all';
    if (scope.localRoot !== nextRoot || scope.syncMode !== nextMode) {
      scope.changesToken = ''; // Re-align cleanly on next sync when localRoot or mode changes
    }
    scope.localRoot = nextRoot;
    scope.syncMode = nextMode;
    this.app.saveLocalStorage(SYNC_FOLDER, scope);
    this.refreshViews();
  }

  requireScope(scope) {
    this.controller.signal.throwIfAborted();
    if (!scope || scope !== this.scope()) throw new DriveError('同步目录已更改，请重新开始。');
  }

  async inScope(file, scope, signal) {
    this.requireScope(scope);
    const inside = await this.api.isInside(file, scope.folder, signal);
    this.requireScope(scope);
    return inside;
  }

  saveTracked() {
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

  connectDialog() {
    this.connectModal?.close();
    this.connectModal = new ConnectModal(this);
    this.connectModal.open();
  }

  localRootDialog() {
    const scope = this.scope();
    if (!scope) {
      new Notice('请先在 Google Drive 面板选择一个同步目录。');
      return;
    }
    this.localRootModal?.close();
    this.localRootModal = new LocalRootModal(this, scope);
    this.localRootModal.open();
  }

  exportCredentialsDialog() {
    if (!this.api || this.api.kind !== 'oauth') {
      new Notice('请先通过 Google OAuth 登录后，再导出跨设备凭证。');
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
      this.app.saveLocalStorage(MOUNTED, null);
      await this.writeStoredSecret('');
      this.api = null;
      this.account = '';
      this.accountEmail = '';
      this.syncStatus = '';
    });
    this.refreshViews();
    new Notice('已断开 Google Drive 连接。');
  }

  async connectMounted() {
    const api = await MountedDrive.find();
    const acct = await api.account();
    await this.enqueue(async () => {
      this.app.saveLocalStorage(MOUNTED, api.root);
      this.account = acct.id;
      this.accountEmail = acct.email;
      this.api = api;
      this.syncStatus = '';
    });
    await this.reloadViews();
  }

  async connectDesktopOAuth(client, signal) {
    const tokens = await authorizeDesktopLoopback(client, signal);
    if (!tokens.refresh_token) throw new DriveError('Google 未授权持续同步，请重新连接。');
    await this.activateOAuthCredentials({ ...client, refresh: tokens.refresh_token }, tokens, signal);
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
      this.app.saveLocalStorage(MOUNTED, null);
      await this.writeStoredSecret(JSON.stringify(credentials));
      this.account = acct.id;
      this.accountEmail = acct.email;
      this.api = api;
      this.syncStatus = '';
    });
    await this.reloadViews();
  }

  bulkDialog() {
    if (!this.api) { void this.show(); return; }
    const scope = this.scope();
    if (!scope) { new Notice('先进入一个云端文件夹，再点「设为同步目录」。'); return; }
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
  }

  async openLocal(vaultPath) {
    const file = this.app.vault.getAbstractFileByPath(vaultPath);
    if (file instanceof TFile) await this.app.workspace.getLeaf('tab').openFile(file);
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
    await this.app.vault.createBinary(target, toArrayBuffer(utf8Encode(currentText)));
  }

  // -------------------------------------------------------------------------
  // Bidirectional Sync Primitives
  // -------------------------------------------------------------------------

  async ensureRemoteFolderPath(folderIdsCache, folderRel, signal) {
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
      const created = await this.api.createFolder(parentId, seg, signal);
      folderIdsCache.set(curRel, created.id);
      parentId = created.id;
    }
    return parentId;
  }

  async uploadNewLocal(localFile, relPath, scope, folderIdsCache, signal) {
    this.requireScope(scope);
    if (localFile.stat?.size > maxBytes()) {
      throw new DriveError(`本地文件超过 ${maxBytesLabel()}：${localFile.path}`);
    }
    const bytes = new Uint8Array(await this.app.vault.readBinary(localFile));
    if (bytes.byteLength > maxBytes()) {
      throw new DriveError(`本地文件超过 ${maxBytesLabel()}：${localFile.path}`);
    }
    const localHash = sum(bytes);
    const slash = relPath.lastIndexOf('/');
    const folderRel = slash >= 0 ? relPath.slice(0, slash) : '';
    const fileName = slash >= 0 ? relPath.slice(slash + 1) : relPath;
    const parentId = await this.ensureRemoteFolderPath(folderIdsCache, folderRel, signal);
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
    return record;
  }

  async alignExistingPair(localFile, cloudFile, scope, signal) {
    this.requireScope(scope);
    const existingById = this.record(cloudFile.id);
    if (existingById && !existingById.detached && existingById.path === localFile.path && existingById.scopeId === scope.folder.id) {
      return this.syncOne(existingById, scope, cloudFile, signal);
    }
    const localBytes = new Uint8Array(await this.app.vault.readBinary(localFile));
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

    if (localHash === remoteHash) return 'aligned';
    if (!remoteBytes) remoteBytes = await this.api.download(cloudFile, signal);
    await this.preserveConflict(record, cloudFile, remoteBytes);
    return 'conflict';
  }

  async openOrTrack(requested, relPath, scope, signal) {
    this.requireScope(scope);
    const vault = this.app.vault;
    const existing = this.record(requested.id);
    let local;
    if (existing && !existing.detached) {
      const candidate = vault.getAbstractFileByPath(existing.path);
      if (candidate instanceof TFile && await this.confirmDownload(existing, candidate)) {
        if (existing.scopeId === scope.folder.id) return existing;
        local = candidate;
      }
    }
    const file = requested.md5Checksum || requested.version ? requested : (await this.api.info(requested, signal)).file;
    if (file.trashed || !isSyncableCloud(file)) {
      throw new DriveError('这个文件无法在 Obsidian 中同步，请在 Google Drive 中打开。');
    }
    if (local) {
      existing.scopeId = scope.folder.id;
      this.saveTracked();
      return existing;
    }
    const bytes = await this.api.download(file, signal);
    this.requireScope(scope);

    const safeSegments = relPath.split('/').filter(Boolean).map(localName);
    const targetRel = safeSegments.join('/');
    const basePath = toVaultPath(scope.localRoot, targetRel);
    const parentFolder = basePath.includes('/') ? basePath.slice(0, basePath.lastIndexOf('/')) : '';
    await ensureFolders(vault, parentFolder);
    this.requireScope(scope);

    let destPath = basePath;
    const taken = candidate => vault.getAbstractFileByPath(candidate) ||
      this.tracked.some(entry => entry !== existing && !entry.detached && entry.path === candidate);
    if (taken(destPath)) {
      const suffix = (await sha256Hex(`${this.account}/${file.id}`)).slice(0, 10);
      for (let i = 0; taken(destPath); i++) {
        destPath = insertSuffix(basePath, `[${suffix}${i ? `-${i}` : ''}]`);
      }
    }

    const record = existing || {};
    Object.assign(record, {
      account: this.account,
      id: file.id,
      resourceKey: file.resourceKey || requested.resourceKey || '',
      path: destPath,
      scopeId: scope.folder.id,
      localHash: sum(bytes),
      localMtime: 0,
      localSize: bytes.byteLength,
      driveRevision: signature(file),
      pending: true,
      detached: false,
      conflict: null,
    });
    if (!existing) this.tracked.push(record);
    this.saveTracked();
    const createdFile = await vault.createBinary(destPath, toArrayBuffer(bytes));
    record.pending = false;
    record.localMtime = createdFile.stat?.mtime || 0;
    record.localSize = createdFile.stat?.size ?? bytes.byteLength;
    this.saveTracked();
    return record;
  }

  async confirmDownload(record, file) {
    if (!record.pending) return true;
    const bytes = new Uint8Array(await this.app.vault.readBinary(file));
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
    if (record.conflict?.revision === remote && this.app.vault.getAbstractFileByPath(record.conflict.path)) return;
    const checksum = sum(u8);
    const label = checksum.slice(0, 8);
    let conflictPath = insertSuffix(record.path, `[Drive 冲突 ${label}]`);
    const vault = this.app.vault;
    for (let i = 2; vault.getAbstractFileByPath(conflictPath); i++) {
      const copy = vault.getAbstractFileByPath(conflictPath);
      if (copy instanceof TFile && sum(new Uint8Array(await vault.readBinary(copy))) === checksum) break;
      conflictPath = insertSuffix(record.path, `[Drive 冲突 ${label}-${i}]`);
    }
    if (!vault.getAbstractFileByPath(conflictPath)) {
      await vault.createBinary(conflictPath, toArrayBuffer(u8));
    }
    record.conflict = { path: conflictPath, revision: remote };
    this.saveTracked();
  }

  async replaceLocal(local, beforeHash, bytes, scope) {
    const vault = this.app.vault;
    const u8 = toUint8(bytes);
    this.controller.signal.throwIfAborted();
    if (local.extension !== 'md') {
      if (sum(new Uint8Array(await vault.readBinary(local))) !== beforeHash) return false;
      await vault.modifyBinary(local, toArrayBuffer(u8));
      return true;
    }
    const text = utf8DecodeStrict(u8);
    if (text === null) throw new DriveError('该笔记的云端文件不是有效的 UTF-8 编码。');
    let previousText = null;
    let replaced = false;
    await vault.process(local, current => {
      if (sum(utf8Encode(current)) !== beforeHash) return current;
      previousText = current;
      replaced = true;
      return text;
    });
    if (replaced && previousText !== null && previousText !== text) {
      try {
        await this.backupLocalNoteToHistory(local, previousText, scope);
      } catch { /* Non-fatal: never block sync if history backup fails */ }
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
      throw new DriveError('当前同步目录无法更新此云端文件。');
    }
    const myHash = sum(u8);
    if (latest.file.md5Checksum === myHash) return latest.file;
    if (signature(latest.file) !== beforeRevision || record.detached || local.path !== record.path ||
        sum(new Uint8Array(await this.app.vault.readBinary(local))) !== myHash) {
      throw new DriveError('文件在同步过程中有新改动，请重新同步。', 412);
    }
    this.requireScope(scope);
    try {
      return await this.api.upload(latest.file, latest.etag, u8, signal);
    } catch (error) {
      if (error.driveCopy) await this.preserveConflict(record, latest.file, error.driveCopy);
      throw error;
    }
  }

  async syncOne(record, scope, prefetchedCloud = null, signal = null) {
    this.requireScope(scope);
    const vault = this.app.vault;
    const local = vault.getAbstractFileByPath(record.path);
    if (record.detached || !(local instanceof TFile) || !await this.confirmDownload(record, local)) return 'missing';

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
    if (local.stat?.size > limit) throw new DriveError(`本地文件超过 ${maxBytesLabel()}。`);
    const bytes = new Uint8Array(await vault.readBinary(local));
    if (bytes.byteLength > limit) throw new DriveError(`本地文件超过 ${maxBytesLabel()}。`);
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
      if (record.conflict?.revision === driveRevision && vault.getAbstractFileByPath(record.conflict.path)) {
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
      if (localChanged || record.conflict || !await this.replaceLocal(local, localHash, remote, scope)) {
        await this.preserveConflict(record, file, remote);
        return 'conflict';
      }
      const refreshedLocal = vault.getAbstractFileByPath(record.path);
      this.accept(record, file, remoteHash, refreshedLocal instanceof TFile ? refreshedLocal : local);
      return 'updated';
    }

    const updated = await this.push(record, driveRevision, local, bytes, scope, signal);
    this.accept(record, updated, localHash, local);
    return 'updated';
  }

  async resolveConflict(record) {
    const scope = this.scope();
    if (!record.conflict || this.record(record.id) !== record || !scope || record.scopeId !== scope.folder.id) {
      throw new DriveError('此文件不在当前同步目录。');
    }
    const local = this.app.vault.getAbstractFileByPath(record.path);
    if (!(local instanceof TFile) || record.detached) throw new DriveError('找不到本地文件。');
    const bytes = new Uint8Array(await this.app.vault.readBinary(local));
    if (bytes.byteLength > maxBytes()) throw new DriveError(`本地文件超过 ${maxBytesLabel()}。`);
    const updated = await this.push(record, record.conflict.revision, local, bytes, scope);
    this.accept(record, updated, sum(bytes), local);
    this.refreshViews();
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

    for (const cld of cloud.files) {
      if (local.byRel.has(cld.rel)) continue;
      const existing = this.record(cld.file.id);
      if (existing && existing.detached && existing.scopeId === scope.folder.id) continue;
      if (notesOnly && !isNoteFile(cld.file.name)) {
        skippedNotesMode++;
        continue;
      }
      toDownload.push(cld);
      downloadBytes += Number(cld.file.size || 0);
    }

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
      if (this.api !== plan.api) throw new DriveError('Google Drive 连接已切换，请重新扫描。');
      const scope = plan.scope;
      this.requireScope(scope);
      let startToken = '';
      if (this.api.kind === 'oauth' && typeof this.api.getStartPageToken === 'function') {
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
        problem: '',
      };

      const checkpoint = () => {
        if (res.done % 10 === 0) this.saveTracked();
        progress({ ...res });
      };

      try {
        for (const item of plan.both) {
          signal.throwIfAborted();
          this.requireScope(scope);
          try {
            const state = await this.alignExistingPair(item.local, item.cloud, scope, signal);
            if (state === 'conflict') res.conflicts++;
            else if (state === 'updated') res.updated++;
            else if (state === 'clean' || state === 'aligned') res.aligned++;
            else res.failed++;
          } catch (error) {
            res.failed++;
            res.problem ||= error.message;
            if (error.status === 401) break;
          }
          res.done++;
          checkpoint();
        }

        for (const loc of plan.toUpload) {
          signal.throwIfAborted();
          this.requireScope(scope);
          try {
            await this.uploadNewLocal(loc.file, loc.rel, scope, plan.folderIds, signal);
            res.uploaded++;
          } catch (error) {
            res.failed++;
            res.problem ||= error.message;
            if (error.status === 401) break;
          }
          res.done++;
          checkpoint();
        }

        for (const cld of plan.toDownload) {
          signal.throwIfAborted();
          this.requireScope(scope);
          try {
            await this.openOrTrack(cld.file, cld.rel, scope, signal);
            res.downloaded++;
          } catch (error) {
            res.failed++;
            res.problem ||= error.message;
            if (error.status === 401) break;
          }
          res.done++;
          checkpoint();
        }
      } finally {
        this.saveTracked();
      }

      if (!signal.aborted && scope === this.scope()) {
        scope.followNew = true;
        scope.scannedAt = Date.now();
        if (startToken && res.failed === 0) {
          // Advance past our own uploads so next incremental sync starts cleanly
          try { scope.changesToken = await this.api.getStartPageToken(signal); }
          catch { scope.changesToken = startToken; }
        }
        this.app.saveLocalStorage(SYNC_FOLDER, scope);
        this.refreshViews();
      }
      return res;
    });
  }

  // Fast incremental sync using Google Drive Changes API + local mtime/size scan!
  async syncIncrementalViaChanges(scope, signal, stats) {
    let problem = '';
    const { changes, newStartPageToken } = await this.api.listChanges(scope.changesToken, signal);
    const folderMetaCache = new Map();
    const handledCloudIds = new Set();

    // 1. Process cloud changes (typically 0 to a few items!)
    for (const ch of changes) {
      if (signal.aborted || this.scope() !== scope) return problem;
      const file = ch.file;
      if (ch.removed || !file || file.trashed) {
        // Safe preservation: never delete local files when cloud removes them
        continue;
      }
      if (file.mimeType === FOLDER_MIME || file.shortcutDetails || !isSyncableCloud(file)) continue;
      handledCloudIds.add(file.id);

      const tracked = this.record(file.id);
      if (tracked && !tracked.detached && tracked.scopeId === scope.folder.id) {
        try {
          const st = await this.syncOne(tracked, scope, file, signal);
          if (st === 'conflict') stats.conflict++;
          else if (st === 'updated') stats.updated++;
          else stats.clean++;
        } catch (error) {
          stats.failed++;
          problem ||= error.message;
          if (error.status === 401) return problem;
        }
        continue;
      }

      // Untracked cloud file: check if it lives inside our synced folder
      try {
        const rel = await this.api.getRelPathInScope(file, scope.folder, folderMetaCache, signal);
        if (!rel) continue;
        if (tracked && tracked.detached && tracked.scopeId === scope.folder.id) continue;
        const localPath = toVaultPath(scope.localRoot, rel.split('/').filter(Boolean).map(localName).join('/'));
        const localFile = this.app.vault.getAbstractFileByPath(localPath);
        if (localFile instanceof TFile) {
          const st = await this.alignExistingPair(localFile, file, scope, signal);
          if (st === 'conflict') stats.conflict++;
          else if (st === 'updated') stats.updated++;
          else stats.clean++;
        } else {
          if (scope.syncMode === 'notes' && !isNoteFile(file.name)) continue;
          await this.openOrTrack(file, rel, scope, signal);
          stats.downloaded++;
        }
      } catch (error) {
        stats.failed++;
        problem ||= error.message;
        if (error.status === 401) return problem;
      }
    }

    // 2. Process local changes & newly created local files in milliseconds
    const trackedByPath = new Map();
    for (const e of this.tracked) {
      if (e.account === this.account && e.scopeId === scope.folder.id && !e.detached) {
        trackedByPath.set(e.path, e);
      }
    }
    const localScan = scanLocal(this.app.vault, scope.localRoot, this.settings.historyFolder);
    const folderIdsCache = new Map([['', scope.folder.id]]);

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
        try {
          const st = await this.syncOne(rec, scope, null, signal);
          if (st === 'conflict') stats.conflict++;
          else if (st === 'updated') stats.updated++;
          else stats.clean++;
        } catch (error) {
          stats.failed++;
          problem ||= error.message;
          if (error.status === 401) return problem;
        }
      } else {
        // Brand-new local file! Upload to Drive
        try {
          await this.uploadNewLocal(loc.file, loc.rel, scope, folderIdsCache, signal);
          stats.uploaded++;
        } catch (error) {
          stats.failed++;
          problem ||= error.message;
          if (error.status === 401) return problem;
        }
      }
    }

    this.saveTracked();
    if (!stats.failed && newStartPageToken) {
      // If we uploaded/updated files, advance token so next poll doesn't re-fetch our own writes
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
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW)) leaf.view.render();
  }

  async sync(manual) {
    if (!this.api) {
      if (manual) this.connectDialog();
      return;
    }
    const scope = this.scope();
    if (!scope) {
      if (manual) new Notice('先在 Google Drive 面板选择一个同步目录。');
      return;
    }
    if (this.syncPending) return this.syncPending;

    this.syncPending = this.enqueue(async () => {
      const signal = this.controller.signal;
      const stats = { clean: 0, uploaded: 0, downloaded: 0, updated: 0, conflict: 0, failed: 0 };
      let problem = '';

      // Fast path: Google Drive Changes API incremental sync!
      if (this.api.kind === 'oauth' && scope.changesToken && typeof this.api.listChanges === 'function') {
        try {
          problem = await this.syncIncrementalViaChanges(scope, signal, stats);
        } catch (error) {
          if (error.status === 400 || error.status === 410) {
            // Expired token -> clear and fall back to full scan below
            scope.changesToken = '';
            this.app.saveLocalStorage(SYNC_FOLDER, scope);
          } else {
            stats.failed++;
            problem = error.message;
          }
        }
      }

      // Fallback / Initial full scan (or MountedDrive)
      if (!scope.changesToken && stats.failed === 0) {
        const shouldFullScan = manual || (scope.followNew && Date.now() - (scope.scannedAt || 0) >= FOLDER_CHECK_MS);
        if (shouldFullScan) {
          try {
            const cloud = await scanDrive(this.api, scope, signal);
            const local = scanLocal(this.app.vault, scope.localRoot, this.settings.historyFolder);
            const plan = this.buildBidirectionalPlan(scope, cloud, local);

            for (const item of plan.both) {
              if (signal.aborted || this.scope() !== scope) return;
              try {
                const st = await this.alignExistingPair(item.local, item.cloud, scope, signal);
                if (st === 'conflict') stats.conflict++;
                else if (st === 'updated') stats.updated++;
                else stats.clean++;
              } catch (error) {
                stats.failed++;
                problem ||= error.message;
                if (error.status === 401) break;
              }
            }
            for (const loc of plan.toUpload) {
              if (signal.aborted || this.scope() !== scope) return;
              try {
                await this.uploadNewLocal(loc.file, loc.rel, scope, plan.folderIds, signal);
                stats.uploaded++;
              } catch (error) {
                stats.failed++;
                problem ||= error.message;
                if (error.status === 401) break;
              }
            }
            for (const cld of plan.toDownload) {
              if (signal.aborted || this.scope() !== scope) return;
              try {
                await this.openOrTrack(cld.file, cld.rel, scope, signal);
                stats.downloaded++;
              } catch (error) {
                stats.failed++;
                problem ||= error.message;
                if (error.status === 401) break;
              }
            }
            this.saveTracked();
            scope.scannedAt = Date.now();
            if (this.api.kind === 'oauth' && stats.failed === 0 && typeof this.api.getStartPageToken === 'function') {
              try { scope.changesToken = await this.api.getStartPageToken(signal); } catch { /* Optional */ }
            }
            this.app.saveLocalStorage(SYNC_FOLDER, scope);
          } catch (error) {
            stats.failed++;
            problem = error.message;
          }
        } else {
          const known = this.tracked.filter(e => e.account === this.account && e.scopeId === scope.folder.id && !e.detached);
          for (const record of known) {
            if (signal.aborted || this.scope() !== scope) return;
            const local = this.app.vault.getAbstractFileByPath(record.path);
            if (!(local instanceof TFile)) continue;
            const statUnchanged = record.localMtime && local.stat?.mtime === record.localMtime && local.stat?.size === record.localSize;
            if (statUnchanged && !record.conflict) {
              stats.clean++;
              continue;
            }
            try {
              const st = await this.syncOne(record, scope, null, signal);
              if (st === 'conflict') stats.conflict++;
              else if (st === 'updated') stats.updated++;
              else stats.clean++;
            } catch (error) {
              stats.failed++;
              problem ||= error.message;
              if (error.status === 401) break;
            }
          }
        }
      }

      if (signal.aborted || this.scope() !== scope) return;
      const parts = [`已核对 ${stats.clean + stats.updated + stats.uploaded + stats.downloaded} 项`];
      if (stats.uploaded) parts.push(`上传 ${stats.uploaded} 项`);
      if (stats.downloaded) parts.push(`下载 ${stats.downloaded} 项`);
      if (stats.updated) parts.push(`更新 ${stats.updated} 项`);
      if (stats.conflict) parts.push(`${stats.conflict} 项冲突`);
      if (stats.failed) parts.push(`失败 ${stats.failed} 项：${problem}`);
      this.syncStatus = parts.join(' · ');
      this.refreshViews();
      if (manual) new Notice(`Google Drive · ${this.syncStatus}`);
    }).catch(error => {
      if (manual && !this.controller.signal.aborted) new Notice(error.message);
    }).finally(() => {
      this.syncPending = null;
    });

    return this.syncPending;
  }
}

module.exports = DriveOnClick;
module.exports._test = {
  DEFAULT_REDIRECT_URI,
  md5Hex,
  sha256Hex,
  sha256Base64Url,
  toBase64Url,
  fromBase64Url,
  utf8Encode,
  utf8Decode,
  utf8DecodeStrict,
  bytesEqual,
  concatBytes,
  validateClientPair,
  validateRedirectUri,
  buildGoogleAuthUrl,
  readClient,
  readImportedCredentials,
  localName,
  cleanLocalRoot,
  toVaultPath,
  toRelPath,
  isHistoryRelPath,
  guessMimeType,
  DriveApi,
  MountedDrive,
  scanDrive,
  scanLocal,
};
