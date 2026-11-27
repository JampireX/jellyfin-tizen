import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import gulp from 'gulp';
import { parse } from 'node-html-parser';

// Allow overriding of jellyfin-web directory
const WEB_DIR = path.resolve(process.env.JELLYFIN_WEB_DIR || 'node_modules/jellyfin-web/dist');
const DEST_DIR = path.resolve('www');

// The adapter between Jellyfin Web and the TV: its modules, joined in this order into one script loaded before
// Jellyfin Web (one request at startup instead of a dozen), with a source map back to the modules
const ADAPTER_DIR = process.env.JELLYFIN_TIZEN_ADAPTER_DIR // the override is for tests only
    ? pathToFileURL(path.resolve(process.env.JELLYFIN_TIZEN_ADAPTER_DIR) + path.sep)
    : new URL('./tizen/', import.meta.url);
const ADAPTER_MODULES = new URL('modules.json', ADAPTER_DIR);
const ADAPTER_SCRIPT = 'tizen.js';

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

// Base64 VLQ of a source map segment value
function vlq(value) {
    const DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    let rest = value < 0 ? (-value << 1) | 1 : value << 1;
    let out = '';

    do {
        let digit = rest & 31;
        rest >>>= 5;
        if (rest > 0) digit |= 32;
        out += DIGITS[digit];
    } while (rest > 0);

    return out;
}

// Join the adapter modules into www/tizen.js, with a source map (line to line) that embeds the modules
async function bundleAdapter() {
    const modules = JSON.parse(await fs.promises.readFile(ADAPTER_MODULES, 'utf8'));
    const lines = [];
    const mappings = [];
    const sources = [];
    const sourcesContent = [];
    let previousSource = 0;
    let previousLine = 0;

    for (const [index, module] of modules.entries()) {
        const file = new URL(module, ADAPTER_DIR);

        if (!fs.existsSync(file)) {
            throw new Error(`tizen/modules.json lists ${module}, but tizen/${module} doesn't exist`);
        }

        const code = (await fs.promises.readFile(file, 'utf8')).replace(/\r\n/g, '\n').replace(/\n$/, '');

        sources.push(`tizen/${module}`);
        sourcesContent.push(code);

        // A comment line between the modules (and `;` in case a module doesn't end with one)
        lines.push(`;/* tizen/${module} */`);
        mappings.push('');

        code.split('\n').forEach((line, lineIndex) => {
            lines.push(line);
            // Column 0 of the generated line -> column 0 of the line in the module (fields are relative)
            mappings.push('A' + vlq(index - previousSource) + vlq(lineIndex - previousLine) + 'A');
            previousSource = index;
            previousLine = lineIndex;
        });
    }

    lines.push(`//# sourceMappingURL=${ADAPTER_SCRIPT}.map`);

    const map = { version: 3, file: ADAPTER_SCRIPT, sourceRoot: '', sources, sourcesContent, names: [], mappings: mappings.join(';') };

    await fs.promises.mkdir(DEST_DIR, { recursive: true });
    await fs.promises.writeFile(path.join(DEST_DIR, ADAPTER_SCRIPT), lines.join('\n') + '\n');
    await fs.promises.writeFile(path.join(DEST_DIR, `${ADAPTER_SCRIPT}.map`), JSON.stringify(map));
    console.info(`Adapter: ${modules.length} modules in www/${ADAPTER_SCRIPT}`);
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

    // The adapter is deferred, so main must be deferred too to run after it
    main.setAttribute('defer', '');

    main.insertAdjacentHTML('beforebegin', [
        // webapis.js must be loaded synchronously before any deferred script
        '<script src="$WEBAPIS/webapis/webapis.js"></script>',
        '<script>window.appMode=\'cordova\';</script>',
        `<script src="${ADAPTER_SCRIPT}" defer></script>`
    ].join('\n'));

    await fs.promises.mkdir(DEST_DIR, { recursive: true });
    await fs.promises.writeFile(path.join(DEST_DIR, 'index.html'), document.toString());
}

// Default build task
const build = gulp.series(
    checkWeb,
    clean,
    gulp.parallel(copy, modifyIndex, bundleAdapter)
);

// Export tasks so they can be run individually
export {
    bundleAdapter,
    clean,
    copy,
    modifyIndex
};
// Export default task
export default build;
