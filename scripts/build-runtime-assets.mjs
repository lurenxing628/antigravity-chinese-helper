#!/usr/bin/env node
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const defaultRootDir = resolve(scriptDir, '..');
const defaultEsbuildPath = '/tmp/usage-hub-build-deps/node_modules/esbuild';

export const DESKTOP_RETAINED_CLI_KEYS = new Set([
  'cli-ui:\n\n*No log output recorded yet.*',
]);

const EXPECTED_FACTORIES = [
  '(function createContextRingView',
  '(function createChineseTitleController',
  '(function createContextRingController',
  '(function installStatusFormatters',
];

export function extractRendererVersion(source) {
  if (typeof source !== 'string') return null;
  return source.match(/\bVERSION\s*=\s*(['"])([^'"]+)\1/)?.[2] ?? null;
}

export function isDesktopDictionaryKey(key) {
  if (/^cli-[a-z-]+:/.test(key) && !DESKTOP_RETAINED_CLI_KEYS.has(key)) return false;
  return true;
}

export function sliceDesktopDictionary(dictionary) {
  if (!dictionary || typeof dictionary !== 'object') {
    throw new Error('Dictionary must be a JSON object');
  }
  if (dictionary.strings && typeof dictionary.strings === 'object' && !Array.isArray(dictionary.strings)) {
    const strings = Object.fromEntries(
      Object.entries(dictionary.strings).filter(([key]) => isDesktopDictionaryKey(key)),
    );
    return { ...dictionary, strings };
  }
  if (Array.isArray(dictionary)) return dictionary;
  return Object.fromEntries(
    Object.entries(dictionary).filter(([key]) => isDesktopDictionaryKey(key)),
  );
}

export function assembleRendererParts(partsDir) {
  const partFiles = readdirSync(partsDir)
    .filter(name => name.endsWith('.js'))
    .sort((a, b) => a.localeCompare(b));
  if (!partFiles.length) {
    throw new Error(`No renderer part files found in ${partsDir}`);
  }
  const assembled = partFiles
    .map(name => readFileSync(join(partsDir, name), 'utf8'))
    .join('');

  validateRendererExpression(assembled, 'assembled renderer.js');
  for (const marker of EXPECTED_FACTORIES) {
    const start = assembled.indexOf(marker);
    const end = start >= 0 ? assembled.indexOf('\n});', start) : -1;
    if (start < 0 || end <= start) {
      throw new Error(`Missing expected factory boundary for ${marker}`);
    }
  }
  const version = extractRendererVersion(assembled);
  if (!version) {
    throw new Error('Assembled renderer.js is missing const VERSION');
  }
  return { partFiles, code: assembled, version };
}

export function validateRendererExpression(code, label = 'renderer') {
  const trimmed = String(code ?? '').trim().replace(/;\s*$/, '');
  if (!trimmed) throw new Error(`${label} is empty`);
  const fn = new Function(`return (${trimmed});`)();
  if (typeof fn !== 'function') {
    throw new Error(`${label} did not evaluate to a function expression`);
  }
  return fn;
}

function loadEsbuild(esbuildPath = defaultEsbuildPath) {
  const req = createRequire(import.meta.url);
  for (const candidate of [esbuildPath, 'esbuild']) {
    if (!candidate) continue;
    try {
      const mod = req(candidate);
      if (typeof mod?.transformSync === 'function') return mod;
    } catch { /* try next candidate */ }
  }
  return null;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete',
  'new', 'yield', 'await', 'else', 'do', 'instanceof',
]);
const isIdentChar = ch => ch >= 'a' && ch <= 'z' || ch >= 'A' && ch <= 'Z' || ch >= '0' && ch <= '9' || ch === '_' || ch === '$';
const isWs = ch => ch === ' ' || ch === '\t' || ch === '\r';

export function fallbackMinifyJs(source) {
  // Lexically-aware pure-JS whitespace & comment minifier. Properly tracks
  // single/double-quoted strings, nested template literals (`...${...}...`),
  // regex literals (including [...] classes), and line/block comments while
  // preserving newlines for safe ASI.
  const len = source.length;
  const out = [];
  const templateBraceStack = [];
  let i = 0;
  let lineStart = true;
  let pendingSpace = false;
  let prevTokenKind = 'punct'; // 'punct' | 'keyword' | 'ident' | 'number' | 'close' | 'regex' | 'string'
  let prevWord = '';

  const canStartRegex = () =>
    prevTokenKind === 'punct' ||
    (prevTokenKind === 'keyword' && REGEX_PRECEDING_KEYWORDS.has(prevWord));

  const emitNewline = () => {
    while (out.length && (out[out.length - 1] === ' ' || out[out.length - 1] === '\t')) out.pop();
    if (out.length && out[out.length - 1] !== '\n') out.push('\n');
    lineStart = true;
    pendingSpace = false;
  };

  const flushSpaceBefore = nextChar => {
    if (!pendingSpace) return;
    pendingSpace = false;
    if (lineStart || !out.length) return;
    const prev = out[out.length - 1];
    if (prev === '\n') return;
    // Keep a single space whenever omission could merge tokens (identifiers,
    // numbers, +/- sequences, or / followed by / or *).
    if ((isIdentChar(prev) && isIdentChar(nextChar)) ||
        (prev === '+' && nextChar === '+') ||
        (prev === '-' && nextChar === '-') ||
        (prev === '/' && (nextChar === '/' || nextChar === '*'))) {
      out.push(' ');
    }
  };

  const scanTemplateChunk = () => {
    while (i < len) {
      const ch = source[i];
      if (ch === '\\') {
        out.push(source.slice(i, i + 2));
        i += 2;
        continue;
      }
      if (ch === '`') {
        out.push('`');
        i++;
        lineStart = false;
        prevTokenKind = 'string';
        return;
      }
      if (ch === '$' && source[i + 1] === '{') {
        out.push('${');
        i += 2;
        templateBraceStack.push(0);
        lineStart = false;
        pendingSpace = false;
        prevTokenKind = 'punct';
        return;
      }
      out.push(ch);
      i++;
    }
  };

  while (i < len) {
    const ch = source[i];

    // Newlines
    if (ch === '\n') {
      emitNewline();
      i++;
      continue;
    }

    // Horizontal whitespace
    if (isWs(ch)) {
      while (i < len && isWs(source[i])) i++;
      if (!lineStart) pendingSpace = true;
      continue;
    }

    // Line comments
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }

    // Block comments
    if (ch === '/' && source[i + 1] === '*') {
      let hadNewline = false;
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') hadNewline = true;
        i++;
      }
      i += 2;
      if (hadNewline) emitNewline();
      else if (!lineStart) pendingSpace = true;
      continue;
    }

    // Single or double-quoted strings
    if (ch === '\'' || ch === '"') {
      flushSpaceBefore(ch);
      const quote = ch;
      const start = i++;
      while (i < len) {
        const c = source[i];
        if (c === '\\') { i += 2; continue; }
        if (c === quote) { i++; break; }
        i++;
      }
      out.push(source.slice(start, i));
      lineStart = false;
      prevTokenKind = 'string';
      continue;
    }

    // Template literals
    if (ch === '`') {
      flushSpaceBefore('`');
      out.push('`');
      i++;
      lineStart = false;
      scanTemplateChunk();
      continue;
    }

    // Regex literals
    if (ch === '/' && canStartRegex()) {
      flushSpaceBefore('/');
      const start = i++;
      let inClass = false;
      while (i < len) {
        const c = source[i];
        if (c === '\\') { i += 2; continue; }
        if (c === '[') { inClass = true; i++; continue; }
        if (c === ']') { inClass = false; i++; continue; }
        if (c === '/' && !inClass) { i++; break; }
        if (c === '\n') break;
        i++;
      }
      while (i < len && isIdentChar(source[i])) i++;
      out.push(source.slice(start, i));
      lineStart = false;
      prevTokenKind = 'regex';
      continue;
    }

    // Identifiers and keywords
    if (isIdentChar(ch)) {
      flushSpaceBefore(ch);
      const start = i++;
      while (i < len && isIdentChar(source[i])) i++;
      const word = source.slice(start, i);
      out.push(word);
      lineStart = false;
      if (REGEX_PRECEDING_KEYWORDS.has(word)) {
        prevTokenKind = 'keyword';
        prevWord = word;
      } else {
        prevTokenKind = (ch >= '0' && ch <= '9') ? 'number' : 'ident';
        prevWord = '';
      }
      continue;
    }

    // Braces inside template `${ ... }`
    if (ch === '{' && templateBraceStack.length) {
      flushSpaceBefore('{');
      templateBraceStack[templateBraceStack.length - 1]++;
      out.push('{');
      i++;
      lineStart = false;
      prevTokenKind = 'punct';
      continue;
    }
    if (ch === '}' && templateBraceStack.length) {
      flushSpaceBefore('}');
      const depth = templateBraceStack[templateBraceStack.length - 1];
      out.push('}');
      i++;
      lineStart = false;
      if (depth === 0) {
        templateBraceStack.pop();
        scanTemplateChunk();
      } else {
        templateBraceStack[templateBraceStack.length - 1] = depth - 1;
        prevTokenKind = 'close';
      }
      continue;
    }

    // Punctuation / operators
    flushSpaceBefore(ch);
    if ((ch === '+' && source[i + 1] === '+') || (ch === '-' && source[i + 1] === '-')) {
      out.push(ch, ch);
      i += 2;
      lineStart = false;
      prevTokenKind = 'close';
      continue;
    }
    out.push(ch);
    i++;
    lineStart = false;
    prevTokenKind = (ch === ')' || ch === ']' || ch === '}') ? 'close' : 'punct';
  }

  return out.join('').trim();
}

