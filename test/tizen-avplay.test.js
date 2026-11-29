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
    const order = [];
    const starting = slow.player.play(streamInfo()).then(() => order.push('start handled'));
    slow.web.events.on(slow.player, 'stopped', () => order.push('stopped'));
    await slow.player.stop();
    await starting;
    await sleep(70);
    assert.ok(!slow.calls().includes('play'), 'not started after stop');
    // Jellyfin Web handles the resolved start first, then the stop: otherwise the item would stay "playing"
    assert.deepStrictEqual(order, ['start handled', 'stopped']);
});

test('destroy: the video page transparency is reset (like the HTML5 player), the player is no longer active', async t => {
    const s = await setup(t);
    await s.player.play(streamInfo());
    assert.ok(s.T.avplay.isActive());
    s.av.fire('onerror', 'PLAYER_ERROR_CONNECTION_FAILED');
    s.player.destroy();
    assert.deepStrictEqual(s.log.transparency, ['none']);
    assert.strictEqual(s.T.avplay.isActive(), false, 'a failed playback is not active any more');
    assert.strictEqual(s.player.currentSrc(), null);

    // Music doesn't touch the transparency
    const music = await setup(t);
    await music.player.play(streamInfo({ mediaType: 'Audio', fullscreen: false, url: 'http://server:8096/Audio/a1/stream.flac?Static=true' }));
    await music.player.stop(true);
    assert.deepStrictEqual(music.log.transparency, []);
});

test('start position: a TV that never answers the seek before prepare still starts, then seeks', async t => {
    const s = await setup(t, { avplayOptions: { seekInIdleSilent: true } });
    s.T.avplay.timeouts.startSeek = 20;
    await s.player.play(streamInfo({ playerStartPositionTicks: 300000 * 10000 }));
    await sleep(10);
    assert.strictEqual(s.av.state, 'PLAYING');
    assert.deepStrictEqual(s.log.avplay.filter(c => c[0] === 'seekTo').map(c => [c[1], c[2]]), [[300000, 'IDLE'], [300000, 'PLAYING']]);
});

test('start position: a late seek error of a closed stream does not move the next one', async t => {
    const s = await setup(t, { avplayOptions: { seekInIdleFails: true, prepareDelay: 5 } });
    const first = s.player.play(streamInfo({ playerStartPositionTicks: 300000 * 10000 }));
    await s.player.play(streamInfo({ playerStartPositionTicks: 0 }));
    await first;
    await sleep(20);
    assert.deepStrictEqual(s.log.avplay.filter(c => c[0] === 'seekTo').map(c => c[1]), [300000], 'no seek in the second stream');
});

test('seek to the beginning while loading is not lost', async t => {
    const s = await setup(t, { avplayOptions: { prepareDelay: 20 } });
    const starting = s.player.play(streamInfo({ playerStartPositionTicks: 600000 * 10000 }));
    s.player.currentTime(0);
    await starting;
    await sleep(10);
    assert.deepStrictEqual(s.log.avplay.filter(c => c[0] === 'seekTo').map(c => [c[1], c[2]]).at(-1), [0, 'PLAYING']);
});

