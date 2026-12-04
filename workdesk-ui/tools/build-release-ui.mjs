import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = fileURLToPath(new URL('../', import.meta.url));
if (process.argv.length !== 3) throw new Error('Usage: node build-release-ui.mjs <empty build directory>');
const output = resolve(process.argv[2]);
await mkdir(output, { recursive: true });
if ((await readdir(output)).length) throw new Error('Use an empty release UI build directory.');
const dist = join(output, 'dist');
const modules = new Set();
// Match the package build's working directory for Vite's virtual modules.
process.chdir(root);
await build({
  root,
  configFile: join(root, 'vite.config.ts'),
  build: { outDir: dist, emptyOutDir: false },
  plugins: [{
    name: 'workdesk-release-inventory',
    generateBundle(_options, bundle) {
      for (const entry of Object.values(bundle)) {
        if (entry.type === 'chunk') {
          for (const name of Object.keys(entry.modules)) modules.add(name);
        }
      }
    },
  }],
});

async function sha256(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

const files = {};
async function inventory(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) await inventory(path);
    else files[relative(dist, path).replaceAll('\\', '/')] = await sha256(path);
  }
}
await inventory(dist);
const lock = await sha256(join(root, 'pnpm-lock.yaml'));
await writeFile(join(output, 'inventory.json'), JSON.stringify({ lock, files, modules: [...modules].sort() }, null, 2));
