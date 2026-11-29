// End-to-end tests for tools/dsm/jellyfin-tizen-updater.sh with a fake `docker` and an HTTP mock
// of the TV API, the Jellyfin server and GitHub releases
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { test } from 'node:test';

import { fakeBin, readLines, ROOT, run, start, tmpDir, waitFor } from './helpers/shell.js';

const UPDATER = path.join(ROOT, 'tools/dsm/jellyfin-tizen-updater.sh');
const IMAGE = 'vitalets/tizen-webos-sdk:3.0';
const TV1 = '127.0.0.1';
const TV2 = '127.0.0.2';

// A release as the Build workflow publishes it; `sha256` overrides PACKAGE_SHA256 (null: none, as in older builds)
function makeRelease(dir, tizenId, { sha256 } = {}) {
    const pkg = path.join(dir, `pkg-${tizenId}`);
    fs.mkdirSync(path.join(pkg, 'www'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'config.xml'), '<widget version="12.4.0"><tizen:application id="AprZAARz4r.Jellyfin" package="AprZAARz4r"/></widget>');
    fs.writeFileSync(path.join(pkg, 'www', 'index.html'), 'x');
    const archive = path.join(dir, `pkg-${tizenId}.tar.gz`);
    assert.strictEqual(spawnSync('tar', ['-czf', archive, '-C', pkg, '.']).status, 0);
    const tarball = fs.readFileSync(archive);
    const sha = sha256 === undefined ? crypto.createHash('sha256').update(tarball).digest('hex') : sha256;

    return {
        'build-info.env': `WEB_REF=v12.4\nWEB_SHA=websha\nWEB_VERSION=12.4.0\nTIZEN_ID=${tizenId}\nAPP_ID=AprZAARz4r.Jellyfin\nAPP_VERSION=12.4.0\n`
            + (sha === null ? '' : `PACKAGE_SHA256=${sha}\n`),
        'jellyfin-tizen.tar.gz': tarball
    };
}

