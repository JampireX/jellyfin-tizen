// Tests for the adapter modules (tizen/) with a fake TV: device, profile options, keys, screensaver, lifecycle, UI,
// server discovery. AVPlay, logs, settings and the new remote keys are tested in tizen-*.test.js.
import assert from 'node:assert';
import { test } from 'node:test';

import { makeEnv, plain, SOURCES } from './helpers/tv.js';

// Root discovery probes of HTTP port 8096
const httpProbes = log => log.requests.filter(u => /^http:\/\/[\d.]+:8096\/System\/Info\/Public$/.test(u));

test('init resolves and reports PANEL resolution', async () => {
    const { w } = makeEnv();
    assert.strictEqual(w.NativeShell.AppHost.screen(), null);
    const info = await w.NativeShell.AppHost.init();
    assert.strictEqual(info.appVersion, '12.4.700');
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

function visibility(w) {
    let hidden = false;
    let now = 1000000;
    Object.defineProperty(w.document, 'hidden', { get: () => hidden });
    w.Date.now = () => now;
    return {
        hide() { hidden = true; w.document.dispatchEvent(new w.Event('visibilitychange')); },
        show(afterMs) { now += afterMs; hidden = false; w.document.dispatchEvent(new w.Event('visibilitychange')); }
    };
}

// A visible list of Jellyfin Web (emby-itemscontainer) that counts its refreshes
function itemsContainer(w, visible = true) {
    const list = w.document.createElement('div');
    list.className = 'itemsContainer';
    list.refreshes = 0;
    list.refreshItems = () => { list.refreshes++; };
    Object.defineProperty(list, 'offsetParent', { get: () => (visible ? w.document.body : null) });
    w.document.body.appendChild(list);
    return list;
}

test('lifecycle: pause on hide; after 15 min refresh the page in place, after 6 h reload', () => {
    const { w, log } = makeEnv();
    const v = visibility(w);
    const refreshNeeded = [];
    w.Events = { trigger: (obj, type) => refreshNeeded.push(type) };
    const shown = itemsContainer(w);
    const hiddenList = itemsContainer(w, false);

    const a = makeMedia(w, 'audio');
    a.setAttribute('src', 'http://server/audio');
    a.__play();

    v.hide();
    assert.strictEqual(a.paused, true, 'media paused on hide');
    v.show(10 * 60 * 60 * 1000);
    assert.strictEqual(log.reloads, 0, 'nothing while media is loaded');
    assert.strictEqual(shown.refreshes, 0);

    a.removeAttribute('src');
    v.hide();
    v.show(60 * 1000);
    assert.strictEqual(shown.refreshes, 0, 'nothing after a short hide');

    v.hide();
    v.show(16 * 60 * 1000);
    assert.strictEqual(log.reloads, 0, 'no reload');
    assert.strictEqual(shown.refreshes, 1, 'visible lists refreshed');
    assert.strictEqual(hiddenList.refreshes, 0, 'hidden lists untouched');
    assert.deepStrictEqual(refreshNeeded, ['REFRESH_NEEDED'], 'cached items invalidated');

    v.hide();
    v.show(7 * 60 * 60 * 1000);
    assert.strictEqual(log.reloads, 1, 'reload after a long hide (e.g. overnight)');
    assert.strictEqual(shown.refreshes, 1);
});

test('UI scale: no-op at 1080p, scaled above (8K with fullscreen), portrait-safe', () => {
    let { w } = makeEnv();
    assert.strictEqual(w.document.querySelectorAll('#tizenUiScale').length, 0);
    ({ w } = makeEnv({ innerWidth: 3840, innerHeight: 2160 }));
    assert.strictEqual(w.document.querySelector('#tizenUiScale').textContent, 'html.layout-tv{font-size:250.00%}');
    ({ w } = makeEnv({ innerWidth: 2560, innerHeight: 1080 }));
    assert.strictEqual(w.document.querySelectorAll('#tizenUiScale').length, 0, '21:9 not scaled');
    ({ w } = makeEnv({ innerWidth: 1080, innerHeight: 1920 }));
    assert.strictEqual(w.document.querySelectorAll('#tizenUiScale').length, 0, 'portrait not scaled');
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

    const env = makeEnv({ productinfo: { getRealModel: () => { throw new Error('SecurityError'); } } });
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
    assert.strictEqual(w.document.querySelectorAll('#tizenUiScale').length, 0);

    Object.defineProperty(w, 'innerWidth', { value: 7680, configurable: true });
    Object.defineProperty(w, 'innerHeight', { value: 4320, configurable: true });
    w.dispatchEvent(new w.Event('resize'));
    assert.strictEqual(w.document.querySelector('#tizenUiScale').textContent, 'html.layout-tv{font-size:500.00%}');

    Object.defineProperty(w, 'innerWidth', { value: 1920, configurable: true });
    Object.defineProperty(w, 'innerHeight', { value: 1080, configurable: true });
    w.dispatchEvent(new w.Event('resize'));
    assert.strictEqual(w.document.querySelector('#tizenUiScale').textContent, '', 'scale removed');
});

// Server discovery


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
    assert.strictEqual(httpProbes(log).length, 253, '.1 to .254 without the TV');
    assert.ok(httpProbes(log).every(u => u.startsWith('http://192.168.2.')));
    assert.ok(!log.requests.some(u => u.includes('192.168.2.150')), 'not the TV itself');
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
        const hosts = httpProbes(log).map(u => new URL(u).hostname);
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
    assert.strictEqual(log.requests.length, 0);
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
    assert.strictEqual(httpProbes(log).length, 253, 'the same scan, not a new one');
});

test('the scan starts on load; a later findServers within the timeout window answers at once', async () => {
    const { w, log } = makeEnv({ network: { ip: '192.168.2.150', mask: '255.255.255.0' }, servers: { '192.168.2.10': JELLYFIN('a', 'A') } });
    w.dispatchEvent(new w.Event('load'));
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

test('the adapter modules are ES5 (old TVs run Chromium 47)', async () => {
    const { parse } = await import('acorn');
    for (const [name, source] of Object.entries(SOURCES)) {
        assert.doesNotThrow(() => parse(source, { ecmaVersion: 5 }), name);
    }
});
