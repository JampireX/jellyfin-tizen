// End-to-end tests for tools/dsm/jellyfin-tizen-updater.sh with a fake `docker` and an HTTP mock
// of the TV API, the Jellyfin server and GitHub releases
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';

import { fakeBin, readLines, ROOT, run, tmpDir } from './helpers/shell.js';

const UPDATER = path.join(ROOT, 'tools/dsm/jellyfin-tizen-updater.sh');
const IMAGE = 'vitalets/tizen-webos-sdk:3.0';
const TV1 = '127.0.0.1';
const TV2 = '127.0.0.2';

function makeRelease(dir, tizenId) {
    const pkg = path.join(dir, `pkg-${tizenId}`);
    fs.mkdirSync(path.join(pkg, 'www'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'config.xml'), '<widget version="12.4.0"><tizen:application id="AprZAARz4r.Jellyfin" package="AprZAARz4r"/></widget>');
    fs.writeFileSync(path.join(pkg, 'www', 'index.html'), 'x');
    const archive = path.join(dir, `pkg-${tizenId}.tar.gz`);
    assert.strictEqual(spawnSync('tar', ['-czf', archive, '-C', pkg, '.']).status, 0);

    return {
        'build-info.env': `WEB_REF=v12.4\nWEB_SHA=websha\nWEB_VERSION=12.4.0\nTIZEN_ID=${tizenId}\nAPP_ID=AprZAARz4r.Jellyfin\nAPP_VERSION=12.4.0\n`,
        'jellyfin-tizen.tar.gz': fs.readFileSync(archive)
    };
}

