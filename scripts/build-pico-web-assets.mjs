#!/usr/bin/env node
/**
 * Builds the Baudelaire web bundle with base="/" into a temporary directory (.pico-dist),
 * gzips the essential runtime files (omitting unused preview images/upload assets), and
 * emits firmware/src/web_assets.c + firmware/src/web_assets.h so Zephyr serves the full
 * Baudelaire SPA directly from Raspberry Pi Pico 2 W flash at http://192.168.7.1/.
 */
import {execSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PICO_DIST_DIR = path.join(ROOT_DIR, '.pico-dist');
const OUT_C = path.join(ROOT_DIR, 'firmware/src/web_assets.c');
const OUT_H = path.join(ROOT_DIR, 'firmware/src/web_assets.h');

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
};

function shouldSkipRelPath(relUnixPath) {
  if (relUnixPath.startsWith('assets/aistudio/')) return true;
  if (relUnixPath.startsWith('src/assets/images/')) return true;
  // Vite already fingerprints baudelaire-logo-*.png inside assets/; avoid duplicating src/assets/baudelaire-logo.png
  if (relUnixPath === 'src/assets/baudelaire-logo.png') return true;
  return false;
}

function walkFiles(dir, baseDir = dir) {
  const results = [];
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(abs, baseDir));
    } else if (entry.isFile()) {
      const rel = path.relative(baseDir, abs).split(path.sep).join('/');
      if (!shouldSkipRelPath(rel)) {
        results.push({abs, rel});
      }
    }
  }
  return results;
}

function formatCBytes(buf) {
  const lines = [];
  for (let i = 0; i < buf.length; i += 16) {
    const chunk = [];
    const end = Math.min(buf.length, i + 16);
    for (let j = i; j < end; j++) {
      chunk.push(`0x${buf[j].toString(16).padStart(2, '0')}`);
    }
    lines.push(`\t${chunk.join(', ')},`);
  }
  return lines.join('\n');
}

function main() {
  fs.rmSync(PICO_DIST_DIR, {recursive: true, force: true});

  console.log('[pico-web] Building Vite bundle for Pico 2 W flash...');
  execSync('npx vite build --outDir .pico-dist', {
    cwd: ROOT_DIR,
    stdio: 'inherit',
    env: {
      ...process.env,
      ELECTRON_BUILD: 'false',
      GITHUB_PAGES: 'false',
      PICO_APPLIANCE: 'true',
    },
  });

  // Note: vite.config.ts copy-unbundled-src-assets copies src/assets -> dist/src/assets,
  // so ensure .pico-dist/src/assets/icon.png exists for <link rel="icon" href="/src/assets/icon.png">
  const picoIconDest = path.join(PICO_DIST_DIR, 'src/assets/icon.png');
  const srcIcon = path.join(ROOT_DIR, 'src/assets/icon.png');
  if (!fs.existsSync(picoIconDest) && fs.existsSync(srcIcon)) {
    fs.mkdirSync(path.dirname(picoIconDest), {recursive: true});
    fs.copyFileSync(srcIcon, picoIconDest);
  }

  const files = walkFiles(PICO_DIST_DIR).sort((a, b) => a.rel.localeCompare(b.rel));
  if (!files.some((f) => f.rel === 'index.html')) {
    throw new Error('Missing index.html in .pico-dist build output');
  }

  let totalRaw = 0;
  let totalGz = 0;
  const assets = files.map((file, index) => {
    const raw = fs.readFileSync(file.abs);
    const gz = zlib.gzipSync(raw, {level: 9});
    const ext = path.extname(file.rel).toLowerCase();
    const mime = MIME_MAP[ext] || 'application/octet-stream';
    totalRaw += raw.length;
    totalGz += gz.length;

    return {
      index,
      sym: `pico_web_asset_${index}`,
      route: `/${file.rel}`,
      mime,
      rawLen: raw.length,
      gz,
    };
  });

  const hContent = `#ifndef WEB_ASSETS_H_
#define WEB_ASSETS_H_

#include <stddef.h>

size_t web_assets_count(void);
size_t web_assets_total_gz_bytes(void);

#endif /* WEB_ASSETS_H_ */
`;

  const arrayDefs = assets
    .map(
      (a) =>
        `/* ${a.route} (${a.rawLen} B raw -> ${a.gz.length} B gz, ${a.mime}) */\n` +
        `static const uint8_t ${a.sym}_gz[] = {\n${formatCBytes(a.gz)}\n};\n\n` +
        `static struct http_resource_detail_static ${a.sym}_detail = {\n` +
        `\t.common = {\n` +
        `\t\t.type = HTTP_RESOURCE_TYPE_STATIC,\n` +
        `\t\t.bitmask_of_supported_http_methods = BIT(HTTP_GET),\n` +
        `\t\t.content_encoding = "gzip",\n` +
        `\t\t.content_type = "${a.mime}",\n` +
        `\t},\n` +
        `\t.static_data = ${a.sym}_gz,\n` +
        `\t.static_data_len = sizeof(${a.sym}_gz),\n` +
        `};\n` +
        `HTTP_RESOURCE_DEFINE(${a.sym}_res, bfi_http_service, "${a.route}", &${a.sym}_detail);` +
        (a.route === '/index.html'
          ? `\nHTTP_RESOURCE_DEFINE(${a.sym}_root_res, bfi_http_service, "/", &${a.sym}_detail);`
          : '')
    )
    .join('\n\n');

  const cContent = `/* AUTO-GENERATED by scripts/build-pico-web-assets.mjs — DO NOT EDIT BY HAND */
#include "web_assets.h"

#include <stdint.h>
#include <zephyr/net/http/server.h>
#include <zephyr/net/http/service.h>

${arrayDefs}

size_t web_assets_count(void)
{
\treturn ${assets.length}U;
}

size_t web_assets_total_gz_bytes(void)
{
\treturn ${totalGz}U;
}
`;

  fs.mkdirSync(path.dirname(OUT_C), {recursive: true});
  fs.writeFileSync(OUT_H, hContent, 'utf-8');
  fs.writeFileSync(OUT_C, cContent, 'utf-8');
  fs.rmSync(PICO_DIST_DIR, {recursive: true, force: true});

  console.log(
    `[pico-web] Generated ${assets.length} compressed routes: ${(totalRaw / 1024).toFixed(1)} KB raw -> ${(totalGz / 1024).toFixed(1)} KB gzipped in firmware/src/web_assets.c`
  );
}

main();
