import { MAX_MENU_IMAGE_BYTES, isMenuImageUrl, normalizeMenuImageUrl } from '../dist/menu-images.js';
import { AuthError, getSessionUser, requireRole, verifySameOrigin } from './auth.js';

const MIME = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' };
const MIME_EXTENSION = Object.fromEntries(Object.entries(MIME).map(([extension, type]) => [type, extension]));
const json = (value, status) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
const invalidImage = () => new AuthError('圖片檔案損壞或格式不支援，請選擇 JPEG、PNG 或 WebP 圖片。', 400);
function dimensions(width, height) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 8192 || height > 8192 || width * height > 32_000_000) throw invalidImage();
  return { width, height };
}
const same = (data, offset, values) => values.every((value, index) => data[offset + index] === value);
const viewOf = data => new DataView(data.buffer, data.byteOffset, data.byteLength);
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  return value >>> 0;
});
function crc32(data, from, to) {
  let value = 0xffffffff;
  for (let index = from; index < to; index++) value = crcTable[(value ^ data[index]) & 255] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}
function pngDimensions(data) {
  if (data.length < 45 || !same(data, 0, [137, 80, 78, 71, 13, 10, 26, 10])) throw invalidImage();
  const view = viewOf(data); let offset = 8, size, imageData = false, ended = false;
  while (offset < data.length) {
    if (offset + 12 > data.length) throw invalidImage();
    const length = view.getUint32(offset), end = offset + 12 + length;
    if (end > data.length) throw invalidImage();
    const type = String.fromCharCode(...data.subarray(offset + 4, offset + 8));
    if (!/^[A-Za-z]{4}$/.test(type) || crc32(data, offset + 4, end - 4) !== view.getUint32(end - 4)) throw invalidImage();
    if (offset === 8 && type !== 'IHDR') throw invalidImage();
    if (type === 'IHDR') {
      if (size || length !== 13) throw invalidImage();
      size = dimensions(view.getUint32(offset + 8), view.getUint32(offset + 12));
      const depth = data[offset + 16], color = data[offset + 17];
      const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
      if (!depths[color]?.includes(depth) || data[offset + 18] !== 0 || data[offset + 19] !== 0 || data[offset + 20] > 1) throw invalidImage();
    } else if (type === 'IDAT') {
      if (!length) throw invalidImage();
      imageData = true;
    } else if (type === 'IEND') {
      if (length || !imageData || end !== data.length) throw invalidImage();
      ended = true;
    } else if (type[0] === type[0].toUpperCase() && type !== 'PLTE') throw invalidImage();
    offset = end;
  }
  if (!size || !ended) throw invalidImage();
  return size;
}
function jpegDimensions(data) {
  if (data.length < 24 || !same(data, 0, [255, 216]) || !same(data, data.length - 2, [255, 217])) throw invalidImage();
  const view = viewOf(data); let offset = 2, size, scan = false, inScan = false, quantization = false, entropyBytes = 0;
  while (offset < data.length) {
    if (inScan) {
      while (offset < data.length && data[offset] !== 255) { offset++; entropyBytes++; }
      if (offset + 1 >= data.length) throw invalidImage();
      if (data[offset + 1] === 0 || (data[offset + 1] >= 208 && data[offset + 1] <= 215)) { offset += 2; entropyBytes++; continue; }
      inScan = false;
    }
    if (data[offset++] !== 255) throw invalidImage();
    while (data[offset] === 255) offset++;
    const marker = data[offset++];
    if (marker === 217) {
      if (offset !== data.length || !size || !scan || !quantization || !entropyBytes) throw invalidImage();
      return size;
    }
    if (marker === undefined || marker === 0 || marker === 216 || (marker >= 208 && marker <= 215) || offset + 2 > data.length) throw invalidImage();
    const length = view.getUint16(offset), end = offset + length;
    if (length < 2 || end > data.length - 2) throw invalidImage();
    if ([192, 193, 194].includes(marker)) {
      if (size || length < 11 || data[offset + 2] !== 8) throw invalidImage();
      const components = data[offset + 7];
      if (components < 1 || components > 4 || length !== 8 + components * 3) throw invalidImage();
      size = dimensions(view.getUint16(offset + 5), view.getUint16(offset + 3));
    } else if (marker >= 195 && marker <= 207 && ![196, 200, 204].includes(marker)) throw invalidImage();
    else if (marker === 219) { if (length < 67) throw invalidImage(); quantization = true; }
    else if (marker === 218) {
      if (!size || length < 8 || length !== 6 + data[offset + 2] * 2) throw invalidImage();
      scan = true; inScan = true;
    }
    offset = end;
  }
  throw invalidImage();
}
function webpDimensions(data) {
  if (data.length < 26 || !same(data, 0, [82, 73, 70, 70]) || !same(data, 8, [87, 69, 66, 80])) throw invalidImage();
  const view = viewOf(data);
  if (view.getUint32(4, true) + 8 !== data.length) throw invalidImage();
  let offset = 12, size, canvas;
  while (offset < data.length) {
    if (offset + 8 > data.length) throw invalidImage();
    const type = String.fromCharCode(...data.subarray(offset, offset + 4)), length = view.getUint32(offset + 4, true), start = offset + 8, end = start + length;
    if (end + (length % 2) > data.length) throw invalidImage();
    if (type === 'VP8X') {
      if (canvas || length !== 10 || data[start] & 2) throw invalidImage();
      const uint24 = index => data[index] | (data[index + 1] << 8) | (data[index + 2] << 16);
      canvas = dimensions(uint24(start + 4) + 1, uint24(start + 7) + 1);
    } else if (type === 'VP8 ') {
      if (size || length < 11 || data[start] & 1 || !same(data, start + 3, [157, 1, 42])) throw invalidImage();
      const partition = (data[start] | (data[start + 1] << 8) | (data[start + 2] << 16)) >>> 5;
      if (!partition || partition > length - 10) throw invalidImage();
      size = dimensions(view.getUint16(start + 6, true) & 16383, view.getUint16(start + 8, true) & 16383);
    } else if (type === 'VP8L') {
      if (size || length < 6 || data[start] !== 47) throw invalidImage();
      const bits = view.getUint32(start + 1, true);
      if (bits >>> 29) throw invalidImage();
      size = dimensions((bits & 16383) + 1, ((bits >>> 14) & 16383) + 1);
    } else if (type === 'ANIM' || type === 'ANMF') throw invalidImage();
    offset = end + (length % 2);
  }
  if (!size || (canvas && (canvas.width !== size.width || canvas.height !== size.height))) throw invalidImage();
  return size;
}
export function validateMenuImage(data, contentType) {
  const type = contentType?.split(';')[0].trim().toLowerCase(), extension = MIME_EXTENSION[type];
  if (!extension) throw new AuthError('請選擇 JPEG、PNG 或 WebP 圖片。', 415);
  if (!data.length) throw invalidImage();
  if (data.length > MAX_MENU_IMAGE_BYTES) throw new AuthError('餐點圖片需為 1 MB 以內。', 413);
  const size = extension === 'png' ? pngDimensions(data) : extension === 'jpg' ? jpegDimensions(data) : webpDimensions(data);
  return { extension, contentType: type, ...size };
}
async function readImageBody(request) {
  const declared = request.headers.get('content-length');
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > MAX_MENU_IMAGE_BYTES)) throw new AuthError('餐點圖片需為 1 MB 以內。', 413);
  const reader = request.body?.getReader();
  if (!reader) throw invalidImage();
  const chunks = []; let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_MENU_IMAGE_BYTES) { await reader.cancel(); throw new AuthError('餐點圖片需為 1 MB 以內。', 413); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const data = new Uint8Array(size); let offset = 0;
  for (const chunk of chunks) { data.set(chunk, offset); offset += chunk.byteLength; }
  return data;
}
export async function uploadMenuImage(request, env) {
  verifySameOrigin(request);
  requireRole(await getSessionUser(request, env.DB), ['admin', 'chef']);
  if (!env.MENU_IMAGES?.put || !env.MENU_IMAGES?.get) throw new AuthError('目前服務尚未設定餐點圖片儲存，請聯絡管理員。', 503);
  const data = await readImageBody(request), format = validateMenuImage(data, request.headers.get('content-type'));
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map(byte => byte.toString(16).padStart(2, '0')).join('');
  const key = `${hash}.${format.extension}`;
  await env.MENU_IMAGES.put(key, data);
  return json({ imageUrl: '/api/menu-images/' + key }, 201);
}
export async function readMenuImage(request, env) {
  const path = new URL(request.url).pathname;
  if (!path.startsWith('/api/menu-images/')) return null;
  if (!['GET', 'HEAD'].includes(request.method)) return json({ error: '不支援此圖片操作。' }, 405);
  if (!isMenuImageUrl(path) || !env.MENU_IMAGES?.get) return json({ error: '找不到餐點圖片。' }, 404);
  const key = path.slice('/api/menu-images/'.length), saved = await env.MENU_IMAGES.get(key);
  if (!saved) return json({ error: '找不到餐點圖片。' }, 404);
  const data = await saved.arrayBuffer();
  return new Response(request.method === 'HEAD' ? null : data, { headers: { 'Content-Type': MIME[key.split('.').at(-1)], 'Content-Length': String(data.byteLength), 'Cache-Control': 'public, max-age=31536000, immutable', 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'none'; sandbox" } });
}
export async function requireStoredMenuImage(env, value) {
  let url;
  try { url = normalizeMenuImageUrl(value); } catch (error) { throw new AuthError(error.message); }
  if (!url) return;
  if (!env.MENU_IMAGES?.get || !await env.MENU_IMAGES.get(url.slice('/api/menu-images/'.length))) throw new AuthError('找不到餐點圖片，請重新選擇圖片後再儲存。');
}
