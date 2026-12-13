import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const isWin = process.platform === 'win32';
const npmCmd = isWin ? 'npm.cmd' : 'npm';

const buildOnly = process.argv.includes('--build-only');

function runSync(cmd, args, extraEnv = {}) {
  execFileSync(cmd, args, {
    cwd: rootDir,
    stdio: 'inherit',
    shell: isWin,
    env: { ...process.env, ...extraEnv },
  });
}

function ensureElectronInstalled() {
  try {
    return require('electron');
  } catch {
    console.log('Installing Electron and native serialport for desktop execution...');
    runSync(npmCmd, ['install', '--no-save', 'electron', 'serialport']);
    return require('electron');
  }
}

function getElectronArgs(electronBin) {
  const args = [];
  if (process.platform === 'linux') {
    // Unpackaged node_modules/electron/dist/chrome-sandbox is usually not root-owned 4755.
    // Pass --no-sandbox when SUID helper is unconfigured so desktop dev launch succeeds.
    const sandboxPath = path.join(path.dirname(String(electronBin)), 'chrome-sandbox');
    try {
      const stat = fs.statSync(sandboxPath);
      const isRootOwnedSetuid = stat.uid === 0 && (stat.mode & 0o4000) !== 0;
      if (!isRootOwnedSetuid) {
        args.push('--no-sandbox');
      }
    } catch {
      args.push('--no-sandbox');
    }
  }
  args.push('.');
  if (process.argv.includes('--dev')) {
    args.push('--dev');
  }
  return args;
}

const electronBin = buildOnly ? null : ensureElectronInstalled();

console.log('Building Baudelaire web assets for Electron...');
runSync(npmCmd, ['run', 'build'], { ELECTRON_BUILD: 'true' });

console.log('Compiling Electron main and preload scripts...');
runSync(npmCmd, ['run', 'build:electron']);

if (buildOnly) {
  process.exit(0);
}

console.log('Starting Baudelaire desktop app...');

const child = spawn(String(electronBin), getElectronArgs(electronBin), {
  cwd: rootDir,
  stdio: 'inherit',
  env: { ...process.env },
});

child.on('exit', (code) => {
  process.exit(code ?? 0);
});
