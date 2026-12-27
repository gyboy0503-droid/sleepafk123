export const MAX_MENU_IMAGE_BYTES = 1024 * 1024;
export const MENU_IMAGE_PATH = /^\/api\/menu-images\/[a-f0-9]{64}\.(?:jpg|png|webp)$/;

export function isMenuImageUrl(value) {
  return typeof value === 'string' && MENU_IMAGE_PATH.test(value);
}

export function normalizeMenuImageUrl(value) {
  if (value === undefined || value === null || value === '') return null;
  if (!isMenuImageUrl(value)) throw new Error('餐點圖片格式不正確，請重新選擇圖片。');
  return value;
}