test('calls during a seek wait for its end (AVPlay refuses them): pause, audio track, aspect ratio, suspend', async t => {
    const s = await setup(t, {
        avplayOptions: {
            seekDelay: 30,
            tracks: [{ index: 0, type: 'VIDEO' }, { index: 1, type: 'AUDIO' }, { index: 2, type: 'AUDIO' }]
        }
    });
    await s.player.play(streamInfo());
    await sleep(5);

    s.player.currentTime(60000);
    s.player.pause();
    s.player.setAudioStreamIndex(2);
    s.player.setAspectRatio('fill');
    assert.strictEqual(s.player.paused(), true, 'paused at once for the UI');
    assert.strictEqual(s.av.state, 'PLAYING', 'AVPlay paused after the seek');

    await sleep(60);
    assert.ok(!s.log.avplay.some(c => c[1] === 'refused'), JSON.stringify(s.log.avplay.filter(c => c[1] === 'refused')));
    assert.strictEqual(s.av.state, 'PAUSED');
    assert.deepStrictEqual(s.log.avplay.filter(c => c[0] === 'setSelectTrack').at(-1), ['setSelectTrack', 'AUDIO', 2]);
    assert.deepStrictEqual(s.log.avplay.filter(c => c[0] === 'setDisplayMethod').at(-1), ['setDisplayMethod', 'PLAYER_DISPLAY_MODE_FULL_SCREEN']);

    // Pause and unpause during one seek: AVPlay ends up playing
    s.player.unpause();
    s.player.currentTime(120000);
    s.player.pause();
    s.player.unpause();
    await sleep(60);
    assert.strictEqual(s.av.state, 'PLAYING');
    assert.ok(!s.log.avplay.some(c => c[1] === 'refused'));
});

test('start at a position the TV refuses before prepare: the default audio track is set after the seek', async t => {
    const s = await setup(t, {
        avplayOptions: {
            seekInIdleFails: true,
            seekDelay: 30,
            tracks: [{ index: 0, type: 'VIDEO' }, { index: 1, type: 'AUDIO' }, { index: 2, type: 'AUDIO' }]
        }
    });
    await s.player.play(streamInfo({ playerStartPositionTicks: 300000 * 10000, mediaSource: { DefaultAudioStreamIndex: 2 } }));
    await sleep(60);
    assert.ok(!s.log.avplay.some(c => c[1] === 'refused'));
    assert.deepStrictEqual(s.log.avplay.filter(c => c[0] === 'setSelectTrack'), [['setSelectTrack', 'AUDIO', 2]]);
});

test('pause while loading: stays paused after the start; a new stream while paused plays and says so', async t => {
    const s = await setup(t, { avplayOptions: { prepareDelay: 20 } });
    const starting = s.player.play(streamInfo());
    s.player.pause();
    await starting;
    assert.strictEqual(s.av.state, 'READY', 'not played');
    assert.strictEqual(s.player.paused(), true);
    assert.ok(!s.fired.includes('playing'));
    s.player.unpause();
    assert.strictEqual(s.av.state, 'PLAYING');

    s.player.pause();
    s.fired.length = 0;
    await s.player.play(streamInfo({ playMethod: 'Transcode', url: 'http://server:8096/videos/item1/master.m3u8' }));
    assert.strictEqual(s.av.state, 'PLAYING');
    assert.strictEqual(s.player.paused(), false);
    assert.deepStrictEqual(s.fired.filter(f => f === 'playing' || f === 'unpause'), ['playing', 'unpause']);
});

test('buffering after the start shows the loading indicator of fullscreen videos', async t => {
    const s = await setup(t);
    const starting = s.player.play(streamInfo());
    s.av.fire('onbufferingstart');
    s.av.fire('onbufferingcomplete');
    await starting;
    assert.deepStrictEqual(s.log.loading, ['show', 'hide'], 'nothing extra while starting');

    s.av.fire('onbufferingstart');
    s.av.fire('onbufferingstart');
    assert.deepStrictEqual(s.log.loading, ['show', 'hide', 'show']);
    s.av.fire('onbufferingcomplete');
    assert.deepStrictEqual(s.log.loading, ['show', 'hide', 'show', 'hide']);

    const music = await setup(t);
    await music.player.play(streamInfo({ mediaType: 'Audio', fullscreen: false, url: 'http://server:8096/Audio/a1/stream.flac?Static=true' }));
    music.av.fire('onbufferingstart');
    assert.ok(!music.log.loading.includes('show'), 'no indicator over the UI for music');
});

