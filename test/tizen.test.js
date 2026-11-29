// Tests for the adapter modules (tizen/) with a fake TV: device, profile options, keys, screensaver, lifecycle, UI,
// server discovery. AVPlay, logs, settings and the new remote keys are tested in tizen-*.test.js.
import assert from 'node:assert';
import { test } from 'node:test';

import { makeEnv, makeMedia, makeWeb, plain, sleep, SOURCES, stopLikeJellyfin } from './helpers/tv.js';

const TIZEN3_UA = 'Mozilla/5.0 (SMART-TV; Linux; Tizen 3.0) AppleWebKit/538.1 (KHTML, like Gecko) Version/3.0 TV Safari/538.1';

// Root discovery probes of HTTP port 8096
const isHttpProbe = u => /^http:\/\/[\d.]+:8096\/System\/Info\/Public$/.test(u);
const httpProbes = log => log.requests.filter(isHttpProbe);
const hostOf = u => new URL(u).hostname;
const lastByte = host => +host.split('.')[3];

// An environment for a discovery test: missing hosts time out after `probeTimeout` ms instead of 1.5 s, so that whole
// subnets are scanned quickly. NOTE: jsdom fires `load` by itself, which starts a scan on the first start: with a
// network and the real timeout, close the window at the end of the test (w.close()).
function scanEnv(opts, probeTimeout = 20) {
    const env = makeEnv(opts);
    env.T.discovery.probeTimeout = probeTimeout;
    return env;
}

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

