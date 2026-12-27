import { build } from 'esbuild';
import { readFile, mkdir } from 'node:fs/promises';

const assets = {};
for (const name of ['index.html', 'enterprise.html', 'customer.css', 'customer.js', 'member-ui.js', 'styles.css', 'app.js', 'domain.js', 'operations.js', 'branches.js', 'branch-inventory.js', 'menu-images.js', 'recipe-image-input.js', 'table-timers-domain.js', 'table-timers.js', 'table-camera.js', 'table-timers.css', 'leftovers-domain.js', 'leftovers-ui.js', 'leftovers.css', 'staff-meals-domain.js', 'staff-meals-ui.js', 'staff-meals.css', 'commerce.js', 'auth-ui.js', 'staff.js', 'recipes.js', 'theme.js', 'theme.css', 'barcode.js', 'vendor/zxing-browser.js', 'vendor/barcode-LICENSE.txt', 'chef-assistant.js', 'chef-assistant.css']) {
  assets['/' + name] = await readFile(new URL('../dist/' + name, import.meta.url), 'utf8');
}
assets['/magong-branch-map.png'] = (await readFile(new URL('../dist/magong-branch-map.png', import.meta.url))).toString('base64');
assets['/'] = assets['/index.html'];
assets['/enterprise'] = assets['/enterprise.html'];
await mkdir(new URL('../dist/server/', import.meta.url), { recursive: true });
await build({ entryPoints: ['src/worker.js'], bundle: true, format: 'esm', platform: 'browser', target: 'es2022', outfile: 'dist/server/index.js', define: { __SITE_ASSETS__: JSON.stringify(assets) }, minify: true });
console.log('Built restaurant Worker with embedded interface assets.');
