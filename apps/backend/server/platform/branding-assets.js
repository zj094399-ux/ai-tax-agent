import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

export const MAX_BRANDING_ASSET_BYTES = 2 * 1024 * 1024;

const ASSET_REF_PREFIX = 'brand_asset://';
const MIME_TYPES = Object.freeze({
  'image/png': { ext: '.png', contentType: 'image/png' },
  'image/jpeg': { ext: '.jpg', contentType: 'image/jpeg' },
  'image/jpg': { ext: '.jpg', contentType: 'image/jpeg' },
  'image/webp': { ext: '.webp', contentType: 'image/webp' },
  'image/svg+xml': { ext: '.svg', contentType: 'image/svg+xml; charset=utf-8' }
});

export async function saveBrandingAsset(payload = {}) {
  const organizationId = safeSegment(payload.organizationId);
  const sourceName = String(payload.name || payload.fileName || '').trim();
  const mime = normalizeMime(payload.mimeType || payload.type);
  const buffer = decodeBase64(payload.contentBase64 || payload.base64 || payload.content);
  if (!buffer.length || buffer.length > MAX_BRANDING_ASSET_BYTES) throw codedError('BRAND_ASSET_SIZE_INVALID');
  assertAllowedExtension(sourceName, mime);
  assertContentMatchesMime(buffer, mime);

  const ext = MIME_TYPES[mime].ext;
  const id = `brand_asset_${crypto.randomUUID()}`;
  const fileName = `${id}${ext}`;
  const organizationDir = path.join(assetRoot(), organizationId);
  await fs.mkdir(organizationDir, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(organizationDir, fileName), buffer, { flag: 'wx', mode: 0o600 });
  return {
    id,
    organizationId,
    name: safeAssetName(sourceName || fileName),
    mimeType: MIME_TYPES[mime].contentType.split(';')[0],
    size: buffer.length,
    logoAssetRef: `${ASSET_REF_PREFIX}${organizationId}/${fileName}`,
    logoAssetUrl: brandAssetUrl(organizationId, fileName),
    createdAt: new Date().toISOString()
  };
}

export async function readBrandingAssetFromUrl(pathname) {
  const match = String(pathname || '').match(/^\/api\/platform\/branding\/assets\/([^/]+)\/([^/]+)$/);
  if (!match) return { ok: false, status: 404, error: 'BRAND_ASSET_NOT_FOUND' };
  const organizationId = safeSegment(decodeURIComponent(match[1]));
  const fileName = safeFileName(decodeURIComponent(match[2]));
  const filePath = path.join(assetRoot(), organizationId, fileName);
  try {
    const buffer = await fs.readFile(filePath);
    return {
      ok: true,
      buffer,
      mimeType: contentTypeForFileName(fileName)
    };
  } catch {
    return { ok: false, status: 404, error: 'BRAND_ASSET_NOT_FOUND' };
  }
}

export async function deleteBrandingAssetByRef(ref) {
  const parsed = parseBrandAssetRef(ref);
  if (!parsed) return false;
  try {
    await fs.unlink(path.join(assetRoot(), parsed.organizationId, parsed.fileName));
    return true;
  } catch {
    return false;
  }
}

export function brandAssetUrlFromRef(ref) {
  const parsed = parseBrandAssetRef(ref);
  return parsed ? brandAssetUrl(parsed.organizationId, parsed.fileName) : '';
}

export function isInternalBrandAssetRef(ref) {
  return Boolean(parseBrandAssetRef(ref));
}

function assetRoot() {
  return process.env.BRAND_ASSET_ROOT || path.join(process.cwd(), 'data', 'brand-assets');
}

function brandAssetUrl(organizationId, fileName) {
  return `/api/platform/branding/assets/${encodeURIComponent(organizationId)}/${encodeURIComponent(fileName)}`;
}

