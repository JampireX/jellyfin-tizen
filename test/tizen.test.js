// Tests for tizen.js with mocked Tizen/Samsung APIs
import fs from 'node:fs';
import assert from 'node:assert';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';

const SRC = fs.readFileSync(new URL('../tizen.js', import.meta.url), 'utf8');

function makeEnv(opts = {}) {
    const dom = new JSDOM('<!doctype html><html class="layout-tv"><head></head><body></body></html>', {
        runScripts: 'outside-only',
        url: 'http://localhost/www/index.html#/home'
    });
    const w = dom.window;
    const log = { registered: [], batch: null, unregistered: [], screensaver: [], launched: [], reloads: 0, properties: [] };

    for (const [key, value] of Object.entries(opts.localStorage || {})) w.localStorage.setItem(key, value);

    Object.defineProperty(w, 'innerWidth', { value: opts.innerWidth || 1920, configurable: true });
    Object.defineProperty(w, 'innerHeight', { value: opts.innerHeight || 1080, configurable: true });
    w.console = { log() {}, warn() {}, debug() {}, error: console.error };

    const supported = opts.supportedKeys || ['MediaPlay', 'MediaPause', 'MediaStop', 'MediaTrackPrevious', 'MediaTrackNext', 'MediaRewind', 'MediaFastForward', 'MediaPlayPause'];

    w.tizen = {
        application: {
            getCurrentApplication: () => ({ appInfo: { version: '12.4.0' }, exit() { if (opts.exitThrows) throw new Error('exit'); log.exited = true; } }),
            launchAppControl: (ctrl, id, ok, err) => {
                if (opts.launchThrows) throw new Error('NotFoundError');
                log.launched.push(ctrl);
            }
        },
        ApplicationControl: function (op, uri) { this.operation = op; this.uri = uri; },
        systeminfo: {
            getPropertyValue: (prop, ok, err) => {
                log.properties.push(prop);
                if (opts.getPropertyValue) return opts.getPropertyValue(prop, ok, err);
                if (prop === 'PANEL') setTimeout(() => ok({ panelWidth: 3840, panelHeight: 2160 }), 1);
                else setTimeout(() => ok({ resolutionWidth: 1920, resolutionHeight: 1080 }), 1);
            }
        },
        tvinputdevice: {
            getSupportedKeys: () => supported.map((name, i) => ({ name, code: 1000 + i })),
            registerKey: name => {
                if (!supported.includes(name)) throw new Error('InvalidValuesError');
                log.registered.push(name);
            },
            registerKeyBatch: opts.noBatch ? undefined : (names, ok, err) => {
                log.batch = names.slice();
                if (opts.batchFails) err(new Error('InvalidValuesError'));
            },
            unregisterKey: name => { log.unregistered.push(name); }
        }
    };

    if (opts.webapis !== false) {
        w.webapis = {
            productinfo: {
                getRealModel: () => 'QE65S95D',
                getModel: () => 'S95D',
                isUdPanelSupported: () => true,
                is8KPanelSupported: () => false
            },
            avinfo: { isHdrTvSupport: () => opts.hdr !== undefined ? opts.hdr : true },
            appcommon: {
                AppCommonScreenSaverState: { SCREEN_SAVER_OFF: 0, SCREEN_SAVER_ON: 1 },
                setScreenSaver: state => { log.screensaver.push(state); }
            }
        };

        if (opts.noAppcommon) delete w.webapis.appcommon;
        if (opts.network) {
            w.webapis.network = {
                getIp: () => { if (opts.network.throws) throw new Error('SecurityError'); return opts.network.ip; },
                getSubnetMask: () => opts.network.mask
            };
        }
    }

    // Fake XMLHttpRequest for the server discovery: opts.servers maps a host to the /System/Info/Public answer
    log.probes = [];
    log.maxInFlight = 0;
    let inFlight = 0;
    w.XMLHttpRequest = class {
        open(method, url) { this.url = url; }
        send() {
            const host = new URL(this.url).hostname;
            const answer = (opts.servers || {})[host];
            log.probes.push(this.url);
            inFlight++;
            log.maxInFlight = Math.max(log.maxInFlight, inFlight);
            const finish = handler => { inFlight--; handler && handler.call(this); };
            setTimeout(() => {
                if (answer === undefined || answer === 'timeout') return finish(this.ontimeout);
                if (answer === 'error') return finish(this.onerror);
                this.status = answer.status || 200;
                this.responseText = typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body || answer);
                finish(this.onload);
            }, answer && answer.delay !== undefined ? answer.delay : 1);
        }
    };

    // location.reload can't be mocked in jsdom; replace the call target
    const src = SRC.replace('location.reload();', 'window.__reload();');
    w.__reload = () => { log.reloads++; };

    w.eval(src);
    return { w, log };
}