async function setup(t, { workName = 'work' } = {}) {
    const dir = tmpDir(t);
    const work = path.join(dir, workName);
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
            // Wake-on-LAN and the power key, through the fake socat and websocat
            if (tv?.mac && fs.existsSync(path.join(fake, `woken-${tv.mac.replace(/:/g, '')}`))) {
                fs.rmSync(path.join(fake, `woken-${tv.mac.replace(/:/g, '')}`));
                tv.off = false;
                tv.wakes = (tv.wakes ?? 0) + 1;
            }
            if (fs.existsSync(path.join(fake, `power-off-${ip}`))) {
                fs.rmSync(path.join(fake, `power-off-${ip}`));
                tv.off = true;
                tv.powerOffs = (tv.powerOffs ?? 0) + 1;
            }
            // offAfter: answers that many times, then it's off
            tv && (tv.checks = (tv.checks ?? 0) + 1);
            if (!tv || tv.off || tv.checks > (tv.offAfter ?? Infinity)) return send(503);
            return send(200, JSON.stringify({
                device: { PowerState: tv.power ?? 'on', developerMode: tv.devMode ?? '1', developerIP: tv.devIp ?? TV1 }
            }));
        }
        if (req.url.startsWith('/api/v2/applications/')) {
            return send(200, JSON.stringify({ running: true, visible: !!tv?.visible }));
        }
        const latest = req.url.match(/^\/latest\/([^/]+)$/);
        if (latest && state.latest?.[latest[1]]) return send(200, state.latest[latest[1]]);
        const m = req.url.match(/^\/dl\/([^/]+)\/([^/]+)$/);
        if (m && state.releases[m[1]]?.[m[2]]) return send(200, state.releases[m[1]][m[2]]);
        send(404);
    });

    await new Promise(resolve => server.listen(0, '0.0.0.0', resolve));
    t.after(() => server.close());
    const port = server.address().port;

    // Fake DSM notification tools (on PATH with dsm(ctx); in the Docker image they are only on the NAS)
    const dsmBin = path.join(dir, 'dsm-bin');

    // Fake docker: logs calls, keeps the image and the SDK container (fake/sdk) in files. Switches in fake/:
    // pull-fails, pull-hangs, run-rc-<ip> (the installation fails with this code), run-hang-<ip>, on-run (a script
    // run by an installation)
    fakeBin(bin, 'docker', `
echo "docker $*" >> "${fake}/docker.log"
case "$1" in
    info) exit 0 ;;
    image) [ -f "${fake}/image" ] ;;
    pull) [ ! -f "${fake}/pull-hangs" ] || exec sleep 30; [ ! -f "${fake}/pull-fails" ] && touch "${fake}/image" ;;
    rmi) rm -f "${fake}/image" ;;
    inspect) [ -f "${fake}/sdk" ] && echo "true ${IMAGE}" ;;
    rm) rm -f "${fake}/sdk" ;;
    cp) src="\${2%/.}"; echo "$src" > "${fake}/copied-\${3##*/}" ;;
    exec)
        [ -f "${fake}/sdk" ] || { echo "no such container" >&2; exit 1; }
        case "$*" in *" bash /tmp/jellyfin-tizen/scripts/"*) ;; *) exit 0 ;; esac
        ip=""
        for a in "$@"; do
            case "$a" in TV_IP=*) ip="\${a#TV_IP=}" ;; esac
        done
        pkg="$(cat "${fake}/copied-package" 2>/dev/null)"
        echo "USE_CUSTOM_CERT=$USE_CUSTOM_CERT AUTHOR_PASSWORD=$AUTHOR_PASSWORD DISTRIBUTOR_PASSWORD=$DISTRIBUTOR_PASSWORD" >> "${fake}/run-env.log"
        case "$*" in *"/scripts/duid.sh") [ ! -f "${fake}/run-rc-$ip" ] || exit 1; echo "DUID-\${ip//./-}"; exit 0 ;; esac
        [ -f "$pkg/config.xml" ] || { echo "no package" >&2; exit 3; }
        [ ! -f "${fake}/on-run" ] || bash "${fake}/on-run"
        [ ! -f "${fake}/run-hang-$ip" ] || exec sleep 30
        [ ! -f "${fake}/run-rc-$ip" ] || exit "$(cat "${fake}/run-rc-$ip")"
        echo "Installed" ;;
    run)
        case "$*" in *"--pid=host"*)
            echo "LEVEL=$LEVEL TITLE=$TITLE MESSAGE=$MESSAGE ARGS=$*" >> "${fake}/host-notify.log"
            # Like the updater image: the arguments go to its entrypoint, which wants TV_IP, unless --entrypoint
            # replaces it. nsenter runs the script on the NAS: here the DSM tools are in dsm-bin.
            case "$*" in
                *" --entrypoint nsenter sha256:self -t 1 -m -u -i -n -p -- /bin/sh -c "*)
                    script="\${@: -1}"
                    exec sh -c "$(printf '%s' "$script" | sed "s|/usr/syno/bin/|${dsmBin}/|g")" ;;
                *) echo "ERROR: Set TV_IP (the address of the TV) in the environment of the container" >&2; exit 1 ;;
            esac ;;
        esac
        # The SDK container: started once, kept running
        case "$*" in *"--entrypoint sleep ${IMAGE} infinity") touch "${fake}/sdk"; exit 0 ;; esac
        echo "unexpected docker run" >&2; exit 1 ;;
esac`);
    fakeBin(bin, 'uname', '[ "$1" = -m ] && echo x86_64 || /bin/uname "$@"');

    // Fake socat: the Wake-on-LAN packet wakes the TV with its MAC address (unless fake/no-wake)
    fakeBin(bin, 'socat', `
echo "socat $*" >> "${fake}/socat.log"
hex="$(od -An -tx1 -v | tr -d ' \\n')"
echo "$hex" >> "${fake}/wol.log"
[ -f "${fake}/no-wake" ] || touch "${fake}/woken-\${hex:12:12}"`);
    // Fake websocat: Samsung's remote control API. Pairing (no token) answers the token of fake/tv-token if
    // fake/allow-pair exists; with the token the power key turns the TV off.
    fakeBin(bin, 'websocat', `
echo "websocat $*" >> "${fake}/websocat.log"
url="\${@: -1}"
ip="\${url#wss://}"; ip="\${ip%%:*}"
case "$url" in
    *"&token="*)
        if [ "\${url##*&token=}" != "$(cat "${fake}/tv-token" 2>/dev/null)" ]; then echo '{"event":"ms.channel.unauthorized"}'; exit 0; fi
        echo '{"data":{"id":"1"},"event":"ms.channel.connect"}'
        while IFS= read -r line; do case "$line" in *KEY_POWER*) touch "${fake}/power-off-$ip" ;; esac; done ;;
    *)
        if [ -f "${fake}/allow-pair" ]; then
            echo "{\\"data\\":{\\"id\\":\\"1\\",\\"token\\":\\"$(cat "${fake}/tv-token")\\"},\\"event\\":\\"ms.channel.connect\\"}"
        else
            echo '{"event":"ms.channel.unauthorized"}'
        fi ;;
esac`);

    fakeBin(dsmBin, 'synodsmnotify', `echo "$*" >> "${fake}/synodsmnotify.log"`);
    fakeBin(dsmBin, 'synologset1', `echo "$*" >> "${fake}/synologset1.log"`);

    const ctx = {
        dir, work, fake, state, requests, bin, dsmBin,
        notifications: () => readLines(path.join(fake, 'synodsmnotify.log')),
        logEntries: () => readLines(path.join(fake, 'synologset1.log')),
        dockerCalls: () => readLines(path.join(fake, 'docker.log')),
        // Scripts run in the SDK container: `docker exec ... bash /tmp/jellyfin-tizen/scripts/<script>`
        scriptRuns: (script = '') => readLines(path.join(fake, 'docker.log')).filter(c => c.startsWith('docker exec ') && c.includes(` bash /tmp/jellyfin-tizen/scripts/${script}`)),
        sdkStarts: () => readLines(path.join(fake, 'docker.log')).filter(c => c.startsWith('docker run -d --name jellyfin-tizen-sdk ')),
        log: () => readLines(path.join(work, 'logs', 'updater.log')),
        tarballRequests: () => requests.filter(r => r.url.endsWith('.tar.gz')).length,
        reset() {
            requests.length = 0;
            fs.rmSync(path.join(fake, 'docker.log'), { force: true });
        },
        args: args => ['--tv', TV1, '--server', `http://127.0.0.1:${port}`, '--work', work, ...args],
        env: options => ({
            PATH: `${bin}:${process.env.PATH}`,
            JELLYFIN_TIZEN_ALLOW_NON_ROOT: '1',
            JELLYFIN_TIZEN_TV_API_PORT: String(port),
            JELLYFIN_TIZEN_RELEASES_URL: `http://127.0.0.1:${port}/dl`,
            JELLYFIN_TIZEN_LATEST_URL: `http://127.0.0.1:${port}/latest`,
            JELLYFIN_TIZEN_SERVER_TIMEOUT: '2',
            JELLYFIN_TIZEN_ARP_FILE: path.join(fake, 'arp'),
            JELLYFIN_TIZEN_WAKE_WAIT: '4',
            JELLYFIN_TIZEN_WAKE_POLL: '1',
            JELLYFIN_TIZEN_WAKE_SETTLE: '0',
            JELLYFIN_TIZEN_POWER_OFF_WAIT: '3',
            ...options.env
        }),
        // run('--opt', ...) or run({ env }, '--opt', ...)
        run(...args) {
            const options = typeof args[0] === 'object' ? args.shift() : {};
            return run('bash', [UPDATER, ...ctx.args(args)], { env: ctx.env(options) });
        },
        // The same in the background: { child, result }
        start(...args) {
            const options = typeof args[0] === 'object' ? args.shift() : {};
            return start('bash', [UPDATER, ...ctx.args(args)], { env: ctx.env(options) });
        }
    };

    return ctx;
}

