import { build } from 'esbuild';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const version = JSON.parse(readFileSync('./package.json', 'utf8')).version;

mkdirSync('dist', { recursive: true });

await build({
  entryPoints: ['src/index.js'],
  bundle: true,
  format: 'iife',
  outfile: 'dist/nanolens.js',
  loader: { '.css': 'text', '.svg': 'text' },
  define: { __VERSION__: JSON.stringify(version) },
  banner: { js: `/* NanoLens v${version} — Gemini Nano evidence highlighter. Built ${new Date().toISOString()} */` },
  minify: false,
  target: ['chrome120'],
});

cpSync('public', 'dist', { recursive: true });
console.log(`built dist/nanolens.js v${version}`);