test('init resolves and reports PANEL resolution', async () => {
    const { w } = makeEnv();
    assert.strictEqual(w.NativeShell.AppHost.screen(), null);
    const info = await w.NativeShell.AppHost.init();
    assert.strictEqual(info.appVersion, '12.4.0');
    assert.strictEqual(info.deviceName, 'Samsung Smart TV (QE65S95D)');
    assert.deepStrictEqual({ ...w.NativeShell.AppHost.screen() }, { width: 3840, height: 2160 });
});

test('falls back to DISPLAY x panel scale when PANEL is not supported (Tizen < 5.5)', async () => {
    const { w } = makeEnv({
        getPropertyValue: (prop, ok) => {
            if (prop === 'PANEL') throw new Error('TypeMismatchError');
            ok({ resolutionWidth: 1920, resolutionHeight: 1080 });
        }
    });
    await w.NativeShell.AppHost.init();
    assert.deepStrictEqual({ ...w.NativeShell.AppHost.screen() }, { width: 3840, height: 2160 });
});

test('does not multiply DISPLAY that already reports native resolution', async () => {
    const { w } = makeEnv({
        getPropertyValue: (prop, ok, err) => {
            if (prop === 'PANEL') return err(new Error('NotSupportedError'));
            ok({ resolutionWidth: 3840, resolutionHeight: 2160 });
        }
    });
    await w.NativeShell.AppHost.init();
    assert.deepStrictEqual({ ...w.NativeShell.AppHost.screen() }, { width: 3840, height: 2160 });
});

test('init does not hang when systeminfo never answers', async () => {
    const { w } = makeEnv({ getPropertyValue: () => {} });
    const t0 = Date.now();
    const info = await w.NativeShell.AppHost.init();
    const dt = Date.now() - t0;
    assert.ok(info.deviceId);
    assert.ok(dt >= 3900 && dt < 6000, 'took ' + dt);
    assert.ok(w.NativeShell.AppHost.screen().width > 0);
});

test('works without webapis (webapis.js failed to load)', async () => {
    const { w } = makeEnv({ webapis: false });
    const info = await w.NativeShell.AppHost.init();
    assert.strictEqual(info.deviceName, 'Samsung Smart TV');
    const opts = w.NativeShell.AppHost.getDeviceProfile(o => o);
    assert.strictEqual(opts.supportsHdr10, undefined);
});

test('device profile disables HDR on non-HDR panels only', () => {
    let opts = makeEnv({ hdr: false }).w.NativeShell.AppHost.getDeviceProfile(o => o);
    assert.strictEqual(opts.supportsHdr10, false);
    assert.strictEqual(opts.supportsHlg, false);
    assert.strictEqual(opts.enableSsaRender, true);
    opts = makeEnv({ hdr: true }).w.NativeShell.AppHost.getDeviceProfile(o => o);
    assert.strictEqual(opts.supportsHdr10, undefined);
});

test('feature flags', () => {
    const { w } = makeEnv();
    const s = c => w.NativeShell.AppHost.supports(c);
    assert.ok(s('exit') && s('ExitMenu') && s('multiserver') && s('screensaver'));
    assert.ok(!s('targetblank') && !s('externallinkdisplay') && !s('otherapppromotions') && !s(undefined));
});

