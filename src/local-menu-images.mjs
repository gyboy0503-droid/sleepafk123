import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const KEY = /^[a-f0-9]{64}\.(jpg|png|webp)$/;
export function createLocalMenuImageStore(dataRoot) {
  const directory = resolve(dataRoot, '.data', 'menu-images');
  const fileFor = key => {
    if (typeof key !== 'string' || !KEY.test(key)) throw new Error('餐點圖片識別不正確。');
    return resolve(directory, key);
  };
  return {
    async get(key) {
      let bytes;
      try { bytes = await readFile(fileFor(key)); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      return { async arrayBuffer() { return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); } };
    },
    async put(key, bytes) {
      const target = fileFor(key);
      await mkdir(directory, { recursive: true });
      const temporary = resolve(directory, `.${key}.${randomUUID()}.tmp`);
      let file;
      try {
        file = await open(temporary, 'wx', 0o600);
        await file.writeFile(bytes);
        await file.sync();
        await file.close(); file = null;
        await rename(temporary, target);
      } finally {
        if (file) await file.close();
        await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; });
      }
    },
  };
}