function assertNoTraces(ctx) {
    assert.deepStrictEqual(fs.readdirSync(ctx.work).sort(), ['logs', 'state'], 'only logs/ and state/ are left');
    assert.ok(!fs.existsSync(path.join(ctx.work, 'state', 'updater.lock')), 'lock released');
    assert.ok(!ctx.dockerCalls().some(c => c.startsWith('docker rmi')), 'the image is never removed by default');
}

test('installs a new build in the SDK container that stays running, removes the files, keeps the image', async t => {
    const ctx = await setup(t);
    const r = await ctx.run();

    assert.strictEqual(r.code, 0, r.stderr);

    const calls = ctx.dockerCalls();
    // DSM reports every container that exits as "stopped unexpectedly": the SDK container is started once (no
    // --rm, nothing of the NAS mounted) and the script is run in it
    const start = ctx.sdkStarts()[0];
    assert.ok(start, calls.join('\n'));
    assert.match(start, / --restart unless-stopped /);
    assert.match(start, / --network host /);
    assert.ok(!start.includes(' --rm ') && !start.includes(' -v '), start);
    assert.match(start, / --entrypoint sleep vitalets\/tizen-webos-sdk:3\.0 infinity$/);

    const run = ctx.scriptRuns('install.sh')[0];
    assert.ok(run, calls.join('\n'));
    assert.match(run, / -e TV_IP=127\.0\.0\.1 /);
    assert.match(run, / -e PACKAGE_DIR=\/tmp\/jellyfin-tizen\/package /);
    assert.match(run, / jellyfin-tizen-sdk bash \/tmp\/jellyfin-tizen\/scripts\/install\.sh$/);

    const copies = calls.filter(c => c.startsWith('docker cp ')).map(c => c.split(' ').at(-1));
    assert.deepStrictEqual(copies, ['jellyfin-tizen-sdk:/tmp/jellyfin-tizen/scripts', 'jellyfin-tizen-sdk:/tmp/jellyfin-tizen/package']);

    const order = [`docker pull -q ${IMAGE}`, start, calls.find(c => c.startsWith('docker cp ')), run].map(c => calls.indexOf(c));
    assert.ok(order.every(i => i !== -1), calls.join('\n'));
    assert.deepStrictEqual(order, [...order].sort((a, b) => a - b), 'pull -> start -> copy -> run');
    // (the script of the cleanup has several lines in the log)
    assert.match(calls.filter(c => c.startsWith('docker ')).at(-1), /^docker exec -u 0 .* jellyfin-tizen-sdk sh -c /, 'the files of the run are removed from the container');
    assert.ok(!calls.slice(calls.indexOf(start)).some(c => c.startsWith('docker rm ')), 'the container is not removed after the run');
    assert.ok(fs.existsSync(path.join(ctx.fake, 'sdk')), 'container kept');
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
    // Newer TVs answer the API in network standby
    ['the TV is in standby', { power: 'standby' }, 'in standby'],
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

test('a TV that is not ready any more right before the installation is skipped, not failed', async t => {
    const ctx = await setup(t);
    // Ready when the TVs are picked, off after the download and the image pull
    ctx.state.tvs[TV1] = { offAfter: 1 };

    const r = await ctx.run();

    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(ctx.scriptRuns('install.sh'), [], 'not installed');
    assert.ok(!fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.failed`)), 'no failure recorded');
    assert.ok(ctx.log().some(l => l.endsWith(`TV ${TV1}: off or unreachable, update to 12.4.0 is pending`)), ctx.log().join('\n'));
    assertNoTraces(ctx);

    ctx.state.tvs[TV1] = {};
    assert.strictEqual((await ctx.run()).code, 0);
    assert.ok(fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`)), 'installed on the next run');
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

test('Jellyfin server never seen and unreachable: nothing is done (asked twice)', async t => {
    const ctx = await setup(t);
    ctx.state.server = null;

    const r = await ctx.run();

    assert.strictEqual(r.code, 0);
    assert.ok(ctx.log().some(l => l.endsWith('is unreachable: update check skipped')));
    assert.deepStrictEqual(ctx.requests.map(r => r.url), ['/System/Info/Public', '/System/Info/Public']);
    assert.deepStrictEqual(ctx.dockerCalls(), []);
});

test('Jellyfin server unreachable (e.g. busy at night): the build of its last known version is installed', async t => {
    const ctx = await setup(t);
    ctx.state.tvs[TV1].off = true;
    assert.strictEqual((await ctx.run()).code, 0);
    assert.strictEqual(fs.readFileSync(path.join(ctx.work, 'state', 'server-version'), 'utf8').trim(), '12.4.0');

    // A new build while the server doesn't answer
    ctx.state.server = null;
    ctx.state.tvs[TV1].off = false;
    const r = await ctx.run();
    assert.strictEqual(r.code, 0, r.stderr);
    assert.ok(ctx.log().some(l => l.endsWith('is unreachable: using its last known version 12.4.0')), ctx.log().join('\n'));
    assert.strictEqual(fs.readFileSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`), 'utf8').trim(), 'websha:tizen1');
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

test('--install-retry with a leading zero is a decimal number', async t => {
    const ctx = await setup(t);
    fs.writeFileSync(path.join(ctx.fake, `run-rc-${TV1}`), '1');
    assert.strictEqual((await ctx.run('--install-retry', '08')).code, 1);
    ctx.reset();

    const r = await ctx.run('--install-retry', '08');

    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(ctx.dockerCalls(), [], 'no retry within 8 min');
    assert.ok(ctx.log().some(l => l.includes('(retry in 8 min)')), ctx.log().join('\n'));
});

test('a missing build names the exact server version, not the short tag', async t => {
    const ctx = await setup(t);
    ctx.state.server = '12.5.0';

    const r = await ctx.run();

    assert.strictEqual(r.code, 0);
    assert.deepStrictEqual(ctx.requests.filter(r => r.url.endsWith('build-info.env')).map(r => r.url),
        ['/dl/jellyfin-tizen-v12.5.0/build-info.env', '/dl/jellyfin-tizen-v12.5/build-info.env']);
    assert.ok(ctx.log().some(l => l.includes("No build 'jellyfin-tizen-v12.5.0'") && l.endsWith('with web-ref v12.5.0')), ctx.log().join('\n'));
});

test('keeps the newest 10 install logs, also in a path with spaces', async t => {
    const ctx = await setup(t, { workName: 'my work' });
    const logs = path.join(ctx.work, 'logs');
    fs.mkdirSync(logs, { recursive: true });
    const old = Array.from({ length: 11 }, (_, i) => `install-${TV1}-200001${String(i + 10)}-000000.log`);
    old.forEach((name, i) => {
        fs.writeFileSync(path.join(logs, name), 'old');
        const time = new Date(Date.UTC(2000, 0, 1 + i));
        fs.utimesSync(path.join(logs, name), time, time);
    });

    assert.strictEqual((await ctx.run()).code, 0);

    const left = fs.readdirSync(logs).filter(f => f.startsWith('install-')).sort();
    assert.strictEqual(left.length, 10, left.join('\n'));
    assert.deepStrictEqual(left.slice(0, 9), old.slice(2), 'the two oldest are removed');
    assertNoTraces(ctx);
});

test('two TVs: the image is pulled once', async t => {
    const ctx = await setup(t);
    ctx.state.tvs[TV2] = {};

    const r = await ctx.run('--tv', TV2);

    assert.strictEqual(r.code, 0, r.stderr);
    const calls = ctx.dockerCalls();
    assert.strictEqual(calls.filter(c => c.startsWith('docker pull')).length, 1);
    assert.strictEqual(ctx.sdkStarts().length, 1, 'one SDK container for both');
    assert.strictEqual(ctx.scriptRuns('install.sh').length, 2);
    assert.ok(fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`)));
    assert.ok(fs.existsSync(path.join(ctx.work, 'state', `tv-${TV2}.installed`)));
    assertNoTraces(ctx);
});