test('skip forward/back: AVPlay jumps; clamped at the ends; during a seek merged; without jumps a seek', async t => {
    const s = await setup(t, { avplayOptions: { seekDelay: 20, duration: 100000 } });
    await s.player.play(streamInfo({ playerStartPositionTicks: 0 }));
    s.av.fire('oncurrentplaytime', 50000);

    s.player.fastForward(30000);
    assert.strictEqual(s.player.currentTime(), 80000, 'target shown at once');
    assert.deepStrictEqual(s.log.avplay.at(-1), ['jumpForward', 30000, 'PLAYING']);
    s.player.fastForward(30000); // during the jump: merged into an absolute seek, clamped before the end
    await sleep(60);
    assert.deepStrictEqual(s.log.avplay.filter(c => c[0] === 'seekTo').map(c => c[1]), [99000]);
    assert.ok(!s.log.avplay.some(c => c[1] === 'refused'));

    s.player.rewind(10000);
    assert.deepStrictEqual(s.log.avplay.at(-1), ['jumpBackward', 10000, 'PLAYING']);
    await sleep(30);
    s.player.rewind(500000);
    assert.deepStrictEqual(s.log.avplay.at(-1), ['seekTo', 0, 'PLAYING'], 'clamped at the start');
    await sleep(30);

    const old = await setup(t, { avplayOptions: { noJump: true } });
    await old.player.play(streamInfo());
    old.player.fastForward(30000);
    assert.deepStrictEqual(old.log.avplay.at(-1), ['seekTo', 30000, 'PLAYING']);

    // A progressive transcode: Jellyfin Web restarts the stream at the new position
    const tr = await setup(t);
    await tr.player.play(streamInfo({ playMethod: 'Transcode', url: 'http://server:8096/videos/item1/stream.mp4?static=false' }));
    tr.player.rewind(10000);
    assert.deepStrictEqual(tr.log.seeks, [['relative', -100000000, 'tizenavplay']]);
});

test('music from the universal endpoint is seekable by AVPlay', async t => {
    const s = await setup(t);
    await s.player.play(streamInfo({
        mediaType: 'Audio', fullscreen: false, playMethod: 'Transcode',
        url: 'http://server:8096/Audio/a1/universal?UserId=u&ApiKey=token', item: { Id: 'a1', ServerId: 'srv', MediaType: 'Audio' }
    }));
    assert.strictEqual(s.player.seekable(), true);
});

test('TV volume: a refused tvaudiocontrol is not asked again and logged once', async t => {
    const s = await setup(t);
    let calls = 0;
    s.w.tizen.tvaudiocontrol.getVolume = () => {
        calls++;
        const e = new Error('Permission denied');
        e.name = 'SecurityError';
        throw e;
    };
    for (let i = 0; i < 5; i++) assert.strictEqual(s.player.getVolume(), 100);
    assert.strictEqual(calls, 1);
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
    assert.deepStrictEqual(plain(stats.categories[0].stats.map(x => x.label)), ['Video', 'Audio 1', 'Audio 2', 'State', 'Position', 'Playing for', 'Buffering stops'], 'the player and the play method are in Jellyfin Web\'s own row');
});

test('audio tracks: AVPlay lists fewer tracks than the file has: matched by language; external ones not switched', async t => {
    const s = await setup(t, {
        avplayOptions: {
            tracks: [
                { index: 0, type: 'VIDEO' },
                // The eng E-AC3 track is left out by AVPlay
                { index: 1, type: 'AUDIO', extra_info: '{"language":"rus","fourCC":"mp4a"}' },
                { index: 2, type: 'AUDIO', extra_info: '{"language":"jpn","fourCC":"mp4a"}' }
            ]
        }
    });
    await s.player.play(streamInfo({
        mediaSource: {
            DefaultAudioStreamIndex: 2,
            MediaStreams: [
                { Index: 0, Type: 'Video', Codec: 'hevc' },
                { Index: 1, Type: 'Audio', Codec: 'eac3', Language: 'eng' },
                { Index: 2, Type: 'Audio', Codec: 'aac', Language: 'rus' },
                { Index: 3, Type: 'Audio', Codec: 'aac', Language: 'jpn' },
                { Index: 4, Type: 'Audio', Codec: 'aac', Language: 'fre', IsExternal: true }
            ]
        }
    }));
    await sleep(5);
    assert.deepStrictEqual(s.log.avplay.filter(c => c[0] === 'setSelectTrack'), [['setSelectTrack', 'AUDIO', 1]], 'rus, not by order');
    s.player.setAudioStreamIndex(3);
    assert.deepStrictEqual(s.log.avplay.filter(c => c[0] === 'setSelectTrack').at(-1), ['setSelectTrack', 'AUDIO', 2]);
    s.player.setAudioStreamIndex(4);
    assert.strictEqual(s.log.avplay.filter(c => c[0] === 'setSelectTrack').length, 2, 'external: no switch');
});

