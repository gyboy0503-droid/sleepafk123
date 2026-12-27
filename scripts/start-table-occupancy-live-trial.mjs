import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const args = process.argv.slice(2);
const person = args.includes('--person');
const fresh = args.includes('--fresh');
const badArgs = args.some(arg => !['--person', '--fresh', '--serve-only', '--desktop', '--help'].includes(arg)) ||
  (fresh && !person) || (person && args.includes('--desktop'));
if (badArgs || args.includes('--help')) {
  console.log('使用：node scripts/start-table-occupancy-live-trial.mjs [--desktop | --person [--fresh]]');
  console.log('預設使用 4195 的網站。--desktop 保留舊版終端選單。');
  console.log('--person 開啟 6768 的 YOLO26n 人物偵測網站，使用獨立的資料與桌框。--fresh 每次建立新的測試資料。');
  process.exit(badArgs ? 1 : 0);
}

const port = person ? 6768 : 4195;
const site = `http://127.0.0.1:${port}`;
const localFiles = resolve(project, '.data', 'table-occupancy-live');
const config = resolve(localFiles, 'tables.json');
const defaultWeights = resolve(project, 'models', 'yolo26n.onnx');
const pythonTool = resolve(project, 'tools', 'table-occupancy', 'live_camera.py');

const dataFolder = person && !fresh ? 'person-yolo26n-6768' : `${person ? 'person' : 'live'}-${randomUUID()}`;

const childEnv = { ...process.env, NODE_OPTIONS: '', OPENAI_API_KEY: '', OPENAI_MODEL: '', MEALDB_API_KEY: '', COCKTAILDB_API_KEY: '', DATABASE_URL: '' };
const trialEnv = { ...childEnv, PORT: String(port), TABLE_OCCUPANCY_MODE: person ? 'person' : 'live',
  TABLE_OCCUPANCY_TOKEN: randomBytes(32).toString('hex'),
  RESTAURANT_DATA_ROOT: resolve(project, '.data', 'qa-runs', dataFolder) };
delete trialEnv.TABLE_CAMERA_RTSP;
const pythonEnv = { ...childEnv, TABLE_OCCUPANCY_TOKEN: trialEnv.TABLE_OCCUPANCY_TOKEN };

let server, camera, stopping = false, activePrompt;
const running = child => child?.pid && child.exitCode === null && child.signalCode === null;
function stop() {
  if (stopping) return;
  stopping = true;
  activePrompt?.close();
  if (running(camera)) camera.kill();
  if (!running(server)) return;
  if (person) {
    // Closing the owned pipe lets the server release its camera worker first.
    const ownedServer = server;
    const deadline = setTimeout(() => { if (running(ownedServer)) ownedServer.kill(); }, 4_000).unref();
    ownedServer.once('close', () => clearTimeout(deadline));
    ownedServer.stdin.end();
  } else server.kill();
}

function ask(question) {
  if (stopping || !running(server)) return Promise.resolve(null);
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  activePrompt = rl;
  return new Promise(resolveAnswer => {
    rl.once('close', () => { if (activePrompt === rl) activePrompt = null; resolveAnswer(null); });
    rl.once('SIGINT', stop);
    rl.question(question, answer => { resolveAnswer(answer.trim()); rl.close(); });
  });
}

async function checkPort() {
  const probe = createServer();
  await new Promise((done, fail) => probe.once('error', fail).listen(port, '127.0.0.1', done));
  await new Promise((done, fail) => probe.close(error => error ? fail(error) : done()));
}