test('a downloaded image and the running SDK container are reused', async t => {
    const ctx = await setup(t);
    assert.strictEqual((await ctx.run()).code, 0);
    ctx.state.releases['jellyfin-tizen-v12.4'] = makeRelease(ctx.dir, 'tizen2');
    ctx.reset();

    assert.strictEqual((await ctx.run()).code, 0);
    const calls = ctx.dockerCalls();
    assert.strictEqual(ctx.scriptRuns('install.sh').length, 1, 'installed');
    assert.ok(!calls.some(c => c.startsWith('docker pull')), 'not downloaded again');
    assert.deepStrictEqual(ctx.sdkStarts(), [], 'the container of the first run is used');
    assert.ok(fs.existsSync(path.join(ctx.fake, 'image')));

    // The container was stopped or removed meanwhile: started again
    fs.rmSync(path.join(ctx.fake, 'sdk'));
    ctx.state.releases['jellyfin-tizen-v12.4'] = makeRelease(ctx.dir, 'tizen3');
    ctx.reset();
    assert.strictEqual((await ctx.run()).code, 0);
    assert.strictEqual(ctx.sdkStarts().length, 1);
    assert.strictEqual(ctx.scriptRuns('install.sh').length, 1);
});

test('--remove-image removes the image after use; --keep-image is still accepted', async t => {
    const ctx = await setup(t);

    assert.strictEqual((await ctx.run('--remove-image')).code, 0);
    assert.deepStrictEqual(ctx.dockerCalls().slice(-3), ['docker rm -f jellyfin-tizen-sdk', `docker image inspect ${IMAGE}`, `docker rmi ${IMAGE}`]);
    assert.ok(!fs.existsSync(path.join(ctx.fake, 'image')));
    assert.ok(!fs.existsSync(path.join(ctx.fake, 'sdk')), 'the SDK container goes with the image');

    ctx.state.releases['jellyfin-tizen-v12.4'] = makeRelease(ctx.dir, 'tizen2');
    assert.strictEqual((await ctx.run('--keep-image')).code, 0, 'old option still works');
    assert.ok(fs.existsSync(path.join(ctx.fake, 'image')));
});

test('image download failure: no installation, failure recorded', async t => {
    const ctx = await setup(t);
    fs.writeFileSync(path.join(ctx.fake, 'pull-fails'), '');

    const r = await ctx.run();

    assert.strictEqual(r.code, 1);
    assert.deepStrictEqual(ctx.scriptRuns(), []);
    assert.ok(ctx.log().some(l => l.includes("Can't download Docker image")));
    assertNoTraces(ctx);
});

