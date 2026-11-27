// Tests for the build (gulpfile.js) with a fake Jellyfin Web build
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { listFiles, ROOT, run, tmpDir } from './helpers/shell.js';

const GULP = path.join(ROOT, 'node_modules', 'gulp', 'bin', 'gulp.js');
const CSP = 'default-src * \'self\' \'unsafe-inline\' \'unsafe-eval\' data: blob: file: ws: wss:;';

const WEB_INDEX = `<!doctype html><html dir="ltr"><head><meta charset="utf-8"><title>Jellyfin</title>
<script defer="defer" src="runtime.bundle.js?abc"></script>
<script defer="defer" src="main.jellyfin.bundle.js?abc"></script>
<script defer="defer" src="serviceworker.js?abc"></script>
<link href="main.jellyfin.css?abc" rel="stylesheet"></head>
<body dir="ltr"><div id="reactRoot"></div></body></html>`;

// Create a fake Jellyfin Web dist
function makeWeb(dir, { index = WEB_INDEX, files = {} } = {}) {
    const web = path.join(dir, 'dist');
    fs.rmSync(web, { recursive: true, force: true });
    fs.mkdirSync(path.join(web, 'libraries'), { recursive: true });
    if (index !== null) fs.writeFileSync(path.join(web, 'index.html'), index);
    fs.writeFileSync(path.join(web, 'main.jellyfin.bundle.js'), '');
    fs.writeFileSync(path.join(web, 'libraries', 'worker.js'), '');
    for (const [file, content] of Object.entries(files)) fs.writeFileSync(path.join(web, file), content);
    return web;
}

async function build(dir, web, env = {}) {
    const out = path.join(dir, 'out');
    fs.mkdirSync(out, { recursive: true });

    const r = await run(process.execPath, [GULP, '--gulpfile', path.join(ROOT, 'gulpfile.js'), '--cwd', out], {
        env: { JELLYFIN_WEB_DIR: web, ...env }
    });
    const www = path.join(out, 'www');
    const ok = r.code === 0;

    return {
        ok,
        output: r.stdout + r.stderr,
        html: ok ? fs.readFileSync(path.join(www, 'index.html'), 'utf8') : '',
        files: fs.existsSync(www) ? listFiles(www) : []
    };
}

test('injects CSP first and the scripts before the main bundle', async t => {
    const dir = tmpDir(t);
    const result = await build(dir, makeWeb(dir));
    assert.ok(result.ok, result.output);

    assert.ok(result.html.startsWith(`<!doctype html><html dir="ltr"><head><meta http-equiv="Content-Security-Policy" content="${CSP}">`), result.html);

    const order = ['runtime.bundle.js', '$WEBAPIS/webapis/webapis.js', 'window.appMode=\'cordova\'',
        'src="tizen.js"', 'main.jellyfin.bundle.js', 'serviceworker.js']
        .map(s => result.html.indexOf(s));
    assert.ok(order.every(i => i !== -1), 'all scripts present');
    assert.deepStrictEqual(order, [...order].sort((a, b) => a - b), 'scripts in order');
    assert.match(result.html, /<script src="\$WEBAPIS\/webapis\/webapis\.js"><\/script>/, 'webapis.js is not deferred');
    assert.ok(result.html.includes('<script src="tizen.js" defer></script>'), 'the adapter is deferred');
    assert.ok(!result.html.includes('../tizen/'), 'no separate module scripts');
});

// Decode a source map (version 3) into [generated line] -> [source, source line]
function decodeMappings(map) {
    const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let source = 0;
    let line = 0;
    return map.mappings.split(';').map(segment => {
        if (!segment) return null;
        const values = [];
        let value = 0;
        let shift = 0;
        for (const c of segment.split(',')[0]) {
            const digit = DIGITS.indexOf(c);
            value += (digit & 31) << shift;
            if (digit & 32) {
                shift += 5;
            } else {
                values.push(value & 1 ? -(value >>> 1) : value >>> 1);
                value = 0;
                shift = 0;
            }
        }
        source += values[1];
        line += values[2];
        return [source, line];
    });
}

