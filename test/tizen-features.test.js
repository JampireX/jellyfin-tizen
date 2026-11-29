// Tests for the codec profile, remote keys, OLED screensaver, log upload, client settings and server discovery
import assert from 'node:assert';
import { test } from 'node:test';

import { makeEnv, makeWeb, plain, sleep } from './helpers/tv.js';

// A profile like Jellyfin Web builds for Tizen 5.5+
function webProfile() {
    return {
        DirectPlayProfiles: [
            { Container: 'webm', Type: 'Video', VideoCodec: 'av1', AudioCodec: 'opus' },
            { Container: 'mp4,m4v', Type: 'Video', VideoCodec: 'h264,hevc,av1', AudioCodec: 'aac' },
            { Container: 'mkv', Type: 'Video', VideoCodec: 'h264,hevc,av1', AudioCodec: 'aac' }
        ],
        TranscodingProfiles: [
            { Container: 'mp4', Type: 'Video', Protocol: 'hls', VideoCodec: 'av1,hevc,h264' },
            { Container: 'ts', Type: 'Video', Protocol: 'hls', VideoCodec: 'av1' }
        ],
        CodecProfiles: [{ Type: 'Video', Codec: 'av1', Conditions: [] }, { Type: 'Video', Codec: 'hevc', Conditions: [] }]
    };
}

function profileFor(env) {
    return env.w.NativeShell.AppHost.getDeviceProfile(webProfile);
}

// Codec profiles

test('profile: AV1 removed when the TV says it can\'t decode it', async () => {
    const env = makeEnv({ codecs: ['avc1', 'hvc1', 'vp9'] });
    const p = plain(profileFor(env));

    assert.deepStrictEqual(p.DirectPlayProfiles.map(x => x.VideoCodec), ['h264,hevc', 'h264,hevc'], 'webm with only AV1 dropped');
    assert.deepStrictEqual(p.TranscodingProfiles.map(x => x.VideoCodec), ['hevc,h264', 'h264'], 'an empty transcoding list falls back to H.264');
    assert.ok(!p.CodecProfiles.some(x => x.Codec === 'av1'));
    assert.match(env.T.profile.report(), /AV1 ✗/);
});

test('profile: nothing removed when the TV supports it or the probe is not trusted', () => {
    let p = plain(profileFor(makeEnv({ codecs: ['avc1', 'hvc1', 'av01', 'vp9'] })));
    assert.strictEqual(p.DirectPlayProfiles.length, 3);
    assert.strictEqual(p.DirectPlayProfiles[1].VideoCodec, 'h264,hevc,av1');

    // A TV that reports nothing (broken probe): keep Jellyfin Web's profile
    p = plain(profileFor(makeEnv({ codecs: [] })));
    assert.strictEqual(p.DirectPlayProfiles[1].VideoCodec, 'h264,hevc,av1');
});

test('profile: audio is transcoded to Dolby Digital before AAC (5.1 kept, multichannel AAC over HLS fails on Samsung)', () => {
    const build = () => ({
        DirectPlayProfiles: [],
        TranscodingProfiles: [
            { Container: 'ts', Type: 'Audio', Protocol: 'hls', AudioCodec: 'aac' },
            { Container: 'mp4', Type: 'Video', Protocol: 'hls', VideoCodec: 'hevc,h264', AudioCodec: 'aac,mp3,ac3,eac3,opus' },
            { Container: 'ts', Type: 'Video', Protocol: 'hls', VideoCodec: 'h264', AudioCodec: 'aac,mp3,ac3' },
            { Container: 'ts', Type: 'Video', Protocol: 'hls', VideoCodec: 'h264', AudioCodec: 'aac,mp3' },
            { Container: 'mp4', Type: 'Video', Protocol: 'http', VideoCodec: 'h264', AudioCodec: 'aac,ac3' }
        ],
        CodecProfiles: []
    });
    const env = makeEnv({ codecs: ['avc1', 'hvc1'] });
    const p = plain(env.w.NativeShell.AppHost.getDeviceProfile(build));

    assert.deepStrictEqual(p.TranscodingProfiles.map(x => x.AudioCodec),
        ['aac', 'ac3,eac3,aac,mp3,opus', 'ac3,aac,mp3', 'aac,mp3', 'aac,ac3'],
        'only HLS video profiles that already list AC3/E-AC3; nothing is added');
});

