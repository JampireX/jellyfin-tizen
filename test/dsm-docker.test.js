// Tests for the Docker image of the DSM updater: tools/dsm/docker/updater.sh and entrypoint.sh
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { fakeBin, readLines, ROOT, run, tmpDir } from './helpers/shell.js';

const WRAPPER = path.join(ROOT, 'tools/dsm/docker/updater.sh');
const ENTRYPOINT = path.join(ROOT, 'tools/dsm/docker/entrypoint.sh');

// A fake app dir: the updater prints its arguments and the relevant environment
function fakeApp(dir) {
    const app = path.join(dir, 'app');
    fs.mkdirSync(path.join(app, 'container'), { recursive: true });
    fs.writeFileSync(path.join(app, 'container', 'install.sh'), '# install');
    fs.writeFileSync(path.join(app, 'container', 'duid.sh'), '# duid');
    fs.writeFileSync(path.join(app, 'jellyfin-tizen-updater.sh'),
        'printf "ARG=%s\\n" "$@"; echo "CONTAINER_DIR=$JELLYFIN_TIZEN_CONTAINER_DIR"; echo "SELF=${JELLYFIN_TIZEN_SELF_IMAGE:-}"');
    return app;
}

function setupWrapper(t) {
    const dir = tmpDir(t);
    const work = path.join(dir, 'work');
    const bin = path.join(dir, 'bin');
    fakeBin(bin, 'docker', `
echo "docker $*" >> "${dir}/docker.log"
[ "$1" = inspect ] && echo "sha256:selfimage"`);

    const wrap = (env = {}, ...args) => run('bash', [WRAPPER, ...args], {
        env: { PATH: `${bin}:${process.env.PATH}`, JELLYFIN_TIZEN_APP_DIR: fakeApp(dir), WORK_DIR: work, ...env }
    });
    const parse = r => ({
        args: r.stdout.split('\n').filter(l => l.startsWith('ARG=')).map(l => l.slice(4)),
        containerDir: (r.stdout.match(/^CONTAINER_DIR=(.*)$/m) || [])[1],
        self: (r.stdout.match(/^SELF=(.*)$/m) || [])[1]
    });

    return { dir, work, wrap, parse };
}

test('updater: environment to arguments', async t => {
    const s = setupWrapper(t);
    fs.mkdirSync(path.join(s.work, 'certs'), { recursive: true });
    fs.writeFileSync(path.join(s.work, 'certs', 'author.p12'), 'x');

    const r = await s.wrap({
        TV_IP: '192.168.2.150, 192.168.2.151',
        JELLYFIN_SERVER: 'http://127.0.0.1:8096',
        REPO: 'me/fork',
        INSTALL_RETRY: '10',
        INSTALL_WHEN_VISIBLE: '1',
        REMOVE_IMAGE: '1',
        NOTIFY: '0'
    }, '--reinstall');

    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(s.parse(r).args, [
        '--work', s.work, '--tv', '192.168.2.150', '--tv', '192.168.2.151',
        '--server', 'http://127.0.0.1:8096', '--repo', 'me/fork', '--install-retry', '10',
        '--install-when-visible', '--remove-image', '--no-notify', '--certs', path.join(s.work, 'certs'), '--reinstall'
    ]);
    assert.strictEqual(r.stderr, '');
});

test('updater: defaults, no certificate warning, scripts copied to the data directory', async t => {
    const s = setupWrapper(t);
    const r = await s.wrap({ TV_IP: '192.168.2.150' });

    assert.strictEqual(r.code, 0, r.stderr);
    const out = s.parse(r);
    assert.deepStrictEqual(out.args, ['--work', s.work, '--tv', '192.168.2.150']);
    assert.match(r.stderr, /No certificate in .*certs: using the sample Tizen certificate/);

    // The SDK container is started by the NAS Docker daemon: it mounts the scripts from the data directory
    assert.strictEqual(out.containerDir, path.join(s.work, '.scripts', 'container'));
    assert.deepStrictEqual(fs.readdirSync(out.containerDir).sort(), ['duid.sh', 'install.sh']);
    assert.strictEqual(out.self, 'sha256:selfimage', 'the image of this container, for DSM notifications');
});

