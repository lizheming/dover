// Cloudflare Workers entry point. The Node/Koa entry points are unchanged.
const COVER_PATH = /^\/(movie|book|music|game|celebrity)\/([0-9]{1,20})\.jpg$/i;
const MAX_IMAGE = 10 * 1024 * 1024;
const MAX_METADATA = 1024 * 1024;
const CACHE_CONTROL = 'public, max-age=3600';
const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);

class OriginError extends Error {
  constructor(status) {
    super('Dover upstream request failed');
    this.status = status;
  }
}

async function readBytes(response, limit) {
  if (!response.body) throw new OriginError(502);
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body.cancel();
    throw new OriginError(502);
  }
  const chunks = [];
  const reader = response.body.getReader();
  let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        await reader.cancel();
        throw new OriginError(502);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function coverType(bytes) {
  const starts = (...prefix) => prefix.every((value, index) => bytes[index] === value);
  const ascii = (offset, size) => String.fromCharCode(...bytes.subarray(offset, offset + size));
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (starts(0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10)) return 'image/png';
  if (['GIF87a', 'GIF89a'].includes(ascii(0, 6))) return 'image/gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 4) === 'WEBP') return 'image/webp';
  throw new OriginError(502);
}

function coverUrl(value, base) {
  if (typeof value !== 'string' || !value) throw new OriginError(404);
  const url = new URL(value, base);
  if (url.protocol !== 'https:' || url.username || url.password || url.port ||
      !/^(?:[a-z0-9-]+\.)+(?:doubanio\.com|douban\.com)$/.test(url.hostname)) {
    throw new OriginError(502);
  }
  return url;
}

async function fetchCover(type, id, env) {
  let subjectURL = new URL(`https://frodo.douban.com/api/v2/${type}/${id}`);
  subjectURL.searchParams.set('apiKey', env.DOUBAN_API_KEY);
  const headers = {
    accept: 'application/json',
    'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 15_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.16',
    referer: 'https://servicewechat.com/wx2f9b06c1de1ccfca/84/page-frame.html',
  };
  if (env.AUTH_TOKEN) headers.authorization = `Bearer ${env.AUTH_TOKEN}`;
  const signal = AbortSignal.timeout(15000);
  let metadata;
  for (let attempt = 0; attempt <= 2; attempt++) {
    metadata = await fetch(subjectURL, { headers, redirect: 'manual', signal });
    if (!REDIRECT_STATUS.has(metadata.status)) break;
    const location = metadata.headers.get('location');
    await metadata.body?.cancel();
    if (!location || attempt === 2) throw new OriginError(502);
    const next = new URL(location, subjectURL);
    if (next.origin !== subjectURL.origin || next.username || next.password ||
        !/^\/(?:rexxar\/)?api\/v2\/(?:movie|tv|book|music|game|celebrity)\/[0-9]+\/?$/.test(next.pathname)) {
      throw new OriginError(502);
    }
    next.searchParams.set('apiKey', env.DOUBAN_API_KEY);
    subjectURL = next;
  }
  if (!metadata.ok) {
    await metadata.body?.cancel();
    throw new OriginError(metadata.status === 404 || metadata.status === 410 ? 404 : 502);
  }
  const subject = JSON.parse(new TextDecoder().decode(await readBytes(metadata, MAX_METADATA)));
  if (!subject || subject.code) throw new OriginError(502);
  let url = coverUrl(type === 'celebrity' ? subject.cover_img?.url : subject.cover_url);
  for (let attempt = 0; attempt <= 2; attempt++) {
    // Deliberately do not forward the metadata API token or key to the image host.
    const response = await fetch(url, {
      headers: { referer: 'https://www.douban.com/' },
      redirect: 'manual',
      signal,
    });
    if (REDIRECT_STATUS.has(response.status)) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!location || attempt === 2) throw new OriginError(502);
      url = coverUrl(location, url);
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new OriginError(response.status === 404 || response.status === 410 ? 404 : 502);
    }
    const bytes = await readBytes(response, MAX_IMAGE);
    return { bytes, contentType: coverType(bytes) };
  }
}

function imageResponse(request, body, metadata, etag, size, result) {
  const headers = new Headers({
    'content-type': metadata?.contentType || 'image/jpeg',
    'cache-control': metadata?.cacheControl || CACHE_CONTROL,
    'x-content-type-options': 'nosniff',
    'x-dover-cache': result,
    etag,
  });
  const notModified = request.headers.get('if-none-match')?.split(',')
    .some((tag) => tag.trim() === '*' || tag.trim().replace(/^W\//, '') === etag);
  if (notModified) return new Response(null, { status: 304, headers });
  headers.set('content-length', String(size));
  return new Response(request.method === 'HEAD' ? null : body, { headers });
}

async function fill(key, type, id, env) {
  if (!env.DOUBAN_API_KEY) throw new Error('DOUBAN_API_KEY is not configured');
  const { bytes, contentType } = await fetchCover(type, id, env);
  const httpMetadata = { contentType, cacheControl: CACHE_CONTROL };
  const object = await env.COVERS.put(key, bytes, {
    httpMetadata,
    onlyIf: { etagDoesNotMatch: '*' },
  });
  return object
    ? { body: bytes, httpMetadata, httpEtag: object.httpEtag, size: object.size }
    : env.COVERS.get(key);
}

function failure(status, headers = {}) {
  return new Response(null, { status, headers: { 'cache-control': 'no-store', ...headers } });
}

export default {
  async fetch(request, env) {
    const match = COVER_PATH.exec(new URL(request.url).pathname);
    if (!match) return failure(404);
    if (!['GET', 'HEAD'].includes(request.method)) return failure(405, { allow: 'GET, HEAD' });

    const type = match[1].toLowerCase();
    const id = match[2];
    const key = `${type}/${id}.jpg`;
    try {
      const object = await (request.method === 'HEAD' ? env.COVERS.head(key) : env.COVERS.get(key));
      if (object) {
        const response = imageResponse(request, object.body, object.httpMetadata, object.httpEtag, object.size, 'HIT');
        if (response.status === 304) await object.body?.cancel();
        return response;
      }
      const filled = await fill(key, type, id, env);
      if (!filled) return failure(503);
      const response = imageResponse(request, filled.body, filled.httpMetadata, filled.httpEtag, filled.size, 'MISS');
      if (request.method === 'HEAD' || response.status === 304) await filled.body.cancel?.();
      return response;
    } catch (error) {
      if (error instanceof OriginError) return failure(error.status);
      // Do not log origin URLs, credentials, or response bodies.
      return failure(error instanceof SyntaxError || error.name === 'TimeoutError' || error instanceof TypeError ? 502 : 503);
    }
  },
};