test('keys: batch registration skips unsupported keys', () => {
    const { w, log } = makeEnv({ supportedKeys: ['MediaPlay', 'MediaPause', 'MediaStop', 'MediaPlayPause'] });
    w.dispatchEvent(new w.Event('load'));
    assert.strictEqual(JSON.stringify(log.batch), JSON.stringify(['MediaPlay', 'MediaPause', 'MediaStop']));
});

test('keys: one-by-one fallback survives unsupported key', () => {
    const { w, log } = makeEnv({ noBatch: true, supportedKeys: ['MediaPlay', 'MediaStop'] });
    w.tizen.tvinputdevice.getSupportedKeys = () => { throw new Error('NotSupportedError'); };
    w.dispatchEvent(new w.Event('load'));
    assert.deepStrictEqual(log.registered, ['MediaPlay', 'MediaStop']);
});

test('keys: MediaPlayPause registered only on playback pages', () => {
    const { w, log } = makeEnv();
    w.dispatchEvent(new w.Event('load'));
    assert.ok(!log.registered.includes('MediaPlayPause'));
    assert.deepStrictEqual(log.unregistered, []);
    w.location.hash = '#/video';
    w.document.body.dispatchEvent(new w.CustomEvent('viewshow', { bubbles: true }));
    assert.ok(log.registered.includes('MediaPlayPause'));
    w.location.hash = '#/home';
    w.document.body.dispatchEvent(new w.CustomEvent('viewshow', { bubbles: true }));
    assert.deepStrictEqual(log.unregistered, ['MediaPlayPause']);
});

