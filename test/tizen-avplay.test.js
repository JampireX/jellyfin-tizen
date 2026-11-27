// Tests for the AVPlay player (tizen/avplay.js) with a fake AVPlay and Jellyfin Web modules
import assert from 'node:assert';
import { test } from 'node:test';

import { makeEnv, makeWeb, plain, sleep } from './helpers/tv.js';

const TIZEN9_UA = 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 9.0) AppleWebKit/537.36 (KHTML, like Gecko) 120.0.6099.5/9.0 TV Safari/537.36';
const URL_ = 'http://server:8096/Videos/item1/stream.mkv?Static=true&mediaSourceId=ms1&ApiKey=token';

function mediaSource(extra = {}) {
    return {
        Id: 'ms1',
        RunTimeTicks: 72000000000,
        DefaultAudioStreamIndex: 1,
        DefaultSubtitleStreamIndex: -1,
        MediaStreams: [
            { Index: 0, Type: 'Video', Codec: 'hevc' },
            { Index: 1, Type: 'Audio', Codec: 'eac3', Language: 'eng' },
            { Index: 2, Type: 'Audio', Codec: 'aac', Language: 'rus' },
            { Index: 3, Type: 'Subtitle', Codec: 'subrip', IsExternal: true, DeliveryMethod: 'External', DeliveryUrl: '/Videos/item1/ms1/Subtitles/3/0/Stream.vtt?ApiKey=token' },
            { Index: 4, Type: 'Subtitle', Codec: 'subrip', DeliveryMethod: 'Embed' },
            { Index: 5, Type: 'Subtitle', Codec: 'pgssub', DeliveryMethod: 'Encode' }
        ],
        ...extra
    };
}

function streamInfo(extra = {}) {
    return {
        url: URL_,
        mediaType: 'Video',
        playMethod: 'DirectPlay',
        fullscreen: true,
        playerStartPositionTicks: 0,
        item: { Id: 'item1', ServerId: 'srv', MediaType: 'Video' },
        mediaSource: mediaSource(extra.mediaSource),
        ...extra,
        ...(extra.mediaSource ? { mediaSource: mediaSource(extra.mediaSource) } : {})
    };
}

// An environment where AVPlay is enabled, with a player and recorded player events
async function setup(t, opts = {}) {
    const env = makeEnv({ localStorage: { 'tizen-player': 'avplay' }, ...opts });
    const { web, player, events } = await makeWeb(env, opts.web);
    const fired = [];
    for (const type of ['playing', 'pause', 'unpause', 'timeupdate', 'stopped', 'error', 'beginFetch', 'endFetch']) {
        events.on(player, type, (e, arg) => fired.push(arg === undefined ? type : [type, arg]));
    }
    const calls = () => env.log.avplay.map(c => c[0]);
    return { ...env, web, player, fired, calls };
}

test('player mode: Auto uses AVPlay on Tizen 9+ only; the setting overrides; no AVPlay API, no AVPlay', async () => {
    let env = makeEnv();
    assert.strictEqual(env.T.avplay.mode(), 'auto');
    assert.strictEqual(env.T.avplay.isEnabled(), false, 'Tizen 6: HTML5');

    env = makeEnv({ userAgent: TIZEN9_UA });
    assert.strictEqual(env.T.avplay.isEnabled(), true, 'Tizen 9: AVPlay');

    env = makeEnv({ userAgent: TIZEN9_UA, localStorage: { 'tizen-player': 'html' } });
    assert.strictEqual(env.T.avplay.isEnabled(), false);

    env = makeEnv({ localStorage: { 'tizen-player': 'avplay' } });
    assert.strictEqual(env.T.avplay.isEnabled(), true);

    env = makeEnv({ userAgent: TIZEN9_UA, avplay: false });
    assert.strictEqual(env.T.avplay.isEnabled(), false);
});

test('plugin: registered through NativeShell, takes Jellyfin Web modules, plays videos and audio but not theme videos', async t => {
    const env = makeEnv({ localStorage: { 'tizen-player': 'avplay' } });
    assert.deepStrictEqual(plain(env.w.NativeShell.getPlugins()), ['TizenAvplayPlayer']);

    const { web, player } = await makeWeb(env);
    assert.strictEqual(env.T.web, web, 'modules available to the adapter');
    assert.strictEqual(player.type, 'mediaplayer');
    assert.strictEqual(player.isLocalPlayer, true);
    assert.ok(player.priority < 1, 'before the HTML5 players');

    assert.ok(player.canPlayMediaType('Video') && player.canPlayMediaType('Audio'));
    assert.ok(!player.canPlayMediaType('Book'));
    assert.ok(player.canPlayItem({ MediaType: 'Video' }, { fullscreen: true }));
    assert.ok(player.canPlayItem({ MediaType: 'Audio' }, { fullscreen: false }));
    assert.ok(!player.canPlayItem({ MediaType: 'Video' }, { fullscreen: false }), 'theme videos stay on HTML5');

    env.T.avplay.setMode('html');
    assert.ok(!player.canPlayMediaType('Video'));
});

