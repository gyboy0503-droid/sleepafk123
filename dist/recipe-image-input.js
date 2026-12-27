import { MAX_MENU_IMAGE_BYTES } from './menu-images.js';

const MAX_SOURCE_BYTES = 10 * 1024 * 1024;
const ALLOWED_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

export async function prepareMenuImage(file) {
  if (!file || !file.size) throw new Error('請選擇有內容的餐點圖片。');
  if (!ALLOWED_TYPES.has(file.type) && !(file.type === '' && /\.(?:jpe?g|png|webp)$/i.test(file.name))) {
    throw new Error('請選擇 JPG、PNG 或 WebP 圖片。');
  }
  if (file.size > MAX_SOURCE_BYTES) throw new Error('原始圖片請小於 10 MB，再重新選擇。');
  const sourceUrl = URL.createObjectURL(file);
  const image = new Image();
  try {
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error('無法讀取這張圖片，請確認檔案完整後重新選擇。'));
      image.src = sourceUrl;
    });
    if (!image.naturalWidth || !image.naturalHeight || image.naturalWidth * image.naturalHeight > 40_000_000) {
      throw new Error('圖片尺寸過大，請先縮小後重新選擇。');
    }
    const scale = Math.min(1, 1280 / Math.max(image.naturalWidth, image.naturalHeight));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    const context = canvas.getContext('2d');
    if (!context) throw new Error('這個瀏覽器暫時無法處理圖片，請更新瀏覽器再試。');
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    for (const quality of [0.86, 0.74, 0.62, 0.5, 0.38]) {
      const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (blob?.type === 'image/jpeg' && blob.size > 0 && blob.size <= MAX_MENU_IMAGE_BYTES) return blob;
    }
    throw new Error('圖片壓縮後仍太大，請換一張較小的圖片。');
  } finally {
    image.onload = null;
    image.onerror = null;
    URL.revokeObjectURL(sourceUrl);
  }
}
