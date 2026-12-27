import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

// Only the simulator is launched here. It owns a fresh data root every time.
const port = 4193;
const portProbe = createServer();
try {
  await new Promise((resolve, reject) => portProbe.once('error', reject).listen(port, '127.0.0.1', resolve));
  await new Promise((resolve, reject) => portProbe.close(error => error ? reject(error) : resolve()));
  Object.assign(process.env, {
    PORT: String(port), TABLE_OCCUPANCY_MODE: 'simulate',
    RESTAURANT_DATA_ROOT: fileURLToPath(new URL(`../.data/qa-runs/occupancy-${randomUUID()}`, import.meta.url)),
    OPENAI_API_KEY: '', OPENAI_MODEL: '', MEALDB_API_KEY: '', COCKTAILDB_API_KEY: '', DATABASE_URL: '',
  });
  console.log('【模擬版 4193】請在下方企業端網頁操作；這個視窗沒有數字選單。');
  console.log('要開啟 Webcam／監視器，請雙擊「桌位即時偵測試用.cmd」（4195）。');
  console.log('本次使用全新隔離資料，請建立測試用管理員。');
  console.log(`企業端：http://127.0.0.1:${port}/enterprise`);
  await import('../server.mjs');
} catch (error) {
  console.error(error.code === 'EADDRINUSE' ? `本機埠 ${port} 已在使用。請沿用已開啟的試用視窗，或釋放該埠後再開。` : `桌位試用無法啟動：${error.message}`);
  process.exitCode = 1;
}