test('a hanging installation is stopped after its time limit and its container removed', async t => {
    const ctx = await setup(t);
    fs.writeFileSync(path.join(ctx.fake, `run-hang-${TV1}`), '');

    const begin = Date.now();
    const r = await ctx.run({ env: { JELLYFIN_TIZEN_INSTALL_TIMEOUT: '1' } });

    assert.strictEqual(r.code, 1);
    assert.ok(Date.now() - begin < 15000, 'not waiting for the hang');
    const calls = ctx.dockerCalls();
    // The stopped `docker exec` leaves the script running in the container: a new container next time
    assert.strictEqual(calls.at(-1), 'docker rm -f jellyfin-tizen-sdk', calls.join('\n'));
    assert.ok(ctx.log().some(l => l.includes(`ERROR: TV ${TV1}: installation timed out`)), ctx.log().join('\n'));
    assert.ok(fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.failed`)), 'a failure: retried later');
    assertNoTraces(ctx);
});

test('a hanging image download is stopped after its time limit', async t => {
    const ctx = await setup(t);
    fs.writeFileSync(path.join(ctx.fake, 'pull-hangs'), '');

    const begin = Date.now();
    const r = await ctx.run({ env: { JELLYFIN_TIZEN_PULL_TIMEOUT: '1' } });

    assert.strictEqual(r.code, 1);
    assert.ok(Date.now() - begin < 15000, 'not waiting for the hang');
    assert.ok(ctx.log().some(l => l.includes("Can't download Docker image") && l.includes('timed out')), ctx.log().join('\n'));
    assertNoTraces(ctx);
});

test('TERM during an installation: stops at once, removes the container, the files and the lock', async t => {
    const ctx = await setup(t);
    fs.writeFileSync(path.join(ctx.fake, `run-hang-${TV1}`), '');

    const { child, result } = ctx.start();
    await waitFor(() => ctx.dockerCalls().some(c => c.includes('/scripts/install.sh')), 'the installation');
    const begin = Date.now();
    child.kill('SIGTERM');
    const r = await result;

    assert.strictEqual(r.code, 130, r.stderr);
    assert.ok(Date.now() - begin < 10000, 'the trap runs at once, not after the docker command');
    const calls = ctx.dockerCalls();
    assert.strictEqual(calls.at(-1), 'docker rm -f jellyfin-tizen-sdk');
    assert.ok(!fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`)));
    assertNoTraces(ctx);
});

test('a build that is being replaced (tarball of another build): no failure, installed on the next run', async t => {
    const ctx = await setup(t);
    // build-info.env of one build, the tarball already of the next one
    ctx.state.releases['jellyfin-tizen-v12.4'] = makeRelease(ctx.dir, 'tizen1', { sha256: 'a'.repeat(64) });

    const r = await ctx.run(dsm(ctx));

    assert.strictEqual(r.code, 0, r.stderr);
    assert.strictEqual(ctx.tarballRequests(), 1);
    assert.deepStrictEqual(ctx.scriptRuns(), [], 'not installed');
    assert.ok(!fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.failed`)), 'no failure recorded');
    assert.deepStrictEqual(ctx.notifications(), [], 'no notification');
    assert.ok(ctx.log().some(l => l.includes('Build jellyfin-tizen-v12.4 is being replaced')), ctx.log().join('\n'));
    assertNoTraces(ctx);

    ctx.state.releases['jellyfin-tizen-v12.4'] = makeRelease(ctx.dir, 'tizen2');
    assert.strictEqual((await ctx.run(dsm(ctx))).code, 0);
    assert.strictEqual(fs.readFileSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`), 'utf8').trim(), 'websha:tizen2');
});

test('a build that is being replaced (tarball missing for a moment): no failure', async t => {
    const ctx = await setup(t);
    delete ctx.state.releases['jellyfin-tizen-v12.4']['jellyfin-tizen.tar.gz'];

    const r = await ctx.run(dsm(ctx));

    assert.strictEqual(r.code, 0, r.stderr);
    assert.ok(!fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.failed`)));
    assert.deepStrictEqual(ctx.notifications(), []);
    assert.ok(ctx.log().some(l => l.includes('is being replaced')));
});

test('a build without PACKAGE_SHA256 (published before it was added) is installed', async t => {
    const ctx = await setup(t);
    ctx.state.releases['jellyfin-tizen-v12.4'] = makeRelease(ctx.dir, 'tizen1', { sha256: null });

    assert.strictEqual((await ctx.run()).code, 0);
    assert.ok(fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`)));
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
    const run = ctx.scriptRuns('install.sh')[0];
    assert.match(run, / -e CERTS_DIR=\/tmp\/jellyfin-tizen\/certs /);
    assert.ok(ctx.dockerCalls().includes(`docker cp ${certs}/. jellyfin-tizen-sdk:/tmp/jellyfin-tizen/certs`), 'the certificate is copied in');
    assert.ok(!ctx.dockerCalls().some(c => c.includes('s3cret') || c.includes('d1str')), 'passwords are not in the arguments');
});

