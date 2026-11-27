// Integration test: boots the real Jellyfin Web build (www/) with the adapter in jsdom on a fake Tizen 9 TV and checks
// that Jellyfin Web uses the adapter: NativeShell, the AVPlay player plugin, server discovery.
// Usage: node test/integration/boot.mjs [www directory]   (run after `npm ci` built www/ from Jellyfin Web)
import assert from 'node:assert';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { JSDOM, ResourceLoader, VirtualConsole } from 'jsdom';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const www = path.resolve(process.argv[2] || path.join(ROOT, 'www'));
const BOOT_TIME = 15000;

if (!fs.existsSync(path.join(www, 'index.html'))) {
    console.error(`No Jellyfin Web build in ${www}: run npm ci with JELLYFIN_WEB_DIR first`);
    process.exit(1);
}

const TYPES = { '.js': 'application/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json' };

// Serve the repository like the TV does: www/index.html loads www/tizen.js (the adapter modules, joined by the build)
const server = http.createServer((req, res) => {
    const pathname = decodeURIComponent(req.url.split('?')[0]);
    const file = pathname.startsWith('/www/') ? path.join(www, pathname.slice(5)) : path.join(ROOT, pathname);
    fs.readFile(file, (err, data) => {
        if (err) {
            res.writeHead(404);
            res.end();
            return;
        }
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
        res.end(data);
    });
}).listen(0, '127.0.0.1');
await new Promise(resolve => server.on('listening', resolve));

const lines = [];
const errors = [];

// Errors of the page that end up in Node (e.g. in promises of Node's fetch) are recorded, not fatal
for (const event of ['uncaughtException', 'unhandledRejection']) {
    process.on(event, err => errors.push(`${event}: ${String((err && (err.stack || err.message)) || err).slice(0, 500)}`));
}
const virtualConsole = new VirtualConsole();
for (const level of ['log', 'info', 'warn', 'error']) {
    virtualConsole.on(level, (...args) => lines.push(args.map(String).join(' ')));
}
virtualConsole.on('jsdomError', e => {
    const text = String((e && (e.stack || e.message)) || e);
    // Not implemented in jsdom, not an error of the app
    if (!/Not implemented/.test(text)) errors.push(text.slice(0, 500));
});

class Loader extends ResourceLoader {
    fetch(url, options) {
        // webapis.js is provided by the TV
        if (url.includes('$WEBAPIS')) return Promise.resolve(Buffer.from(''));
        return super.fetch(url, options);
    }
}

const dom = await JSDOM.fromURL(`http://127.0.0.1:${server.address().port}/www/index.html`, {
    runScripts: 'dangerously',
    resources: new Loader({ userAgent: 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 9.0) AppleWebKit/537.36 (KHTML, like Gecko) 120.0.6099.5/9.0 TV Safari/537.36' }),
    pretendToBeVisual: true,
    virtualConsole,
    beforeParse(w) {
        // Browser APIs missing in jsdom
        w.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
        w.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
        w.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
        w.Worker = class { postMessage() {} addEventListener() {} terminate() {} };
        // Node's fetch for the page. jsdom's AbortSignal belongs to another realm, which Node 24 refuses in
        // Request/fetch: requests are not aborted in this test, the signal is dropped.
        const withoutSignal = options => {
            if (!options || !('signal' in options)) return options;
            const { signal, ...rest } = options;
            return rest;
        };
        w.Request = class extends Request {
            constructor(input, options) {
                super(typeof input === 'string' ? new URL(input, w.location.href) : input, withoutSignal(options));
            }
        };
        w.fetch = (input, options) => fetch(typeof input === 'string' ? new URL(input, w.location.href) : input, withoutSignal(options));
        w.Response = Response;
        w.Headers = Headers;
        w.HTMLMediaElement.prototype.canPlayType = type => (/avc1|hvc1|hev1|mp4a|ac-3|ec-3/.test(type) ? 'probably' : '');

        // A Tizen 9 TV without servers on its network
        w.tizen = {
            application: { getCurrentApplication: () => ({ appInfo: { version: '12.4.1' }, exit() {} }) },
            systeminfo: {
                getPropertyValue: (property, ok, err) => (property === 'PANEL' ? ok({ panelWidth: 3840, panelHeight: 2160 }) : err(new Error('NotSupportedError')))
            },
            tvinputdevice: { getSupportedKeys: () => [], registerKey() {}, registerKeyBatch() {}, unregisterKey() {} }
        };
        w.webapis = {
            productinfo: { getRealModel: () => 'QE55TEST', isUdPanelSupported: () => true },
            avinfo: { isHdrTvSupport: () => true },
            network: { getIp: () => '10.255.255.150', getSubnetMask: () => '255.255.255.0' },
            avplay: { getState: () => 'NONE' }
        };
    }
});

const w = dom.window;
await new Promise(resolve => setTimeout(resolve, BOOT_TIME));

try {
    const T = w.JellyfinTizen;
    assert.ok(w.NativeShell, 'NativeShell defined');
    assert.ok(T && T.web, 'Jellyfin Web gave its modules to the AVPlay plugin');
    assert.ok(lines.some(l => l.includes('Loading plugin (via window): TizenAvplayPlayer')), 'plugin loaded by pluginManager');
    assert.ok(lines.some(l => l.includes('AppHost.init')), 'AppHost.init called');
    assert.ok(lines.some(l => l.includes('Searching for servers')), 'server discovery started');
    assert.strictEqual(w.location.hash, '#/selectserver', 'server selection shown');

    const playbackManager = T.web.playbackManager;
    const players = playbackManager.getPlayers();
    assert.strictEqual(players[0].id, 'tizenavplay', 'AVPlay first');
    const pick = (item, options) => (players.filter(p => p.isLocalPlayer && p.canPlayMediaType(item.MediaType)
        && (!p.canPlayItem || p.canPlayItem(item, options)))[0] || {}).id;
    assert.strictEqual(pick({ MediaType: 'Video', Id: 'v' }, { fullscreen: true }), 'tizenavplay', 'videos on AVPlay (Tizen 9)');
    assert.strictEqual(pick({ MediaType: 'Audio', Id: 'a' }, {}), 'tizenavplay', 'music on AVPlay');
    assert.strictEqual(pick({ MediaType: 'Video', Id: 't' }, { fullscreen: false }), 'htmlvideoplayer', 'theme videos on HTML5');
    assert.ok(w.NativeShell.AppHost.supports('ClientSettings'), 'client settings in the menu');

    const ownErrors = errors.filter(e => e.includes('/tizen/') || e.includes('tizen.js'));
    assert.deepStrictEqual(ownErrors, [], 'no uncaught errors in the adapter');

    console.log(`ok: Jellyfin Web booted with the adapter; players: ${players.map(p => p.id).join(', ')}`);
    if (errors.length) console.log(`(${errors.length} errors of Jellyfin Web in jsdom, ignored)`);
} catch (err) {
    console.error(err.message);
    console.error(lines.slice(0, 80).join('\n'));
    console.error(errors.slice(0, 10).join('\n'));
    process.exitCode = 1;
} finally {
    w.close();
    server.close();
    setTimeout(() => process.exit(process.exitCode || 0), 100);
}
