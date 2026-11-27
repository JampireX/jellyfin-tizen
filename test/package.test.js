// Tests for tools/package.sh in a copy of the repository, and for the steps of the Build workflow that use it
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { fakeBin, listFiles, readLines, ROOT, run, tmpDir, workflowStep } from './helpers/shell.js';

const WORKFLOW = path.join(ROOT, '.github/workflows/build.yml');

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
        // The adapter is in the package as www/tizen.js (joined by the build), its sources are not
        'www/tizen.js': 'adapter',
        'gulpfile.js': 'x', 'README.md': 'x', 'CHANGELOG.md': 'x', 'package.json': '{}', 'package-lock.json': '{}', 'yarn.lock': 'x',
        'node_modules/dep/index.js': 'x', 'test/a.test.js': 'x', 'tools/dsm/x.sh': 'x', '.github/workflows/build.yml': 'x', '.gitignore': 'x',
        // Created by tools/certificate by default: private keys
        'jellyfin-tizen-certs/author.p12': 'key', 'jellyfin-tizen-certs/passwords.env': 'CERT_PASSWORD=x',
        // Anything else that may lie around
        'notes/todo.txt': 'x', 'debug.log': 'x'
    };

    for (const [file, content] of Object.entries(files)) {
        if (!www && file.startsWith('www/')) continue;
        fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        fs.writeFileSync(path.join(repo, file), content);
    }
    for (const file of ['package.sh', 'app-files.txt']) fs.copyFileSync(path.join(ROOT, 'tools', file), path.join(repo, 'tools', file));

    fs.mkdirSync(web);
    fs.writeFileSync(path.join(web, 'package.json'), `{\n  "name": "jellyfin-web",\n  "version": "${webVersion}",\n  "dependencies": {\n    "x": { "version": "9.9.9" }\n  }\n}\n`);

    for (const args of [['init', '-q'], ['add', '.'], ['commit', '-q', '-m', 'web']]) {
        assert.strictEqual((await run('git', args, { cwd: web, env: GIT_ENV })).code, 0);
    }
    const webSha = (await run('git', ['rev-parse', 'HEAD'], { cwd: web })).stdout.trim();

    const out = path.join(dir, 'out');
    // GIT_CEILING_DIRECTORIES: the repository copy is not in git (unless a test makes it one), whatever is around
    // the temporary directory, so without APP_BUILD there is no build number
    const pack = env => run('bash', [path.join(repo, 'tools', 'package.sh'), web, out], {
        env: { WEB_REF: 'v12.4', TIZEN_ID: 'tizen123', GIT_CEILING_DIRECTORIES: dir, ...env }
    });

    return { dir, repo, web, out, webSha, pack };
}

function buildInfo(out) {
    return Object.fromEntries(fs.readFileSync(path.join(out, 'build-info.env'), 'utf8').trim().split('\n').map(l => l.split(/=(.*)/s).slice(0, 2)));
}

function appVersion(out) {
    return fs.readFileSync(path.join(out, 'package', 'config.xml'), 'utf8').match(/<widget [^>]*version="([^"]*)"/)[1];
}

test('stages only the app files of tools/app-files.txt: no certificate keys, nothing stray', async t => {
    const s = await setup(t);
    const r = await s.pack();

    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(listFiles(path.join(s.out, 'package')),
        ['LICENSE', 'config.xml', 'icon.png', 'index.html', 'www', 'www/index.html', 'www/main.jellyfin.bundle.js', 'www/tizen.js']);
    assert.ok(!fs.existsSync(path.join(s.out, 'package', 'jellyfin-tizen-certs')));
});