test('log: frequent NativeShell calls are logged once per answer, without their objects', () => {
    const { w, T } = makeEnv();
    const shell = w.NativeShell;
    for (let i = 0; i < 50; i++) {
        shell.AppHost.supports('exit');
        shell.AppHost.supports('targetblank');
        shell.AppHost.deviceId();
        shell.AppHost.appVersion();
        shell.AppHost.getDefaultLayout();
        shell.updateMediaSession({ action: 'timeupdate', itemId: 'item1', title: 'Film', isPaused: false, imageUrl: 'http://x' });
    }
    shell.updateMediaSession({ action: 'timeupdate', itemId: 'item1', title: 'Film', isPaused: true });

    const lines = T.logs.lines().filter(l => /AppHost|MediaSession/.test(l));
    assert.deepStrictEqual(plain(lines.map(l => l.replace(/^\S+ \[LOG\] /, '').replace(T.appInfo.deviceId, 'ID'))), [
        'AppHost.supports(exit): true',
        'AppHost.supports(targetblank): false',
        'AppHost.deviceId: ID',
        'AppHost.appVersion: 12.4.700',
        'AppHost.getDefaultLayout: tv',
        'updateMediaSession timeupdate item1 Film ',
        'updateMediaSession timeupdate item1 Film paused'
    ]);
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

test('keys: MediaPause (keyCode 19) is forwarded as Pause before the Jellyfin Web modules are known', () => {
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

test('screensaver is disabled during playback and restored after', async () => {
    const { w, log } = makeEnv();
    const v = makeMedia(w, 'video');
    const a = makeMedia(w, 'audio');
    v.play();
    a.play();
    await sleep(5);
    assert.deepStrictEqual(log.screensaver, [0]);
    v.pause();
    await sleep(5);
    assert.deepStrictEqual(log.screensaver, [0]);
    a.pause();
    await sleep(5);
    assert.deepStrictEqual(log.screensaver, [0, 1]);
});

test('screensaver: on again when Jellyfin Web stops a video (pause, source reset and removal at once)', async () => {
    const { w, log, T } = makeEnv();
    const v = makeMedia(w, 'video');
    v.src = 'http://server:8096/Videos/1/stream.mp4';
    v.play();
    await sleep(5);
    assert.deepStrictEqual(log.screensaver, [0]);
    assert.strictEqual(T.playback.playingMedia().length, 1);

    stopLikeJellyfin(v);
    await sleep(5);
    assert.deepStrictEqual(log.screensaver, [0, 1], 'the events came from the removed element');
    assert.strictEqual(T.playback.playingMedia().length, 0, 'the element is not kept');
});

test('screensaver: elements that stopped without an event are dropped on playbackstop and by a timer', async () => {
    const env = makeEnv();
    const { w, log, T } = env;
    T.playback.checkInterval = 20;
    const { web } = await makeWeb(env);
    const silence = m => { m.dispatchEvent = () => true; };

    const a = makeMedia(w, 'audio');
    a.play();
    await sleep(5);
    silence(a);
    a.pause();
    web.events.trigger(web.playbackManager, 'playbackstop', [{}]);
    assert.deepStrictEqual(log.screensaver, [0, 1], 'checked on playbackstop');

    const v = makeMedia(w, 'video');
    v.play();
    await sleep(5);
    assert.deepStrictEqual(log.screensaver, [0, 1, 0]);
    silence(v);
    v.remove();
    await sleep(60);
    assert.deepStrictEqual(log.screensaver, [0, 1, 0, 1], 'an element outside the document is dropped by the timer');
    assert.strictEqual(T.playback.playingMedia().length, 0);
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

test('lifecycle: pause on hide; after 15 min refresh the page in place, after 6 h reload', async () => {
    const { w, log } = makeEnv();
    const v = visibility(w);
    const refreshNeeded = [];
    w.Events = { trigger: (obj, type) => refreshNeeded.push(type) };
    const shown = itemsContainer(w);
    const hiddenList = itemsContainer(w, false);

    const a = makeMedia(w, 'audio');
    a.setAttribute('src', 'http://server/audio');
    a.play();
    await sleep(5);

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

// Jellyfin Web on TVs loads fonts.sized.scss: html is 27px at heights from 1000px, 20px from 720px (the 125% rule of
// fonts.scss isn't loaded). The adapter sets that size explicitly, scaled above 1080p.
const uiFontSize = w => w.document.querySelector('#tizenUiScale')?.textContent;

test('UI scale: 27px at 1080p, scaled above (8K with fullscreen), portrait-safe', () => {
    let { w } = makeEnv();
    assert.strictEqual(uiFontSize(w), 'html.layout-tv{font-size:27.00px}');
    ({ w } = makeEnv({ innerWidth: 3840, innerHeight: 2160 }));
    assert.strictEqual(uiFontSize(w), 'html.layout-tv{font-size:54.00px}', '2 x 27px');
    ({ w } = makeEnv({ innerWidth: 2112, innerHeight: 1188 }));
    assert.strictEqual(uiFontSize(w), 'html.layout-tv{font-size:29.70px}', 'a small scale makes the UI bigger, not smaller than at 1080p');
    ({ w } = makeEnv({ innerWidth: 2560, innerHeight: 1080 }));
    assert.strictEqual(uiFontSize(w), 'html.layout-tv{font-size:27.00px}', '21:9 not scaled');
    ({ w } = makeEnv({ innerWidth: 1080, innerHeight: 1920 }));
    assert.strictEqual(uiFontSize(w), 'html.layout-tv{font-size:27.00px}', 'portrait not scaled');
    ({ w } = makeEnv({ innerWidth: 1280, innerHeight: 720 }));
    assert.strictEqual(uiFontSize(w), 'html.layout-tv{font-size:20.00px}', '720p like Jellyfin Web');
});

test('UI scale: the on-screen keyboard (a lower window) doesn\'t shrink the page', () => {
    const { w } = makeEnv();
    const resize = (width, height) => {
        Object.defineProperty(w, 'innerWidth', { value: width, configurable: true });
        Object.defineProperty(w, 'innerHeight', { value: height, configurable: true });
        w.dispatchEvent(new w.Event('resize'));
    };

    resize(1920, 560); // keyboard open: Jellyfin Web alone would drop to the browser's 16px
    assert.strictEqual(uiFontSize(w), 'html.layout-tv{font-size:27.00px}');
    resize(1920, 1080); // closed
    assert.strictEqual(uiFontSize(w), 'html.layout-tv{font-size:27.00px}');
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

test('screensaver: emptied/ended/error media re-enables it, missing appcommon is ignored', async () => {
    const { w, log } = makeEnv();
    const v = makeMedia(w, 'video');
    v.src = 'http://server/1.mp4';
    v.play();
    await sleep(5);
    assert.deepStrictEqual(log.screensaver, [0]);
    v.src = 'http://server/2.mp4'; // emptied
    await sleep(5);
    assert.deepStrictEqual(log.screensaver, [0, 1]);

    v.play();
    await sleep(5);
    v.end();
    await sleep(5);
    assert.deepStrictEqual(log.screensaver, [0, 1, 0, 1], 'ended');

    v.play();
    await sleep(5);
    Object.defineProperty(v, 'error', { value: { code: 3 }, configurable: true }); // decode error: still not paused
    v.dispatchEvent(new w.Event('error'));
    assert.deepStrictEqual(log.screensaver, [0, 1, 0, 1, 0, 1], 'error');

    const env = makeEnv({ noAppcommon: true });
    assert.doesNotThrow(() => makeMedia(env.w, 'audio').play());
    await sleep(5);
    assert.strictEqual(env.T.playback.isPlaying(), true);
    env.w.close(); // stop the check timer of the playing element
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
    assert.strictEqual(uiFontSize(w), 'html.layout-tv{font-size:27.00px}');

    Object.defineProperty(w, 'innerWidth', { value: 7680, configurable: true });
    Object.defineProperty(w, 'innerHeight', { value: 4320, configurable: true });
    w.dispatchEvent(new w.Event('resize'));
    assert.strictEqual(w.document.querySelector('#tizenUiScale').textContent, 'html.layout-tv{font-size:108.00px}');

    Object.defineProperty(w, 'innerWidth', { value: 1920, configurable: true });
    Object.defineProperty(w, 'innerHeight', { value: 1080, configurable: true });
    w.dispatchEvent(new w.Event('resize'));
    assert.strictEqual(uiFontSize(w), 'html.layout-tv{font-size:27.00px}', 'back to 1080p');
});

// Quick Connect: Jellyfin Web's dialog (components/dialog + dialogHelper on a TV: opened synchronously)
function quickConnectDialog(w, code, log) {
    const container = w.document.createElement('div');
    container.className = 'dialogContainer';
    container.innerHTML = '<div id="quickConnectAlert" class="dialog formDialog opened"><div class="formDialogContent">'
        + `<div class="text">Введите код ${code} для входа</div>`
        + '<button is="emby-button" type="button" class="btnOption raised button-submit" data-id="ok">Понятно</button></div></div>';
    const dialog = container.firstChild;
    dialog.backdrop = w.document.createElement('div');
    dialog.querySelector('.btnOption').addEventListener('click', () => {
        log.push('closed');
        container.remove();
        dialog.backdrop.remove();
    });
    w.document.body.appendChild(dialog.backdrop);
    w.document.body.appendChild(container);
    return container;
}

function loginPage(w) {
    const page = w.document.createElement('div');
    page.className = 'page';
    page.innerHTML = '<form class="manualLoginForm"><button class="raised block btnQuick">Быстрое подключение</button>'
        + '<button class="raised block btnForgotPassword">Напомнить пароль</button></form>';
    w.document.body.appendChild(page);
    return page;
}

test('Quick Connect: the code is shown on the login page, Jellyfin\'s dialog is closed at once', async () => {
    const { w } = makeEnv();
    const page = loginPage(w);
    const log = [];

    // Jellyfin Web starts asking the server for the state of the code (every 5 s) with the dialog
    const polls = [];
    const unrelated = w.setInterval(() => polls.push('other'), 20);
    w.setInterval(() => polls.push('first'), 5000);
    const container = quickConnectDialog(w, '702855', log);
    // The observer runs before the next paint
    await Promise.resolve();
    assert.strictEqual(container.style.visibility, 'hidden', 'never shown');
    await sleep(0);

    assert.deepStrictEqual(log, ['closed'], 'closed like "Got it": Jellyfin keeps asking the server');
    const box = page.querySelector('.tizenQuickConnectCode');
    assert.ok(box, 'code on the page');
    assert.strictEqual(box.previousElementSibling, page.querySelector('.btnQuick'), 'below the Quick Connect button');
    assert.strictEqual(box.querySelector('.tizenQuickConnectDigits').textContent, '702855');
    assert.match(box.textContent, /^Quick Connect702855Enter this code/, 'title, code and the hint (in the language of the UI)');

    // A new code replaces it (and the server is no longer asked about the old one)
    const cleared = [];
    const nativeClear = w.clearInterval;
    w.clearInterval = id => { cleared.push(id); nativeClear.call(w, id); };
    const second = w.setInterval(() => polls.push('second'), 5000);
    quickConnectDialog(w, '111222', log);
    await sleep(0);
    assert.strictEqual(cleared.length, 1, 'the timer of the first code');
    assert.ok(!cleared.includes(second) && !cleared.includes(unrelated));
    assert.strictEqual(page.querySelectorAll('.tizenQuickConnectCode').length, 1);
    assert.strictEqual(page.querySelector('.tizenQuickConnectDigits').textContent, '111222');

    // Going back in the history (closing the dialog) shows the page again: the code stays; another page removes it
    page.dispatchEvent(new w.Event('viewshow', { bubbles: true }));
    assert.ok(page.querySelector('.tizenQuickConnectCode'));
    const home = w.document.createElement('div');
    w.document.body.appendChild(home);
    assert.strictEqual(cleared.length, 1, 'still asking while the login page is shown');
    home.dispatchEvent(new w.Event('viewshow', { bubbles: true }));
    assert.strictEqual(page.querySelector('.tizenQuickConnectCode'), null);
    assert.deepStrictEqual(cleared.slice(1), [second], 'leaving the login page stops asking the server');
    await sleep(60);
    assert.ok(polls.includes('other') && !polls.includes('first'), 'other timers are untouched');
    nativeClear.call(w, unrelated);
});

test('Quick Connect: other dialogs, or no login page, are left to Jellyfin Web', async () => {
    const { w } = makeEnv();
    const log = [];
    const container = quickConnectDialog(w, '702855', log);
    await sleep(0);
    assert.deepStrictEqual(log, [], 'no login page: the dialog stays');
    assert.strictEqual(container.style.visibility, '');

    loginPage(w);
    const other = w.document.createElement('div');
    other.className = 'dialogContainer';
    other.innerHTML = '<div id="otherAlert" class="dialog opened"><div class="text">Код 123456</div><button class="btnOption">OK</button></div>';
    w.document.body.appendChild(other);
    await sleep(0);
    assert.strictEqual(other.style.visibility, '');
    assert.strictEqual(w.document.querySelector('.tizenQuickConnectCode'), null);
});

// Server discovery

const JELLYFIN = (id, name) => ({ Id: id, ServerName: name, ProductName: 'Jellyfin Server', Version: '12.4.0', LocalAddress: 'http://172.17.0.2:8096' });
const NET = { ip: '192.168.2.150', mask: '255.255.255.0' };
const credentials = servers => JSON.stringify({ Servers: servers });

test('findServers probes the /24 subnet of the TV and returns Jellyfin servers at the probed address', async () => {
    const { w, log } = scanEnv({
        network: NET,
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
    assert.strictEqual(log.maxInFlight, 32, `at most 32 probes at once (${log.maxInFlight})`);
});

test('findServers: 16 probes at once on Tizen < 5', async () => {
    const { w, log } = scanEnv({ userAgent: TIZEN3_UA, network: NET });
    await w.NativeShell.findServers(5000);
    assert.strictEqual(httpProbes(log).length, 253);
    assert.strictEqual(log.maxInFlight, 16);
});

test('findServers: subnet limits', async () => {
    for (const [mask, count, first, last] of [
        ['255.255.255.192', 61, '10.0.0.129', '10.0.0.190'], // /26 inside the /24
        ['255.255.0.0', 253, '10.0.0.1', '10.0.0.254'], // bigger than /24: only the /24
        ['', 253, '10.0.0.1', '10.0.0.254'] // unknown mask
    ]) {
        const { w, log } = scanEnv({ network: { ip: '10.0.0.150', mask } });
        await w.NativeShell.findServers(5000);
        const hosts = httpProbes(log).map(hostOf).sort((a, b) => lastByte(a) - lastByte(b));
        assert.strictEqual(hosts.length, count, mask);
        assert.strictEqual(new Set(hosts).size, count, mask + ': each host once');
        assert.strictEqual(hosts[0], first, mask);
        assert.strictEqual(hosts.at(-1), last, mask);
    }
});

test('findServers: known addresses first, then .1, .254 and the TV\'s neighbours, then spread over the subnet; HTTPS after HTTP', async () => {
    const { w, log } = scanEnv({
        network: NET,
        localStorage: { 'tizen-discoveryAddresses': JSON.stringify(['http://192.168.2.77:8096/jf']) }
    });
    await w.NativeShell.findServers(5000);

    assert.strictEqual(log.requests[0], 'http://192.168.2.77:8096/jf/System/Info/Public', 'a server found before');

    const hosts = httpProbes(log).map(hostOf).map(lastByte);
    assert.deepStrictEqual(hosts.slice(0, 10), [1, 254, 149, 151, 148, 152, 147, 153, 146, 154]);

    // The first round of probes (32 at once) covers the whole subnet, not just .1 to .32
    const firstRound = hosts.slice(10, 32);
    for (const [from, to] of [[0, 63], [64, 127], [128, 191], [192, 255]]) {
        assert.ok(firstRound.filter(h => h >= from && h <= to).length >= 4, `hosts in .${from}-.${to}: ${firstRound}`);
    }

    const lastHttp = log.requests.findLastIndex(isHttpProbe);
    const firstHttps = log.requests.findIndex(u => u.startsWith('https://'));
    assert.ok(firstHttps > lastHttp, 'HTTPS (8920) after HTTP (8096)');
});

test('findServers: a server above .128 is found within Jellyfin\'s 1 s, although missing hosts take the full 1.5 s', async () => {
    const { w, log } = makeEnv({ network: NET, servers: { '192.168.2.200': JELLYFIN('far', 'Far') } });

    const t0 = Date.now();
    const servers = await w.NativeShell.findServers(1000);
    const dt = Date.now() - t0;
    assert.deepStrictEqual(plain(servers.map(s => s.Id)), ['far']);
    assert.ok(dt >= 950 && dt < 1400, 'took ' + dt);
    assert.ok(!log.timeline.some(e => e.result === 'timeout'), 'no probe timed out yet');

    await sleep(700);
    const timedOut = log.timeline.filter(e => e.result === 'timeout');
    assert.ok(timedOut.length >= 31, 'the first round timed out: ' + timedOut.length);
    assert.ok(timedOut.every(e => e.end - e.start >= 1450), 'after the probe timeout of 1.5 s');
    w.close(); // stop the scan
});

test('findServers falls back to SystemInfo when the Network API is not available', async () => {
    const { w, log } = scanEnv({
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
        network: NET,
        servers: {
            '192.168.2.1': JELLYFIN('fast', 'Fast'),
            '192.168.2.254': { ...JELLYFIN('slow', 'Slow'), delay: 600 }
        }
    });

    const t0 = Date.now();
    const first = await w.NativeShell.findServers(300);
    assert.ok(Date.now() - t0 < 550, 'resolved by the timeout');
    assert.deepStrictEqual(plain(first.map(s => s.Id)), ['fast']);

    const second = await w.NativeShell.findServers(1000);
    assert.ok(Date.now() - t0 < 1300, '1 s after the start of the scan');
    assert.deepStrictEqual(plain(second.map(s => s.Id)).sort(), ['fast', 'slow']);
    assert.strictEqual(log.requests.filter(u => u === 'http://192.168.2.1:8096/System/Info/Public').length, 1, 'the same scan, not a new one');
    w.close(); // stop the scan
});

test('the scan starts on load on the first start; a later findServers answers at once', async () => {
    const { w, log, T } = scanEnv({ network: NET, servers: { '192.168.2.10': JELLYFIN('a', 'A') } }, 10);
    w.dispatchEvent(new w.Event('load'));
    await sleep(20);
    assert.ok(log.requests.length > 0, 'started');
    await T.discovery.get().done;
    const t0 = Date.now();
    const servers = await w.NativeShell.findServers(1000);
    assert.deepStrictEqual(plain(servers.map(s => s.Id)), ['a']);
    assert.ok(Date.now() - t0 < 100, 'no extra wait: the scan already finished');
});

test('with a saved server: no scan on start and findServers answers at once; the Select Server page searches', async () => {
    const { w, log } = scanEnv({
        network: NET,
        localStorage: { jellyfin_credentials: credentials([{ Id: 'home', ManualAddress: 'https://jellyfin.example.com', AccessToken: 'token' }]) },
        servers: { '192.168.2.10': JELLYFIN('new', 'New') }
    });

    w.dispatchEvent(new w.Event('load'));
    const t0 = Date.now();
    assert.deepStrictEqual(plain(await w.NativeShell.findServers(1000)), []);
    assert.ok(Date.now() - t0 < 50, 'Jellyfin Web does not wait 1 s on every start');
    await sleep(30);
    assert.strictEqual(log.requests.length, 0, 'the network is not scanned');

    w.location.hash = '#/selectserver';
    const servers = await w.NativeShell.findServers(5000);
    assert.deepStrictEqual(plain(servers.map(s => s.Id)), ['new']);
    assert.strictEqual(httpProbes(log).length, 253);

    w.location.hash = '#/home';
    assert.deepStrictEqual(plain((await w.NativeShell.findServers(1000)).map(s => s.Id)), ['new'], 'recent results reused');
    assert.strictEqual(httpProbes(log).length, 253, 'no new scan');
});

test('findServers leaves out saved servers: Jellyfin Web would switch them to the found (HTTP) address', async () => {
    const { w, log, T } = scanEnv({
        network: NET,
        localStorage: { jellyfin_credentials: credentials([{ Id: 'home', LocalAddress: 'https://192.168.2.10:8920', AccessToken: 'token', LastConnectionMode: 0 }]) },
        servers: {
            '192.168.2.10': JELLYFIN('home', 'Home over HTTP'),
            '192.168.2.66': JELLYFIN('home', 'Pretends to be Home'),
            '192.168.2.20': JELLYFIN('new', 'New')
        }
    });
    w.location.hash = '#/selectserver';

    const servers = await w.NativeShell.findServers(5000);
    assert.deepStrictEqual(plain(servers.map(s => s.Id)), ['new']);
    assert.strictEqual(log.requests[0], 'https://192.168.2.10:8920/System/Info/Public', 'the saved address is probed first');
    assert.deepStrictEqual(plain(T.discovery.get().servers.map(s => s.Id)).sort(), ['home', 'new'], 'still offered on the Add Server page');
});

function addServerPage(w) {
    w.location.hash = '#/addserver';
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
    const { w } = scanEnv({
        network: NET,
        servers: { '192.168.2.10': JELLYFIN('a', 'NAS <b>"x"</b>'), '192.168.2.11': { ...JELLYFIN('b', 'Other'), delay: 10 } }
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

test('Add Server page: the focus stays on a found server when more are found and when the search ends', async () => {
    const { w, T } = scanEnv({
        network: NET,
        // .128 is probed in the first round, .11 near the end
        servers: { '192.168.2.128': JELLYFIN('a', 'A'), '192.168.2.11': JELLYFIN('b', 'B') }
    });
    const { page } = addServerPage(w);
    const box = page.querySelector('.tizenFoundServers');

    await sleep(30);
    assert.strictEqual(box.querySelectorAll('.tizenFoundServer').length, 1);
    const first = box.querySelector('.tizenFoundServer');
    assert.strictEqual(first.getAttribute('data-address'), 'http://192.168.2.128:8096');
    first.focus();

    await T.discovery.get().done;
    await sleep(5);
    assert.strictEqual(box.querySelectorAll('.tizenFoundServer').length, 2, 'the second server is added');
    assert.strictEqual(box.querySelector('.tizenFoundServer'), first, 'the button is kept');
    assert.strictEqual(w.document.activeElement, first, 'and keeps the focus');

    // Shown again with a new search (e.g. after a while): the same servers, the focus stays
    T.discovery.get().servers.splice(0); // a list that is not a continuation: rendered again
    T.discovery.get().servers.push({ Id: 'b', Name: 'B', Address: 'http://192.168.2.11:8096' }, { Id: 'a', Name: 'A', Address: 'http://192.168.2.128:8096' });
    page.dispatchEvent(new w.CustomEvent('viewshow', { bubbles: true }));
    assert.strictEqual(w.document.activeElement.getAttribute('data-address'), 'http://192.168.2.128:8096', 'focus on the same server');
});

test('Add Server page: nothing found', async () => {
    const { w } = scanEnv({ network: NET });
    const { page } = addServerPage(w);
    await w.NativeShell.findServers(5000);
    await sleep(10);
    assert.match(page.querySelector('.tizenFoundServers').textContent, /No servers found on your network/);
});

test('other pages are not changed', () => {
    const { w } = scanEnv({ network: NET });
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
