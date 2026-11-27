// Tests for tools/dsm/container/install.sh (runs inside the Tizen SDK container) with fake `tizen` and `sdb`
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { fakeBin, readLines, ROOT, run, tmpDir } from './helpers/shell.js';

const SCRIPT = path.join(ROOT, 'tools/dsm/container/install.sh');
const CONFIG = '<widget version="12.4.0"><tizen:application id="AprZAARz4r.Jellyfin" package="AprZAARz4r" required_version="2.3"/></widget>';
const INSTALL_OK = 'app_id[AprZAARz4r.Jellyfin] install completed\nInstalled the package: Id(AprZAARz4r.Jellyfin)\nTizen application is successfully installed.';

function setup(t, { devices, installOutput = INSTALL_OK, certs = false, deviceProfile = false } = {}) {
    const dir = tmpDir(t);
    const bin = path.join(dir, 'bin');
    const calls = path.join(dir, 'calls.log');
    const pkg = path.join(dir, 'package');
    const certsDir = path.join(dir, 'certs');

    fs.mkdirSync(path.join(pkg, 'www'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'config.xml'), CONFIG);
    fs.writeFileSync(path.join(pkg, 'www', 'index.html'), 'x');

    if (certs) {
        fs.mkdirSync(certsDir);
        fs.writeFileSync(path.join(certsDir, 'author.p12'), 'a');
        fs.writeFileSync(path.join(certsDir, 'distributor.p12'), 'd');
        if (deviceProfile) fs.writeFileSync(path.join(certsDir, 'device-profile.xml'), '<p/>');
    }

    fs.writeFileSync(path.join(dir, 'install-output'), installOutput);
    fs.writeFileSync(path.join(dir, 'devices'), devices ?? 'List of devices attached\n192.168.1.50:26101     device          UE65TEST\n');

    fakeBin(bin, 'tizen', `
echo "tizen $*" >> "${calls}"
case "$1" in
    package)
        while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2 ;; --) src="$2"; shift 2 ;; *) shift ;; esac; done
        ls "$src" > "${dir}/signed-files"
        touch "$src/author-signature.xml"
        echo wgt > "$out/Jellyfin.wgt" ;;
    install) cat "${dir}/install-output" ;;
esac`);
    fakeBin(bin, 'sdb', `
echo "sdb $*" >> "${calls}"
[ "$1" != devices ] || cat "${dir}/devices"`);

    const env = {
        PATH: `${bin}:${process.env.PATH}`,
        TV_IP: '192.168.1.50',
        PACKAGE_DIR: pkg,
        OUT_DIR: path.join(dir, 'out'),
        CERTS_DIR: certsDir,
        PROFILES_FILE: path.join(dir, 'profile', 'profiles.xml'),
        USE_CUSTOM_CERT: certs ? '1' : '0'
    };

    return { dir, pkg, calls, env, profiles: env.PROFILES_FILE };
}

test('signs with the sample certificate and installs', async t => {
    const s = setup(t);
    const r = await run('bash', [SCRIPT], { env: s.env });

    assert.strictEqual(r.code, 0, r.stderr);
    assert.match(r.stdout, /Installed AprZAARz4r\.Jellyfin/);
    assert.ok(!fs.existsSync(s.profiles), 'no custom profile');

    const calls = readLines(s.calls);
    assert.ok(calls.some(c => /^tizen package -t wgt -o \S+ -- /.test(c)), 'package without -s');
    assert.ok(calls.includes('sdb connect 192.168.1.50'));
    assert.ok(calls.includes('tizen install -n Jellyfin.wgt -t UE65TEST'));
    assert.ok(calls.includes('sdb disconnect 192.168.1.50'));
});

test('signs a copy: the mounted package is not modified', async t => {
    const s = setup(t);
    const r = await run('bash', [SCRIPT], { env: s.env });

    assert.strictEqual(r.code, 0, r.stderr);
    assert.deepStrictEqual(fs.readdirSync(s.pkg).sort(), ['config.xml', 'www']);
    assert.deepStrictEqual(readLines(path.join(s.dir, 'signed-files')), ['config.xml', 'www']);
});

test('custom certificate: profile with XML-escaped passwords', async t => {
    const s = setup(t, { certs: true });
    const r = await run('bash', [SCRIPT], {
        env: { ...s.env, AUTHOR_PASSWORD: 'a&b"<c>', DISTRIBUTOR_PASSWORD: 'p\'q' }
    });

    assert.strictEqual(r.code, 0, r.stderr);

    const xml = fs.readFileSync(s.profiles, 'utf8');
    assert.match(xml, /<profiles active="custom"/);
    assert.ok(xml.includes(`key="${s.env.CERTS_DIR}/author.p12" password="a&amp;b&quot;&lt;c&gt;"`), xml);
    assert.ok(xml.includes(`key="${s.env.CERTS_DIR}/distributor.p12" password="p'q"`), xml);
    assert.ok(readLines(s.calls).some(c => c.startsWith('tizen package -t wgt -s custom ')));
});

test('pushes device-profile.xml (install permit)', async t => {
    const s = setup(t, { certs: true, deviceProfile: true });
    const r = await run('bash', [SCRIPT], { env: { ...s.env, AUTHOR_PASSWORD: 'x' } });

    assert.strictEqual(r.code, 0, r.stderr);
    assert.ok(readLines(s.calls).includes(`sdb -s 192.168.1.50:26101 push ${s.env.CERTS_DIR}/device-profile.xml /home/developer`));
});