test('stats: buffering stops, the bitrate of the stream and the network speed', async t => {
    const s = await setup(t);
    await s.player.play(streamInfo());
    const row = async label => (await s.player.getStats()).categories[0].stats.find(x => x.label === label)?.value;

    assert.strictEqual(await row('Buffering stops'), '0');
    assert.strictEqual(await row('Stream bitrate'), undefined);

    s.av.fire('onevent', 'PLAYER_MSG_BITRATE_CHANGE', 'BITRATE:81436433');
    assert.strictEqual(await row('Stream bitrate'), '81.4 Mbps');

    s.av.fire('onbufferingstart');
    s.av.fire('onbufferingstart');
    assert.match(await row('Buffering stops'), /^1 \(\d+ s in total, buffering now\)$/);
    s.av.fire('onbufferingcomplete');
    s.av.fire('onbufferingstart');
    s.av.fire('onbufferingcomplete');
    assert.match(await row('Buffering stops'), /^2 \(\d+ s in total, last \d+ s ago\)$/);
    assert.match(await row('Longest stop'), /^\d+ s$/);

    // Live rows: state (with the buffering progress of the player), position
    assert.strictEqual(await row('State'), 'playing');
    s.av.fire('onbufferingstart');
    s.av.fire('onbufferingprogress', 40);
    assert.strictEqual(await row('State'), 'buffering 40%');
    s.av.fire('onbufferingcomplete');
    s.player.pause();
    assert.strictEqual(await row('State'), 'paused');
    assert.match(await row('Position'), /^0:00:\d\d( \/ \d+:\d\d:\d\d)?$/);
});

test('stats: in Russian', async t => {
    const s = await setup(t);
    Object.defineProperty(s.w.navigator, 'language', { value: 'ru-RU', configurable: true });
    await s.player.play(streamInfo());
    s.av.fire('onevent', 'PLAYER_MSG_BITRATE_CHANGE', 'BITRATE:81436433');
    s.av.fire('onbufferingstart');
    s.av.fire('onbufferingcomplete');
    const rows = Object.fromEntries((await s.player.getStats()).categories[0].stats.map(x => [x.label, x.value]));
    assert.match(rows['Остановки на буферизацию'], /^1 \(всего \d+ с, последняя \d+ с назад\)$/);
    assert.strictEqual(rows['Битрейт потока'], '81.4 Мбит/с');
});

