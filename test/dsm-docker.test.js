// Tests for the Docker image of the DSM updater: tools/dsm/docker/updater.sh and entrypoint.sh
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { fakeBin, readLines, ROOT, run, start, tmpDir, waitFor, workflowStep } from './helpers/shell.js';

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

test('updater: update channel, Wake-on-LAN hours and MAC addresses', async t => {
    const s = setupWrapper(t);
    const r = await s.wrap({
        TV_IP: '192.168.2.150',
        UPDATE_CHANNEL: 'release',
        WAKE_HOURS: '3-5',
        TV_MAC: '192.168.2.150=aa:bb:cc:dd:ee:ff, 192.168.2.151=11-22-33-44-55-66'
    });
    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(s.parse(r).args, [
        '--work', s.work, '--tv', '192.168.2.150', '--channel', 'release', '--wake', '3-5',
        '--tv-mac', '192.168.2.150=aa:bb:cc:dd:ee:ff', '--tv-mac', '192.168.2.151=11-22-33-44-55-66'
    ]);
});

test('updater: --pair-tv and --wake-test need no certificate', async t => {
    const s = setupWrapper(t);
    for (const option of ['--pair-tv', '--wake-test']) {
        const r = await s.wrap({ TV_IP: '192.168.2.150' }, option);
        assert.strictEqual(r.code, 0, r.stderr);
        assert.strictEqual(r.stderr, '', option);
    }
});

test('updater: --duid needs no certificate', async t => {
    const s = setupWrapper(t);
    const r = await s.wrap({ TV_IP: '192.168.2.150' }, '--duid');
    assert.strictEqual(r.code, 0, r.stderr);
    assert.strictEqual(r.stderr, '');
    assert.deepStrictEqual(s.parse(r).args, ['--work', s.work, '--tv', '192.168.2.150', '--duid']);
});

// entrypoint.sh

function setupEntrypoint(t, { dockerInfo = true, mounts, updaterBody } = {}) {
    const dir = tmpDir(t);
    const bin = path.join(dir, 'bin');
    const runs = path.join(dir, 'runs.log');
    const work = '/volume1/docker/jellyfin-tizen';

    fakeBin(bin, 'docker', `
case "$1" in
    info) ${dockerInfo ? 'exit 0' : 'exit 1'} ;;
    inspect) printf '%s' "${mounts ?? `/var/run/docker.sock|/var/run/docker.sock\n${work}|${work}\n`}" ;;
esac`);
    const updater = fakeBin(bin, 'fake-updater', updaterBody?.(runs) ?? `echo run >> "${runs}"; exit 1`);

    const env = extra => ({
        PATH: `${bin}:${process.env.PATH}`, JELLYFIN_TIZEN_UPDATER: updater, JELLYFIN_TIZEN_ERROR_DELAY: '0',
        JELLYFIN_TIZEN_MAX_RUNS: '3', CHECK_INTERVAL: '0', TV_IP: '192.168.2.150', WORK_DIR: work, ...extra
    });

    return {
        start: (extra = {}) => run('bash', [ENTRYPOINT], { env: env(extra) }),
        background: (extra = {}) => start('bash', [ENTRYPOINT], { env: env(extra) }),
        runs: () => readLines(runs).length,
        lines: () => readLines(runs)
    };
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

test('entrypoint: TERM (docker stop) is passed to a running updater, and its cleanup is waited for', async t => {
    // An updater that is installing: its TERM trap cleans up, which takes a moment
    const s = setupEntrypoint(t, {
        updaterBody: log => `
echo started >> "${log}"
sleep 30 > /dev/null 2>&1 &
pid=$!
trap 'kill $pid; sleep 1; echo cleaned up >> "${log}"; exit 130' TERM
wait $pid`
    });
    const { child, result } = s.background({ JELLYFIN_TIZEN_MAX_RUNS: '0' });
    await waitFor(() => s.lines().includes('started'), 'the updater');

    const begin = Date.now();
    child.kill('SIGTERM');
    const r = await result;

    assert.strictEqual(r.code, 0, r.stderr);
    assert.ok(Date.now() - begin < 10000, 'stops at once, not after the updater finished');
    assert.deepStrictEqual(s.lines(), ['started', 'cleaned up'], 'the cleanup finished before the entrypoint exited');
});

test('entrypoint: TERM between the runs and in the wait after a setup error stops at once', async t => {
    let s = setupEntrypoint(t);
    let bg = s.background({ JELLYFIN_TIZEN_MAX_RUNS: '0', CHECK_INTERVAL: '30' });
    await waitFor(() => s.runs() === 1, 'the first run');
    let begin = Date.now();
    bg.child.kill('SIGTERM');
    assert.strictEqual((await bg.result).code, 0);
    assert.ok(Date.now() - begin < 10000);

    s = setupEntrypoint(t);
    bg = s.background({ TV_IP: '', JELLYFIN_TIZEN_ERROR_DELAY: '30' });
    await waitFor(() => bg.output().stderr.includes('Set TV_IP'), 'the setup error');
    begin = Date.now();
    bg.child.kill('SIGTERM');
    await bg.result;
    assert.ok(Date.now() - begin < 10000);
});

test('compose.yaml gives the updater time to clean up on stop', () => {
    const compose = fs.readFileSync(path.join(ROOT, 'tools/dsm/docker/compose.yaml'), 'utf8');
    assert.match(compose, /^ {4}stop_grace_period: 2m$/m);
});

// The smoke test of the image in .github/workflows/updater-image.yml, with a fake docker

test('updater-image workflow: the smoke test fails if the entrypoint does not fail without TV_IP', async t => {
    const dir = tmpDir(t);
    const bin = path.join(dir, 'bin');
    fakeBin(bin, 'docker', `
case "$*" in
    *"--entrypoint updater"*) printf 'a\\nb\\nc\\n' ;;
    *"--entrypoint sh"*) echo "tools ok" ;;
    *) echo "ERROR: Set TV_IP (the address of the TV) in the environment of the container" >&2
       [ -f "${dir}/broken" ] && exit 0 || exit 1 ;;
esac`);
    const script = path.join(dir, 'smoke.sh');
    fs.writeFileSync(script, workflowStep(path.join(ROOT, '.github/workflows/updater-image.yml'), 'Smoke test', {
        'steps.name.outputs.image': 'ghcr.io/x/jellyfin-tizen-updater', 'github.sha': 'abc', 'steps.name.outputs.publish': 'false'
    }));
    const smoke = () => run('bash', ['-e', script], { cwd: dir, env: { PATH: `${bin}:${process.env.PATH}` } });

    let r = await smoke();
    assert.strictEqual(r.code, 0, r.stderr);

    // An image whose entrypoint explains the setup but doesn't fail: a restart policy wouldn't wait
    fs.writeFileSync(path.join(dir, 'broken'), '');
    r = await smoke();
    assert.notStrictEqual(r.code, 0, 'the step fails');
});