async function setup(t) {
    const dir = tmpDir(t);
    const work = path.join(dir, 'work');
    const bin = path.join(dir, 'bin');
    const fake = path.join(dir, 'fake');
    fs.mkdirSync(fake);

    const state = {
        server: '12.4.0',
        tvs: { [TV1]: {} },
        releases: { 'jellyfin-tizen-v12.4': makeRelease(dir, 'tizen1') }
    };
    const requests = [];

    const server = http.createServer((req, res) => {
        const ip = req.socket.localAddress.replace(/^::ffff:/, '');
        requests.push({ ip, url: req.url });
        const send = (code, body = '') => { res.writeHead(code); res.end(body); };
        const tv = state.tvs[ip];

        if (req.url === '/System/Info/Public') {
            return state.server ? send(200, JSON.stringify({ Version: state.server })) : send(503);
        }
        if (req.url === '/api/v2/') {
            if (!tv || tv.off) return send(503);
            return send(200, JSON.stringify({ device: { developerMode: tv.devMode ?? '1', developerIP: tv.devIp ?? TV1 } }));
        }
        if (req.url.startsWith('/api/v2/applications/')) {
            return send(200, JSON.stringify({ running: true, visible: !!tv?.visible }));
        }
        const m = req.url.match(/^\/dl\/([^/]+)\/([^/]+)$/);
        if (m && state.releases[m[1]]?.[m[2]]) return send(200, state.releases[m[1]][m[2]]);
        send(404);
    });

    await new Promise(resolve => server.listen(0, '0.0.0.0', resolve));
    t.after(() => server.close());
    const port = server.address().port;

    // Fake docker: logs calls, keeps the image state in a file, `run` fails if fake/run-rc-<ip> exists
    fakeBin(bin, 'docker', `
echo "docker $*" >> "${fake}/docker.log"
case "$1" in
    info) exit 0 ;;
    image) [ -f "${fake}/image" ] ;;
    pull) [ ! -f "${fake}/pull-fails" ] && touch "${fake}/image" ;;
    rmi) rm -f "${fake}/image" ;;
    rm) exit 0 ;;
    run)
        case "$*" in *"--pid=host"*) echo "LEVEL=$LEVEL TITLE=$TITLE MESSAGE=$MESSAGE ARGS=$*" >> "${fake}/host-notify.log"; exit 0 ;; esac
        ip="" pkg=""
        for a in "$@"; do
            case "$a" in TV_IP=*) ip="\${a#TV_IP=}" ;; *:/work/package:ro) pkg="\${a%:/work/package:ro}" ;; esac
        done
        echo "USE_CUSTOM_CERT=$USE_CUSTOM_CERT AUTHOR_PASSWORD=$AUTHOR_PASSWORD DISTRIBUTOR_PASSWORD=$DISTRIBUTOR_PASSWORD" >> "${fake}/run-env.log"
        case "$*" in *" /scripts/duid.sh") [ ! -f "${fake}/run-rc-$ip" ] || exit 1; echo "DUID-\${ip//./-}"; exit 0 ;; esac
        [ -f "$pkg/config.xml" ] || { echo "no package" >&2; exit 3; }
        [ ! -f "${fake}/run-rc-$ip" ] || exit "$(cat "${fake}/run-rc-$ip")"
        echo "Installed" ;;
esac`);
    fakeBin(bin, 'uname', '[ "$1" = -m ] && echo x86_64 || /bin/uname "$@"');

    // Fake DSM notification tools (only on PATH with ctx.withDsmTools())
    const dsmBin = path.join(dir, 'dsm-bin');
    fakeBin(dsmBin, 'synodsmnotify', `echo "$*" >> "${fake}/synodsmnotify.log"`);
    fakeBin(dsmBin, 'synologset1', `echo "$*" >> "${fake}/synologset1.log"`);

    const ctx = {
        dir, work, fake, state, requests, bin, dsmBin,
        notifications: () => readLines(path.join(fake, 'synodsmnotify.log')),
        logEntries: () => readLines(path.join(fake, 'synologset1.log')),
        dockerCalls: () => readLines(path.join(fake, 'docker.log')),
        log: () => readLines(path.join(work, 'logs', 'updater.log')),
        tarballRequests: () => requests.filter(r => r.url.endsWith('.tar.gz')).length,
        reset() {
            requests.length = 0;
            fs.rmSync(path.join(fake, 'docker.log'), { force: true });
        },
        // run('--opt', ...) or run({ env }, '--opt', ...)
        run(...args) {
            const options = typeof args[0] === 'object' ? args.shift() : {};
            return run('bash', [UPDATER, '--tv', TV1, '--server', `http://127.0.0.1:${port}`, '--work', work, ...args], {
                env: {
                    PATH: `${bin}:${process.env.PATH}`,
                    JELLYFIN_TIZEN_ALLOW_NON_ROOT: '1',
                    JELLYFIN_TIZEN_TV_API_PORT: String(port),
                    JELLYFIN_TIZEN_RELEASES_URL: `http://127.0.0.1:${port}/dl`,
                    ...options.env
                }
            });
        }
    };

    return ctx;
}

function assertNoTraces(ctx) {
    assert.deepStrictEqual(fs.readdirSync(ctx.work).sort(), ['logs', 'state'], 'only logs/ and state/ are left');
    assert.ok(!fs.existsSync(path.join(ctx.work, 'state', 'updater.lock')), 'lock released');
    assert.ok(!ctx.dockerCalls().some(c => c.startsWith('docker rmi')), 'the image is never removed by default');
}

