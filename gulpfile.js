import fs from 'node:fs';
import path from 'node:path';
import gulp from 'gulp';
import { parse } from 'node-html-parser';

// Allow overriding of jellyfin-web directory
const WEB_DIR = path.resolve(process.env.JELLYFIN_WEB_DIR || 'node_modules/jellyfin-web/dist');
const DEST_DIR = path.resolve('www');

// The adapter between Jellyfin Web and the TV, loaded before Jellyfin Web in this order
const ADAPTER_MODULES = new URL('./tizen/modules.json', import.meta.url);

console.info('Using jellyfin-web from', WEB_DIR);

// Content Security Policy for the Tizen Web Runtime.
// `blob:` is required for object URLs and workers created from them
// (PGS subtitle renderer, comics reader, etc.): the `*` wildcard doesn't match it.
const CSP = 'default-src * \'self\' \'unsafe-inline\' \'unsafe-eval\' data: blob: file: ws: wss:;';

// Jellyfin Web built without USE_SYSTEM_FONTS=1 ships ~1100 font files (~25 MB).
const MAX_EXPECTED_FONTS = 100;

// Make sure jellyfin-web is built and looks sane
async function checkWeb() {
    if (!fs.existsSync(path.join(WEB_DIR, 'index.html'))) {
        throw new Error(`Jellyfin Web build not found in ${WEB_DIR}. Build Jellyfin Web and point JELLYFIN_WEB_DIR to its 'dist' directory (see README).`);
    }

    const fonts = (await fs.promises.readdir(WEB_DIR)).filter(file => file.endsWith('.woff2'));

    if (fonts.length > MAX_EXPECTED_FONTS) {
        console.warn(`WARNING: Jellyfin Web contains ${fonts.length} font files. Build it with USE_SYSTEM_FONTS=1 to reduce the size of the app.`);
    }
}

// Clean the www directory
function clean() {
    return fs.promises.rm(DEST_DIR, { recursive: true, force: true });
}

// Copy unmodified assets
function copy() {
    return gulp.src(['**/*', '!index.html'], { cwd: WEB_DIR, encoding: false })
        .pipe(gulp.dest(DEST_DIR));
}

// Add required tags to index.html
async function modifyIndex() {
    const html = await fs.promises.readFile(path.join(WEB_DIR, 'index.html'), 'utf8');
    const document = parse(html, { comment: true });

    const head = document.querySelector('head');

    if (!head) {
        throw new Error('<head> not found in Jellyfin Web index.html');
    }

    // Inject CSP meta tag first, so that it applies to every resource
    head.insertAdjacentHTML('afterbegin', `<meta http-equiv="Content-Security-Policy" content="${CSP}">`);

    // Search for injected main.bundle (Jellyfin Web 10.9+)
    const main = document.querySelector('script[src^="main."]');

    if (!main) {
        throw new Error('main bundle script not found in Jellyfin Web index.html. Jellyfin Web 10.9 or newer is required.');
    }

    console.debug(`Found main bundle: ${main.getAttribute('src')}`);

    // The adapter modules are deferred, so main must be deferred too to run after them
    main.setAttribute('defer', '');

    const modules = JSON.parse(await fs.promises.readFile(ADAPTER_MODULES, 'utf8'));

    main.insertAdjacentHTML('beforebegin', [
        // webapis.js must be loaded synchronously before any deferred script
        '<script src="$WEBAPIS/webapis/webapis.js"></script>',
        '<script>window.appMode=\'cordova\';</script>',
        ...modules.map(module => `<script src="../tizen/${module}" defer></script>`)
    ].join('\n'));

    await fs.promises.mkdir(DEST_DIR, { recursive: true });
    await fs.promises.writeFile(path.join(DEST_DIR, 'index.html'), document.toString());
}

// Default build task
const build = gulp.series(
    checkWeb,
    clean,
    gulp.parallel(copy, modifyIndex)
);

// Export tasks so they can be run individually
export {
    clean,
    copy,
    modifyIndex
};
// Export default task
export default build;
