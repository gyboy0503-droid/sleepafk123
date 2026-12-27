import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve, extname, sep } from 'node:path';
import { handleApi, readState } from './src/repository.js';
import { openLocalDatabase } from './src/local-db.mjs';
import { startLocalRecipeMcp } from './src/local-recipe-mcp.mjs';
import { createLocalTableOccupancy, readOccupancyConfig } from './src/local-table-occupancy.mjs';
import { createLiveTableOccupancy } from './src/table-occupancy-live.mjs';
import { createLocalTableCamera } from './src/local-table-camera.mjs';
import { getTableNumbers } from './dist/table-timers-domain.js';
import { randomBytes } from 'node:crypto';
import { createLocalMenuImageStore } from './src/local-menu-images.mjs';
import { MAX_MENU_IMAGE_BYTES } from './dist/menu-images.js';

const project = fileURLToPath(new URL('./', import.meta.url)), root = resolve(project, 'dist');
const port = Number(process.env.PORT || 6767);
const dataRoot = process.env.RESTAURANT_DATA_ROOT || project;
const menuImages = createLocalMenuImageStore(dataRoot);
const occupancyConfig = readOccupancyConfig({ project, dataRoot, port, mode: process.env.TABLE_OCCUPANCY_MODE, token: process.env.TABLE_OCCUPANCY_TOKEN });
const personTrial = occupancyConfig?.mode === 'person';
const liveTrial = personTrial || occupancyConfig?.mode === 'live';
const cameraModel = personTrial ? 'person' : port === 6767 ? 'seat' : undefined;
const local = openLocalDatabase(project, dataRoot);
const tableOccupancy = liveTrial ? createLiveTableOccupancy({ db: local.db, ...occupancyConfig }) : occupancyConfig ? createLocalTableOccupancy({ db: local.db, ...occupancyConfig }) : null;
const tableCamera = !occupancyConfig || liveTrial ? createLocalTableCamera({
  project, dataRoot,
  modelKind: cameraModel,
  occupancy: tableOccupancy || createLiveTableOccupancy({ db: local.db, token: randomBytes(32).toString('hex') }),
  getTableNumbers: async () => getTableNumbers((await readState(local.db)).state),
}) : null;
let simulationBusy = false;
const simulationTimer = tableOccupancy?.mode === 'simulate' ? setInterval(async () => {
  if (simulationBusy) return;
  simulationBusy = true;
  try { await tableOccupancy.tickSimulation(); }
  catch { console.error('桌位模擬暫時無法保存，將於下次觀測重試。'); }
  finally { simulationBusy = false; }
}, 1000).unref() : null;
const recipeMcp = await startLocalRecipeMcp(project);
process.once('exit', () => { tableCamera?.close(); void recipeMcp.close(); });
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { tableCamera?.close(); recipeMcp.close().finally(() => process.exit(0)); });
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
const sessionCookie = /^(restaurant_(?:member_)?session)_6768=/;
const sharedSessionCookie = /^(restaurant_(?:member_)?session)=/;
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    if (url.pathname.startsWith('/api/')) {
      const chunks = []; let size = 0;
      const imageUpload = req.method === 'POST' && url.pathname === '/api/menu-images';
      const bodyLimit = imageUpload ? MAX_MENU_IMAGE_BYTES : 20000;
      for await (const chunk of req) { size += chunk.length; if (size > bodyLimit) { res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify({ error: imageUpload ? '餐點圖片需為 1 MB 以內。' : '操作內容過長。' })); return; } chunks.push(chunk); }
      const headers = new Headers(req.headers);
      if (personTrial) {
        // Cookies are shared across ports on the same hostname. Only this
        // trial's cookie names may select a session in its own database.
        const cookies = (headers.get('cookie') || '').split(';').map(part => part.trim());
        headers.set('cookie', cookies.filter(part => sessionCookie.test(part))
          .map(part => part.replace(sessionCookie, '$1=')).join('; '));
      }
      // Loopback-only adapter. The deployed private Site receives identity from Sites.
      headers.set('oai-authenticated-user-id', 'local-preview');
      const request = new Request(url, { method: req.method, headers, ...(!['GET', 'HEAD'].includes(req.method) ? { body: Buffer.concat(chunks) } : {}) });
      const response = await handleApi(request, { DB: local.db, MENU_IMAGES: menuImages, LOCAL_TABLE_CAMERA: tableCamera, LOCAL_TABLE_OCCUPANCY: tableCamera?.occupancy || tableOccupancy, OPENAI_API_KEY: process.env.OPENAI_API_KEY, OPENAI_MODEL: process.env.OPENAI_MODEL, MEALDB_API_KEY: process.env.MEALDB_API_KEY, COCKTAILDB_API_KEY: process.env.COCKTAILDB_API_KEY, ...recipeMcp.env });
      const responseHeaders = Object.fromEntries(response.headers);
      if (personTrial && responseHeaders['set-cookie']) {
        responseHeaders['set-cookie'] = response.headers.getSetCookie().map(cookie => cookie.replace(sharedSessionCookie, '$1_6768='));
      }
      res.writeHead(response.status, responseHeaders); res.end(Buffer.from(await response.arrayBuffer())); return;
    }
    if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405); res.end(); return; }
    const pathname = decodeURIComponent(url.pathname);
    if (pathname === '/enterprise/') { res.writeHead(302, { Location: '/enterprise' }); res.end(); return; }
    const assetName = pathname === '/' ? 'index.html' : pathname === '/enterprise' ? 'enterprise.html' : pathname.slice(1);
    const target = resolve(root, assetName);
    const allowed = new Set(['index.html', 'enterprise.html', 'customer.css', 'customer.js', 'member-ui.js', 'styles.css', 'app.js', 'domain.js', 'operations.js', 'branches.js', 'branch-inventory.js', 'magong-branch-map.png', 'menu-images.js', 'recipe-image-input.js', 'table-timers-domain.js', 'table-timers.js', 'table-camera.js', 'table-timers.css', 'leftovers-domain.js', 'leftovers-ui.js', 'leftovers.css', 'commerce.js', 'auth-ui.js', 'staff.js', 'recipes.js', 'theme.js', 'theme.css', 'barcode.js', 'vendor/zxing-browser.js', 'vendor/barcode-LICENSE.txt', 'chef-assistant.js', 'chef-assistant.css', 'staff-meals-ui.js', 'staff-meals-domain.js', 'staff-meals.css']);
    if (!allowed.has(assetName) || !target.startsWith(root + sep)) { res.writeHead(404); res.end(); return; }
    let data = await readFile(target);
    if (cameraModel && assetName === 'enterprise.html') {
      data = data.toString('utf8').replace('<html lang="zh-Hant">', `<html lang="zh-Hant" data-camera-model="${cameraModel}">`);
    }
    res.writeHead(200, { 'Content-Type': types[extname(target)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'" });
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch (error) { res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('本機預覽暫時無法處理此操作。'); console.error(error.message); }
}).listen(port, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${port}`;
  console.log(`接得住 Local URL: ${url}`);
  console.log(`企業端工作區  ${url}/enterprise`);
  console.log('使用期間請保持此視窗開啟。');
});
server.on('error', () => { tableCamera?.close(); void recipeMcp.close(); });
server.on('close', () => { tableCamera?.close(); if (simulationTimer) clearInterval(simulationTimer); void recipeMcp.close(); });
// Orders also enforce expiry synchronously; this sweep archives an idle menu.
const archiveTimer = setInterval(() => readState(local.db).catch(error => console.error('餐點封存暫時無法完成：', error.message)), 60_000);
archiveTimer.unref();