test('installs a new build, then removes the container and the files, keeps the image', async t => {
    const ctx = await setup(t);
    const r = await ctx.run();

    assert.strictEqual(r.code, 0, r.stderr);

    const calls = ctx.dockerCalls();
    const run = calls.find(c => c.startsWith('docker run '));
    assert.ok(run, calls.join('\n'));
    assert.match(run, / --rm /);
    assert.match(run, / --network host /);
    assert.match(run, /:\/work\/package:ro /);
    assert.match(run, /:\/scripts:ro /);
    assert.match(run, / -e TV_IP=127\.0\.0\.1 /);
    assert.match(run, / vitalets\/tizen-webos-sdk:3\.0 \/scripts\/install\.sh$/);

    const name = run.match(/--name (\S+)/)[1];
    const order = [`docker pull -q ${IMAGE}`, run, `docker rm -f ${name}`].map(c => calls.indexOf(c));
    assert.ok(order.every(i => i !== -1), calls.join('\n'));
    assert.deepStrictEqual(order, [...order].sort((a, b) => a - b), 'pull -> run -> rm');
    assert.ok(fs.existsSync(path.join(ctx.fake, 'image')), 'image kept');

    assert.strictEqual(fs.readFileSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`), 'utf8').trim(), 'websha:tizen1');
    assert.ok(ctx.log().some(l => l.endsWith(`TV ${TV1}: installed app version 12.4.0`)));
    assertNoTraces(ctx);
});

test('does nothing when the TV is up to date', async t => {
    const ctx = await setup(t);
    await ctx.run();
    const logLines = ctx.log().length;
    ctx.reset();

    const r = await ctx.run();

    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(ctx.dockerCalls(), [], 'no docker calls');
    assert.strictEqual(ctx.tarballRequests(), 0, 'no download');
    assert.ok(!ctx.requests.some(r => r.url.startsWith('/api/v2/')), 'TV is not even queried');
    assert.strictEqual(ctx.log().length, logLines + 1, 'only the status change is logged');
    assert.ok(ctx.log().at(-1).endsWith(`TV ${TV1}: up to date (app version 12.4.0)`));

    await ctx.run();
    assert.strictEqual(ctx.log().length, logLines + 1, 'repeated state is not logged again');
});

test('installs again when a new build is published', async t => {
    const ctx = await setup(t);
    await ctx.run();
    ctx.state.releases['jellyfin-tizen-v12.4'] = makeRelease(ctx.dir, 'tizen2');
    ctx.reset();

    const r = await ctx.run();

    assert.strictEqual(r.code, 0, r.stderr);
    assert.strictEqual(ctx.tarballRequests(), 1);
    assert.strictEqual(fs.readFileSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`), 'utf8').trim(), 'websha:tizen2');
    assertNoTraces(ctx);
});

for (const [name, tv, status] of [
    ['the TV is off', { off: true }, 'off or unreachable'],
    ['Developer Mode is off', { devMode: '0' }, 'Developer Mode is off'],
    ['Host PC IP is not this NAS', { devIp: '10.9.9.9' }, 'Host PC IP is 10.9.9.9'],
    ['Jellyfin is on the screen', { visible: true }, 'Jellyfin is on the screen']
]) {
    test(`waits while ${name}, installs once ready`, async t => {
        const ctx = await setup(t);
        ctx.state.tvs[TV1] = tv;

        const r = await ctx.run();

        assert.strictEqual(r.code, 0, r.stderr);
        assert.deepStrictEqual(ctx.dockerCalls(), [], 'no docker calls');
        assert.strictEqual(ctx.tarballRequests(), 0, 'nothing downloaded');
        assert.ok(ctx.log().some(l => l.includes(`TV ${TV1}: ${status}`) && l.endsWith('update to 12.4.0 is pending')), ctx.log().join('\n'));
        assertNoTraces(ctx);

        ctx.state.tvs[TV1] = {};
        assert.strictEqual((await ctx.run()).code, 0);
        assert.ok(fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`)));
    });
}

test('--install-when-visible installs even if Jellyfin is on the screen', async t => {
    const ctx = await setup(t);
    ctx.state.tvs[TV1] = { visible: true };

    const r = await ctx.run('--install-when-visible');

    assert.strictEqual(r.code, 0, r.stderr);
    assert.ok(fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`)));
});

test('failed installation: exit code 1, no retry until --install-retry passes', async t => {
    const ctx = await setup(t);
    fs.writeFileSync(path.join(ctx.fake, `run-rc-${TV1}`), '1');

    const r = await ctx.run();
    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /installation to 127\.0\.0\.1 failed/);
    assert.ok(ctx.log().some(l => l.includes(`ERROR: TV ${TV1}: installation failed (retry in 30 min)`)));
    assert.ok(!fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`)));
    assertNoTraces(ctx);

    ctx.reset();
    assert.strictEqual((await ctx.run()).code, 0);
    assert.deepStrictEqual(ctx.dockerCalls(), [], 'no retry within 30 min');

    fs.rmSync(path.join(ctx.fake, `run-rc-${TV1}`));
    assert.strictEqual((await ctx.run('--install-retry', '0')).code, 0);
    assert.ok(fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`)), 'retried and installed');
});