export function minifyRendererSource(source, { esbuildPath = defaultEsbuildPath, esbuildModule = undefined } = {}) {
  const expectedVersion = extractRendererVersion(source);
  const trimmed = source.trim().replace(/;\s*$/, '');
  const esbuild = esbuildModule === undefined ? loadEsbuild(esbuildPath) : esbuildModule;
  let code;
  let engine;
  if (esbuild && typeof esbuild.transformSync === 'function') {
    // Wrap as an export default expression so esbuild does not tree-shake the
    // standalone function expression while applying whitespace + syntax minification.
    const result = esbuild.transformSync(`export default (${trimmed});`, {
      loader: 'js',
      minifyWhitespace: true,
      minifySyntax: true,
      minifyIdentifiers: false,
      charset: 'utf8',
      target: 'es2022',
    });
    code = result.code.trim().replace(/^export default\s*/, '').replace(/;\s*$/, '');
    engine = 'esbuild';
  } else {
    code = fallbackMinifyJs(trimmed);
    engine = 'fallback';
  }
  validateRendererExpression(code, `minified renderer (${engine})`);
  const minVersion = extractRendererVersion(code);
  if (expectedVersion && minVersion !== expectedVersion) {
    throw new Error(`Minified renderer VERSION mismatch: expected ${expectedVersion}, got ${minVersion}`);
  }
  return { code, engine, version: minVersion };
}

