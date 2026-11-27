// Tests for tools/dsm/container/install.sh (runs inside the Tizen SDK container) with fake `tizen` and `sdb`
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { fakeBin, readLines, ROOT, run, tmpDir } from './helpers/shell.js';

const SCRIPT = path.join(ROOT, 'tools/dsm/container/install.sh');
const CONFIG = '<widget version="12.4.0"><tizen:application id="AprZAARz4r.Jellyfin" package="AprZAARz4r" required_version="2.3"/></widget>';
const INSTALL_OK = 'app_id[AprZAARz4r.Jellyfin] install completed\nInstalled the package: Id(AprZAARz4r.Jellyfin)\nTizen application is successfully installed.';

function setup(t, { devices, installOutput = INSTALL_OK, certs = false, certFiles = ['author.p12', 'distributor.p12'], deviceProfile = false } = {}) {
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
        for (const file of certFiles) fs.writeFileSync(path.join(certsDir, file), file[0]);
        if (deviceProfile) fs.writeFileSync(path.join(certsDir, 'device-profile.xml'), '<p/>');
    }

    fs.writeFileSync(path.join(dir, 'install-output'), installOutput);
    fs.writeFileSync(path.join(dir, 'devices'), devices ?? 'List of devices attached\n192.168.1.50:26101     device          UE65TEST\n');

    // Fake Tizen CLI: `package -s jellyfin` needs the profile in profiles.xml (else fails like the real password
    // prompt); fake/package-fails makes packaging fail with a CLI log line containing the password
    fakeBin(bin, 'tizen', `
echo "tizen $*" >> "${calls}"
case "$1" in
    package)
        case " $* " in *" -s jellyfin "*) grep -q 'name="jellyfin"' "$PROFILES_FILE" 2>/dev/null || { echo "Author password: "; exit 1; } ;; esac
        [ ! -f "${dir}/package-fails" ] || { echo "Invaild password $AUTHOR_PASSWORD" >> "$CLI_LOG"; exit 1; }
        while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift 2 ;; --) src="$2"; shift 2 ;; *) shift ;; esac; done
        ls "$src" > "${dir}/signed-files"
        touch "$src/author-signature.xml"
        echo wgt > "$out/Jellyfin.wgt" ;;
    install) [ ! -f "${dir}/install-hangs" ] || exec sleep 30; cat "${dir}/install-output" ;;
    uninstall) [ ! -f "${dir}/installed" ] && echo "The package is not exist." || printf 'app_id[%s] uninstall completed\\n' "$3" ;;
esac`);
    fakeBin(bin, 'sdb', `
echo "sdb $*" >> "${calls}"
[ "$1" != connect ] || [ ! -f "${dir}/connect-hangs" ] || exec sleep 30
[ "$1" != -s ] || [ "$3" != push ] || [ ! -f "${dir}/push-fails" ] || { echo "error: failed to close: Permission denied" >&2; exit 1; }
[ "$1" != devices ] || cat "${dir}/devices"`);

    const env = {
        PATH: `${bin}:${process.env.PATH}`,
        TV_IP: '192.168.1.50',
        PACKAGE_DIR: pkg,
        OUT_DIR: path.join(dir, 'out'),
        CERTS_DIR: certsDir,
        CLI_LOG: path.join(dir, 'cli.log'),
        PROFILES_FILE: path.join(dir, 'profile', 'profiles.xml'),
        USE_CUSTOM_CERT: certs ? '1' : '0'
    };

    return { dir, pkg, calls, env, certsDir, profiles: env.PROFILES_FILE };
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

// Tizen's own profile password encryption, as the CLI decrypts it
function decryptTizenPassword(value) {
    const decipher = crypto.createDecipheriv('des-ede3', Buffer.from('KYANINYLhijklmnopqrstuvw'), null);
    return Buffer.concat([decipher.update(Buffer.from(value, 'base64')), decipher.final()]).toString();
}

function profileItems(file) {
    return [...fs.readFileSync(file, 'utf8').matchAll(/<profileitem ca="" distributor="(\d)" key="([^"]*)" password="([^"]*)" rootca=""\/>/g)]
        .map(([, distributor, key, password]) => ({ distributor, key, password }));
}

test('Tizen password encryption matches the image profile', () => {
    // vitalets/tizen-webos-sdk ships these in its working default profile
    assert.strictEqual(decryptTizenPassword('eF0GFnArm/35qusNw7gjmQ=='), 'developer');
    assert.strictEqual(decryptTizenPassword('Vy63flx5JBMc5GA4iEf8oFy+8aKE7FX/+arrDcO4I5k='), 'tizenpkcs12passfordsigner');
    assert.strictEqual(decryptTizenPassword('xmEcrXPl1ss='), '');
});