test('Jellyfin server unreachable: nothing is done', async t => {
    const ctx = await setup(t);
    ctx.state.server = null;

    const r = await ctx.run();

    assert.strictEqual(r.code, 0);
    assert.ok(ctx.log().some(l => l.endsWith('is unreachable: update check skipped')));
    assert.deepStrictEqual(ctx.requests.map(r => r.url), ['/System/Info/Public']);
    assert.deepStrictEqual(ctx.dockerCalls(), []);
});

test('server 12.4.0 uses tag v12.4.0, then v12.4; a missing build is reported', async t => {
    const ctx = await setup(t);
    await ctx.run();
    assert.deepStrictEqual(ctx.requests.filter(r => r.url.endsWith('build-info.env')).map(r => r.url),
        ['/dl/jellyfin-tizen-v12.4.0/build-info.env', '/dl/jellyfin-tizen-v12.4/build-info.env']);

    ctx.state.server = '12.5.1';
    ctx.reset();
    const r = await ctx.run();

    assert.strictEqual(r.code, 0);
    assert.deepStrictEqual(ctx.requests.filter(r => r.url.endsWith('build-info.env')).map(r => r.url),
        ['/dl/jellyfin-tizen-v12.5.1/build-info.env']);
    assert.ok(ctx.log().some(l => l.includes("No build 'jellyfin-tizen-v12.5.1'")));
    assert.deepStrictEqual(ctx.dockerCalls(), []);
});

