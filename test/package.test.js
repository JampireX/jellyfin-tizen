// Tests for tools/package.sh in a copy of the repository
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { listFiles, ROOT, run, tmpDir } from './helpers/shell.js';

const GIT_ENV = {
    GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com'
};

async function setup(t, { webVersion = '12.4.0', www = true } = {}) {
    const dir = tmpDir(t);
    const repo = path.join(dir, 'repo');
    const web = path.join(dir, 'jellyfin-web');

    // App files and everything that must not be packaged
    const files = {
        'config.xml': fs.readFileSync(path.join(ROOT, 'config.xml'), 'utf8'),
        'index.html': '<meta http-equiv="refresh" content="0; url=www/index.html" />',
        'tizen/core.js': '// adapter',
        'tizen/modules.json': '["core.js"]',
        'icon.png': 'png',
        'LICENSE': 'MPL',
        'www/index.html': 'web',
        'www/main.jellyfin.bundle.js': 'js',
        'gulpfile.js': 'x', 'README.md': 'x', 'package.json': '{}', 'package-lock.json': '{}', 'yarn.lock': 'x',
        'node_modules/dep/index.js': 'x', 'test/a.test.js': 'x', 'tools/dsm/x.sh': 'x', '.github/workflows/build.yml': 'x', '.gitignore': 'x'
    };

    for (const [file, content] of Object.entries(files)) {
        if (!www && file.startsWith('www/')) continue;
        fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        fs.writeFileSync(path.join(repo, file), content);
    }
    fs.copyFileSync(path.join(ROOT, 'tools', 'package.sh'), path.join(repo, 'tools', 'package.sh'));

    fs.mkdirSync(web);
    fs.writeFileSync(path.join(web, 'package.json'), `{\n  "name": "jellyfin-web",\n  "version": "${webVersion}",\n  "dependencies": {\n    "x": { "version": "9.9.9" }\n  }\n}\n`);

    for (const args of [['init', '-q'], ['add', '.'], ['commit', '-q', '-m', 'web']]) {
        assert.strictEqual((await run('git', args, { cwd: web, env: GIT_ENV })).code, 0);
    }
    const webSha = (await run('git', ['rev-parse', 'HEAD'], { cwd: web })).stdout.trim();

    const out = path.join(dir, 'out');
    const pack = env => run('bash', [path.join(repo, 'tools', 'package.sh'), web, out], { env: { WEB_REF: 'v12.4', TIZEN_ID: 'tizen123', ...env } });

    return { repo, web, out, webSha, pack };
}

function buildInfo(out) {
    return Object.fromEntries(fs.readFileSync(path.join(out, 'build-info.env'), 'utf8').trim().split('\n').map(l => l.split(/=(.*)/s).slice(0, 2)));
}

function appVersion(out) {
    return fs.readFileSync(path.join(out, 'package', 'config.xml'), 'utf8').match(/<widget [^>]*version="([^"]*)"/)[1];
}

test('stages only the app files', async t => {
    const s = await setup(t);
    const r = await s.pack();

    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(listFiles(path.join(s.out, 'package')),
        ['LICENSE', 'config.xml', 'icon.png', 'index.html', 'tizen', 'tizen/core.js', 'tizen/modules.json', 'www', 'www/index.html', 'www/main.jellyfin.bundle.js']);
});