test('play: open, display, seek to the start position before prepare, play; OSD, loading, screensaver', async t => {
    const s = await setup(t);
    const start = 600000; // 10 min

    await s.player.play(streamInfo({ playerStartPositionTicks: start * 10000 }));

    assert.deepStrictEqual(s.log.avplay.slice(0, 7).map(c => c.slice(0, 2)), [
        ['open', URL_],
        ['setListener'],
        ['setDisplayRect', 0],
        ['setDisplayMethod', 'PLAYER_DISPLAY_MODE_AUTO_ASPECT_RATIO'],
        ['seekTo', start],
        ['prepareAsync'],
        ['play']
    ]);
    assert.deepStrictEqual(s.log.avplay.find(c => c[0] === 'setDisplayRect'), ['setDisplayRect', 0, 0, 1920, 1080]);
    assert.strictEqual(s.log.avplay.find(c => c[0] === 'seekTo')[2], 'IDLE');
    assert.strictEqual(s.av.state, 'PLAYING');
    assert.ok(s.fired.includes('playing'));
    assert.strictEqual(s.player.currentTime(), start);
    assert.strictEqual(s.player.duration(), 7200000);
    assert.deepStrictEqual(s.log.loading, ['show', 'hide']);
    assert.deepStrictEqual(s.log.screensaver, [0], 'system screensaver off');

    await sleep(5);
    assert.strictEqual(s.log.osd, 1, 'video OSD shown');
    const container = s.w.document.querySelector('.tizenAvplayContainer');
    assert.ok(container, 'container for subtitles');
    assert.ok(!container.classList.contains('tizenAvplayContainer-onTop'), 'transparent after start');
    assert.ok(s.w.document.documentElement.classList.contains('tizenAvplayVideo'), 'page transparent');
    assert.ok(s.w.document.getElementById('tizenAvplayObject'), 'AVPlay object element');
});

test('display rect follows the 1920-wide coordinates of AVPlay for larger windows', async t => {
    const s = await setup(t, { innerWidth: 3840, innerHeight: 2160 });
    Object.defineProperty(s.w.document.documentElement, 'clientWidth', { value: 3840, configurable: true });
    Object.defineProperty(s.w.document.documentElement, 'clientHeight', { value: 2160, configurable: true });
    await s.player.play(streamInfo());
    assert.deepStrictEqual(s.log.avplay.find(c => c[0] === 'setDisplayRect'), ['setDisplayRect', 0, 0, 1920, 1080]);
});

test('seek before prepare refused by the TV: seek after the start', async t => {
    const s = await setup(t, { avplayOptions: { seekInIdleFails: true } });
    await s.player.play(streamInfo({ playerStartPositionTicks: 300000 * 10000 }));
    await sleep(10);
    const seeks = s.log.avplay.filter(c => c[0] === 'seekTo');
    assert.deepStrictEqual(seeks.map(c => [c[1], c[2]]), [[300000, 'IDLE'], [300000, 'PLAYING']]);
});

test('start failure: the promise rejects (Jellyfin Web retries with transcoding), everything is released', async t => {
    const s = await setup(t, { avplayOptions: { prepareFails: 'PLAYER_ERROR_NOT_SUPPORTED_FILE' } });

    await assert.rejects(s.player.play(streamInfo()), err => err.name === 'NotSupportedError');
    assert.strictEqual(s.av.state, 'NONE', 'closed');
    assert.strictEqual(s.w.document.querySelector('.tizenAvplayContainer'), null);
    assert.ok(!s.w.document.documentElement.classList.contains('tizenAvplayVideo'));
    assert.deepStrictEqual(s.log.loading, ['show', 'hide']);

    const other = await setup(t, { avplayOptions: { prepareFails: 'PLAYER_ERROR_CONNECTION_FAILED' } });
    await assert.rejects(other.player.play(streamInfo()), err => err.name === 'AVPlayError');
});