test('joins the adapter modules into www/tizen.js in their order, with a source map to the modules', async t => {
    const dir = tmpDir(t);
    const result = await build(dir, makeWeb(dir));
    assert.ok(result.ok, result.output);

    const modules = JSON.parse(fs.readFileSync(path.join(ROOT, 'tizen', 'modules.json'), 'utf8'));
    assert.strictEqual(modules[0], 'core.js', 'the core module first');
    assert.strictEqual(modules.at(-1), 'shell.js', 'NativeShell last');

    const www = path.join(dir, 'out', 'www');
    const bundle = fs.readFileSync(path.join(www, 'tizen.js'), 'utf8');
    const map = JSON.parse(fs.readFileSync(path.join(www, 'tizen.js.map'), 'utf8'));

    const positions = modules.map(m => bundle.indexOf(`/* tizen/${m} */`));
    assert.ok(positions.every(i => i !== -1), 'every module');
    assert.deepStrictEqual(positions, [...positions].sort((a, b) => a - b), 'in order');
    assert.match(bundle, /\/\/# sourceMappingURL=tizen\.js\.map\n$/);
    assert.deepStrictEqual(map.sources, modules.map(m => `tizen/${m}`));

    // Plain ES5 like the modules (Tizen 3 runs Chromium 47)
    const acorn = await import('acorn');
    assert.doesNotThrow(() => acorn.parse(bundle, { ecmaVersion: 5 }));

    // Every line of a module maps back to itself
    const lines = bundle.split('\n');
    const decoded = decodeMappings(map);
    let checked = 0;
    decoded.forEach((target, generated) => {
        if (!target) return;
        const sourceLines = map.sourcesContent[target[0]].split('\n');
        assert.strictEqual(lines[generated], sourceLines[target[1]], `line ${generated + 1}`);
        checked++;
    });
    const total = modules.reduce((n, m) => n + fs.readFileSync(path.join(ROOT, 'tizen', m), 'utf8').replace(/\n$/, '').split('\n').length, 0);
    assert.strictEqual(checked, total, 'all module lines mapped');
    assert.strictEqual(map.sourcesContent[0], fs.readFileSync(path.join(ROOT, 'tizen', 'core.js'), 'utf8').replace(/\n$/, ''));
});

test('fails if modules.json lists a missing module', async t => {
    const dir = tmpDir(t);
    const adapter = path.join(dir, 'tizen');
    fs.mkdirSync(adapter);
    fs.writeFileSync(path.join(adapter, 'modules.json'), JSON.stringify(['core.js', 'typo.js']));
    fs.writeFileSync(path.join(adapter, 'core.js'), 'window.x = 1;\n');
    const result = await build(dir, makeWeb(dir), { JELLYFIN_TIZEN_ADAPTER_DIR: adapter });
    assert.ok(!result.ok);
    assert.match(result.output, /lists typo\.js, but tizen\/typo\.js doesn't exist/);
});

test('copies all assets except index.html unchanged', async t => {
    const dir = tmpDir(t);
    const result = await build(dir, makeWeb(dir, { files: { 'font.woff2': 'f' } }));
    assert.ok(result.ok, result.output);
    assert.deepStrictEqual(result.files, ['font.woff2', 'index.html', 'libraries', 'libraries/worker.js', 'main.jellyfin.bundle.js', 'tizen.js', 'tizen.js.map']);
    assert.doesNotMatch(result.output, /USE_SYSTEM_FONTS/, 'no warning for a few fonts');
});

test('defers the main bundle, so that it runs after the adapter modules', async t => {
    const dir = tmpDir(t);
    const index = '<!doctype html><html><head><script src="main.jellyfin.bundle.js"></script></head><body></body></html>';
    const result = await build(dir, makeWeb(dir, { index }));
    assert.ok(result.ok, result.output);
    assert.match(result.html, /<script src="main\.jellyfin\.bundle\.js" defer><\/script>/);
});

test('removes files of a previous build', async t => {
    const dir = tmpDir(t);
    assert.ok((await build(dir, makeWeb(dir, { files: { 'old.chunk.js': 'x' } }))).ok);

    const result = await build(dir, makeWeb(dir));
    assert.ok(result.ok, result.output);
    assert.ok(!result.files.includes('old.chunk.js'));
});

test('warns if Jellyfin Web is built without USE_SYSTEM_FONTS', async t => {
    const dir = tmpDir(t);
    const fonts = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`font${i}.woff2`, 'f']));
    const result = await build(dir, makeWeb(dir, { files: fonts }));
    assert.ok(result.ok, result.output);
    assert.match(result.output, /101 font files\. Build it with USE_SYSTEM_FONTS=1/);
});

test('fails if Jellyfin Web is not found', async t => {
    const dir = tmpDir(t);
    const result = await build(dir, makeWeb(dir, { index: null }));
    assert.ok(!result.ok);
    assert.match(result.output, /Jellyfin Web build not found/);
});

test('fails for unsupported Jellyfin Web (no main bundle)', async t => {
    const dir = tmpDir(t);
    const index = '<!doctype html><html><head><script src="scripts/apploader.js"></script></head><body></body></html>';
    const result = await build(dir, makeWeb(dir, { index }));
    assert.ok(!result.ok);
    assert.match(result.output, /Jellyfin Web 10\.9 or newer is required/);
});