function parseBrandAssetRef(ref) {
  const text = String(ref || '').trim();
  if (!text.startsWith(ASSET_REF_PREFIX)) return null;
  const rest = text.slice(ASSET_REF_PREFIX.length);
  const [organizationId, fileName, ...extra] = rest.split('/');
  if (!organizationId || !fileName || extra.length) return null;
  try {
    return {
      organizationId: safeSegment(organizationId),
      fileName: safeFileName(fileName)
    };
  } catch {
    return null;
  }
}

function normalizeMime(value) {
  const mime = String(value || '').trim().toLowerCase();
  if (!MIME_TYPES[mime]) throw codedError('BRAND_ASSET_TYPE_NOT_ALLOWED');
  return mime;
}

function decodeBase64(value) {
  let text = String(value || '').trim();
  const comma = text.indexOf(',');
  if (text.startsWith('data:') && comma >= 0) text = text.slice(comma + 1);
  if (!text || !/^[A-Za-z0-9+/]+={0,2}$/.test(text) || text.length % 4 === 1) {
    throw codedError('BRAND_ASSET_CONTENT_INVALID');
  }
  return Buffer.from(text, 'base64');
}

function assertAllowedExtension(name, mime) {
  const ext = path.extname(String(name || '').trim()).toLowerCase();
  if (!ext) return;
  if (mime === 'image/jpeg' || mime === 'image/jpg') {
    if (ext === '.jpg' || ext === '.jpeg') return;
    throw codedError('BRAND_ASSET_TYPE_NOT_ALLOWED');
  }
  if (ext !== MIME_TYPES[mime].ext) throw codedError('BRAND_ASSET_TYPE_NOT_ALLOWED');
}

function assertContentMatchesMime(buffer, mime) {
  if (mime === 'image/png' && !hasBytes(buffer, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    throw codedError('BRAND_ASSET_CONTENT_INVALID');
  }
  if ((mime === 'image/jpeg' || mime === 'image/jpg') && !hasBytes(buffer, [0xff, 0xd8, 0xff])) {
    throw codedError('BRAND_ASSET_CONTENT_INVALID');
  }
  if (mime === 'image/webp') {
    const isWebp = buffer.length >= 12
      && buffer.slice(0, 4).toString('ascii') === 'RIFF'
      && buffer.slice(8, 12).toString('ascii') === 'WEBP';
    if (!isWebp) throw codedError('BRAND_ASSET_CONTENT_INVALID');
  }
  if (mime === 'image/svg+xml') assertSafeSvg(buffer);
}

function assertSafeSvg(buffer) {
  const text = buffer.toString('utf8').trim();
  if (!/^(\uFEFF)?\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(text)) {
    throw codedError('BRAND_ASSET_CONTENT_INVALID');
  }
  if (/<script[\s>]/i.test(text)
    || /<foreignObject[\s>]/i.test(text)
    || /javascript:/i.test(text)
    || /\son[a-z]+\s*=/i.test(text)
    || /\s(?:href|xlink:href)\s*=\s*["'](?:https?:|\/\/|data:)/i.test(text)) {
    throw codedError('BRAND_ASSET_CONTENT_INVALID');
  }
}

function hasBytes(buffer, signature) {
  return signature.every((byte, index) => buffer[index] === byte);
}

function contentTypeForFileName(fileName) {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.svg') return 'image/svg+xml; charset=utf-8';
  return 'application/octet-stream';
}

function safeSegment(value) {
  const text = String(value || '').trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(text)) throw codedError('BRAND_ASSET_PATH_INVALID');
  return text;
}

function safeFileName(value) {
  const text = String(value || '').trim();
  if (!/^brand_asset_[A-Fa-f0-9-]+\.(png|jpg|jpeg|webp|svg)$/.test(text)) throw codedError('BRAND_ASSET_PATH_INVALID');
  return text;
}

function safeAssetName(value) {
  return String(value || '')
    .replace(/[^\p{L}\p{N}._ -]/gu, '')
    .slice(0, 120);
}

function codedError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}