test('time updates, pause and resume, end of stream', async t => {
    const s = await setup(t);
    await s.player.play(streamInfo());

    s.av.fire('oncurrentplaytime', 5000);
    assert.strictEqual(s.player.currentTime(), 5000);
    assert.ok(s.fired.includes('timeupdate'));

    s.player.pause();
    assert.strictEqual(s.av.state, 'PAUSED');
    assert.strictEqual(s.player.paused(), true);
    assert.deepStrictEqual(s.log.screensaver, [0, 1], 'screensaver back while paused');

    s.player.playPause();
    assert.strictEqual(s.av.state, 'PLAYING');
    assert.deepStrictEqual(s.fired.filter(f => f === 'pause' || f === 'unpause'), ['pause', 'unpause']);

    s.av.fire('onstreamcompleted');
    assert.deepStrictEqual(plain(s.fired.at(-1)), ['stopped', { src: URL_ }]);
    assert.strictEqual(s.av.state, 'NONE');
    assert.strictEqual(s.w.document.querySelector('.tizenAvplayContainer'), null);
    assert.ok(!s.w.document.documentElement.classList.contains('tizenAvplayVideo'));
    assert.strictEqual(s.log.screensaver.at(-1), 1);
    assert.strictEqual(s.T.avplay.isActive(), false);
});

test('seeking: position reported at once, seeks during a seek are merged into the last one', async t => {
    const s = await setup(t, { avplayOptions: { seekDelay: 20 } });
    await s.player.play(streamInfo());

    s.player.currentTime(10000);
    s.player.currentTime(20000);
    s.player.currentTime(30000);
    assert.strictEqual(s.player.currentTime(), 30000, 'target shown at once');

    s.av.fire('oncurrentplaytime', 1234);
    assert.strictEqual(s.player.currentTime(), 30000, 'stale times ignored during a seek');

    await sleep(80);
    assert.deepStrictEqual(s.log.avplay.filter(c => c[0] === 'seekTo').map(c => c[1]), [10000, 30000]);
    assert.ok(s.player.seekable(), 'direct play is seekable');
});

test('runtime error: an error event of the right type; transcodes are not seekable by the player', async t => {
    const s = await setup(t);
    await s.player.play(streamInfo({ playMethod: 'Transcode', url: 'http://server:8096/videos/item1/master.m3u8?ApiKey=token' }));
    assert.strictEqual(s.player.seekable(), false);
    assert.strictEqual(s.player.canSetAudioStreamIndex(), false);

    s.av.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    assert.deepStrictEqual(plain(s.fired.at(-1)), ['error', { type: 'NETWORK_ERROR' }]);
    assert.strictEqual(s.av.state, 'NONE');
});

test('stop: stopped event, resolves; stop during loading resolves the pending start', async t => {
    const s = await setup(t);
    await s.player.play(streamInfo());
    await s.player.stop(true);
    assert.deepStrictEqual(plain(s.fired.at(-1)), ['stopped', { src: URL_ }]);
    assert.strictEqual(s.w.document.getElementById('tizenAvplayObject'), null, 'destroyed');

    const slow = await setup(t, { avplayOptions: { prepareDelay: 50 } });
    const starting = slow.player.play(streamInfo());
    await slow.player.stop();
    await starting;
    await sleep(70);
    assert.ok(!slow.calls().includes('play'), 'not started after stop');
});

test('a new stream of the same item closes the previous one; its late callbacks are ignored', async t => {
    const s = await setup(t);
    await s.player.play(streamInfo());
    const oldListener = s.log.avplay.filter(c => c[0] === 'setListener').length;

    await s.player.play(streamInfo({ playMethod: 'Transcode', url: 'http://server:8096/videos/item1/master.m3u8' }));
    const calls = s.calls();
    const open = calls.lastIndexOf('open');
    assert.deepStrictEqual(calls.slice(open - 2, open), ['stop', 'close'], 'previous stream closed first');
    assert.strictEqual(s.log.avplay.filter(c => c[0] === 'setListener').length, oldListener + 1);
    assert.strictEqual(s.w.document.querySelectorAll('.tizenAvplayContainer').length, 1, 'container reused');
    assert.ok(!s.fired.some(f => Array.isArray(f) && f[0] === 'stopped'), 'no stopped event for a stream change');
});

