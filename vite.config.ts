import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

const BASE = '/trailhead/';

/** Every file under public/, as paths relative to it. */
function publicFiles(dir = 'public', root = dir): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? publicFiles(p, root) : [relative(root, p).split('\\').join('/')];
  });
}

/**
 * Emits sw.js at build time from src/sw/template.js, with the full list of built files
 * to precache and a version hash of their contents. Any change to the app = new version.
 */
function serviceWorker(): Plugin {
  return {
    name: 'trailhead-service-worker',
    apply: 'build',
    generateBundle(_opts, bundle) {
      const files = [...Object.keys(bundle), ...publicFiles()].filter((f) => f !== 'index.html' && f !== 'sw.js');
      const hash = createHash('sha256');
      for (const name of Object.keys(bundle).sort()) {
        const item = bundle[name]!;
        hash.update(name);
        hash.update(item.type === 'chunk' ? item.code : typeof item.source === 'string' ? item.source : Buffer.from(item.source));
      }
      for (const f of publicFiles().sort()) hash.update(f).update(readFileSync(join('public', f)));
      const version = hash.digest('hex').slice(0, 12);
      const precache = [BASE, ...files.sort().map((f) => BASE + f)];
      const source = readFileSync('src/sw/template.js', 'utf8')
        .replace('__VERSION__', JSON.stringify(version))
        .replace('__PRECACHE__', JSON.stringify(precache, null, 2));
      this.emitFile({ type: 'asset', fileName: 'sw.js', source });
    },
  };
}

export default defineConfig({
  base: BASE,
  plugins: [serviceWorker()],
  test: { environment: 'node' },
});