test('reinstall: uninstalls the package first', async t => {
    const s = setup(t);
    const r = await run('bash', [SCRIPT], { env: { ...s.env, REINSTALL: '1' } });

    assert.strictEqual(r.code, 0, r.stderr);
    const calls = readLines(s.calls);
    const uninstall = calls.indexOf('tizen uninstall -p AprZAARz4r -t UE65TEST');
    assert.ok(uninstall !== -1, calls.join('\n'));
    assert.ok(uninstall < calls.indexOf('tizen install -n Jellyfin.wgt -t UE65TEST'));
});

test('fails on a certificate error even if the CLI exits with 0', async t => {
    const s = setup(t, { installOutput: 'install failed[118, -12], reason: Check certificate error : :Invalid certificate chain' });
    const r = await run('bash', [SCRIPT], { env: s.env });

    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /Installation failed/);
    assert.match(r.stderr, /HINT: Certificate problem/);
});

test('fails if the installation result is unknown', async t => {
    const s = setup(t, { installOutput: 'something unexpected' });
    const r = await run('bash', [SCRIPT], { env: s.env });

    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /Installation result is unknown/);
});

test('fails if the TV is not connected', async t => {
    for (const devices of ['List of devices attached\n', 'List of devices attached\n192.168.1.50:26101 offline UE65TEST\n']) {
        const s = setup(t, { devices });
        const r = await run('bash', [SCRIPT], { env: s.env });

        assert.strictEqual(r.code, 1);
        assert.match(r.stderr, /Can't connect to the TV/);
        assert.ok(!readLines(s.calls).some(c => c.startsWith('tizen install')), 'no install attempt');
    }
});

test('does not match another TV with a longer IP', async t => {
    const s = setup(t, { devices: 'List of devices attached\n192.168.1.5:26101 device OTHER\n192.168.1.50:26101 device UE65TEST\n' });
    s.env.TV_IP = '192.168.1.5';
    fs.writeFileSync(path.join(s.dir, 'devices'), 'List of devices attached\n192.168.1.50:26101 device UE65TEST\n');
    const r = await run('bash', [SCRIPT], { env: s.env });

    assert.strictEqual(r.code, 1, 'TV 192.168.1.5 is not connected');
});

// container/duid.sh

const DUID_SCRIPT = path.join(ROOT, 'tools/dsm/container/duid.sh');

function setupDuid(t, { capability = 'secure_protocol:enabled\r\nproduct_version:2.0\r\n', output = 'ABCDEF123456\r\n', devices } = {}) {
    const dir = tmpDir(t);
    const bin = path.join(dir, 'bin');
    const calls = path.join(dir, 'calls.log');

    fs.writeFileSync(path.join(dir, 'capability'), capability);
    fs.writeFileSync(path.join(dir, 'output'), output);
    fs.writeFileSync(path.join(dir, 'devices'), devices ?? 'List of devices attached\n192.168.1.50:26101     device          UE65TEST\n');

    fakeBin(bin, 'sdb', `
echo "sdb $*" >> "${calls}"
case "$1" in
    devices) cat "${dir}/devices" ;;
    -s) case "$3" in capability) cat "${dir}/capability" ;; shell) cat "${dir}/output" ;; esac ;;
esac`);

    return { calls, env: { PATH: `${bin}:${process.env.PATH}`, TV_IP: '192.168.1.50' } };
}

test('duid: secure protocol uses `0 getduid` and prints the DUID', async t => {
    const s = setupDuid(t);
    const r = await run('bash', [DUID_SCRIPT], { env: s.env });

    assert.strictEqual(r.code, 0, r.stderr);
    assert.strictEqual(r.stdout, 'ABCDEF123456\n');
    const calls = readLines(s.calls);
    assert.ok(calls.includes('sdb -s 192.168.1.50:26101 capability'));
    assert.ok(calls.includes('sdb -s 192.168.1.50:26101 shell 0 getduid'));
    assert.ok(calls.includes('sdb disconnect 192.168.1.50'));
});

test('duid: command follows the capabilities, like the Certificate Manager', async t => {
    for (const [capability, command] of [
        ['secure_protocol:enabled\nproduct_version:1.0\n', '0 getduidgadget'],
        ['secure_protocol:disabled\n', '/opt/etc/duid-gadget 2.0 2> /dev/null'],
        ['', '/opt/etc/duid-gadget 2.0 2> /dev/null']
    ]) {
        const s = setupDuid(t, { capability });
        const r = await run('bash', [DUID_SCRIPT], { env: s.env });
        assert.strictEqual(r.code, 0, r.stderr);
        assert.ok(readLines(s.calls).includes(`sdb -s 192.168.1.50:26101 shell ${command}`), capability);
    }
});

test('duid: parses a `duid:` line and normalizes the value', async t => {
    const s = setupDuid(t, { output: '\nmodel: X\nDUID: "abc-12#3"\n' });
    const r = await run('bash', [DUID_SCRIPT], { env: s.env });
    assert.strictEqual(r.code, 0, r.stderr);
    assert.strictEqual(r.stdout, 'ABC-12#3\n');
});

test('duid: fails on garbage or a disconnected TV', async t => {
    let s = setupDuid(t, { output: 'command not found: x y\n' });
    let r = await run('bash', [DUID_SCRIPT], { env: s.env });
    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /Can't read the DUID/);
    assert.strictEqual(r.stdout, '');

    s = setupDuid(t, { devices: 'List of devices attached\n' });
    r = await run('bash', [DUID_SCRIPT], { env: s.env });
    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /Can't connect to the TV/);
});