test('passwords.env: a password ending with = is kept', async t => {
    const ctx = await setup(t);
    const certs = path.join(ctx.dir, 'certs');
    fs.mkdirSync(certs);
    fs.writeFileSync(path.join(certs, 'author.p12'), 'a');
    fs.writeFileSync(path.join(certs, 'distributor.p12'), 'd');
    fs.writeFileSync(path.join(certs, 'passwords.env'), '# comment\nCERT_PASSWORD=Passw0rd=\nDISTRIBUTOR_PASSWORD==x==');

    assert.strictEqual((await ctx.run('--certs', certs)).code, 0);
    assert.deepStrictEqual(readLines(path.join(ctx.fake, 'run-env.log')), ['USE_CUSTOM_CERT=1 AUTHOR_PASSWORD=Passw0rd= DISTRIBUTOR_PASSWORD==x==']);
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
    assert.ok(ctx.scriptRuns('install.sh').some(c => c.includes(' -e REINSTALL=1 ')));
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

// Start time of a process, as in /proc/<pid>/stat
function procStart(pid) {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
}

function writeLock(ctx, record, { minutesAgo } = {}) {
    const lock = path.join(ctx.work, 'state', 'updater.lock');
    fs.mkdirSync(lock, { recursive: true });
    if (record !== null) fs.writeFileSync(path.join(lock, 'pid'), `${record}\n`);
    if (minutesAgo) {
        const time = new Date(Date.now() - minutesAgo * 60000);
        fs.utimesSync(lock, time, time);
    }
    return lock;
}

test('a live run is never taken over, however long it runs', async t => {
    const ctx = await setup(t);
    const lock = writeLock(ctx, `${process.pid} ${procStart(process.pid)}`, { minutesAgo: 180 });

    const r = await ctx.run();

    assert.strictEqual(r.code, 0);
    assert.deepStrictEqual(ctx.requests, []);
    assert.strictEqual(fs.readFileSync(path.join(lock, 'pid'), 'utf8'), `${process.pid} ${procStart(process.pid)}\n`);
});

test('a reused PID (another start time) is not taken for the owner', async t => {
    const ctx = await setup(t);
    writeLock(ctx, `${process.pid} 1`);

    assert.strictEqual((await ctx.run()).code, 0);
    assert.ok(fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`)), 'taken over and installed');
    assertNoTraces(ctx);
});

test('a lock without an owner record is a run that is starting, unless it is older than 2 minutes', async t => {
    const ctx = await setup(t);
    const lock = writeLock(ctx, null);

    assert.strictEqual((await ctx.run()).code, 0);
    assert.deepStrictEqual(ctx.requests, [], 'busy');
    assert.ok(fs.existsSync(lock));

    writeLock(ctx, null, { minutesAgo: 5 });
    assert.strictEqual((await ctx.run()).code, 0);
    assert.ok(fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`)), 'taken over');
    assertNoTraces(ctx);
});

test('the lock is written with the PID and the start time, and released only if it is still ours', async t => {
    const ctx = await setup(t);
    const lock = path.join(ctx.work, 'state', 'updater.lock');
    // During the installation: the record of this run, then another run takes the lock over
    fs.writeFileSync(path.join(ctx.fake, 'on-run'),
        `cp "${lock}/pid" "${ctx.fake}/lock-record"; ls -a "${lock}" > "${ctx.fake}/lock-files"; echo "1 1" > "${lock}/pid"`);

    assert.strictEqual((await ctx.run()).code, 0);

    const [pid, startTime] = fs.readFileSync(path.join(ctx.fake, 'lock-record'), 'utf8').trim().split(' ');
    assert.match(pid, /^\d+$/);
    assert.match(startTime, /^\d+$/);
    assert.deepStrictEqual(readLines(path.join(ctx.fake, 'lock-files')), ['.', '..', 'pid'], 'no temporary file left');
    assert.strictEqual(fs.readFileSync(path.join(lock, 'pid'), 'utf8'), '1 1\n', 'the lock of the other run is kept');
});

test('temporary directories of killed runs are removed', async t => {
    const ctx = await setup(t);
    fs.mkdirSync(path.join(ctx.work, '.tmp.AbC123', 'package'), { recursive: true });
    writeLock(ctx, '999999');

    assert.strictEqual((await ctx.run()).code, 0);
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

test('--duid prints the DUID of each TV, keeps the image', async t => {
    const ctx = await setup(t);
    ctx.state.tvs[TV2] = {};

    const r = await ctx.run('--tv', TV2, '--duid');

    assert.strictEqual(r.code, 0, r.stderr);
    assert.strictEqual(r.stdout, `${TV1} DUID-127-0-0-1\n${TV2} DUID-127-0-0-2\n`);

    const calls = ctx.dockerCalls();
    assert.strictEqual(ctx.scriptRuns('duid.sh').length, 2);
    assert.strictEqual(ctx.sdkStarts().length, 1);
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
    assert.match(ctx.notifications()[0], /Update of TV 127\.0\.0\.1 to 12\.4\.0 failed \(installation failed\), see .*install-127\.0\.0\.1-/);
    assert.match(ctx.logEntries()[0], /^sys err 0x11100000 /);

    assert.strictEqual((await ctx.run(dsm(ctx), '--install-retry', '0')).code, 1, 'retried and failed again');
    assert.strictEqual(ctx.notifications().length, 1, 'no second notification for the same build');

    ctx.state.releases['jellyfin-tizen-v12.4'] = makeRelease(ctx.dir, 'tizen2');
    assert.strictEqual((await ctx.run(dsm(ctx))).code, 1);
    assert.strictEqual(ctx.notifications().length, 2, 'a new build failing notifies again');
});

test('a failed --reinstall: the TV is not up to date any more, and it notifies every time', async t => {
    const ctx = await setup(t);
    assert.strictEqual((await ctx.run()).code, 0);
    fs.writeFileSync(path.join(ctx.fake, `run-rc-${TV1}`), '1');

    // The app is uninstalled first, then the installation fails: the TV has no app
    assert.strictEqual((await ctx.run(dsm(ctx), '--reinstall')).code, 1);
    assert.ok(!fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`)), 'not marked as up to date');
    assert.strictEqual(ctx.notifications().length, 1);

    // A manual reinstall is usually run after a failure of this build: it notifies anyway
    assert.strictEqual((await ctx.run(dsm(ctx), '--reinstall')).code, 1);
    assert.strictEqual(ctx.notifications().length, 2);

    // The regular runs install the build again (after the retry delay), not "up to date"
    fs.rmSync(path.join(ctx.fake, `run-rc-${TV1}`));
    assert.strictEqual((await ctx.run(dsm(ctx))).code, 0);
    assert.ok(!ctx.log().at(-1).includes('up to date'), 'waits for the retry');
    ctx.reset();
    assert.strictEqual((await ctx.run(dsm(ctx), '--install-retry', '0')).code, 0);
    assert.ok(ctx.dockerCalls().some(c => c.includes('/scripts/install.sh') && c.includes(' -e REINSTALL=0 ')));
    assert.ok(fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`)));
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
    // Not through the image's entrypoint (the update loop): nsenter is the entrypoint
    assert.match(lines[0], /ARGS=run --rm --privileged --pid=host --network=none -e LEVEL -e TITLE -e MESSAGE --entrypoint nsenter sha256:self -t 1 -m -u -i -n -p -- \/bin\/sh -c /);
    assert.doesNotMatch(lines[0].split('ARGS=')[1], /installed on TV/, 'the message is passed in the environment, not as an argument');

    // The script ran "on the NAS" (the fake docker runs it like nsenter would) and reached the DSM tools
    const message = 'Jellyfin 12.4.0 installed on TV 127.0.0.1 (jellyfin-tizen-v12.4, tizen1)';
    assert.deepStrictEqual(ctx.notifications(), [`@administrators Jellyfin Tizen ${message}`]);
    assert.deepStrictEqual(ctx.logEntries(), [`sys info 0x11100000 Jellyfin Tizen: ${message}`]);
    assert.ok(!ctx.log().some(l => l.includes("Can't send a DSM notification")), ctx.log().join('\n'));
});