test('stats: values from the file are escaped (the overlay inserts HTML)', async t => {
    const s = await setup(t, {
        avplayOptions: { tracks: [{ index: 1, type: 'AUDIO', extra_info: '{"language":"<img src=x onerror=alert(1)>","channels":2}' }] }
    });
    await s.player.play(streamInfo());
    const stats = await s.player.getStats();
    const audio = stats.categories[0].stats.find(x => x.label === 'Audio 1');
    assert.ok(!audio.value.includes('<img'), audio.value);
    assert.ok(audio.value.includes('&lt;img'));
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

test('subtitles: burnt-in ones are not drawn, AVPlay draws none itself (all text comes from the server)', async t => {
    const s = await setup(t, {
        avplayOptions: { tracks: [{ index: 0, type: 'VIDEO' }, { index: 1, type: 'AUDIO' }, { index: 2, type: 'TEXT' }] }
    });
    await s.player.play(streamInfo({ mediaSource: { DefaultSubtitleStreamIndex: 5 } }));
    await sleep(5);
    assert.ok(!s.log.avplay.some(c => c[0] === 'setSelectTrack' && c[1] === 'TEXT'));
    assert.deepStrictEqual(s.log.avplay.filter(c => c[0] === 'setSilentSubtitle'), [['setSilentSubtitle', true]]);

    // An Embed stream (not offered by the profile) isn't selected in AVPlay either
    s.player.setSubtitleStreamIndex(4);
    assert.ok(!s.log.avplay.some(c => c[0] === 'setSelectTrack' && c[1] === 'TEXT'));
    assert.ok(!s.log.avplay.some(c => c[0] === 'setSilentSubtitle' && c[1] === false));
});

test('secondary subtitles: drawn above the primary ones; only External text pairs, only with a primary track', async t => {
    const base = 'http://server:8096/Videos/item1/ms1/Subtitles';
    const ev = (start, end, Text) => ({ StartPositionTicks: start * 10000, EndPositionTicks: end * 10000, Text });
    const s = await setup(t, {
        answers: {
            [`${base}/3/0/Stream.js?ApiKey=token`]: { TrackEvents: [ev(1000, 3000, 'Hello')] },
            [`${base}/6/0/Stream.js?ApiKey=token`]: { TrackEvents: [ev(1500, 3500, 'Привет')] },
            [`${base}/7/0/Stream.js?ApiKey=token`]: { TrackEvents: [ev(0, 9000, 'ASS')] }
        }
    });
    const sub = (Index, Codec) => ({ Index, Type: 'Subtitle', Codec, IsExternal: true, DeliveryMethod: 'External', DeliveryUrl: `/Videos/item1/ms1/Subtitles/${Index}/0/Stream.vtt?ApiKey=token` });
    await s.player.play(streamInfo({
        mediaSource: {
            DefaultSubtitleStreamIndex: 3,
            DefaultSecondarySubtitleStreamIndex: 6,
            MediaStreams: [{ Index: 0, Type: 'Video' }, { Index: 1, Type: 'Audio' }, sub(3, 'subrip'), sub(6, 'subrip'), sub(7, 'ass')]
        }
    }));
    await sleep(10);
    assert.ok(s.player.supports('SecondarySubtitles'));
    const primary = () => s.w.document.querySelector('.tizenAvplaySubtitlesText').textContent;
    const secondary = () => s.w.document.querySelector('.tizenAvplaySubtitlesSecondary').textContent;
    const box = s.w.document.querySelector('.tizenAvplaySubtitles');
    assert.ok(box.firstElementChild.contains(s.w.document.querySelector('.tizenAvplaySubtitlesSecondary')), 'secondary above');

    s.av.fire('oncurrentplaytime', 2000);
    assert.deepStrictEqual([primary(), secondary()], ['Hello', 'Привет']);
    s.av.fire('oncurrentplaytime', 3200);
    assert.deepStrictEqual([primary(), secondary()], ['', 'Привет']);

    s.player.setSubtitleOffset(1); // both tracks move
    s.av.fire('oncurrentplaytime', 1200);
    assert.deepStrictEqual([primary(), secondary()], ['Hello', 'Привет']);
    s.player.setSubtitleOffset(0);

    // ASS doesn't pair (Jellyfin Web: the styled tracks would overlap)
    s.player.setSecondarySubtitleStreamIndex(7);
    await sleep(10);
    s.av.fire('oncurrentplaytime', 2000);
    assert.deepStrictEqual([primary(), secondary()], ['Hello', '']);
    assert.ok(!s.log.requests.includes(`${base}/7/0/Stream.js?ApiKey=token`), 'not even fetched');

    s.player.setSecondarySubtitleStreamIndex(6);
    await sleep(10);
    s.av.fire('oncurrentplaytime', 2000);
    assert.strictEqual(secondary(), 'Привет');

    // Without a primary track no secondary one
    s.player.setSubtitleStreamIndex(-1);
    await sleep(10);
    s.av.fire('oncurrentplaytime', 2000);
    assert.deepStrictEqual([primary(), secondary()], ['', '']);
    assert.strictEqual(s.player.isFetching, false);
});

test('subtitles: overlapping events, going back in time and offsets find the right event', async t => {
    const subUrl = 'http://server:8096/Videos/item1/ms1/Subtitles/3/0/Stream.js?ApiKey=token';
    const ev = (start, end, Text) => ({ StartPositionTicks: start * 10000, EndPositionTicks: end * 10000, Text });
    const s = await setup(t, {
        // Not sorted by the server: sorted by start in the player
        answers: { [subUrl]: { TrackEvents: [ev(5000, 6000, 'B'), ev(0, 10000, 'A long'), ev(20000, 21000, 'C')] } }
    });
    await s.player.play(streamInfo({ mediaSource: { DefaultSubtitleStreamIndex: 3 } }));
    await sleep(10);
    const text = () => s.w.document.querySelector('.tizenAvplaySubtitlesText').textContent;
    const at = ms => { s.av.fire('oncurrentplaytime', ms); return text(); };

    assert.strictEqual(at(500), 'A long');
    assert.strictEqual(at(5500), 'A long', 'the first event that started and has not ended');
    assert.strictEqual(at(15000), '');
    assert.strictEqual(at(20500), 'C');
    assert.strictEqual(at(7000), 'A long', 'back in time');
    assert.strictEqual(at(30000), '');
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

test('device profile for AVPlay follows "Burn in subtitles: All" and "Always remux FLAC"', async t => {
    const builder = options => ({
        options,
        DirectPlayProfiles: [{ Container: 'mp3', Type: 'Audio' }],
        TranscodingProfiles: [],
        CodecProfiles: [],
        // Jellyfin Web leaves the list empty for "All"
        SubtitleProfiles: []
    });
    const s = await setup(t, { web: { profileBuilder: builder, appSettings: { subtitleburnin: 'all', alwaysRemuxFlac: true } } });
    const profile = await s.player.getDeviceProfile({ Id: 'item1' });
    assert.deepStrictEqual(plain(profile.SubtitleProfiles), [], 'all subtitles burnt in');
    assert.strictEqual(profile.DirectPlayProfiles[0].Container, 'mp3', 'FLAC music remuxed as asked');
    assert.ok(!profile.DirectPlayProfiles.some(p => p.Container === 'flac'));
});

test('device profile: DTS for 2023+ TVs (Tizen 7+) that report it, never for older ones', async t => {
    const builder = options => ({ options, DirectPlayProfiles: [], TranscodingProfiles: [], CodecProfiles: [], SubtitleProfiles: [] });
    const tizen7 = 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 7.0) AppleWebKit/537.36 (KHTML, like Gecko) 94.0.4606.31/7.0 TV Safari/537.36';
    const opts = ua => makeEnvProfile(ua, ['avc1', 'hvc1', 'dts']);
    assert.strictEqual(opts(tizen7).supportsDts, true);
    assert.strictEqual(opts(undefined).supportsDts, undefined, 'Tizen 6: Jellyfin Web decides (no DTS)');
    assert.strictEqual(makeEnvProfile(tizen7, ['avc1', 'hvc1']).supportsDts, undefined, 'not reported: no DTS');

    function makeEnvProfile(userAgent, codecs) {
        const env = makeEnv({ userAgent, codecs });
        return plain(env.w.NativeShell.AppHost.getDeviceProfile(builder).options);
    }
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
