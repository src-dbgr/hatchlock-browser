// Builds the extension into dist/chrome and dist/firefox (development builds; Chrome with the development key
// that fixes its id), or with --store into dist/store/<target> (no key). One source, two manifests.
//
//   node scripts/build.mjs           development builds
//   node scripts/build.mjs --store   store builds (used by scripts/package.mjs)
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { devKey, manifest } from './manifest.mjs';

const root = new URL('../', import.meta.url);
const store = process.argv.includes('--store');
const { version } = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'));

function staticFiles() {
  const listed = execFileSync('git', ['ls-files', '-z', '--', 'static'], { cwd: new URL('.', root), encoding: 'utf8' })
    .split('\0').filter((f) => f !== '');
  if (listed.length === 0) {
    throw new Error('git lists no files in static/');
  }
  return listed;
}

export async function buildTarget(target, outdir, { key }) {
  rmSync(outdir, { recursive: true, force: true });
  mkdirSync(outdir, { recursive: true });
  await build({
    absWorkingDir: new URL('.', root).pathname,
    entryPoints: { background: 'src/background/main.ts', popup: 'src/popup/main.ts', options: 'src/options/main.ts',
      // the inline menu's content script, registered at run time only while the user has it on
      inline: 'src/page/inline-main.ts' },
    outdir,
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['chrome116', 'firefox140'],
    define: { __TARGET__: JSON.stringify(target) },
    // readable output: the store packages are reviewed against this repository; no minification, no source maps
    minify: false,
    sourcemap: false,
    legalComments: 'none',
    charset: 'utf8',
    logLevel: 'warning',
  });
  // only the files of static/ that git tracks: nothing untracked (.DS_Store, a stray file) reaches a package
  for (const file of staticFiles()) {
    const to = `${outdir}/${file.slice('static/'.length)}`;
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(new URL(file, root), to);
  }
  writeFileSync(`${outdir}/manifest.json`, JSON.stringify(manifest(target, { version, key }), null, 2) + '\n');
  // no console call may reach a release build (concept 8): not ours, not one of a dependency
  for (const file of readdirSync(outdir).filter((f) => f.endsWith('.js'))) {
    if (/\bconsole\s*\./.test(readFileSync(`${outdir}/${file}`, 'utf8'))) {
      throw new Error(`${target}/${file} contains a console call`);
    }
  }
}

const base = new URL(store ? 'dist/store/' : 'dist/', root).pathname;
await buildTarget('chrome', `${base}chrome`, { key: store ? undefined : devKey(root) });
await buildTarget('firefox', `${base}firefox`, { key: undefined });
console.log(`built ${store ? 'store' : 'development'} extensions in ${base}chrome and ${base}firefox`);