test('in the Docker image, a failing notification container is reported in the log', async t => {
    const ctx = await setup(t);
    // Another image: its entrypoint gets the arguments and fails, like the updater image without --entrypoint
    const r = await ctx.run({ env: { JELLYFIN_TIZEN_SELF_IMAGE: 'sha256:other' } });

    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(ctx.notifications(), []);
    assert.ok(ctx.log().some(l => l.includes("WARNING: Can't send a DSM notification through Docker")), ctx.log().join('\n'));
});

test('the container scripts can come from another directory (Docker image)', async t => {
    const ctx = await setup(t);
    const scripts = path.join(ctx.dir, 'scripts', 'container');
    const r = await ctx.run({ env: { JELLYFIN_TIZEN_CONTAINER_DIR: scripts } });

    assert.strictEqual(r.code, 0, r.stderr);
    assert.ok(ctx.dockerCalls().includes(`docker cp ${scripts}/. jellyfin-tizen-sdk:/tmp/jellyfin-tizen/scripts`));
});

// Stable releases (--channel release)

function stableRelease(dir, tizenId, { tag = 'v12.4.150', webVersion = '12.4.0' } = {}) {
    const release = makeRelease(dir, tizenId);
    release['build-info.env'] = release['build-info.env'].replace('WEB_VERSION=12.4.0', `WEB_VERSION=${webVersion}`) + `RELEASE_TAG=${tag}\n`;
    return release;
}

test('--channel release installs the latest stable release, not the newer build', async t => {
    const ctx = await setup(t);
    const stable = stableRelease(ctx.dir, 'tizen-stable');
    ctx.state.latest = { 'build-info.env': stable['build-info.env'] };
    ctx.state.releases['v12.4.150'] = stable;

    const r = await ctx.run('--channel', 'release');
    assert.strictEqual(r.code, 0, r.stderr);
    assert.strictEqual(fs.readFileSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`), 'utf8').trim(), 'websha:tizen-stable');
    assert.ok(ctx.requests.some(q => q.url === '/dl/v12.4.150/jellyfin-tizen.tar.gz'), 'the tarball of the release tag');
    assert.ok(!ctx.requests.some(q => q.url.startsWith('/dl/jellyfin-tizen-v12.4/')), 'the builds are not looked at');
});

test('--channel release waits for a release of the server version; no release at all is reported', async t => {
    const ctx = await setup(t);
    ctx.state.server = '12.5.0';
    ctx.state.latest = { 'build-info.env': stableRelease(ctx.dir, 'tizen-stable')['build-info.env'] };

    let r = await ctx.run('--channel', 'release');
    assert.strictEqual(r.code, 0, r.stderr);
    assert.ok(!fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`)));
    assert.ok(ctx.log().some(l => l.includes('The latest release v12.4.150 is for Jellyfin 12.4.0, the server has 12.5.0')), ctx.log().join('\n'));

    ctx.state.latest = undefined;
    r = await ctx.run('--channel', 'release');
    assert.strictEqual(r.code, 0, r.stderr);
    assert.ok(ctx.log().some(l => l.includes('No stable release in JampireX/jellyfin-tizen')));

    r = await ctx.run('--channel', 'nightly');
    assert.notStrictEqual(r.code, 0);
    assert.match(r.stderr, /Invalid --channel/);
});

// Wake-on-LAN (--wake)

const MAC = 'aa:bb:cc:dd:ee:01';

