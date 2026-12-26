#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pluginRoot = resolve(__dirname, '..');
const distDir = join(pluginRoot, 'dist');
const outHtmlPath = join(distDir, 'app.html');

const buildDepsDir = process.env.USAGE_HUB_BUILD_DEPS || '/tmp/usage-hub-build-deps';
const npmCacheDir = process.env.USAGE_HUB_NPM_CACHE || '/tmp/usage-hub-npm-cache';
const esbuildBin = join(buildDepsDir, 'node_modules', '.bin', 'esbuild');

function ensureBuildDeps() {
  if (existsSync(esbuildBin)) {
    return;
  }
  mkdirSync(buildDepsDir, { recursive: true });
  mkdirSync(npmCacheDir, { recursive: true });
  console.error(`[build] Installing esbuild into ${buildDepsDir}...`);
  execFileSync(
    'npm',
    [
      '--prefix',
      buildDepsDir,
      '--cache',
      npmCacheDir,
      'install',
      '--no-audit',
      '--no-fund',
      'esbuild',
    ],
    { stdio: 'inherit' }
  );
}

function compactHtmlTemplates(js) {
  return js
    .replace(/>\n[ \t]+</g, '><')
    .replace(/>\n[ \t]+\$\{/g, '>${')
    .replace(/\}\n[ \t]+</g, '}<')
    .replace(/`\n[ \t]+</g, '`<')
    .replace(/>\n[ \t]+`/g, '>`');
}

function compactHtmlShell(html) {
  return html.replace(/>\s+</g, '><').trim();
}

function bundleJs() {
  const entry = join(__dirname, 'main.js');
  const out = execFileSync(
    esbuildBin,
    [
      entry,
      '--bundle',
      '--format=iife',
      '--target=es2022',
      '--charset=utf8',
      '--minify',
      '--legal-comments=none',
    ],
    {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    }
  );
  // Prevent accidental closing of inline <script> tag and compact HTML template indentation
  return compactHtmlTemplates(out).replace(/<\/script/gi, '<\\/script');
}

function minifyCss() {
  const entry = join(__dirname, 'styles.css');
  const out = execFileSync(
    esbuildBin,
    [
      entry,
      '--charset=utf8',
      '--minify',
      '--legal-comments=none',
    ],
    {
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
    }
  );
  return out.replace(/<\/style/gi, '<\\/style');
}

function validateCspCompliance(html) {
  const forbidden = [
    { re: /<script[^>]+src=/i, msg: 'external <script src=...>' },
    { re: /<link[^>]+href=/i, msg: 'external <link href=...>' },
    { re: /@import\s+url\(/i, msg: 'CSS @import url(...)' },
    { re: /url\(\s*['"]?https?:/i, msg: 'external CSS url(http...)' },
    { re: /<img[^>]+src=['"]https?:/i, msg: 'external <img src="http...">' },
  ];
  for (const check of forbidden) {
    if (check.re.test(html)) {
      throw new Error(`CSP violation detected in dist/app.html: ${check.msg}`);
    }
  }
  const bytes = Buffer.byteLength(html, 'utf8');
  if (bytes > 10 * 1024 * 1024) {
    throw new Error(`dist/app.html exceeds 10 MiB limit (${bytes} bytes)`);
  }
  return bytes;
}

ensureBuildDeps();
const template = compactHtmlShell(readFileSync(join(__dirname, 'template.html'), 'utf8'));
const css = minifyCss().trim();
const js = bundleJs().trim();

const html = template
  .replace('/*__INLINE_CSS__*/', () => css)
  .replace('/*__INLINE_JS__*/', () => js);

const bytes = validateCspCompliance(html);
const cssBytes = Buffer.byteLength(css, 'utf8');
const jsBytes = Buffer.byteLength(js, 'utf8');
mkdirSync(distDir, { recursive: true });
writeFileSync(outHtmlPath, html, 'utf8');
console.log(
  `[build] Built ${outHtmlPath} (${(bytes / 1024).toFixed(1)} KiB total: CSS ${(cssBytes / 1024).toFixed(1)} KiB + JS ${(jsBytes / 1024).toFixed(1)} KiB, zero external dependencies)`
);
