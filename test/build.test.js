// Tests for the build (gulpfile.js) with a fake Jellyfin Web build
import assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GULP = path.join(ROOT, 'node_modules', 'gulp', 'bin', 'gulp.js');

const WEB_INDEX = `<!doctype html><html dir="ltr"><head><meta charset="utf-8"><title>Jellyfin</title>
<script defer="defer" src="runtime.bundle.js?abc"></script>
<script defer="defer" src="main.jellyfin.bundle.js?abc"></script>
<script defer="defer" src="serviceworker.js?abc"></script>
<link href="main.jellyfin.css?abc" rel="stylesheet"></head>
<body dir="ltr"><div id="reactRoot"></div></body></html>`;

function build(webIndex) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jellyfin-tizen-test-'));
    const webDir = path.join(tmp, 'dist');
    const outDir = path.join(tmp, 'out');

    fs.mkdirSync(path.join(webDir, 'libraries'), { recursive: true });
    fs.mkdirSync(outDir);
    if (webIndex !== null) fs.writeFileSync(path.join(webDir, 'index.html'), webIndex);
    fs.writeFileSync(path.join(webDir, 'main.jellyfin.bundle.js'), '');
    fs.writeFileSync(path.join(webDir, 'libraries', 'worker.js'), '');

    try {
        execFileSync(process.execPath, [GULP, '--gulpfile', path.join(ROOT, 'gulpfile.js'), '--cwd', outDir], {
            env: { ...process.env, JELLYFIN_WEB_DIR: webDir },
            stdio: 'pipe'
        });
        return {
            ok: true,
            html: fs.readFileSync(path.join(outDir, 'www', 'index.html'), 'utf8'),
            files: fs.readdirSync(path.join(outDir, 'www'), { recursive: true }).map(f => f.split(path.sep).join('/'))
        };
    } catch (err) {
        return { ok: false, output: String(err.stdout) + String(err.stderr) };
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

test('injects CSP first and scripts before the main bundle', () => {
    const result = build(WEB_INDEX);
    assert.ok(result.ok, result.output);

    const html = result.html;

    assert.match(html, /^<!doctype html><html dir="ltr"><head><meta http-equiv="Content-Security-Policy" content="[^"]* blob: [^"]*">/);

    const order = ['runtime.bundle.js', '$WEBAPIS/webapis/webapis.js', 'window.appMode', '../tizen.js', 'main.jellyfin.bundle.js', 'serviceworker.js']
        .map(s => html.indexOf(s));
    assert.ok(order.every(i => i !== -1), 'all scripts present');
    assert.deepStrictEqual(order, [...order].sort((a, b) => a - b), 'scripts in order');

    assert.ok(result.files.includes('main.jellyfin.bundle.js'));
    assert.ok(result.files.includes('libraries/worker.js'));
});

test('fails if Jellyfin Web is not found', () => {
    const result = build(null);
    assert.ok(!result.ok);
    assert.match(result.output, /Jellyfin Web build not found/);
});

test('fails for unsupported Jellyfin Web (no main bundle)', () => {
    const result = build('<!doctype html><html><head><script src="scripts/apploader.js"></script></head><body></body></html>');
    assert.ok(!result.ok);
    assert.match(result.output, /Jellyfin Web 10\.9 or newer is required/);
});