test('audio tracks: Jellyfin stream index mapped to the AVPlay track; the default is applied at start', async t => {
    const s = await setup(t, {
        avplayOptions: {
            tracks: [
                { index: 0, type: 'VIDEO', extra_info: '{"fourCC":"hvc1","Width":3840,"Height":2160}' },
                { index: 1, type: 'AUDIO', extra_info: '{"language":"eng","channels":6,"fourCC":"ec-3"}' },
                { index: 2, type: 'AUDIO', extra_info: '{"language":"rus","channels":2,"fourCC":"mp4a"}' },
                { index: 3, type: 'TEXT', extra_info: '{"track_lang":"eng"}' }
            ]
        }
    });
    await s.player.play(streamInfo({ mediaSource: { DefaultAudioStreamIndex: 2 } }));
    await sleep(5);
    assert.deepStrictEqual(s.log.avplay.filter(c => c[0] === 'setSelectTrack'), [['setSelectTrack', 'AUDIO', 2]]);

    s.player.setAudioStreamIndex(1);
    assert.deepStrictEqual(s.log.avplay.filter(c => c[0] === 'setSelectTrack').at(-1), ['setSelectTrack', 'AUDIO', 1]);

    const stats = await s.player.getStats();
    assert.deepStrictEqual(plain(stats.categories[0].stats.map(x => x.label)), ['Player', 'Play method', 'Video', 'Audio 1', 'Audio 2']);
});

test('external subtitles: fetched as JSON from the server and drawn by time, with offset; off with -1', async t => {
    const subUrl = 'http://server:8096/Videos/item1/ms1/Subtitles/3/0/Stream.js?ApiKey=token';
    const s = await setup(t, {
        answers: {
            [subUrl]: { TrackEvents: [
                { StartPositionTicks: 10000000, EndPositionTicks: 30000000, Text: 'Hello {\\i1}world{\\i0}\\Nsecond <b>line</b>' },
                { StartPositionTicks: 50000000, EndPositionTicks: 60000000, Text: 'Later' }
            ] }
        }
    });
    await s.player.play(streamInfo({ mediaSource: { DefaultSubtitleStreamIndex: 3 } }));
    await sleep(10);

    assert.ok(s.log.requests.includes(subUrl), '.vtt delivery URL fetched as .js');
    assert.ok(s.fired.includes('beginFetch') && s.fired.includes('endFetch'));
    const text = () => s.w.document.querySelector('.tizenAvplaySubtitlesText').textContent;

    s.av.fire('oncurrentplaytime', 2000);
    assert.strictEqual(text(), 'Hello world\nsecond line', 'tags removed, line breaks kept');
    s.av.fire('oncurrentplaytime', 4000);
    assert.strictEqual(text(), '');

    s.player.setSubtitleOffset(1.5); // positive: subtitles 1.5 s earlier, like Jellyfin Web
    s.av.fire('oncurrentplaytime', 4000);
    assert.strictEqual(text(), 'Later');

    s.player.setSubtitleStreamIndex(-1);
    s.av.fire('oncurrentplaytime', 2000);
    assert.strictEqual(text(), '');
});

test('burnt-in default subtitles are not drawn; embedded subtitles come from AVPlay', async t => {
    const s = await setup(t, {
        avplayOptions: { tracks: [{ index: 0, type: 'VIDEO' }, { index: 1, type: 'AUDIO' }, { index: 2, type: 'TEXT' }] }
    });
    await s.player.play(streamInfo({ mediaSource: { DefaultSubtitleStreamIndex: 5 } }));
    await sleep(5);
    assert.ok(!s.log.avplay.some(c => c[0] === 'setSelectTrack' && c[1] === 'TEXT'));

    s.player.setSubtitleStreamIndex(4);
    assert.deepStrictEqual(s.log.avplay.filter(c => c[0] === 'setSelectTrack').at(-1), ['setSelectTrack', 'TEXT', 2]);
    assert.deepStrictEqual(s.log.avplay.filter(c => c[0] === 'setSilentSubtitle').at(-1), ['setSilentSubtitle', false]);

    s.av.fire('onsubtitlechange', '30', 'Embedded text', '0');
    assert.strictEqual(s.w.document.querySelector('.tizenAvplaySubtitlesText').textContent, 'Embedded text');
    await sleep(50);
    assert.strictEqual(s.w.document.querySelector('.tizenAvplaySubtitlesText').textContent, '', 'hidden after its duration');
});

test('audio items: no video container or display rect', async t => {
    const s = await setup(t);
    await s.player.play(streamInfo({ mediaType: 'Audio', fullscreen: false, url: 'http://server:8096/Audio/a1/stream.flac?Static=true' }));
    assert.strictEqual(s.w.document.querySelector('.tizenAvplayContainer'), null);
    assert.ok(!s.calls().includes('setDisplayRect'));
    assert.strictEqual(s.log.osd, undefined, 'no video OSD');
    assert.strictEqual(s.av.state, 'PLAYING');
});

