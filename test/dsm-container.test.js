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

    // Fake Tizen CLI: `security-profiles add` records its arguments one per line and writes .pwd files next to
    // the keystores (like the real CLI); `package -s` without such a profile fails like the real password prompt
    fakeBin(bin, 'tizen', `
echo "tizen $*" >> "${calls}"
case "$1" in
    security-profiles)
        printf '%s\\n' "$@" > "${dir}/profile-args"
        a="$6"; d="\${10}"
        [ ! -f "${dir}/profile-fails" ] || { echo "cli error: wrong password $8" >> "$CLI_LOG"; exit 1; }
        touch "$a.pwd" "$d.pwd" && ls "$(dirname "$a")" > "${dir}/keys-files" && echo "$(dirname "$a")" > "${dir}/keys-dir" ;;
    package)
        case " $* " in *" -s "*) [ -f "${dir}/profile-args" ] || { echo "Author password: "; echo "prompt failed $AUTHOR_PASSWORD" >> "$CLI_LOG"; exit 1; } ;; esac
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
        CLI_LOG: path.join(dir, 'cli.log'),
        USE_CUSTOM_CERT: certs ? '1' : '0'
    };

    return { dir, pkg, calls, env, certsDir };
}

test('signs with the sample certificate and installs', async t => {
    const s = setup(t);
    const r = await run('bash', [SCRIPT], { env: s.env });

    assert.strictEqual(r.code, 0, r.stderr);
    assert.match(r.stdout, /Installed AprZAARz4r\.Jellyfin/);
    assert.ok(!readLines(s.calls).some(c => c.startsWith('tizen security-profiles')), 'no custom profile');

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

test('custom certificate: the CLI creates the profile from writable copies of the keystores', async t => {
    const s = setup(t, { certs: true });
    const author = 'a&b"<c> $x `y`';
    const distributor = "p'q";

    fs.chmodSync(s.certsDir, 0o555); // mounted read-only in the container
    const r = await run('bash', [SCRIPT], { env: { ...s.env, AUTHOR_PASSWORD: author, DISTRIBUTOR_PASSWORD: distributor } });
    fs.chmodSync(s.certsDir, 0o755);

    assert.strictEqual(r.code, 0, r.stderr);

    const keys = readLines(path.join(s.dir, 'keys-dir'))[0];
    assert.notStrictEqual(keys, s.certsDir, 'not the read-only directory');
    assert.deepStrictEqual(fs.readFileSync(path.join(s.dir, 'profile-args'), 'utf8').split('\n').slice(0, -1), [
        'security-profiles', 'add', '-n', 'jellyfin',
        '-a', `${keys}/author.p12`, '-p', author,
        '-d', `${keys}/distributor.p12`, '-dp', distributor
    ], 'each password is passed intact as one argument');
    assert.deepStrictEqual(readLines(path.join(s.dir, 'keys-files')),
        ['author.p12', 'author.p12.pwd', 'distributor.p12', 'distributor.p12.pwd']);

    const calls = readLines(s.calls);
    assert.ok(calls.some(c => c.startsWith('tizen package -t wgt -s jellyfin -o ')));
    assert.ok(calls.indexOf(calls.find(c => c.startsWith('tizen security-profiles'))) < calls.indexOf(calls.find(c => c.startsWith('tizen package'))));
    assert.ok(!fs.existsSync(keys), 'keystore copies are removed');
});

test('a failed profile shows the CLI log without the passwords', async t => {
    const s = setup(t, { certs: true });
    fs.writeFileSync(path.join(s.dir, 'profile-fails'), '');

    const r = await run('bash', [SCRIPT], { env: { ...s.env, AUTHOR_PASSWORD: 'S3cret-a', DISTRIBUTOR_PASSWORD: 'S3cret-d' } });

    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /Can't create the signing profile/);
    assert.match(r.stderr, /cli\.log \(last 40 lines\)/);
    assert.match(r.stderr, /cli error: wrong password \*\*\*/);
    assert.doesNotMatch(r.stderr + r.stdout, /S3cret/);
    assert.ok(!readLines(s.calls).some(c => c.startsWith('tizen package')), 'no packaging');
});

test('a failed packaging shows the CLI log', async t => {
    const s = setup(t, { certs: true });
    // A package with -s but no profile behaves like the real password prompt failure
    const fake = path.join(s.dir, 'bin', 'tizen');
    fs.writeFileSync(fake, fs.readFileSync(fake, 'utf8').replace('printf', 'true || printf'));

    const r = await run('bash', [SCRIPT], { env: { ...s.env, AUTHOR_PASSWORD: 'S3cret-a', DISTRIBUTOR_PASSWORD: 'x' } });

    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /Packaging failed/);
    assert.match(r.stderr, /prompt failed \*\*\*/);
    assert.doesNotMatch(r.stderr + r.stdout, /S3cret/);
    assert.ok(!readLines(s.calls).some(c => c.startsWith('tizen install')), 'no install attempt');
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