test('writes the build info', async t => {
    const s = await setup(t);
    assert.strictEqual((await s.pack()).code, 0);

    const info = buildInfo(s.out);
    assert.strictEqual(info.WEB_REF, 'v12.4');
    assert.strictEqual(info.WEB_SHA, s.webSha);
    assert.strictEqual(info.WEB_VERSION, '12.4.0', 'top-level version, not of a dependency');
    assert.strictEqual(info.TIZEN_ID, 'tizen123');
    assert.strictEqual(info.APP_ID, 'AprZAARz4r.Jellyfin');
    assert.strictEqual(info.APP_VERSION, '12.4.0');
    assert.match(info.BUILT_AT, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
});

test('app version follows Jellyfin Web, the source config.xml is untouched', async t => {
    const s = await setup(t, { webVersion: '12.5.3' });
    const original = fs.readFileSync(path.join(s.repo, 'config.xml'), 'utf8');

    assert.strictEqual((await s.pack()).code, 0);
    assert.strictEqual(appVersion(s.out), '12.5.3');
    assert.strictEqual(buildInfo(s.out).APP_VERSION, '12.5.3');
    assert.strictEqual(fs.readFileSync(path.join(s.repo, 'config.xml'), 'utf8'), original);
    assert.ok(fs.readFileSync(path.join(s.out, 'package', 'config.xml'), 'utf8').startsWith('<?xml version="1.0"'), 'XML declaration kept');
});

for (const version of ['12.5.0-rc1', '256.0.0', '1.2', '12.4.65536']) {
    test(`keeps the config.xml version for a non-Tizen version ${version}`, async t => {
        const s = await setup(t, { webVersion: version });
        const configVersion = fs.readFileSync(path.join(s.repo, 'config.xml'), 'utf8').match(/<widget [^>]*version="([^"]*)"/)[1];

        assert.strictEqual((await s.pack()).code, 0);
        assert.strictEqual(appVersion(s.out), configVersion);
        assert.strictEqual(buildInfo(s.out).APP_VERSION, configVersion);
    });
}

test('replaces a previous output', async t => {
    const s = await setup(t);
    fs.mkdirSync(path.join(s.out, 'package'), { recursive: true });
    fs.writeFileSync(path.join(s.out, 'package', 'stale.js'), 'x');

    assert.strictEqual((await s.pack()).code, 0);
    assert.ok(!fs.existsSync(path.join(s.out, 'package', 'stale.js')));
});

test('fails without www (app not built)', async t => {
    const s = await setup(t, { www: false });
    const r = await s.pack();

    assert.notStrictEqual(r.code, 0);
    assert.match(r.stderr, /build the app first/);
});

test('app version: Jellyfin Web major.minor and the build number (APP_BUILD)', async t => {
    const s = await setup(t, { webVersion: '12.4.0' });
    assert.strictEqual((await s.pack({ APP_BUILD: '57' })).code, 0);
    assert.strictEqual(appVersion(s.out), '12.4.57');
    assert.strictEqual(buildInfo(s.out).APP_VERSION, '12.4.57');
    assert.strictEqual(buildInfo(s.out).WEB_VERSION, '12.4.0', 'the Jellyfin Web version stays in the build info');

    assert.strictEqual((await s.pack({ APP_BUILD: '70000' })).code, 0, 'too big for Tizen');
    assert.notStrictEqual(appVersion(s.out), '12.4.70000');
});

test('app version: the build number is the number of commits up to the app revision', async t => {
    const s = await setup(t, { webVersion: '12.4.0' });
    for (const args of [['init', '-q'], ['add', '.'], ['commit', '-q', '-m', 'one'], ['commit', '-q', '--allow-empty', '-m', 'two'], ['commit', '-q', '--allow-empty', '-m', 'three']]) {
        assert.strictEqual((await run('git', args, { cwd: s.repo, env: GIT_ENV })).code, 0);
    }
    const second = (await run('git', ['rev-parse', 'HEAD~1'], { cwd: s.repo })).stdout.trim();

    assert.strictEqual((await s.pack({ TIZEN_ID: second })).code, 0);
    assert.strictEqual(appVersion(s.out), '12.4.2');

    const head = (await run('git', ['rev-parse', 'HEAD'], { cwd: s.repo })).stdout.trim();
    assert.strictEqual((await s.pack({ TIZEN_ID: head })).code, 0);
    assert.strictEqual(appVersion(s.out), '12.4.3', 'a later app commit gets a higher version');
});