// A TV paired with the updater (its token) whose MAC address the NAS knows (ARP table)
async function pairedTv(ctx) {
    fs.writeFileSync(path.join(ctx.fake, 'tv-token'), '12345678');
    fs.writeFileSync(path.join(ctx.fake, 'allow-pair'), '');
    fs.writeFileSync(path.join(ctx.fake, 'arp'),
        'IP address       HW type     Flags       HW address            Mask     Device\n'
        + `${TV1}        0x1         0x2         ${MAC.toUpperCase()}     *        eth0\n`);
    ctx.state.tvs[TV1].mac = MAC;
    const r = await ctx.run('--pair-tv');
    assert.strictEqual(r.code, 0, r.stderr);
    assert.match(r.stdout, new RegExp(`TV ${TV1} paired: .*\\(MAC ${MAC}\\)`));
    assert.strictEqual(fs.readFileSync(path.join(ctx.work, 'state', `tv-${TV1}.token`), 'utf8').trim(), '12345678');
    assert.strictEqual(fs.statSync(path.join(ctx.work, 'state', `tv-${TV1}.token`)).mode & 0o777, 0o600);
    assert.strictEqual(fs.readFileSync(path.join(ctx.work, 'state', `tv-${TV1}.mac`), 'utf8').trim(), MAC);
}

test('--pair-tv: a TV that refuses (or is off) is reported, nothing is saved', async t => {
    const ctx = await setup(t);
    const r = await ctx.run('--pair-tv');
    assert.notStrictEqual(r.code, 0);
    assert.match(r.stdout + r.stderr, /refused the updater: allow it on the TV/);
    assert.ok(!fs.existsSync(path.join(ctx.work, 'state', `tv-${TV1}.token`)));
});

test('--wake: a TV that is off gets the update within the hours, then it is turned off again', async t => {
    const ctx = await setup(t);
    await pairedTv(ctx);
    ctx.state.tvs[TV1].off = true;

    const r = await ctx.run('--wake', '0-24');
    assert.strictEqual(r.code, 0, r.stderr);

    // The magic packet: 6 x FF, 16 x the MAC address, as a broadcast
    const packet = readLines(path.join(ctx.fake, 'wol.log'))[0];
    assert.strictEqual(packet, 'ff'.repeat(6) + MAC.replace(/:/g, '').repeat(16));
    assert.ok(readLines(path.join(ctx.fake, 'socat.log')).some(l => l.includes('UDP-DATAGRAM:255.255.255.255:9,broadcast')));

    assert.strictEqual(fs.readFileSync(path.join(ctx.work, 'state', `tv-${TV1}.installed`), 'utf8').trim(), 'websha:tizen1');
    assert.strictEqual(ctx.state.tvs[TV1].wakes, 1);
    assert.strictEqual(ctx.state.tvs[TV1].powerOffs, 1, 'turned off again');
    assert.ok(ctx.state.tvs[TV1].off);
    const log = ctx.log();
    assert.ok(log.some(l => l.includes(`TV ${TV1}: off, waking it up for the update`)), log.join('\n'));
    assert.ok(log.some(l => l.includes(`TV ${TV1}: turned off again after the update`)));
    assertNoTraces(ctx);
});

test('--wake: also a TV that opened Jellyfin by itself; turned off even if the installation fails', async t => {
    const ctx = await setup(t);
    await pairedTv(ctx);
    Object.assign(ctx.state.tvs[TV1], { off: true, visible: true });
    fs.writeFileSync(path.join(ctx.fake, `run-rc-${TV1}`), '1');

    const r = await ctx.run('--wake', '0-24');
    assert.strictEqual(r.code, 1);
    assert.strictEqual(ctx.scriptRuns('install.sh').length, 1, 'installed though Jellyfin is on the screen');
    assert.strictEqual(ctx.state.tvs[TV1].powerOffs, 1, 'turned off after the failure');
});

test('--wake: not outside the hours, not without pairing or MAC, once per build and night', async t => {
    const ctx = await setup(t);
    ctx.state.tvs[TV1].off = true;
    const hour = new Date().getHours();

    // Not paired
    let r = await ctx.run('--wake', '0-24');
    assert.strictEqual(r.code, 0, r.stderr);
    assert.ok(ctx.log().some(l => l.includes("can't be woken: its MAC address is unknown")), ctx.log().join('\n'));
    r = await ctx.run('--wake', '0-24', '--tv-mac', `${TV1}=${MAC}`);
    assert.ok(ctx.log().some(l => l.includes("can't be woken: the updater can't turn it off again: run 'updater --pair-tv'")));

    await pairedTv(ctx);
    ctx.state.tvs[TV1].off = true;
    r = await ctx.run('--wake', `${(hour + 1) % 24}-${(hour + 2) % 24}`);
    assert.ok(ctx.log().some(l => l.includes('(Wake-on-LAN at ')), ctx.log().join('\n'));
    assert.ok(!fs.existsSync(path.join(ctx.fake, 'wol.log')), 'not woken outside the hours');

    // It doesn't come up: reported, tried once this night
    fs.writeFileSync(path.join(ctx.fake, 'no-wake'), '');
    r = await ctx.run('--wake', '0-24');
    assert.strictEqual(r.code, 0, r.stderr);
    assert.ok(ctx.log().some(l => l.includes("didn't come up after Wake-on-LAN")));
    const packets = readLines(path.join(ctx.fake, 'wol.log')).length;
    r = await ctx.run('--wake', '0-24');
    assert.strictEqual(readLines(path.join(ctx.fake, 'wol.log')).length, packets, 'not again for this build tonight');
    assert.ok(ctx.log().some(l => l.includes('(already woken for it tonight)')));

    r = await ctx.run('--wake', '25-3');
    assert.match(r.stderr, /Invalid --wake/);
});

test('--wake-test: turns the TV off, wakes it, turns it off again', async t => {
    const ctx = await setup(t);
    await pairedTv(ctx);

    const r = await ctx.run('--wake-test');
    assert.strictEqual(r.code, 0, r.stderr);
    assert.match(r.stdout, /woken up, ready for installations/);
    assert.strictEqual(ctx.state.tvs[TV1].powerOffs, 2);
    assert.strictEqual(ctx.state.tvs[TV1].wakes, 1);
    assert.ok(ctx.state.tvs[TV1].off);
});