test('app-files.txt: comments, blank lines and paths in directories; a missing or invalid path fails', async t => {
    const s = await setup(t);
    const list = path.join(s.repo, 'tools', 'app-files.txt');
    fs.writeFileSync(list, '# the app\n\n  config.xml  \ntizen/core.js\nwww\n');

    let r = await s.pack();
    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(listFiles(path.join(s.out, 'package')),
        ['config.xml', 'tizen', 'tizen/core.js', 'www', 'www/index.html', 'www/main.jellyfin.bundle.js', 'www/tizen.js']);

    fs.writeFileSync(list, 'config.xml\nwww\nlogo.png\n');
    r = await s.pack();
    assert.notStrictEqual(r.code, 0);
    assert.match(r.stderr, /logo\.png \(listed in tools\/app-files\.txt\) not found/);

    for (const bad of ['../secret', '/etc/passwd', 'tizen/../..']) {
        fs.writeFileSync(list, `config.xml\nwww\n${bad}\n`);
        r = await s.pack();
        assert.notStrictEqual(r.code, 0, bad);
        assert.match(r.stderr, /Invalid path in tools\/app-files\.txt/);
    }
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

// Without a build number (no APP_BUILD and no git history) the patch of Jellyfin Web is the third part
for (const version of ['12.5.0-rc1', '256.0.0', '1.2', '12.4.65536']) {
    test(`no build number: keeps the config.xml version for a non-Tizen version ${version}`, async t => {
        const s = await setup(t, { webVersion: version });
        const configVersion = fs.readFileSync(path.join(s.repo, 'config.xml'), 'utf8').match(/<widget [^>]*version="([^"]*)"/)[1];
        assert.notStrictEqual((await run('git', ['rev-parse', '--git-dir'], { cwd: s.repo, env: { GIT_CEILING_DIRECTORIES: s.dir } })).code, 0, 'not in git');

        assert.strictEqual((await s.pack({ APP_BUILD: '' })).code, 0);
        assert.strictEqual(appVersion(s.out), configVersion);
        assert.strictEqual(buildInfo(s.out).APP_VERSION, configVersion);
    });
}

// With a build number (in CI it comes from git) only major.minor of Jellyfin Web count
for (const [version, expected] of [['12.5.0-rc1', '12.5.57'], ['1.2', '1.2.57'], ['12.4.65536', '12.4.57'], ['256.0.0', null], ['12.256.0', null], ['1.2.3.4', null]]) {
    test(`build number 57: Jellyfin Web ${version} gives ${expected ?? 'the config.xml version'}`, async t => {
        const s = await setup(t, { webVersion: version });
        const configVersion = fs.readFileSync(path.join(s.repo, 'config.xml'), 'utf8').match(/<widget [^>]*version="([^"]*)"/)[1];

        assert.strictEqual((await s.pack({ APP_BUILD: '57' })).code, 0);
        assert.strictEqual(appVersion(s.out), expected ?? configVersion);
        assert.strictEqual(buildInfo(s.out).APP_VERSION, expected ?? configVersion);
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

// The Build workflow (.github/workflows/build.yml): its steps run with a fake `gh`

async function git(cwd, ...args) {
    const r = await run('git', args, { cwd, env: GIT_ENV });
    assert.strictEqual(r.code, 0, r.stderr);
    return r.stdout.trim();
}

test('workflow: the app revision is the last commit that changed a file of tools/app-files.txt or the build', async t => {
    const s = await setup(t);
    fs.writeFileSync(path.join(s.repo, '.gitignore'), 'www\nnode_modules\njellyfin-tizen-certs\n');
    await git(s.repo, 'init', '-q');
    await git(s.repo, 'add', '.');
    await git(s.repo, 'commit', '-q', '-m', 'app');
    const script = path.join(s.dir, 'revision.sh');
    fs.writeFileSync(script, workflowStep(WORKFLOW, 'App revision'));
    const output = path.join(s.dir, 'output');

    const revision = async () => {
        fs.writeFileSync(output, '');
        const r = await run('bash', ['-e', script], { cwd: s.repo, env: { GITHUB_OUTPUT: output } });
        assert.strictEqual(r.code, 0, r.stderr);
        return readLines(output).find(l => l.startsWith('commit=')).slice(7);
    };
    const commit = async (file, content) => {
        fs.mkdirSync(path.dirname(path.join(s.repo, file)), { recursive: true });
        fs.writeFileSync(path.join(s.repo, file), content);
        await git(s.repo, 'add', '-A');
        await git(s.repo, 'commit', '-q', '-m', file);
        return git(s.repo, 'rev-parse', 'HEAD');
    };

    const first = await git(s.repo, 'rev-parse', 'HEAD');
    assert.strictEqual(await revision(), first);
    for (const file of ['README.md', 'test/b.test.js', 'tools/dsm/y.sh', 'notes/todo.txt']) await commit(file, 'changed');
    assert.strictEqual(await revision(), first, 'docs, tests and tools are not the app');

    for (const file of ['tizen/core.js', 'config.xml', 'gulpfile.js', 'package-lock.json', 'tools/package.sh']) {
        const sha = await commit(file, `changed ${file}`);
        assert.strictEqual(await revision(), sha, file);
    }

    // A new app file in the list counts from then on
    await commit('fonts/a.woff2', 'font');
    const listed = await commit('tools/app-files.txt', fs.readFileSync(path.join(s.repo, 'tools/app-files.txt'), 'utf8') + 'fonts\n');
    assert.strictEqual(await revision(), listed);
    const font = await commit('fonts/a.woff2', 'font 2');
    assert.strictEqual(await revision(), font);
});

test('workflow: the package step writes PACKAGE_SHA256 of the tarball to build-info.env', async t => {
    const s = await setup(t);
    // The workflow layout: jellyfin-tizen and jellyfin-web side by side
    const root = path.join(s.dir, 'ci');
    fs.mkdirSync(root);
    fs.renameSync(s.repo, path.join(root, 'jellyfin-tizen'));
    fs.renameSync(s.web, path.join(root, 'jellyfin-web'));
    const temp = path.join(s.dir, 'runner-temp');
    fs.mkdirSync(temp);
    const script = path.join(s.dir, 'package.sh');
    fs.writeFileSync(script, workflowStep(WORKFLOW, 'Package'));

    const r = await run('bash', ['-e', script], {
        cwd: path.join(root, 'jellyfin-tizen'),
        env: { RUNNER_TEMP: temp, WEB_REF: 'v12.4', TIZEN_ID: 'tizen123', GIT_CEILING_DIRECTORIES: s.dir }
    });

    assert.strictEqual(r.code, 0, r.stderr);
    const tarball = fs.readFileSync(path.join(temp, 'out', 'jellyfin-tizen.tar.gz'));
    const info = buildInfo(path.join(temp, 'out'));
    assert.strictEqual(info.PACKAGE_SHA256, crypto.createHash('sha256').update(tarball).digest('hex'));
    assert.strictEqual(info.TIZEN_ID, 'tizen123');
});

async function publish(t, { exists }) {
    const dir = tmpDir(t);
    const bin = path.join(dir, 'bin');
    const calls = path.join(dir, 'gh.log');
    // One line per call: the command, the tag and, for an upload, the file (the notes span several lines)
    fakeBin(bin, 'gh', `
case "$1 $2" in
    "release upload") echo "gh $1 $2 $3 \${@: -1}" ;;
    "release create") echo "gh $1 $2 $3$(case " $* " in *" --target sha1 --prerelease "*) echo " (prerelease of sha1)" ;; esac)" ;;
    *) echo "gh $1 $2 $3" ;;
esac >> "${calls}"
[ "$1 $2" != "release view" ] || ${exists ? 'exit 0' : 'exit 1'}`);
    fs.writeFileSync(path.join(dir, 'build-info.env'), 'WEB_REF=v12.4\nPACKAGE_SHA256=abc\n');
    fs.writeFileSync(path.join(dir, 'jellyfin-tizen.tar.gz'), 'tar');
    const script = path.join(dir, 'publish.sh');
    fs.writeFileSync(script, workflowStep(WORKFLOW, 'Publish release'));

    const r = await run('bash', ['-e', script], {
        cwd: dir,
        env: { PATH: `${bin}:${process.env.PATH}`, TAG: 'jellyfin-tizen-v12.4', WEB_REF: 'v12.4', GITHUB_REPOSITORY: 'me/jellyfin-tizen', GITHUB_SHA: 'sha1' }
    });
    assert.strictEqual(r.code, 0, r.stderr);
    return readLines(calls);
}

test('workflow: publishing updates the release in place, the tarball before build-info.env', async t => {
    assert.deepStrictEqual(await publish(t, { exists: true }), [
        'gh release view jellyfin-tizen-v12.4',
        'gh release upload jellyfin-tizen-v12.4 jellyfin-tizen.tar.gz',
        'gh release upload jellyfin-tizen-v12.4 build-info.env',
        'gh release edit jellyfin-tizen-v12.4'
    ], 'never deleted: the NAS always finds a build');

    assert.deepStrictEqual(await publish(t, { exists: false }), [
        'gh release view jellyfin-tizen-v12.4',
        'gh release create jellyfin-tizen-v12.4 (prerelease of sha1)',
        'gh release upload jellyfin-tizen-v12.4 jellyfin-tizen.tar.gz',
        'gh release upload jellyfin-tizen-v12.4 build-info.env',
        'gh release edit jellyfin-tizen-v12.4'
    ]);
});

test('workflow: a run for another Jellyfin Web version is not cancelled, a run in progress only for pull requests', () => {
    const yaml = fs.readFileSync(WORKFLOW, 'utf8');
    const concurrency = yaml.match(/^concurrency:\n((?: {2}.*\n)+)/m)[1];
    assert.match(concurrency, /^ {2}group: build-\$\{\{ github\.ref \}\}-\$\{\{ inputs\.web-ref \|\| 'latest' \}\}$/m);
    assert.match(concurrency, /^ {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m);
    assert.doesNotMatch(yaml, /gh release delete/);
});
