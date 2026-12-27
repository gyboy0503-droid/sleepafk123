import { normalizeBarcode } from './operations.js';

export const PRODUCT_BARCODE_FORMATS = Object.freeze(['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'code_93', 'itf', 'codabar']);

async function fallbackDecoder(loadFallback, makeCanvas) {
  const { BrowserMultiFormatReader, BarcodeFormat, DecodeHintType, NotFoundException, ChecksumException, FormatException } = await loadFallback();
  const formats = ['EAN_13', 'EAN_8', 'UPC_A', 'UPC_E', 'CODE_128', 'CODE_39', 'CODE_93', 'ITF', 'CODABAR'].map(name => BarcodeFormat[name]);
  const reader = new BrowserMultiFormatReader(new Map([[DecodeHintType.POSSIBLE_FORMATS, formats], [DecodeHintType.TRY_HARDER, true]]));
  const canvas = makeCanvas(), context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('無法讀取相機畫面，請改用掃碼槍或手動輸入條碼。');
  return {
    kind: 'zxing',
    async detect(video) {
      if (!video.videoWidth || !video.videoHeight) return [];
      const scale = Math.min(1, 1280 / video.videoWidth);
      canvas.width = Math.round(video.videoWidth * scale); canvas.height = Math.round(video.videoHeight * scale);
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      try { return [{ rawValue: reader.decodeFromCanvas(canvas).getText() }]; }
      catch (error) {
        if ([NotFoundException, ChecksumException, FormatException].some(Type => Type && error instanceof Type)) return [];
        throw error;
      }
    },
  };
}

// Native support varies by browser. The bundled decoder also works without a CDN.
export async function createBarcodeDecoder({ BarcodeDetectorClass = globalThis.BarcodeDetector, loadFallback = () => import('./vendor/zxing-browser.js'), makeCanvas = () => document.createElement('canvas') } = {}) {
  let fallback;
  const useFallback = () => fallback ??= fallbackDecoder(loadFallback, makeCanvas);
  if (BarcodeDetectorClass) {
    try {
      const supported = await BarcodeDetectorClass.getSupportedFormats();
      if (PRODUCT_BARCODE_FORMATS.every(format => supported.includes(format))) {
        const detector = new BarcodeDetectorClass({ formats: [...PRODUCT_BARCODE_FORMATS] });
        return { kind: 'native', async detect(video) { try { return await detector.detect(video); } catch { return (await useFallback()).detect(video); } } };
      }
    } catch { /* The packaged decoder handles unavailable or broken native APIs. */ }
  }
  return useFallback();
}

export function cameraFailureMessage(error) {
  if (error?.name === 'NotAllowedError' || error?.name === 'PermissionDeniedError') return '尚未允許相機。可在網址旁的網站權限開啟相機後重試，或改用掃碼槍／手動輸入。';
  if (error?.name === 'NotFoundError' || error?.name === 'DevicesNotFoundError') return '找不到相機。請連接相機後重試，或改用掃碼槍／手動輸入。';
  if (error?.name === 'NotReadableError' || error?.name === 'TrackStartError') return '相機可能正被其他應用程式使用。關閉其他相機程式後重試，或改用掃碼槍／手動輸入。';
  if (error?.name === 'OverconstrainedError') return '相機不支援目前的拍攝設定，請改用掃碼槍／手動輸入。';
  return error?.message || '無法啟用相機掃碼，請改用掃碼槍／手動輸入。';
}

export function initializeBarcode({ $, ready, hasRole, toast, onBarcode, createDecoder = createBarcodeDecoder, mediaDevices = globalThis.navigator?.mediaDevices }) {
  const dialog = $('barcode-dialog'), video = $('barcode-video'), input = $('barcode-value');
  let stream = null, timer = null, session = 0, starting = false;
  const status = message => { $('barcode-camera-status').textContent = message; };
  const showError = message => { $('barcode-error').textContent = message; $('barcode-error').hidden = false; };
  function stop(message = '') {
    session++; starting = false; clearTimeout(timer); timer = null;
    const tracks = new Set([...(stream?.getTracks() || []), ...(video.srcObject?.getTracks?.() || [])]);
    for (const track of tracks) track.stop();
    stream = null;
    video.srcObject = null; video.hidden = true;
    $('barcode-start-camera').disabled = false; $('barcode-start-camera').hidden = false; $('barcode-stop-camera').hidden = true;
    if (message) status(message);
  }
  function clear() { stop(); if (dialog.open) dialog.close(); input.value = ''; $('barcode-error').hidden = true; }
  function open() {
    if (!hasRole('admin', 'warehouse')) { toast('掃碼與食材管理由倉管或管理員操作。'); return; }
    if (!ready()) { toast('請先讀取資料。'); return; }
    clear(); status('可手動輸入，或讓掃碼槍在欄位中輸入條碼後按 Enter。相機僅在點擊時啟用。');
    dialog.showModal(); input.focus();
  }
  function accept(value) {
    if (!hasRole('admin', 'warehouse') || !ready()) { clear(); toast('請先以倉管或管理員登入並讀取資料。'); return; }
    const barcode = normalizeBarcode(value, true);
    stop(); dialog.close(); onBarcode(barcode);
  }
  async function startCamera() {
    if (starting || stream || !dialog.open) return;
    if (!hasRole('admin', 'warehouse') || !ready()) { clear(); return; }
    $('barcode-error').hidden = true;
    if (globalThis.isSecureContext === false) { showError('相機需要 HTTPS 或本機 localhost 網址，請改用掃碼槍／手動輸入。'); return; }
    if (!mediaDevices?.getUserMedia) { showError('此裝置或瀏覽器無法使用相機，請改用掃碼槍／手動輸入。'); return; }
    const attempt = ++session; starting = true; $('barcode-start-camera').disabled = true; $('barcode-stop-camera').hidden = false;
    status('準備掃碼相機；請允許相機權限。');
    try {
      const decoder = await createDecoder();
      if (attempt !== session || !dialog.open) return;
      const candidate = await mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } });
      if (attempt !== session || !dialog.open || !hasRole('admin', 'warehouse')) { candidate.getTracks().forEach(track => track.stop()); return; }
      stream = candidate; video.srcObject = stream; video.hidden = false; await video.play();
      if (attempt !== session) return;
      starting = false; $('barcode-start-camera').hidden = true;
      status('請將完整商品條碼放入畫面，保持光線充足、鏡頭清楚。辨識後會開啟資料確認表單。');
      async function scan() {
        if (attempt !== session || !dialog.open) return;
        try {
          if (video.readyState >= 2) {
            const detected = await decoder.detect(video);
            if (attempt !== session || !dialog.open) return;
            const value = detected.find(result => typeof result.rawValue === 'string' && result.rawValue.trim())?.rawValue;
            if (value) { accept(value); return; }
          }
          if (attempt === session) timer = setTimeout(scan, 250);
        } catch (error) {
          if (attempt !== session) return;
          stop(); showError(cameraFailureMessage(error)); input.focus();
        }
      }
      scan();
    } catch (error) {
      if (attempt !== session) return;
      stop(); showError(cameraFailureMessage(error)); input.focus();
    }
  }
  $('scan-barcode').addEventListener('click', open);
  $('close-barcode').addEventListener('click', () => dialog.close());
  dialog.addEventListener('close', () => stop()); dialog.addEventListener('cancel', () => stop());
  $('barcode-start-camera').addEventListener('click', startCamera);
  $('barcode-stop-camera').addEventListener('click', () => stop('相機已停止。可重新開啟，或改用掃碼槍／手動輸入。'));
  $('barcode-form').addEventListener('submit', event => {
    event.preventDefault(); $('barcode-error').hidden = true;
    try { accept(input.value); } catch (error) { showError(error.message); input.focus(); }
  });
  globalThis.addEventListener('pagehide', clear);
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop('相機已暫停；回到畫面後請按「開啟相機掃碼」。'); });
  return { open, clear, stop, onPageChange(next) { if (next !== 'inventory') clear(); } };
}
