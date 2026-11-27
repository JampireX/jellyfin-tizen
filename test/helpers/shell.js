// Helpers for testing shell scripts: temp dirs, fake executables, async runs
import { execFile, spawn } from 'node:child_process';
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

// Start a command in the background, e.g. to send it a signal: { child, result, output }. `result` resolves like
// run(), `output()` is the output so far.
export function start(cmd, args, { env = {}, cwd } = {}) {
    const child = spawn(cmd, args, { env: { ...process.env, ...env }, cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    const result = new Promise(resolve => child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr })));
    return { child, result, output: () => ({ stdout, stderr }) };
}

// Wait until `check()` returns true, polling, or fail after `timeout` ms
export async function waitFor(check, what, timeout = 10000) {
    const end = Date.now() + timeout;
    while (!check()) {
        if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
        await new Promise(resolve => setTimeout(resolve, 50));
    }
}

export function readLines(file) {
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
}

// The `run` script of step `name` of a GitHub Actions workflow, with `${{ expression }}` replaced from `expressions`
// (a reader for the style of this repository's workflows, not a YAML parser). Actions runs it with `bash -e`.
export function workflowStep(file, name, expressions = {}) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    const indent = line => line.search(/\S/);
    const start = lines.findIndex(line => line.trim() === `- name: ${name}`);
    if (start === -1) throw new Error(`No step '${name}' in ${file}`);

    for (let i = start + 1; i < lines.length && (indent(lines[i]) === -1 || indent(lines[i]) > indent(lines[start])); i++) {
        if (!/^\s*run: \|\s*$/.test(lines[i])) continue;

        const body = [];
        for (let j = i + 1; j < lines.length && (!lines[j].trim() || indent(lines[j]) > indent(lines[i])); j++) body.push(lines[j]);
        const margin = Math.min(...body.filter(line => line.trim()).map(indent));
        const script = body.map(line => line.slice(margin)).join('\n').trimEnd() + '\n';

        return script.replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, expression) => {
            if (!(expression in expressions)) throw new Error(`No value for \${{ ${expression} }} in step '${name}'`);
            return expressions[expression];
        });
    }
    throw new Error(`Step '${name}' in ${file} has no run script`);
}

// List files relative to `dir`, recursively
export function listFiles(dir) {
    return fs.readdirSync(dir, { recursive: true }).map(f => f.split(path.sep).join('/')).sort();
}