function startServer() {
  const listen = `process.stdin.once('end', () => process.exit(0)).resume(); await import(${JSON.stringify(new URL('../server.mjs', import.meta.url).href)});`;
  server = spawn(process.execPath, ['--input-type=module', '-e', listen], { cwd: project, env: trialEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  server.stdin.on('error', () => {});
  return new Promise((done, fail) => {
    let output = '', errorOutput = '', ready = false;
    const timeout = setTimeout(() => fail(new Error('等待試用網站啟動逾時。')), 12_000);
    server.once('error', error => { clearTimeout(timeout); fail(error); });
    server.once('close', (code, signal) => {
      clearTimeout(timeout);
      if (!ready) { fail(new Error(errorOutput.trim() || '試用網站未能啟動；不會連接其他埠上服務。')); return; }
      if (!stopping) {
        console.error(`試用網站已結束（${code ?? signal ?? '未知原因'}）。`);
        process.exitCode = 1;
        stop();
      }
    });
    server.stderr.setEncoding('utf8').on('data', value => { if (!ready) errorOutput = (errorOutput + value).slice(-2400); });
    server.stdout.setEncoding('utf8').on('data', value => {
      if (ready) return;
      output = (output + value).slice(-4000);
      if (output.split(/\r?\n/).some(line => line.endsWith('Local URL: ' + site))) {
        ready = true;
        clearTimeout(timeout);
        done();
      }
    });
  });
}

function runPython(command, parameters) {
  return new Promise(resolveExit => {
    camera = spawn(command, parameters, { cwd: project, env: pythonEnv, windowsHide: true, stdio: 'inherit' });
    camera.once('error', error => resolveExit({ error }));
    camera.once('close', code => { camera = null; resolveExit({ code }); });
  });
}

async function launchCamera(action, source, model) {
  if (!process.stdin.isTTY) { console.error('相機需從可互動的終端明確啟用。'); return; }
  const parameters = ['-B', pythonTool, action, '--port', String(port), '--config', config, ...source];
  if (action === 'run') {
    const [regions, weights] = await Promise.all([stat(config).catch(() => null), stat(model).catch(() => null)]);
    if (!regions?.isFile()) { console.error('尚未有校正檔。請先選「校正桌框」。'); return; }
    if (!weights?.isFile()) { console.error(`找不到模型。請檢查預設模型位置 ${defaultWeights}`); return; }
    parameters.push('--model', model);
  }
  const override = process.env.TABLE_OCCUPANCY_PYTHON;
  let result = await runPython(override || 'python', parameters);
  if (!override && process.platform === 'win32' && result.error?.code === 'ENOENT') result = await runPython('py', ['-3', ...parameters]);
  if (result.error) console.error('無法啟動 Python。請確認終端可執行 Python，或以 TABLE_OCCUPANCY_PYTHON 指定 Python 程式的路徑。');
  else if (result.code) console.error('相機程式已停止。你仍可使用試用網站或重新校正。');
}

async function menu() {
  let source = ['--webcam', '0'], model = defaultWeights;
  while (!stopping && running(server)) {
    console.log(`\n來源：${source[0] === '--rtsp' ? 'RTSP 監視器' : `USB Webcam ${source[1]}`}`);
    console.log('1 校正桌框（需登入網站管理員）｜2 開始即時偵測｜3 切換相機來源｜4 修改模型路徑｜Q 離開');
    const choice = await ask('請輸入選項：');
    if (choice === null || choice.toLowerCase() === 'q') return;
    if (choice === '1' || choice === '2') await launchCamera(choice === '1' ? 'calibrate' : 'run', source, model);
    else if (choice === '3') {
      const input = await ask('輸入 USB Webcam 編號（0～31）或 R 選 RTSP：');
      if (input === null) return;
      if (input.toLowerCase() === 'r') source = ['--rtsp'];
      else if (/^\d{1,2}$/.test(input) && Number(input) <= 31) source = ['--webcam', String(Number(input))];
      else console.error('來源未變更：請使用 0～31 或 R。');
    } else if (choice === '4') {
      const input = await ask('輸入 yolo26n.onnx 或 yolo26n.pt 路徑（留空改回預設）：');
      if (input === null) return;
      const candidate = input ? resolve(project, input.replace(/^"(.*)"$/, '$1')) : defaultWeights;
      if (['yolo26n.pt', 'yolo26n.onnx'].includes(basename(candidate).toLowerCase())) model = candidate;
      else console.error('模型檔名須為 yolo26n.onnx 或 yolo26n.pt。');
    }
  }
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);
try {
  await checkPort();
  await startServer();
  console.log(`${person ? 'YOLO26n 人物偵測' : '即時桌位偵測'}試用已啟動：${site}/enterprise`);
  if (person && !fresh) console.log('6768 使用獨立帳號及桌框。第一次使用請建立試用管理員。');
  else console.log('此網站使用全新隔離資料。請先在網站建立試用管理員。');
  if (!args.includes('--desktop') || args.includes('--serve-only')) {
    console.log('請登入企業端 → 現場營運 → 餐桌計時器，在網頁開啟預覽、畫框及開始偵測。');
    console.log('此視窗不需輸入數字。相機尚未開啟；請保留本視窗，按 Ctrl+C 可關閉網站。');
    await new Promise(done => { if (running(server)) server.once('close', done); else done(); });
  } else {
    await mkdir(localFiles, { recursive: true });
    await menu();
  }
} catch (error) {
  console.error(error.code === 'EADDRINUSE' ? `本機埠 ${port} 使用中。這次沒有啟動網站或相機。` : `即時桌位試用無法啟動：${error.message}`);
  process.exitCode = 1;
} finally { stop(); }