test('updater: TV_IP is required, except for --help and --test-notify', async t => {
    const s = setupWrapper(t);

    let r = await s.wrap({});
    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /Set TV_IP/);

    r = await s.wrap({}, '--test-notify');
    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(s.parse(r).args, ['--work', s.work, '--test-notify']);

    r = await s.wrap({}, '--help');
    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(s.parse(r).args, ['--help']);
});

test('updater: --duid needs no certificate', async t => {
    const s = setupWrapper(t);
    const r = await s.wrap({ TV_IP: '192.168.2.150' }, '--duid');
    assert.strictEqual(r.code, 0, r.stderr);
    assert.strictEqual(r.stderr, '');
    assert.deepStrictEqual(s.parse(r).args, ['--work', s.work, '--tv', '192.168.2.150', '--duid']);
});

// entrypoint.sh

function setupEntrypoint(t, { dockerInfo = true, mounts } = {}) {
    const dir = tmpDir(t);
    const bin = path.join(dir, 'bin');
    const runs = path.join(dir, 'runs.log');
    const work = '/volume1/docker/jellyfin-tizen';

    fakeBin(bin, 'docker', `
case "$1" in
    info) ${dockerInfo ? 'exit 0' : 'exit 1'} ;;
    inspect) printf '%s' "${mounts ?? `/var/run/docker.sock|/var/run/docker.sock\n${work}|${work}\n`}" ;;
esac`);
    const updater = fakeBin(bin, 'fake-updater', `echo run >> "${runs}"; exit 1`);

    const start = (env = {}) => run('bash', [ENTRYPOINT], {
        env: {
            PATH: `${bin}:${process.env.PATH}`, JELLYFIN_TIZEN_UPDATER: updater, JELLYFIN_TIZEN_ERROR_DELAY: '0',
            JELLYFIN_TIZEN_MAX_RUNS: '3', CHECK_INTERVAL: '0', TV_IP: '192.168.2.150', WORK_DIR: work, ...env
        }
    });

    return { start, runs: () => readLines(runs).length };
}

test('entrypoint: runs the updater repeatedly, failures don\'t stop it', async t => {
    const s = setupEntrypoint(t);
    const r = await s.start();

    assert.strictEqual(r.code, 0, r.stderr);
    assert.strictEqual(s.runs(), 3);
    assert.match(r.stdout, /Jellyfin Tizen updater: TV 192\.168\.2\.150, check every 0 s/);
});

test('entrypoint: explains a missing Docker socket', async t => {
    const s = setupEntrypoint(t, { dockerInfo: false });
    const r = await s.start();
    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /mount \/var\/run\/docker\.sock/);
    assert.strictEqual(s.runs(), 0);
});

test('entrypoint: the data directory must be mounted at the same path', async t => {
    let s = setupEntrypoint(t, { mounts: '/volume1/docker/other|/volume1/docker/jellyfin-tizen\n' });
    let r = await s.start();
    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /at the same path inside the container .* not \/volume1\/docker\/other:\/volume1\/docker\/jellyfin-tizen/);
    assert.strictEqual(s.runs(), 0);

    s = setupEntrypoint(t, { mounts: '/var/run/docker.sock|/var/run/docker.sock\n' });
    r = await s.start();
    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /Mount a directory of the NAS at \/volume1\/docker\/jellyfin-tizen/);
});

test('entrypoint: requires TV_IP and a numeric interval', async t => {
    const s = setupEntrypoint(t);
    let r = await s.start({ TV_IP: '' });
    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /Set TV_IP/);

    r = await s.start({ CHECK_INTERVAL: '1m' });
    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /CHECK_INTERVAL must be a number of seconds/);
});

test('entrypoint: a renamed container only warns', async t => {
    const s = setupEntrypoint(t, { mounts: '' });
    const r = await s.start();
    assert.strictEqual(r.code, 0, r.stderr);
    assert.match(r.stderr, /Can't find the container 'jellyfin-tizen-updater'/);
    assert.strictEqual(s.runs(), 3);
});
