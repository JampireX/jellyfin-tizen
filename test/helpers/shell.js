// Helpers for testing shell scripts: temp dirs, fake executables, async runs
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function tmpDir(t, prefix = 'jellyfin-tizen-test-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    return dir;
}

// Create executable `name` in `binDir` with a bash body
export function fakeBin(binDir, name, body) {
    fs.mkdirSync(binDir, { recursive: true });
    const file = path.join(binDir, name);
    fs.writeFileSync(file, `#!/bin/bash\n${body}\n`);
    fs.chmodSync(file, 0o755);
    return file;
}

// Run a command asynchronously (so that in-process HTTP servers keep working)
export function run(cmd, args, { env = {}, cwd } = {}) {
    return new Promise(resolve => {
        execFile(cmd, args, { env: { ...process.env, ...env }, cwd, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
            resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr });
        });
    });
}

export function readLines(file) {
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
}

// List files relative to `dir`, recursively
export function listFiles(dir) {
    return fs.readdirSync(dir, { recursive: true }).map(f => f.split(path.sep).join('/')).sort();
}
