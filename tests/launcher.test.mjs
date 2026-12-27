import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function within(promise, milliseconds, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

async function unusedPort(requestedPort = 0) {
  const listener = createServer();
  listener.listen(requestedPort, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}

test('Windows 啟動檔可從其他目錄啟動客戶與企業頁，且不出現批次解析錯誤', {
  skip: process.platform !== 'win32', timeout: 20000,
}, async t => {
  const qaRoot = resolve(project, '.data/qa-runs');
  await mkdir(qaRoot, { recursive: true });
  const dataRoot = await mkdtemp(join(qaRoot, 'launcher-'));
  const useDefaultPort = process.env.QA_VERIFY_DEFAULT_PORT === '1';
  const port = await unusedPort(useDefaultPort ? 6767 : 0), url = `http://127.0.0.1:${port}`;
  // This website-only test must not download the optional Windows camera runtime.
  const env = { ...process.env, PORT: String(port), RESTAURANT_DATA_ROOT: dataRoot, OPENAI_API_KEY: '',
    NODE_NO_WARNINGS: '1', TABLE_OCCUPANCY_PYTHON: 'python' };
  if (useDefaultPort) delete env.PORT;
  const child = spawn(process.env.ComSpec || 'cmd.exe', [
    '/d', '/s', '/c', `""${resolve(project, '啟動系統.cmd')}""`,
  ], {
    cwd: dataRoot, windowsHide: true, windowsVerbatimArguments: true,
    env, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  let stdout = '', stderr = '';
  child.stdout.on('data', data => stdout += data.toString('utf8'));
  child.stderr.on('data', data => stderr += data.toString('utf8'));
  child.stdin.on('error', () => {});
  // The failure branch reaches pause; feed it a key so a broken launcher exits unattended.
  child.stdin.end('x\r\n');
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const stop = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true, stdio: 'ignore',
      });
      const [code] = await within(once(stop, 'close'), 4000, 'taskkill did not finish');
      assert.equal(code, 0, `Unable to stop launcher process tree ${child.pid}`);
    }
    await within(closed, 4000, `Launcher process ${child.pid} did not close`);
    await assert.rejects(fetch(url, { signal: AbortSignal.timeout(1000) }),
      'The launcher must not leave its Node server running after test cleanup');
  });

  let home;
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) break;
    if (!stdout.includes(`Local URL: ${url}`)) { await delay(100); continue; }
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(500) });
      if (response.status === 200) { home = await response.text(); break; }
    } catch {}
    await delay(100);
  }
  assert.ok(home, `Windows launcher did not serve the homepage.\n${stdout}\n${stderr}`);
  assert.match(home, /id="enterprise-link"/);
  const enterprise = await fetch(`${url}/enterprise`, { signal: AbortSignal.timeout(1000) });
  assert.equal(enterprise.status, 200);
  assert.match(await enterprise.text(), /id="auth-submit"/);
  await access(resolve(dataRoot, '.data/restaurant.sqlite'));
  assert.ok(stdout.includes(url + '/enterprise'), 'Launcher must show the enterprise URL');
  assert.equal(stderr.trim(), '', 'Launcher must work without an .env file');
});