test('profile: video size limited to what the panel decodes', async () => {
    const limit = p => plain(p).CodecProfiles.find(x => !x.Codec && x.Conditions.some(c => c.Property === 'Width'));

    for (const [panel, size] of [
        [{ panelWidth: 1920, panelHeight: 1080 }, ['1920', '1080']],
        [{ panelWidth: 1366, panelHeight: 768 }, ['1920', '1080']],
        [{ panelWidth: 3840, panelHeight: 2160 }, ['4096', '2160']],
        [{ panelWidth: 7680, panelHeight: 4320 }, ['8192', '4320']]
    ]) {
        const env = makeEnv({ codecs: ['avc1', 'hvc1'], panel });
        assert.strictEqual(limit(profileFor(env)), undefined, 'unknown before init');
        await env.w.NativeShell.AppHost.init();
        const conditions = limit(profileFor(env)).Conditions;
        assert.deepStrictEqual(conditions.map(c => [c.Property, c.Value, c.Condition, c.IsRequired]),
            [['Width', size[0], 'LessThanEqual', false], ['Height', size[1], 'LessThanEqual', false]], JSON.stringify(panel));
    }
});

// Remote keys

function key(w, keyCode, target) {
    const e = new w.KeyboardEvent('keydown', { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'keyCode', { value: keyCode });
    (target || w.document.body).dispatchEvent(e);
    return e;
}

test('keys: color, number and channel keys are registered', () => {
    const { w, log } = makeEnv();
    w.dispatchEvent(new w.Event('load'));
    for (const name of ['ColorF0Red', 'ColorF1Green', 'ColorF2Yellow', 'ColorF3Blue', 'ChannelUp', 'ChannelDown', '0', '9', 'MediaPlay']) {
        assert.ok(log.batch.includes(name), name);
    }
});

test('keys: during video playback - colors, digits, channels', async () => {
    let video = true;
    const env = makeEnv();
    await makeWeb(env, { playingVideo: () => video });
    const { w, log } = env;
    const seen = [];
    w.addEventListener('keydown', e => seen.push(e.keyCode));

    // A theme video on a details page is a video too (playbackManager.play({ fullscreen: false })): keys go to Jellyfin Web
    w.location.hash = '#/details?id=item1&serverId=srv';
    key(w, 403);
    key(w, 50);
    assert.deepStrictEqual(seen, [403, 50], 'not on the player page');
    assert.deepStrictEqual(log.commands, []);
    assert.deepStrictEqual(log.seeks, []);
    seen.length = 0;

    w.location.hash = '#/video';
    for (const code of [403, 404, 405, 406, 427, 428]) {
        assert.ok(key(w, code).defaultPrevented, String(code));
    }
    assert.deepStrictEqual(log.commands, ['changesubtitletrack', 'changeaudiotrack', 'togglestats', 'changezoom', 'channelup', 'channeldown']);

    key(w, 48);
    key(w, 53);
    key(w, 57);
    assert.deepStrictEqual(log.seeks, [0, 50, 90]);
    assert.deepStrictEqual(seen, [], 'handled keys do not reach Jellyfin Web');

    // Typing into a field: digits are text
    const input = w.document.createElement('input');
    w.document.body.appendChild(input);
    input.focus();
    key(w, 49, input);
    assert.deepStrictEqual(log.seeks, [0, 50, 90]);
    assert.deepStrictEqual(seen, [49], 'passed on to the field');
    input.remove();

    // Not playing a video: keys go to Jellyfin Web
    video = false;
    key(w, 403);
    key(w, 50);
    assert.deepStrictEqual(seen, [49, 403, 50]);
    assert.strictEqual(log.commands.length, 6);
});

test('keys: the playback info overlay is filled while the video is paused or buffering', async () => {
    const env = makeEnv();
    const { web, events } = await makeWeb(env, { playingVideo: () => true });
    const { w, T } = env;
    let paused = true;
    const player = { id: 'p', paused: () => paused };
    const updates = [];
    web.playbackManager.getCurrentPlayer = () => player;
    events.on(player, 'timeupdate', () => updates.push(1));

    w.location.hash = '#/video';
    assert.strictEqual(T.refreshStats(), false, 'no overlay');

    // Like components/playerstats: shown at once, filled by the first time update
    const overlay = w.document.createElement('div');
    overlay.className = 'playerStats';
    overlay.innerHTML = '<div class="playerStats-content"><div class="playerStats-stats"></div></div>';
    w.document.body.appendChild(overlay);

    assert.strictEqual(T.refreshStats(), true, 'paused');
    assert.strictEqual(updates.length, 1);

    // Playing and filled: the player sends its own updates
    paused = false;
    overlay.querySelector('.playerStats-stats').innerHTML = '<div>x</div>';
    assert.strictEqual(T.refreshStats(), false);

    // Playing but still empty (buffering)
    overlay.querySelector('.playerStats-stats').innerHTML = '';
    assert.strictEqual(T.refreshStats(), true);

    // Hidden overlay, or another page
    overlay.classList.add('hide');
    assert.strictEqual(T.refreshStats(), false);
    overlay.classList.remove('hide');
    w.location.hash = '#/details?id=1';
    assert.strictEqual(T.refreshStats(), false);
    assert.strictEqual(updates.length, 2);

    // On its own: once a second while the overlay exists
    w.location.hash = '#/video';
    await sleep(1300);
    assert.ok(updates.length >= 3, 'the timer refreshes the overlay');
    overlay.remove();
    await sleep(1200);
    const count = updates.length;
    await sleep(1200);
    assert.strictEqual(updates.length, count, 'the timer stops with the overlay');
});

test('keys: MediaPause is given to Jellyfin Web as the pause command (no KeyboardEvent.code before Chromium 48)', async () => {
    const env = makeEnv();
    await makeWeb(env);
    const { w, log } = env;
    const seen = [];
    w.addEventListener('keydown', e => seen.push(e.keyCode));

    assert.ok(key(w, 19).defaultPrevented);
    assert.deepStrictEqual(log.commands, ['pause']);
    assert.deepStrictEqual(seen, [], 'no synthetic key event');
});

// OLED screensaver

test('OLED: the logo screensaver is turned on once for users who have none', async () => {
    const env = makeEnv({ oled: true, localStorage: { 'user2-screensaver': 'backdropscreensaver' } });
    const { w } = env;
    let user = null;
    w.ApiClient = { getCurrentUserId: () => user };
    const show = () => w.document.body.dispatchEvent(new w.CustomEvent('viewshow', { bubbles: true }));

    show();
    assert.strictEqual(w.localStorage.getItem('null-screensaver'), null, 'nobody signed in');

    user = 'user1';
    show();
    assert.strictEqual(w.localStorage.getItem('user1-screensaver'), 'logoscreensaver');

    w.localStorage.setItem('user1-screensaver', 'none'); // the user turns it off
    show();
    assert.strictEqual(w.localStorage.getItem('user1-screensaver'), 'none', 'the choice of the user is kept');

    user = 'user2';
    show();
    assert.strictEqual(w.localStorage.getItem('user2-screensaver'), 'backdropscreensaver', 'existing choice kept');

    const lcd = makeEnv({ oled: false });
    lcd.w.ApiClient = { getCurrentUserId: () => 'user1' };
    lcd.w.document.body.dispatchEvent(new lcd.w.CustomEvent('viewshow', { bubbles: true }));
    assert.strictEqual(lcd.w.localStorage.getItem('user1-screensaver'), null, 'not on LCD TVs');
});

// Log

function apiClient(w, log, result = { FileName: 'upload_jellyfin_1.log' }) {
    w.ApiClient = {
        accessToken: () => 'abcdef0123456789abcdef0123456789',
        getUrl: path => 'http://server:8096/' + path,
        ajax: request => {
            log.uploads.push(request);
            return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
        }
    };
}

test('log: console output kept, tokens hidden, uploaded as text to /ClientLog/Document', async () => {
    const env = makeEnv({ codecs: ['avc1', 'hvc1'] });
    const { w, log, T } = env;
    apiClient(w, log);

    w.console.log('playing url: http://server:8096/Videos/1/stream.mkv?Static=true&ApiKey=abcdef0123456789abcdef0123456789');
    w.console.error(new w.Error('boom'));
    w.console.warn({ a: 1 });

    const fileName = await T.logs.upload('test');
    assert.strictEqual(fileName, 'upload_jellyfin_1.log');

    const request = log.uploads[0];
    assert.strictEqual(request.type, 'POST');
    assert.strictEqual(request.url, 'http://server:8096/ClientLog/Document');
    assert.strictEqual(request.contentType, 'text/plain');
    assert.match(request.data, /== Device\nApp: Jellyfin for Tizen 12\.4\.700\nModel: QE65S95D/);
    assert.match(request.data, /== Codecs\nH\.264 ✓, HEVC ✓/);
    assert.match(request.data, /\[LOG\] playing url: .*ApiKey=\*\*\*/);
    assert.doesNotMatch(request.data, /abcdef0123456789abcdef0123456789/, 'token hidden');
    assert.match(request.data, /\[ERROR\] Error: boom/);
    assert.match(request.data, /\[WARN\] \{"a":1\}/);
});

test('log: sent automatically after a playback error, at most every 10 minutes; can be turned off', async () => {
    const env = makeEnv();
    const { w, log, T } = env;
    const { web } = await makeWeb(env);
    apiClient(w, log);
    let now = 1000000;
    w.Date.now = () => now;

    web.events.trigger(web.playbackManager, 'playbackerror', ['MEDIA_DECODE_ERROR']);
    await sleep(5);
    assert.strictEqual(log.uploads.length, 1);
    assert.match(log.uploads[0].data, /Playback error: MEDIA_DECODE_ERROR/);
    assert.deepStrictEqual(log.toasts, ['Log sent to the server: upload_jellyfin_1.log']);

    now += 5 * 60 * 1000;
    web.events.trigger(web.playbackManager, 'playbackerror', ['NETWORK_ERROR']);
    await sleep(5);
    assert.strictEqual(log.uploads.length, 1, 'not again within 10 minutes');

    now += 6 * 60 * 1000;
    T.settings.set('logUpload', 'off');
    web.events.trigger(web.playbackManager, 'playbackerror', ['NETWORK_ERROR']);
    await sleep(5);
    assert.strictEqual(log.uploads.length, 1, 'turned off');
});

test('log: clear errors when not signed in or the server refuses', async () => {
    const env = makeEnv();
    await assert.rejects(env.T.logs.upload('test'), /sign in to a server first/);

    const refused = Object.assign(new Error('Forbidden'), { status: 403 });
    apiClient(env.w, env.log, refused);
    await assert.rejects(env.T.logs.upload('test'), /log upload is disabled on the server/);
});

test('log: objects are serialised within a budget - depth, size, cycles; a shared object is not a cycle', () => {
    const { w, T } = makeEnv();
    const last = () => T.logs.lines().at(-1).replace(/^\S+ \[\w+\] /, '');

    const shared = { x: 1 };
    const cyclic = { name: 'c' };
    cyclic.self = cyclic;
    w.console.log('state', { a: shared, b: shared, deep: { l1: { l2: { l3: 1 } } }, list: [1, 'two', null, undefined], cyclic, date: new w.Date(0) });
    assert.strictEqual(last(), 'state {"a":{"x":1},"b":{"x":1},"deep":{"l1":{"l2":"[object]"}},"list":[1,"two",null,null],'
        + '"cyclic":{"name":"c","self":"[circular]"},"date":"1970-01-01T00:00:00.000Z"}');

    // A huge object: only what fits in a line is read
    let reads = 0;
    const items = Array.from({ length: 100000 }, (_, i) => ({ id: i, get name() { reads++; return 'item ' + i; } }));
    w.console.log({ items });
    assert.ok(reads < 500, 'read ' + reads + ' items');
    assert.ok(last().length <= 2001, 'line of ' + last().length);
    assert.match(last(), /^\{"items":\[\{"id":0,"name":"item 0"\},/);
});

test('log: the document is cut to 900,000 bytes of UTF-8 (the server limit is in bytes)', () => {
    const { w, T } = makeEnv();
    // 600 lines of 1800 bytes (990 characters): 1 MB, but less than 900,000 characters
    for (let i = 0; i < 600; i++) w.console.log(i + ' ' + 'Привет мир '.repeat(90));

    const text = T.logs.text();
    const bytes = Buffer.byteLength(text, 'utf8');
    assert.ok(text.length < 900000, 'characters: ' + text.length);
    assert.ok(bytes <= 900000 && bytes > 880000, 'bytes: ' + bytes);
    assert.strictEqual(T.logs.utf8Length(text), bytes);
    assert.match(text, /^Jellyfin for Tizen log\n/, 'the start is kept');
    assert.match(text, /\n\[…\]\n/);
    assert.match(text, /\] 599 Привет мир (Привет мир )+\n/, 'the end is kept');
    assert.doesNotMatch(text, /\] 100 Привет/, 'lines in the middle are cut');
});

test('log: an upload that gets no answer times out; pressing Send again meanwhile starts no other upload', async () => {
    const env = makeEnv();
    const { w, log, T } = env;
    w.ApiClient = {
        accessToken: () => 'abcdef0123456789abcdef0123456789',
        getUrl: path => 'http://server:8096/' + path,
        ajax: request => { log.uploads.push(request); return new w.Promise(() => {}); } // unreachable server
    };
    T.logs.timeout = 50;

    w.NativeShell.openClientSettings();
    const send = w.document.querySelector('.tizenSettingsSend');
    const status = () => w.document.querySelector('.tizenSettingsStatus').textContent;
    send.focus();
    send.click();
    send.click();
    send.click();
    assert.strictEqual(log.uploads.length, 1);
    assert.strictEqual(status(), 'Sending…');
    assert.strictEqual(send.getAttribute('aria-disabled'), 'true');
    assert.strictEqual(w.document.activeElement, send, 'keeps the focus');
    assert.strictEqual(T.logs.upload('auto'), T.logs.upload('auto again'), 'an automatic upload joins the running one');
    assert.strictEqual(log.uploads.length, 1);

    await sleep(80);
    assert.strictEqual(status(), 'Log not sent: the server does not answer');
    assert.strictEqual(send.getAttribute('aria-disabled'), null);
    assert.strictEqual(T.logs.isUploading(), false);

    send.click();
    assert.strictEqual(log.uploads.length, 2, 'can be sent again');
    await sleep(80);
});

// Client settings

test('client settings: player, log upload, send the log; Return closes', async () => {
    const env = makeEnv({ localStorage: {} });
    const { w, log, T } = env;
    apiClient(w, log);
    assert.ok(w.NativeShell.AppHost.supports('ClientSettings'), 'menu entry shown by Jellyfin Web');

    const before = w.document.createElement('button');
    w.document.body.appendChild(before);
    before.focus();

    w.NativeShell.openClientSettings();
    const dialog = w.document.querySelector('.tizenSettings');
    assert.ok(dialog.querySelector('.focuscontainer'), 'remote navigation scope');
    assert.strictEqual(w.document.activeElement, dialog.querySelector('.tizenSettingsPlayer'), 'first item focused');

    const player = () => dialog.querySelector('.tizenSettingsPlayer').textContent;
    assert.match(player(), /Auto \(AVPlay on Tizen 9\+, now: HTML5\)/);
    dialog.querySelector('.tizenSettingsPlayer').click();
    assert.strictEqual(T.avplay.mode(), 'avplay');
    assert.match(player(), /AVPlay \(native player/);
    dialog.querySelector('.tizenSettingsPlayer').click();
    assert.strictEqual(T.avplay.mode(), 'html');
    dialog.querySelector('.tizenSettingsPlayer').click();
    assert.strictEqual(T.avplay.mode(), 'auto');

    dialog.querySelector('.tizenSettingsLog').click();
    assert.strictEqual(T.logs.autoUploadEnabled(), false);
    assert.match(dialog.querySelector('.tizenSettingsLog').textContent, /: off$/);

    dialog.querySelector('.tizenSettingsSend').click();
    await sleep(5);
    assert.strictEqual(log.uploads.length, 1);
    assert.strictEqual(dialog.querySelector('.tizenSettingsStatus').textContent, 'Log sent to the server: upload_jellyfin_1.log');
    assert.match(dialog.querySelector('.tizenSettingsInfo').textContent, /App 12\.4\.700\nTV QE65S95D, Tizen 6\nCodecs: /);

    const seen = [];
    w.addEventListener('keydown', e => seen.push(e.keyCode));
    assert.ok(key(w, 10009, w.document.activeElement).defaultPrevented);
    assert.strictEqual(w.document.querySelector('.tizenSettings'), null, 'closed');
    assert.deepStrictEqual(seen, [], 'Return not passed to Jellyfin Web (it would go back)');
    assert.strictEqual(w.document.activeElement, before, 'focus restored');
    key(w, 10009);
    assert.deepStrictEqual(seen, [10009], 'Return works normally after closing');
});

test('client settings: in Russian', () => {
    const env = makeEnv();
    Object.defineProperty(env.w.navigator, 'language', { value: 'ru-RU', configurable: true });
    env.w.NativeShell.openClientSettings();
    assert.match(env.w.document.querySelector('.tizenSettings h2').textContent, /Настройки клиента/);
    assert.match(env.w.document.querySelector('.tizenSettingsPlayer').textContent, /Видеоплеер: Авто/);
});

test('texts: in the display language chosen in Jellyfin Web, else the language of the TV', async () => {
    const env = makeEnv();
    const { web } = await makeWeb(env);
    const { w, T } = env;
    let locale;
    web.globalize = { ...web.globalize, getCurrentLocale: () => locale };

    assert.strictEqual(T.t('settingsTitle'), 'Client settings', 'not known yet: the TV (en-US)');
    locale = 'ru';
    assert.strictEqual(T.t('settingsTitle'), 'Настройки клиента');

    Object.defineProperty(w.navigator, 'language', { value: 'ru-RU', configurable: true });
    locale = 'en-us';
    assert.strictEqual(T.t('settingsTitle'), 'Client settings', 'Jellyfin Web in English on a Russian TV');
    locale = 'de';
    assert.strictEqual(T.t('settingsTitle'), 'Client settings', 'not translated: English');
});

// Server discovery

const JELLYFIN = (id, name) => ({ Id: id, ServerName: name, ProductName: 'Jellyfin Server', Version: '12.4.0' });

// Missing hosts time out after 20 ms instead of 1.5 s, so that whole subnets are scanned quickly
function scanEnv(opts) {
    const env = makeEnv(opts);
    env.T.discovery.probeTimeout = 20;
    return env;
}

test('discovery: HTTPS port 8920, base URL /jellyfin and redirects', async () => {
    const env = scanEnv({
        network: { ip: '192.168.2.150', mask: '255.255.255.0' },
        answers: {
            'https://192.168.2.20:8920/System/Info/Public': JELLYFIN('tls', 'TLS'),
            // Answers but isn't Jellyfin: probed with the base URL
            'http://192.168.2.30:8096/System/Info/Public': { status: 404, body: 'Not found' },
            'http://192.168.2.30:8096/jellyfin/System/Info/Public': JELLYFIN('base', 'Base URL'),
            // Redirected to the base URL by the server
            'http://192.168.2.40:8096/System/Info/Public': { body: JELLYFIN('redirect', 'Redirected'), redirect: 'http://192.168.2.40:8096/media/System/Info/Public' }
        }
    });

    const servers = plain(await env.w.NativeShell.findServers(10000));
    assert.deepStrictEqual(servers.map(s => [s.Name, s.Address]).sort(), [
        ['Base URL', 'http://192.168.2.30:8096/jellyfin'],
        ['Redirected', 'http://192.168.2.40:8096/media'],
        ['TLS', 'https://192.168.2.20:8920']
    ]);
    assert.ok(env.log.requests.includes('https://192.168.2.99:8920/System/Info/Public'), 'HTTPS probed on all hosts');
    assert.ok(!env.log.requests.includes('http://192.168.2.99:8096/jellyfin/System/Info/Public'), 'base URL only for hosts that answer');
});

test('discovery: subnets of found and saved servers are probed too (at most 4)', async () => {
    const credentials = { Servers: [
        { ManualAddress: 'http://10.0.5.20:8096' },
        { LocalAddress: 'https://172.16.1.5:8920' },
        { ManualAddress: 'https://jellyfin.example.com' }, // not a private address
        { ManualAddress: 'http://192.168.9.9:8096' }
    ] };
    const env = scanEnv({
        network: { ip: '192.168.2.150', mask: '255.255.255.0' },
        localStorage: { 'tizen-discoverySubnets': JSON.stringify(['192.168.7']), jellyfin_credentials: JSON.stringify(credentials) },
        servers: { '10.0.5.20': JELLYFIN('far', 'Other subnet') }
    });
    env.w.location.hash = '#/selectserver'; // with saved servers the network is searched on the server pages only

    const servers = plain(await env.w.NativeShell.findServers(20000));
    assert.deepStrictEqual(servers.map(s => s.Address), ['http://10.0.5.20:8096']);

    assert.deepStrictEqual(env.log.requests.slice(0, 3), ['http://10.0.5.20:8096', 'https://172.16.1.5:8920', 'http://192.168.9.9:8096']
        .map(base => base + '/System/Info/Public'), 'the saved addresses first');

    const subnetOf = u => new URL(u).hostname.split('.').slice(0, 3).join('.');
    const subnets = new Set(env.log.requests.slice(3).map(subnetOf));
    assert.deepStrictEqual([...subnets].sort(), ['10.0.5', '192.168.2', '192.168.7'].concat('172.16.1').sort(), 'TV, remembered and saved subnets, at most 4');
    assert.strictEqual(env.log.requests.filter(u => subnetOf(u) === '192.168.9').length, 1, 'the 5th subnet is not scanned, only the saved address');

    assert.deepStrictEqual(JSON.parse(env.w.localStorage.getItem('tizen-discoverySubnets')), ['10.0.5', '192.168.7'], 'found subnet remembered first');
    assert.deepStrictEqual(JSON.parse(env.w.localStorage.getItem('tizen-discoveryAddresses')), ['http://10.0.5.20:8096'], 'found address remembered');
});