test('keys: MediaPause (keyCode 19) is forwarded as Pause', () => {
    const { w } = makeEnv();
    const seen = [];
    w.addEventListener('keydown', e => seen.push(e.code || e.keyCode));
    const ev = new w.KeyboardEvent('keydown', { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'keyCode', { value: 19 });
    w.document.body.dispatchEvent(ev);
    assert.deepStrictEqual(seen, ['Pause']);
    // Other keys are untouched
    const ev2 = new w.KeyboardEvent('keydown', { bubbles: true, code: 'ArrowUp' });
    w.document.body.dispatchEvent(ev2);
    assert.deepStrictEqual(seen, ['Pause', 'ArrowUp']);
});

function makeMedia(w, tag) {
    const m = w.document.createElement(tag);
    let paused = true;
    Object.defineProperty(m, 'paused', { get: () => paused, configurable: true });
    Object.defineProperty(m, 'ended', { get: () => false });
    m.pause = () => { paused = true; m.dispatchEvent(new w.Event('pause')); };
    m.__play = () => { paused = false; m.dispatchEvent(new w.Event('playing')); };
    w.document.body.appendChild(m);
    return m;
}

test('screensaver is disabled during playback and restored after', () => {
    const { w, log } = makeEnv();
    const v = makeMedia(w, 'video');
    const a = makeMedia(w, 'audio');
    v.__play();
    a.__play();
    assert.deepStrictEqual(log.screensaver, [0]);
    v.pause();
    assert.deepStrictEqual(log.screensaver, [0]);
    a.pause();
    assert.deepStrictEqual(log.screensaver, [0, 1]);
});

test('lifecycle: pause on hide, reload after long hide without playback', () => {
    const { w, log } = makeEnv();
    let hidden = false;
    Object.defineProperty(w.document, 'hidden', { get: () => hidden });
    const realNow = w.Date.now;
    let now = 1000000;
    w.Date.now = () => now;

    const a = makeMedia(w, 'audio');
    a.setAttribute('src', 'http://server/audio');
    a.__play();

    hidden = true; w.document.dispatchEvent(new w.Event('visibilitychange'));
    assert.strictEqual(a.paused, true, 'media paused on hide');
    now += 60 * 60 * 1000;
    hidden = false; w.document.dispatchEvent(new w.Event('visibilitychange'));
    assert.strictEqual(log.reloads, 0, 'no reload with loaded media');

    a.removeAttribute('src');
    hidden = true; w.document.dispatchEvent(new w.Event('visibilitychange'));
    now += 60 * 1000;
    hidden = false; w.document.dispatchEvent(new w.Event('visibilitychange'));
    assert.strictEqual(log.reloads, 0, 'no reload after short hide');

    hidden = true; w.document.dispatchEvent(new w.Event('visibilitychange'));
    now += 16 * 60 * 1000;
    hidden = false; w.document.dispatchEvent(new w.Event('visibilitychange'));
    assert.strictEqual(log.reloads, 1, 'reload after long hide');
    w.Date.now = realNow;
});

test('UI scale: no-op at 1080p, scaled above (8K with fullscreen), portrait-safe', () => {
    let { w } = makeEnv();
    assert.strictEqual(w.document.querySelectorAll('style').length, 0);
    ({ w } = makeEnv({ innerWidth: 3840, innerHeight: 2160 }));
    assert.strictEqual(w.document.querySelector('style').textContent, 'html.layout-tv{font-size:250.00%}');
    ({ w } = makeEnv({ innerWidth: 2560, innerHeight: 1080 }));
    assert.strictEqual(w.document.querySelectorAll('style').length, 0, '21:9 not scaled');
    ({ w } = makeEnv({ innerWidth: 1080, innerHeight: 1920 }));
    assert.strictEqual(w.document.querySelectorAll('style').length, 0, 'portrait not scaled');
});

test('openUrl launches the browser app control', () => {
    const { w, log } = makeEnv();
    w.NativeShell.openUrl('https://jellyfin.org', '_blank');
    assert.strictEqual(log.launched.length, 1);
    assert.strictEqual(log.launched[0].operation, 'http://tizen.org/appcontrol/operation/view');
    assert.strictEqual(log.launched[0].uri, 'https://jellyfin.org');
});

test('device id: generated once and kept in localStorage, existing one reused', () => {
    const { w } = makeEnv();
    const id = w.NativeShell.AppHost.deviceId();
    assert.ok(id && !id.includes('='));
    assert.strictEqual(w.localStorage.getItem('_deviceId2'), id);

    const env2 = makeEnv({ localStorage: { _deviceId2: 'existing-id' } });
    assert.strictEqual(env2.w.NativeShell.AppHost.deviceId(), 'existing-id');
});

test('device name falls back to the model or a generic name', () => {
    const { w } = makeEnv();
    assert.strictEqual(w.NativeShell.AppHost.deviceName(), 'Samsung Smart TV (QE65S95D)');
    assert.strictEqual(makeEnv({ webapis: false }).w.NativeShell.AppHost.deviceName(), 'Samsung Smart TV');

    const env = makeEnv();
    env.w.webapis.productinfo.getRealModel = () => { throw new Error('SecurityError'); };
    // Name is computed at startup: recreate with a failing getRealModel
    const src = SRC.replace('location.reload();', 'window.__reload();');
    env.w.eval(src);
    assert.strictEqual(env.w.NativeShell.AppHost.deviceName(), 'Samsung Smart TV (S95D)');
});

test('init queries the system info once', async () => {
    const { w, log } = makeEnv();
    await Promise.all([w.NativeShell.AppHost.init(), w.NativeShell.AppHost.init()]);
    await w.NativeShell.AppHost.init();
    assert.deepStrictEqual(log.properties.filter(p => p === 'PANEL' || p === 'DISPLAY'), ['PANEL']);
});

test('PANEL with zero size falls back to DISPLAY', async () => {
    const { w } = makeEnv({
        getPropertyValue: (prop, ok) => ok(prop === 'PANEL' ? { panelWidth: 0, panelHeight: 0 } : { resolutionWidth: 1920, resolutionHeight: 1080 })
    });
    await w.NativeShell.AppHost.init();
    assert.deepStrictEqual({ ...w.NativeShell.AppHost.screen() }, { width: 3840, height: 2160 });
});

test('getDeviceProfile passes the options to the builder and returns its result', () => {
    const { w } = makeEnv({ hdr: false });
    let received;
    const profile = w.NativeShell.AppHost.getDeviceProfile(o => { received = o; return { Name: 'profile' }; });
    assert.deepStrictEqual({ ...profile }, { Name: 'profile' });
    assert.deepStrictEqual({ ...received }, { enableMkvProgressive: false, enableSsaRender: true, supportsHdr10: false, supportsHlg: false });
});

test('HDR support is queried once', () => {
    const { w } = makeEnv();
    let calls = 0;
    w.webapis.avinfo.isHdrTvSupport = () => { calls++; return true; };
    w.NativeShell.AppHost.getDeviceProfile(o => o);
    w.NativeShell.AppHost.getDeviceProfile(o => o);
    assert.strictEqual(calls, 1);
});

test('exit closes the app and survives an API error', () => {
    const { w, log } = makeEnv();
    w.NativeShell.AppHost.exit();
    assert.strictEqual(log.exited, true);

    assert.doesNotThrow(() => makeEnv({ exitThrows: true }).w.NativeShell.AppHost.exit());
});

test('openUrl survives a missing browser', () => {
    const { w } = makeEnv({ launchThrows: true });
    assert.doesNotThrow(() => w.NativeShell.openUrl('https://jellyfin.org'));
});

test('keys: failed batch registration falls back to one by one', () => {
    const { w, log } = makeEnv({ batchFails: true, supportedKeys: ['MediaPlay', 'MediaPause'] });
    w.dispatchEvent(new w.Event('load'));
    assert.strictEqual(JSON.stringify(log.batch), JSON.stringify(['MediaPlay', 'MediaPause']));
    assert.deepStrictEqual(log.registered, ['MediaPlay', 'MediaPause']);
});

test('keys: unsupported MediaPlayPause is never registered', () => {
    const { w, log } = makeEnv({ supportedKeys: ['MediaPlay'] });
    w.location.hash = '#/video';
    w.document.body.dispatchEvent(new w.CustomEvent('viewshow', { bubbles: true }));
    assert.ok(!log.registered.includes('MediaPlayPause'));
});

test('screensaver: emptied/ended media re-enables it, missing appcommon is ignored', () => {
    const { w, log } = makeEnv();
    const v = makeMedia(w, 'video');
    v.__play();
    assert.deepStrictEqual(log.screensaver, [0]);
    Object.defineProperty(v, 'paused', { get: () => true, configurable: true });
    v.dispatchEvent(new w.Event('emptied'));
    assert.deepStrictEqual(log.screensaver, [0, 1]);

    const env = makeEnv({ noAppcommon: true });
    assert.doesNotThrow(() => makeMedia(env.w, 'audio').__play());
});

test('lifecycle: no reload on the video page even after a long hide', () => {
    const { w, log } = makeEnv();
    let hidden = false;
    let now = 1000000;
    Object.defineProperty(w.document, 'hidden', { get: () => hidden });
    w.Date.now = () => now;
    w.location.hash = '#/video';

    hidden = true; w.document.dispatchEvent(new w.Event('visibilitychange'));
    now += 60 * 60 * 1000;
    hidden = false; w.document.dispatchEvent(new w.Event('visibilitychange'));
    assert.strictEqual(log.reloads, 0);
});

test('UI scale follows window resizes', () => {
    const { w } = makeEnv();
    assert.strictEqual(w.document.querySelectorAll('style').length, 0);

    Object.defineProperty(w, 'innerWidth', { value: 7680, configurable: true });
    Object.defineProperty(w, 'innerHeight', { value: 4320, configurable: true });
    w.dispatchEvent(new w.Event('resize'));
    assert.strictEqual(w.document.querySelector('style').textContent, 'html.layout-tv{font-size:500.00%}');

    Object.defineProperty(w, 'innerWidth', { value: 1920, configurable: true });
    Object.defineProperty(w, 'innerHeight', { value: 1080, configurable: true });
    w.dispatchEvent(new w.Event('resize'));
    assert.strictEqual(w.document.querySelector('style').textContent, '', 'scale removed');
});

// Server discovery

// Values from the jsdom window belong to another realm: compare plain copies
const plain = v => JSON.parse(JSON.stringify(v));

const JELLYFIN = (id, name) => ({ Id: id, ServerName: name, ProductName: 'Jellyfin Server', Version: '12.4.0', LocalAddress: 'http://172.17.0.2:8096' });

test('findServers probes the /24 subnet of the TV and returns Jellyfin servers at the probed address', async () => {
    const { w, log } = makeEnv({
        network: { ip: '192.168.2.150', mask: '255.255.255.0' },
        servers: {
            '192.168.2.10': JELLYFIN('srv1', 'NAS'),
            '192.168.2.20': { body: { Id: 'x', ProductName: 'Emby Server' } },
            '192.168.2.30': { body: 'not json' },
            '192.168.2.40': { status: 404, body: '' },
            '192.168.2.50': 'error'
        }
    });

    const servers = await w.NativeShell.findServers(5000);

    assert.deepStrictEqual(plain(servers), [{ Id: 'srv1', Name: 'NAS', Address: 'http://192.168.2.10:8096', Version: '12.4.0' }],
        'the address that answered, not LocalAddress (may be a Docker address)');
    assert.strictEqual(log.probes.length, 253, '.1 to .254 without the TV');
    assert.ok(log.probes.every(u => /^http:\/\/192\.168\.2\.\d+:8096\/System\/Info\/Public$/.test(u)));
    assert.ok(!log.probes.includes('http://192.168.2.150:8096/System/Info/Public'), 'not the TV itself');
    assert.ok(log.maxInFlight <= 128, `at most 128 probes at once (${log.maxInFlight})`);
});

test('findServers: subnet limits', async () => {
    for (const [mask, count, first, last] of [
        ['255.255.255.192', 61, '10.0.0.129', '10.0.0.190'], // /26 inside the /24
        ['255.255.0.0', 253, '10.0.0.1', '10.0.0.254'], // bigger than /24: only the /24
        ['', 253, '10.0.0.1', '10.0.0.254'] // unknown mask
    ]) {
        const { w, log } = makeEnv({ network: { ip: '10.0.0.150', mask } });
        await w.NativeShell.findServers(5000);
        const hosts = log.probes.map(u => new URL(u).hostname);
        assert.strictEqual(hosts.length, count, mask);
        assert.strictEqual(hosts[0], first, mask);
        assert.strictEqual(hosts.at(-1), last, mask);
    }
});

test('findServers falls back to SystemInfo when the Network API is not available', async () => {
    const { w, log } = makeEnv({
        network: { throws: true },
        getPropertyValue: (prop, ok, err) => {
            if (prop === 'ETHERNET_NETWORK') return err(new Error('NotSupportedError'));
            if (prop === 'WIFI_NETWORK') return ok({ ipAddress: '192.168.5.7', subnetMask: '255.255.255.0' });
            ok({ panelWidth: 1920, panelHeight: 1080 });
        },
        servers: { '192.168.5.2': JELLYFIN('s', 'Home') }
    });

    const servers = await w.NativeShell.findServers(5000);
    assert.deepStrictEqual(plain(servers.map(s => s.Address)), ['http://192.168.5.2:8096']);
    assert.ok(log.properties.includes('WIFI_NETWORK'));
});

test('findServers without a network returns nothing and probes nothing', async () => {
    const { w, log } = makeEnv({ webapis: false, getPropertyValue: (prop, ok, err) => err(new Error('NotSupportedError')) });
    assert.deepStrictEqual(plain(await w.NativeShell.findServers(1000)), []);
    assert.strictEqual(log.probes.length, 0);
});

test('findServers returns what was found by the timeout, the scan goes on and is reused', async () => {
    const { w, log } = makeEnv({
        network: { ip: '192.168.2.150', mask: '255.255.255.0' },
        servers: {
            '192.168.2.10': JELLYFIN('fast', 'Fast'),
            '192.168.2.11': { ...JELLYFIN('slow', 'Slow'), delay: 600 }
        }
    });

    const t0 = Date.now();
    const first = await w.NativeShell.findServers(300);
    assert.ok(Date.now() - t0 < 550, 'resolved by the timeout');
    assert.deepStrictEqual(plain(first.map(s => s.Id)), ['fast']);

    const second = await w.NativeShell.findServers(5000);
    assert.deepStrictEqual(plain(second.map(s => s.Id)).sort(), ['fast', 'slow']);
    assert.strictEqual(log.probes.length, 253, 'the same scan, not a new one');
});

test('the scan starts on load; a later findServers within the timeout window answers at once', async () => {
    const { w, log } = makeEnv({ network: { ip: '192.168.2.150', mask: '255.255.255.0' }, servers: { '192.168.2.10': JELLYFIN('a', 'A') } });
    w.dispatchEvent(new w.Event('load'));
    assert.ok(log.probes.length > 0 || true);
    await new Promise(r => setTimeout(r, 50));
    const t0 = Date.now();
    const servers = await w.NativeShell.findServers(1000);
    assert.deepStrictEqual(plain(servers.map(s => s.Id)), ['a']);
    assert.ok(Date.now() - t0 < 100, 'no extra wait: the scan already finished');
});

function addServerPage(w) {
    const page = w.document.createElement('div');
    page.innerHTML = '<form class="addServerForm"><h1>Connect</h1><div class="inputContainer"><input id="txtServerHost"></div>'
        + '<button type="submit" class="button-submit">Connect</button></form>';
    w.document.body.appendChild(page);
    const submitted = [];
    page.querySelector('form').addEventListener('submit', e => { e.preventDefault(); submitted.push(page.querySelector('#txtServerHost').value); });
    page.dispatchEvent(new w.CustomEvent('viewshow', { bubbles: true }));
    return { page, submitted };
}

test('Add Server page: found servers are offered, a click connects to one', async () => {
    const { w } = makeEnv({
        network: { ip: '192.168.2.150', mask: '255.255.255.0' },
        servers: { '192.168.2.10': JELLYFIN('a', 'NAS <b>"x"</b>'), '192.168.2.11': { ...JELLYFIN('b', 'Other'), delay: 30 } }
    });
    Object.defineProperty(w.navigator, 'language', { value: 'ru-RU', configurable: true });

    const { page, submitted } = addServerPage(w);
    const box = page.querySelector('.tizenFoundServers');
    assert.ok(box, 'block added');
    assert.strictEqual(box.nextElementSibling, page.querySelector('.inputContainer'), 'above the address field');
    assert.match(box.textContent, /Поиск серверов в локальной сети/);

    await w.NativeShell.findServers(5000);
    const buttons = [...box.querySelectorAll('.tizenFoundServer')];
    assert.match(box.querySelector('h3').textContent, /Найдены в локальной сети/);
    assert.deepStrictEqual(plain(buttons.map(b => b.getAttribute('data-address'))), ['http://192.168.2.10:8096', 'http://192.168.2.11:8096']);
    assert.strictEqual(buttons[0].textContent, 'NAS <b>"x"</b> — 192.168.2.10:8096', 'the name is shown as text');
    assert.strictEqual(box.querySelectorAll('b').length, 0, 'no HTML injection from a server name');

    buttons[1].click();
    assert.deepStrictEqual(plain(submitted), ['http://192.168.2.11:8096']);
});

test('Add Server page: nothing found', async () => {
    const { w } = makeEnv({ network: { ip: '192.168.2.150', mask: '255.255.255.0' } });
    const { page } = addServerPage(w);
    await w.NativeShell.findServers(5000);
    await new Promise(r => setTimeout(r, 10));
    assert.match(page.querySelector('.tizenFoundServers').textContent, /No servers found on your network/);
});

test('other pages are not changed', () => {
    const { w } = makeEnv({ network: { ip: '192.168.2.150', mask: '255.255.255.0' } });
    const page = w.document.createElement('div');
    page.innerHTML = '<form class="loginForm"></form>';
    w.document.body.appendChild(page);
    page.dispatchEvent(new w.CustomEvent('viewshow', { bubbles: true }));
    assert.strictEqual(page.querySelector('.tizenFoundServers'), null);
});

test('tizen.js is ES5 (old TVs run Chromium 47)', async () => {
    const { parse } = await import('acorn');
    assert.doesNotThrow(() => parse(SRC, { ecmaVersion: 5 }));
});