test('two TVs: the image is pulled once', async t => {
    const ctx = await setup(t);
    ctx.state.tvs[TV2] = {};

    const r = await ctx.run('--tv', TV2);

    assert.strictEqual(r.code, 0, r.stderr);
    const calls = ctx.dockerCalls();
    assert.strictEqual(calls.filter(c => c.startsWith('docker pull')).length, 1);
    assert.strictEqual(calls.filter(c => c.startsWith('docker run')).length, 2);
    assert.ok(fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`)));
    assert.ok(fs.existsSync(path.join(ctx.work, 'state', `tv-${TV2}.installed`)));
    assertNoTraces(ctx);
});

test('a downloaded image is reused: no second download', async t => {
    const ctx = await setup(t);
    assert.strictEqual((await ctx.run()).code, 0);
    ctx.state.releases['jellyfin-tizen-v12.4'] = makeRelease(ctx.dir, 'tizen2');
    ctx.reset();

    assert.strictEqual((await ctx.run()).code, 0);
    const calls = ctx.dockerCalls();
    assert.ok(calls.some(c => c.startsWith('docker run ')), 'installed');
    assert.ok(!calls.some(c => c.startsWith('docker pull')), 'not downloaded again');
    assert.ok(fs.existsSync(path.join(ctx.fake, 'image')));
});

test('--remove-image removes the image after use; --keep-image is still accepted', async t => {
    const ctx = await setup(t);

    assert.strictEqual((await ctx.run('--remove-image')).code, 0);
    assert.ok(ctx.dockerCalls().at(-1) === `docker rmi ${IMAGE}`);
    assert.ok(!fs.existsSync(path.join(ctx.fake, 'image')));

    ctx.state.releases['jellyfin-tizen-v12.4'] = makeRelease(ctx.dir, 'tizen2');
    assert.strictEqual((await ctx.run('--keep-image')).code, 0, 'old option still works');
    assert.ok(fs.existsSync(path.join(ctx.fake, 'image')));
});

test('image download failure: no installation, failure recorded', async t => {
    const ctx = await setup(t);
    fs.writeFileSync(path.join(ctx.fake, 'pull-fails'), '');

    const r = await ctx.run();

    assert.strictEqual(r.code, 1);
    assert.ok(!ctx.dockerCalls().some(c => c.startsWith('docker run')));
    assert.ok(ctx.log().some(l => l.includes("Can't download Docker image")));
    assertNoTraces(ctx);
});

test('certificate passwords reach the container environment, not the command line', async t => {
    const ctx = await setup(t);
    const certs = path.join(ctx.dir, 'certs');
    fs.mkdirSync(certs);
    fs.writeFileSync(path.join(certs, 'author.p12'), 'a');
    fs.writeFileSync(path.join(certs, 'distributor.p12'), 'd');
    fs.writeFileSync(path.join(certs, 'passwords.env'), 'AUTHOR_PASSWORD=s3cret=1\r\nDISTRIBUTOR_PASSWORD=d1str\r\n');

    const r = await ctx.run('--certs', certs);

    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(readLines(path.join(ctx.fake, 'run-env.log')), ['USE_CUSTOM_CERT=1 AUTHOR_PASSWORD=s3cret=1 DISTRIBUTOR_PASSWORD=d1str']);
    const run = ctx.dockerCalls().find(c => c.startsWith('docker run '));
    assert.ok(run.includes(`${certs}:/certs:ro`));
    assert.ok(!run.includes('s3cret') && !run.includes('d1str'), 'passwords are not in the arguments');
});

test('missing certificate files: fails without touching Docker', async t => {
    const ctx = await setup(t);
    const certs = path.join(ctx.dir, 'certs');
    fs.mkdirSync(certs);

    const r = await ctx.run('--certs', certs);

    assert.strictEqual(r.code, 1);
    assert.ok(ctx.log().some(l => l.includes('author.p12 or distributor.p12 not found')));
    assert.deepStrictEqual(ctx.dockerCalls(), []);
});

test('--reinstall installs even if up to date and passes REINSTALL=1', async t => {
    const ctx = await setup(t);
    await ctx.run();
    ctx.reset();

    assert.strictEqual((await ctx.run('--reinstall')).code, 0);
    assert.ok(ctx.dockerCalls().some(c => c.startsWith('docker run ') && c.includes(' -e REINSTALL=1 ')));
});

test('another active run holds the lock: exits immediately', async t => {
    const ctx = await setup(t);
    fs.mkdirSync(path.join(ctx.work, 'state', 'updater.lock'), { recursive: true });
    fs.writeFileSync(path.join(ctx.work, 'state', 'updater.lock', 'pid'), String(process.pid));

    const r = await ctx.run();

    assert.strictEqual(r.code, 0);
    assert.deepStrictEqual(ctx.requests, []);
    assert.ok(fs.existsSync(path.join(ctx.work, 'state', 'updater.lock')), 'foreign lock is kept');
});

test('a stale lock of a dead process is taken over', async t => {
    const ctx = await setup(t);
    fs.mkdirSync(path.join(ctx.work, 'state', 'updater.lock'), { recursive: true });
    fs.writeFileSync(path.join(ctx.work, 'state', 'updater.lock', 'pid'), '999999');

    assert.strictEqual((await ctx.run()).code, 0);
    assert.ok(fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`)));
    assertNoTraces(ctx);
});

test('rejects invalid arguments', async t => {
    const ctx = await setup(t);

    for (const args of [['--tv', '1.2.3'], ['--repo', 'bad'], ['--install-retry', 'x'], ['--bogus']]) {
        const r = await ctx.run(...args);
        assert.notStrictEqual(r.code, 0, args.join(' '));
    }
    assert.deepStrictEqual(ctx.requests, [], 'nothing is queried on invalid arguments');
});

