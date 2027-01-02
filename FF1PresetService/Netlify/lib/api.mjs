import { check, entries, loadFiles, manage, publishedCatalog } from './catalog.mjs';
import { discord } from './discord.mjs';

const endpoint = /^\/api\/presets(?:\/releases\/(\d+-\d+-\d+|beta-[0-9a-f]{8}))?(\/.*)?$/;
const gameOrigin = version => 'https://' + version + '.finalfantasyrandomizer.com';

async function snapshot(store, version) {
    const current = await store.getWithMetadata('active', { type: 'json' });
    check(current?.etag && current.data.release === version, 'Release is not active.', 503);
    check(!current.data.locked, 'Release is locked.', 423);
    const loaded = loadFiles(current.data.files, current.data.repairs);
    current.data.files = loaded.files;
    current.skipped = loaded.skipped;
    current.originalSchedule = loaded.originalSchedule;
    return current;
}

async function readCatalog(store, version, active, revisions) {
    const headers = {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Expose-Headers': 'X-Preset-Revision, X-Preset-Locked'
    };
    let record, locked = false;
    if (version === active) {
        record = revisions ? await store.getMetadata('active') : await store.getWithMetadata('active', { type: 'json' });
        check(record && (revisions || record.data.release === version), 'Catalog unavailable.', 503);
    } else {
        // Unversioned clients may only read the original, pre-versioning catalog.
        record = await store.getWithMetadata(version ? 'archives/' + version : 'catalog', { type: 'json' });
        locked = true;
        if (!record && version) {
            // The function can go live just before CircleCI finishes archiving the outgoing release.
            record = await store.getWithMetadata('active', { type: 'json' });
            check(record?.data.release === version, 'Unknown release.', 404);
            locked = false;
        }
        check(record, 'Unknown release.', 404);
    }

    if (revisions) {
        headers['Content-Type'] = 'text/event-stream';
        const event = locked ? 'event: locked' : 'retry: 5000';
        return new Response(event + '\ndata: ' + record.etag + '\n\n', { headers });
    }
    headers['X-Preset-Revision'] = record.etag;
    if (locked) headers['X-Preset-Locked'] = 'true';
    // A versioned archive contains only the published files, already filtered at retirement.
    const files = locked && version ? record.data : publishedCatalog(record.data);
    return Response.json(files, { headers });
}

async function handle(req, store, rules, env, release, send) {
    const url = new URL(req.url);
    check(url.protocol === 'https:' && url.origin === release.origin, 'Invalid endpoint.', 404);
    const match = endpoint.exec(url.pathname);
    check(match, 'Invalid endpoint.', 404);
    const [, version, suffix = ''] = match;
    const route = decodeURIComponent(suffix);
    if (req.method === 'GET' && (route === '' || route === '/revisions'))
        return readCatalog(store, version, release.version, route === '/revisions');

    // Discord has one registered callback per environment. All other operations
    // must explicitly name the current release, even for an authenticated CLI.
    const game = gameOrigin(release.version);
    const origin = req.headers.get('Origin');
    check(!origin || origin === (version ? gameOrigin(version) : game), 'Invalid management origin.', 403);
    // Let an already open manager receive the 423 response after a release change.
    if (req.method === 'OPTIONS') return new Response(null, { status: 204 });
    if (route === '/callback') check(!version, 'Invalid callback.', 404);
    else check(version === release.version, 'This release is read-only.', 423);

    const current = await snapshot(store, release.version);
    const auth = await discord(req, route, store, env, send, () => entries(current.data), release.version, game);
    if (auth) return auth;
    return manage(req, store, current, rules, route);
}

export async function serve(req, store, rules, env, release, send = fetch) {
    let response;
    try {
        response = await handle(req, store, rules, env, release, send);
    } catch (error) {
        response = error instanceof Response ? error : new Response('Preset service unavailable.', { status: 503 });
    }
    if (!response.headers.has('Access-Control-Allow-Origin')) {
        const origin = req.headers.get('Origin');
        // An old manager may read only the lock notice, never session data.
        const version = endpoint.exec(new URL(req.url).pathname)?.[1];
        if (origin === gameOrigin(release.version) ||
            (version && origin === gameOrigin(version) && (response.status === 423 || req.method === 'OPTIONS'))) {
            response.headers.set('Access-Control-Allow-Origin', origin);
            response.headers.set('Access-Control-Allow-Credentials', 'true');
            response.headers.set('Access-Control-Allow-Methods', 'GET, PUT, POST');
            response.headers.set('Access-Control-Allow-Headers', 'Content-Type, X-CSRF-Token, Prefer');
            response.headers.set('Access-Control-Expose-Headers', 'X-Preset-Session');
        }
        response.headers.set('Vary', 'Origin');
    }
    response.headers.set('Cache-Control', 'private, no-store');
    response.headers.set('X-Content-Type-Options', 'nosniff');
    return response;
}