function isUsableMinifiedRenderer(code, expectedVersion, maxBytes) {
  if (typeof code !== 'string' || !code.trim()) return false;
  if (expectedVersion && extractRendererVersion(code) !== expectedVersion) return false;
  if (Buffer.byteLength(code, 'utf8') >= maxBytes) return false;
  try {
    validateRendererExpression(code, 'existing renderer.min.js');
    return true;
  } catch {
    return false;
  }
}

export function buildRuntimeAssets({ rootDir = defaultRootDir, check = false, esbuildPath = defaultEsbuildPath, esbuildModule = undefined } = {}) {
  const runtimeDir = join(rootDir, 'runtime');
  const partsDir = join(runtimeDir, 'renderer-parts');
  const rendererPath = join(runtimeDir, 'renderer.js');
  const rendererMinPath = join(runtimeDir, 'renderer.min.js');
  const dictPath = join(runtimeDir, 'translations.json');
  const desktopDictPath = join(runtimeDir, 'translations.desktop.json');

  const assembled = assembleRendererParts(partsDir);
  const rendererBytes = Buffer.byteLength(assembled.code, 'utf8');
  const esbuild = esbuildModule === undefined ? loadEsbuild(esbuildPath) : esbuildModule;
  const existingRenderer = existsSync(rendererPath) ? readFileSync(rendererPath, 'utf8') : null;
  const existingMin = existsSync(rendererMinPath) ? readFileSync(rendererMinPath, 'utf8') : null;
  const rendererUnchanged = existingRenderer === assembled.code;

  let minified;
  if (esbuild) {
    minified = minifyRendererSource(assembled.code, { esbuildModule: esbuild });
  } else if (rendererUnchanged && isUsableMinifiedRenderer(existingMin, assembled.version, rendererBytes)) {
    // When esbuild is absent (e.g. after /tmp cleanup on macOS reboot) and
    // renderer.js has not changed, keep the existing tighter minified artifact
    // instead of downgrading it or failing --check on missing /tmp esbuild.
    minified = { code: existingMin, engine: 'preserved', version: assembled.version };
  } else {
    minified = minifyRendererSource(assembled.code, { esbuildModule: null });
  }

  const dictRaw = readFileSync(dictPath, 'utf8');
  const dict = JSON.parse(dictRaw);
  const desktopDict = sliceDesktopDictionary(dict);
  const desktopDictJson = JSON.stringify(desktopDict);

  if (check) {
    const mismatches = [];
    if (existingRenderer !== assembled.code) {
      mismatches.push('runtime/renderer.js is out of sync with runtime/renderer-parts/');
    }
    if (esbuild) {
      if (existingMin !== minified.code) {
        mismatches.push('runtime/renderer.min.js is out of sync with runtime/renderer.js');
      }
    } else if (!isUsableMinifiedRenderer(existingMin, assembled.version, rendererBytes)) {
      mismatches.push('runtime/renderer.min.js is missing, invalid, or version-mismatched');
    }
    if (!existsSync(desktopDictPath) || readFileSync(desktopDictPath, 'utf8') !== desktopDictJson) {
      mismatches.push('runtime/translations.desktop.json is out of sync with runtime/translations.json');
    }
    if (mismatches.length) {
      throw new Error(`Runtime asset check failed:\n- ${mismatches.join('\n- ')}`);
    }
  } else {
    writeFileSync(rendererPath, assembled.code, 'utf8');
    writeFileSync(rendererMinPath, minified.code, 'utf8');
    writeFileSync(desktopDictPath, desktopDictJson, 'utf8');
  }

  return {
    version: assembled.version,
    partCount: assembled.partFiles.length,
    minifyEngine: minified.engine,
    sizes: {
      rendererBytes,
      rendererMinBytes: Buffer.byteLength(minified.code, 'utf8'),
      dictionaryBytes: Buffer.byteLength(dictRaw, 'utf8'),
      desktopDictionaryBytes: Buffer.byteLength(desktopDictJson, 'utf8'),
    },
    counts: {
      dictionaryKeys: Object.keys(dict.strings || dict).length,
      desktopDictionaryKeys: Object.keys(desktopDict.strings || desktopDict).length,
    },
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const check = process.argv.includes('--check');
  const result = buildRuntimeAssets({ check });
  const kb = bytes => `${(bytes / 1024).toFixed(1)} KB`;
  const pct = (part, whole) => `${((1 - part / whole) * 100).toFixed(1)}%`;
  const mode = check ? 'CHECK OK' : 'BUILT';
  console.log(`[${mode}] renderer v${result.version} (${result.partCount} parts, engine=${result.minifyEngine})`);
  console.log(`  renderer.js -> renderer.min.js: ${kb(result.sizes.rendererBytes)} -> ${kb(result.sizes.rendererMinBytes)} (-${pct(result.sizes.rendererMinBytes, result.sizes.rendererBytes)})`);
  console.log(`  translations.json -> translations.desktop.json: ${kb(result.sizes.dictionaryBytes)} (${result.counts.dictionaryKeys} keys) -> ${kb(result.sizes.desktopDictionaryBytes)} (${result.counts.desktopDictionaryKeys} keys, -${pct(result.sizes.desktopDictionaryBytes, result.sizes.dictionaryBytes)})`);
}