test('custom certificate: profile with the passwords in the Tizen CLI format', async t => {
    const s = setup(t, { certs: true });
    const author = 'a&b"<c> $x `y` \\ é';
    const distributor = "p'q=";

    const r = await run('bash', [SCRIPT], { env: { ...s.env, AUTHOR_PASSWORD: author, DISTRIBUTOR_PASSWORD: distributor } });
    assert.strictEqual(r.code, 0, r.stderr);

    const xml = fs.readFileSync(s.profiles, 'utf8');
    assert.match(xml, /<profiles active="jellyfin" version="3\.1">\n<profile name="jellyfin">/);
    const items = profileItems(s.profiles);
    assert.deepStrictEqual(items.map(i => [i.distributor, i.key]),
        [['0', `${s.certsDir}/author.p12`], ['1', `${s.certsDir}/distributor.p12`], ['2', '']]);
    assert.deepStrictEqual(items.map(i => decryptTizenPassword(i.password)), [author, distributor, '']);
    assert.ok(items.every(i => /^[A-Za-z0-9+/=]+$/.test(i.password)), 'XML-safe');
    assert.ok(!xml.includes(author) && !xml.includes(distributor), 'no plain passwords');

    const calls = readLines(s.calls);
    assert.ok(calls.some(c => c.startsWith('tizen package -t wgt -s jellyfin -o ')));
    assert.ok(!calls.some(c => c.startsWith('tizen security-profiles')), 'the buggy headless command is not used');
});

// A real PKCS#12 keystore made with OpenSSL
async function makeKeystore(dir, name, password) {
    const key = path.join(dir, `${name}.key`);
    const crt = path.join(dir, `${name}.crt`);
    const p12 = path.join(dir, `${name}.p12`);
    assert.strictEqual((await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=t', '-days', '1', '-keyout', key, '-out', crt])).code, 0);
    assert.strictEqual((await run('openssl', ['pkcs12', '-export', '-in', crt, '-inkey', key, '-out', p12, '-passout', 'env:P'], { env: { P: password } })).code, 0);
    fs.rmSync(key);
    fs.rmSync(crt);
}

test('a password that does not open the keystore fails before packaging', async t => {
    const s = setup(t, { certs: true });
    await makeKeystore(s.certsDir, 'author', 'Right-Pass1');
    await makeKeystore(s.certsDir, 'distributor', 'Right-Pass1');

    let r = await run('bash', [SCRIPT], { env: { ...s.env, AUTHOR_PASSWORD: 'Wrong-Pass1', DISTRIBUTOR_PASSWORD: 'Right-Pass1' } });
    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /The password from passwords\.env doesn't open author\.p12/);
    assert.doesNotMatch(r.stderr + r.stdout, /Wrong-Pass1|Right-Pass1/);
    assert.ok(!readLines(s.calls).some(c => c.startsWith('tizen package')), 'no packaging');

    r = await run('bash', [SCRIPT], { env: { ...s.env, AUTHOR_PASSWORD: 'Right-Pass1', DISTRIBUTOR_PASSWORD: 'Right-Pass1' } });
    assert.strictEqual(r.code, 0, r.stderr);
});

test('certificate files missing in the container: a clear error (CERTS_DIR outside WORK_DIR in Docker mode)', async t => {
    const s = setup(t, { certs: true, certFiles: ['distributor.p12'] });
    const r = await run('bash', [SCRIPT], { env: { ...s.env, AUTHOR_PASSWORD: 'x' } });

    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, new RegExp(`author\\.p12 not found in ${s.certsDir}: is CERTS_DIR under WORK_DIR in Docker mode\\?`));
    assert.ok(!readLines(s.calls).some(c => c.startsWith('tizen package')), 'no packaging');
});

test('a TV that stops answering: the sdb and Tizen CLI calls have time limits', async t => {
    // sdb connect hangs: given up, the TV is not connected
    let s = setup(t, { devices: 'List of devices attached\n' });
    fs.writeFileSync(path.join(s.dir, 'connect-hangs'), '');
    let begin = Date.now();
    let r = await run('bash', [SCRIPT], { env: { ...s.env, SDB_TIMEOUT: '1' } });
    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /Can't connect to the TV/);
    assert.ok(Date.now() - begin < 15000, 'not waiting for the hang');

    // tizen install hangs
    s = setup(t);
    fs.writeFileSync(path.join(s.dir, 'install-hangs'), '');
    begin = Date.now();
    r = await run('bash', [SCRIPT], { env: { ...s.env, TIZEN_TIMEOUT: '1' } });
    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /Installation timed out/);
    assert.ok(Date.now() - begin < 15000, 'not waiting for the hang');
    assert.ok(readLines(s.calls).includes('sdb disconnect 192.168.1.50'));
});

