import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
process.chdir(project);
const mode = process.argv[2] || 'main';
const windows = process.platform === 'win32';
const local = resolve(project, '.data');

function run(command, args) {
  const result = spawnSync(command, args, { stdio: 'inherit', windowsHide: true });
  if (result.status !== 0) throw new Error('執行失敗，請確認 ' + command + ' 能正常使用。');
}

function dependenciesReady() {
  // Use a separate process so a failed module lookup cannot stay cached after installation.
  const imports = ['@modelcontextprotocol/client', '@modelcontextprotocol/client/stdio',
    '@modelcontextprotocol/server', '@modelcontextprotocol/server/stdio', 'zod/v4', 'pg'];
  const script = imports.map(name => 'await import(' + JSON.stringify(name) + ');').join('\n');
  return spawnSync(process.execPath, ['--input-type=module', '-e', script],
    { windowsHide: true, stdio: 'ignore' }).status === 0;
}

function prepareWeb() {
  if (dependenciesReady()) return;
  console.log('正在安裝網站套件，請保持網路連線…');
  const args = ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'];
  const npm = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (existsSync(npm)) run(process.execPath, [npm, ...args]);
  else if (windows) run('cmd.exe', ['/d', '/c', 'npm.cmd', ...args]);
  else run('npm', args);
  if (!dependenciesReady()) throw new Error('網站套件安裝不完整，請確認網路連線後再次啟動。');
}

function fetchArchive({url, sha256}, destination) {
  const file = join(destination, 'install.zip');
  run('curl.exe', ['-q', '--fail', '--silent', '--show-error', '--retry', '2',
    '--max-time', '180', '--output', file, url]);
  if (createHash('sha256').update(readFileSync(file)).digest('hex') !== sha256) {
    throw new Error('下載內容未通過完整性檢查，請重新啟動。');
  }
  run('tar.exe', ['-xf', file, '-C', destination]);
  rmSync(file);
}

function prepareCamera() {
  if (!windows || process.env.TABLE_OCCUPANCY_PYTHON) return;
  const packages = JSON.parse(readFileSync('scripts/windows-packages.json', 'utf8'));
  const runtime = join(local, 'camera-python-313-v1');
  const python = join(runtime, 'python.exe');
  if (!existsSync(python)) {
    console.log('首次開啟，正在準備相機辨識環境（約 85 MB）…');
    mkdirSync(local, { recursive: true });
    const staging = mkdtempSync(join(local, 'camera-setup-'));
    try {
      fetchArchive({
        url: 'https://www.python.org/ftp/python/3.13.12/python-3.13.12-embed-amd64.zip',
        sha256: '76f238f606250c87c6beac75dccd35ee99070a13490555936abb6cb64ecce3d0',
      }, staging);
      const site = join(staging, 'Lib', 'site-packages');
      mkdirSync(site, { recursive: true });
      for (const [index, pkg] of packages.entries()) {
        console.log('準備辨識套件 ' + (index + 1) + '/' + packages.length);
        fetchArchive(pkg, site);
      }
      writeFileSync(join(staging, 'python313._pth'),
        'python313.zip\n.\nLib/site-packages\n../../tools/table-occupancy\nimport site\n');
      run(join(staging, 'python.exe'), ['-B', '-c', 'import numpy, cv2, onnxruntime, web_camera']);
      if (!existsSync(python)) renameSync(staging, runtime);
    } finally {
      // Only the unique temporary installer directory belongs to this run.
      rmSync(staging, { recursive: true, force: true });
    }
  }
  process.env.TABLE_OCCUPANCY_PYTHON = python;
}

try {
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('請使用 Node.js 24 或更新版本。');
  if (existsSync('.env')) process.loadEnvFile('.env');
  prepareWeb();
  if (mode !== 'simulate') {
    try { prepareCamera(); }
    catch (error) {
      console.error('相機環境尚未安裝完成。' + error.message + ' 網站可以繼續使用，重新啟動會再試一次。');
    }
  }
  if (mode === 'main') {
    await import('../server.mjs');
  } else if (mode === 'simulate') {
    await import('./start-table-occupancy-trial.mjs');
  } else if (mode === 'live' || mode === 'person') {
    process.argv.splice(2, 1, ...(mode === 'person' ? ['--person'] : []));
    await import('./start-table-occupancy-live-trial.mjs');
  } else throw new Error('無法識別啟動模式。');
} catch (error) {
  console.error('啟動失敗。' + error.message);
  process.exitCode = 1;
}