test('device profile for AVPlay: text subtitles, image subtitles burnt in, FLAC added', async t => {
    const builder = options => ({
        options,
        DirectPlayProfiles: [
            { Container: 'mkv', Type: 'Video', VideoCodec: 'h264,hevc', AudioCodec: 'aac,eac3' },
            { Container: 'mp3', Type: 'Audio' }
        ],
        TranscodingProfiles: [],
        CodecProfiles: [],
        SubtitleProfiles: [
            { Format: 'vtt', Method: 'External' },
            { Format: 'pgssub', Method: 'External' },
            { Format: 'ass', Method: 'External' }
        ]
    });
    const s = await setup(t, { web: { profileBuilder: builder } });

    const profile = await s.player.getDeviceProfile({ Id: 'item1' });
    assert.strictEqual(profile.options.enableSsaRender, false);
    assert.strictEqual(profile.options.enablePgsRender, false);
    assert.strictEqual(profile.DirectPlayProfiles[0].AudioCodec, 'aac,eac3,flac');
    assert.strictEqual(profile.DirectPlayProfiles[1].Container, 'mp3,flac');
    assert.deepStrictEqual(plain(profile.SubtitleProfiles.map(p => p.Format)), ['vtt', 'ass']);
    assert.strictEqual(s.T.profile.target, null, 'target reset');

    // The HTML5 players get the profile of Jellyfin Web
    const html = s.w.NativeShell.AppHost.getDeviceProfile(builder);
    assert.strictEqual(html.options.enableSsaRender, true);
    assert.strictEqual(html.DirectPlayProfiles[0].AudioCodec, 'aac,eac3');
});

test('multitasking: paused and suspended when hidden, restored paused', async t => {
    const s = await setup(t);
    await s.player.play(streamInfo());
    let hidden = false;
    Object.defineProperty(s.w.document, 'hidden', { get: () => hidden });

    hidden = true;
    s.w.document.dispatchEvent(new s.w.Event('visibilitychange'));
    assert.deepStrictEqual(s.calls().slice(-2), ['pause', 'suspend']);

    hidden = false;
    s.w.document.dispatchEvent(new s.w.Event('visibilitychange'));
    assert.strictEqual(s.calls().at(-1), 'restore');
    assert.strictEqual(s.player.paused(), true);
    assert.strictEqual(s.log.reloads, 0, 'no reload during playback');
});

test('aspect ratio: AVPlay display methods, saved in the app settings', async t => {
    const s = await setup(t);
    await s.player.play(streamInfo());
    assert.deepStrictEqual(plain(s.player.getSupportedAspectRatios().map(r => r.id)), ['auto', 'fill']);
    s.player.setAspectRatio('fill');
    assert.deepStrictEqual(s.log.avplay.at(-1), ['setDisplayMethod', 'PLAYER_DISPLAY_MODE_FULL_SCREEN']);
    assert.strictEqual(s.web.appSettings.aspectRatio(), 'fill');
    s.player.setAspectRatio('cover');
    assert.strictEqual(s.player.getAspectRatio(), 'auto', 'unsupported: auto');
});

// Methods of Jellyfin Web 12's HTML5 video player (plugins/htmlVideoPlayer) that playbackManager and the video page
// call on a local player
const PLAYER_METHODS = ['canPlayMediaType', 'supportsPlayMethod', 'getDeviceProfile', 'currentSrc', 'play', 'stop',
    'destroy', 'currentTime', 'duration', 'seekable', 'getBufferedRanges', 'paused', 'pause', 'unpause', 'resume',
    'canSetAudioStreamIndex', 'setAudioStreamIndex', 'setSubtitleStreamIndex', 'setSecondarySubtitleStreamIndex',
    'getSubtitleOffset', 'setSubtitleOffset', 'resetSubtitleOffset', 'enableShowingSubtitleOffset',
    'disableShowingSubtitleOffset', 'isShowingSubtitleOffsetEnabled', 'getAspectRatio', 'setAspectRatio',
    'getSupportedAspectRatios', 'supports', 'setBrightness', 'getBrightness', 'getPlaybackRate', 'setPlaybackRate',
    'getSupportedPlaybackRates', 'togglePictureInPicture', 'toggleAirPlay', 'getVolume', 'setVolume', 'volumeUp',
    'volumeDown', 'isMuted', 'setMute', 'getStats'];

test('contract: the methods of Jellyfin Web\'s HTML5 player are implemented', async t => {
    const s = await setup(t);
    const missing = PLAYER_METHODS.filter(m => typeof s.player[m] !== 'function');
    assert.deepStrictEqual(missing, []);
    assert.strictEqual(s.player.isPlaying, undefined, 'isPlaying falls back to currentSrc()');
    assert.strictEqual(s.player.currentSrc(), null);
    await s.player.play(streamInfo());
    assert.strictEqual(s.player.currentSrc(), URL_);
});