test('--duid prints the DUID of each TV, removes the containers, keeps the image', async t => {
    const ctx = await setup(t);
    ctx.state.tvs[TV2] = {};

    const r = await ctx.run('--tv', TV2, '--duid');

    assert.strictEqual(r.code, 0, r.stderr);
    assert.strictEqual(r.stdout, `${TV1} DUID-127-0-0-1\n${TV2} DUID-127-0-0-2\n`);

    const calls = ctx.dockerCalls();
    const runs = calls.filter(c => c.startsWith('docker run '));
    assert.strictEqual(runs.length, 2);
    assert.ok(runs.every(c => c.endsWith(' /scripts/duid.sh') && c.includes(' --rm ')));
    assert.ok(!calls.some(c => c.startsWith('docker rmi')));
    assert.ok(fs.existsSync(path.join(ctx.fake, 'image')));
    assert.strictEqual(ctx.tarballRequests(), 0, 'no build is downloaded');
    assert.ok(!fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`)), 'nothing installed');
});

test('--duid reports a TV that cannot be read', async t => {
    const ctx = await setup(t);
    fs.writeFileSync(path.join(ctx.fake, `run-rc-${TV1}`), '1');

    const r = await ctx.run('--duid');

    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /Can't read the DUID of 127\.0\.0\.1/);
    assert.ok(fs.existsSync(path.join(ctx.fake, 'image')), 'image kept');
});

test('only the updater copied, without lib/ and container/: fails at once with a hint', async t => {
    const dir = tmpDir(t);
    const copy = path.join(dir, 'jellyfin-tizen-updater.sh');
    fs.copyFileSync(UPDATER, copy);

    const r = await run('bash', [copy, '--tv', TV1, '--duid', '--work', path.join(dir, 'work')], {
        env: { JELLYFIN_TIZEN_ALLOW_NON_ROOT: '1' }
    });

    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /lib\/common\.sh or container\/ not found: copy the whole tools\/dsm directory/);
    assert.match(r.stderr, /tar -xz --strip-components=3 jellyfin-tizen-master\/tools\/dsm/);
    assert.doesNotMatch(r.stderr, /command not found/);
    assert.deepStrictEqual(fs.readdirSync(dir), ['jellyfin-tizen-updater.sh'], 'nothing created');
});

test('a manual run shows what happens; the scheduled run stays quiet', async t => {
    const ctx = await setup(t);
    ctx.state.tvs[TV1] = { off: true };

    let r = await ctx.run();
    assert.strictEqual(r.code, 0);
    assert.strictEqual(r.stderr, '', 'nothing on stderr without a terminal');

    r = await ctx.run({ env: { JELLYFIN_TIZEN_INTERACTIVE: '1' } });
    assert.strictEqual(r.code, 0);
    assert.match(r.stderr, /TV 127\.0\.0\.1: off or unreachable, update to 12\.4\.0 is pending/, 'shown even if unchanged');
    assert.match(r.stderr, /Build: jellyfin-tizen-v12\.4/);
});

test('a manual run says when another run holds the lock', async t => {
    const ctx = await setup(t);
    fs.mkdirSync(path.join(ctx.work, 'state', 'updater.lock'), { recursive: true });
    fs.writeFileSync(path.join(ctx.work, 'state', 'updater.lock', 'pid'), String(process.pid));

    const r = await ctx.run({ env: { JELLYFIN_TIZEN_INTERACTIVE: '1' } });
    assert.strictEqual(r.code, 0);
    assert.match(r.stderr, new RegExp(`Another run is in progress \\(PID ${process.pid}\\)`));
});

test('--reinstall fails if a TV is not ready', async t => {
    const ctx = await setup(t);
    ctx.state.tvs[TV1] = { off: true };

    const r = await ctx.run('--reinstall');
    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /Not installed to 1 TV\(s\)/);
    assert.deepStrictEqual(ctx.dockerCalls(), []);
});

// DSM notifications

const dsm = ctx => ({ env: { PATH: `${ctx.dsmBin}:${ctx.bin}:${process.env.PATH}` } });

test('a successful update sends one DSM notification and a Log Center entry', async t => {
    const ctx = await setup(t);

    assert.strictEqual((await ctx.run(dsm(ctx))).code, 0);
    assert.deepStrictEqual(ctx.notifications(), ['@administrators Jellyfin Tizen Jellyfin 12.4.0 installed on TV 127.0.0.1 (jellyfin-tizen-v12.4, tizen1)']);
    assert.deepStrictEqual(ctx.logEntries(), ['sys info 0x11100000 Jellyfin Tizen: Jellyfin 12.4.0 installed on TV 127.0.0.1 (jellyfin-tizen-v12.4, tizen1)']);

    assert.strictEqual((await ctx.run(dsm(ctx))).code, 0);
    assert.strictEqual(ctx.notifications().length, 1, 'nothing new: no notification');
});

test('a failed update notifies once per build, not on every retry', async t => {
    const ctx = await setup(t);
    fs.writeFileSync(path.join(ctx.fake, `run-rc-${TV1}`), '1');

    assert.strictEqual((await ctx.run(dsm(ctx))).code, 1);
    assert.strictEqual(ctx.notifications().length, 1);
    assert.match(ctx.notifications()[0], /Update of TV 127\.0\.0\.1 to 12\.4\.0 failed, see .*install-127\.0\.0\.1-/);
    assert.match(ctx.logEntries()[0], /^sys err 0x11100000 /);

    assert.strictEqual((await ctx.run(dsm(ctx), '--install-retry', '0')).code, 1, 'retried and failed again');
    assert.strictEqual(ctx.notifications().length, 1, 'no second notification for the same build');

    ctx.state.releases['jellyfin-tizen-v12.4'] = makeRelease(ctx.dir, 'tizen2');
    assert.strictEqual((await ctx.run(dsm(ctx))).code, 1);
    assert.strictEqual(ctx.notifications().length, 2, 'a new build failing notifies again');
});

test('--no-notify sends nothing', async t => {
    const ctx = await setup(t);
    assert.strictEqual((await ctx.run(dsm(ctx), '--no-notify')).code, 0);
    assert.deepStrictEqual(ctx.notifications(), []);
    assert.deepStrictEqual(ctx.logEntries(), []);
});

test('--test-notify sends a test notification and names the channels', async t => {
    const ctx = await setup(t);
    let r = await ctx.run(dsm(ctx), '--test-notify');
    assert.strictEqual(r.code, 0, r.stderr);
    assert.match(r.stdout, /notification center \(synodsmnotify\)/);
    assert.match(r.stdout, /Log Center \(synologset1\)/);
    assert.match(ctx.notifications()[0], /Test notification/);
    assert.strictEqual(ctx.requests.length, 0, 'nothing else is done');

    r = await ctx.run('--test-notify');
    assert.strictEqual(r.code, 1, 'no DSM tools here');
    assert.match(r.stderr, /No DSM notification tools found/);
});

test('in the Docker image, notifications run on the NAS through Docker', async t => {
    const ctx = await setup(t);
    const r = await ctx.run({ env: { JELLYFIN_TIZEN_SELF_IMAGE: 'sha256:self' } });

    assert.strictEqual(r.code, 0, r.stderr);
    // One record per call (the sh -c script spans several lines)
    const lines = fs.readFileSync(path.join(ctx.fake, 'host-notify.log'), 'utf8').split(/^(?=LEVEL=)/m).filter(Boolean);
    assert.strictEqual(lines.length, 1);
    assert.match(lines[0], /^LEVEL=info TITLE=Jellyfin Tizen MESSAGE=Jellyfin 12\.4\.0 installed on TV 127\.0\.0\.1 /);
    assert.match(lines[0], /ARGS=run --rm --privileged --pid=host --network=none -e LEVEL -e TITLE -e MESSAGE sha256:self nsenter -t 1 -m -u -i -n -p -- \/bin\/sh -c /);
    assert.doesNotMatch(lines[0].split('ARGS=')[1], /installed on TV/, 'the message is passed in the environment, not as an argument');
});

test('the container scripts can come from another directory (Docker image)', async t => {
    const ctx = await setup(t);
    const scripts = path.join(ctx.dir, 'scripts', 'container');
    const r = await ctx.run({ env: { JELLYFIN_TIZEN_CONTAINER_DIR: scripts } });

    assert.strictEqual(r.code, 0, r.stderr);
    assert.ok(ctx.dockerCalls().some(c => c.startsWith('docker run ') && c.includes(` -v ${scripts}:/scripts:ro `)));
});