test('a failed packaging shows the CLI log without the passwords', async t => {
    const s = setup(t, { certs: true });
    fs.writeFileSync(path.join(s.dir, 'package-fails'), '');

    const r = await run('bash', [SCRIPT], { env: { ...s.env, AUTHOR_PASSWORD: 'S3cret-a', DISTRIBUTOR_PASSWORD: 'x' } });

    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /Packaging failed/);
    assert.match(r.stderr, /cli\.log \(last 40 lines\)/);
    assert.match(r.stderr, /Invaild password \*\*\*/);
    assert.doesNotMatch(r.stderr + r.stdout, /S3cret/);
    assert.ok(!readLines(s.calls).some(c => c.startsWith('tizen install')), 'no install attempt');
});

test('pushes device-profile.xml (install permit) as a file, best effort', async t => {
    let s = setup(t, { certs: true, deviceProfile: true });
    let r = await run('bash', [SCRIPT], { env: { ...s.env, AUTHOR_PASSWORD: 'x' } });

    assert.strictEqual(r.code, 0, r.stderr);
    assert.ok(readLines(s.calls).includes(`sdb -s 192.168.1.50:26101 push ${s.env.CERTS_DIR}/device-profile.xml /home/developer/device-profile.xml`));
    assert.match(r.stdout, /Pushed device-profile\.xml/);

    // A TV that doesn't allow writing it: the installation goes on
    s = setup(t, { certs: true, deviceProfile: true });
    fs.writeFileSync(path.join(s.dir, 'push-fails'), '');
    r = await run('bash', [SCRIPT], { env: { ...s.env, AUTHOR_PASSWORD: 'x' } });

    assert.strictEqual(r.code, 0, r.stderr);
    assert.match(r.stdout, /device-profile\.xml not pushed \(not needed on newer TVs\)/);
    assert.doesNotMatch(r.stdout + r.stderr, /Permission denied/);
    assert.ok(readLines(s.calls).includes('tizen install -n Jellyfin.wgt -t UE65TEST'));
});

test('reinstall: uninstalls by the application id first', async t => {
    const s = setup(t);
    fs.writeFileSync(path.join(s.dir, 'installed'), '');
    const r = await run('bash', [SCRIPT], { env: { ...s.env, REINSTALL: '1' } });

    assert.strictEqual(r.code, 0, r.stderr);
    const calls = readLines(s.calls);
    // TVs take the application id: with the package id (AprZAARz4r) they answer "The package is not exist"
    const uninstall = calls.indexOf('tizen uninstall -p AprZAARz4r.Jellyfin -t UE65TEST');
    assert.ok(uninstall !== -1, calls.join('\n'));
    assert.ok(uninstall < calls.indexOf('tizen install -n Jellyfin.wgt -t UE65TEST'));
    assert.match(r.stdout, /Uninstalled AprZAARz4r\.Jellyfin/);
});

test('reinstall when the app is not installed goes on', async t => {
    const s = setup(t);
    const r = await run('bash', [SCRIPT], { env: { ...s.env, REINSTALL: '1' } });

    assert.strictEqual(r.code, 0, r.stderr);
    assert.match(r.stdout, /Not uninstalled \(not installed\?\): The package is not exist\./);
    assert.match(r.stdout, /Installed AprZAARz4r\.Jellyfin/);
});

test('fails on a certificate error even if the CLI exits with 0', async t => {
    const s = setup(t, { installOutput: 'install failed[118, -12], reason: Check certificate error : :Invalid certificate chain' });
    const r = await run('bash', [SCRIPT], { env: s.env });

    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /Installation failed/);
    assert.match(r.stderr, /HINT: Certificate problem/);
});

test('another certificate on the TV: hint to reinstall or delete the app', async t => {
    const s = setup(t, { installOutput: 'app_id[AprZAARz4r.Jellyfin] install failed[118, -11], reason: Author certificate not match :' });
    const r = await run('bash', [SCRIPT], { env: s.env });

    assert.strictEqual(r.code, 1);
    assert.match(r.stderr, /HINT: The TV has Jellyfin signed by another certificate/);
    assert.match(r.stderr, /--reinstall, or delete Jellyfin on the TV/);
    assert.doesNotMatch(r.stderr, /DUID/, 'not the generic certificate hint');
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
    const s = setupDuid(t, { output: '\nmodel: X\nDUID: "abc-12#3defg"\n' });
    const r = await run('bash', [DUID_SCRIPT], { env: s.env });
    assert.strictEqual(r.code, 0, r.stderr);
    assert.strictEqual(r.stdout, 'ABC-12#3DEFG\n');
});

test('duid: a one-word message of sdb or the TV is not taken for a DUID', async t => {
    for (const output of ['closed\n', 'error\n', 'PERMISSIONDENIED\n', 'A1B2C3\n']) {
        const s = setupDuid(t, { output });
        const r = await run('bash', [DUID_SCRIPT], { env: s.env });
        assert.strictEqual(r.code, 1, output);
        assert.match(r.stderr, /Can't read the DUID/);
        assert.strictEqual(r.stdout, '');
    }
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
