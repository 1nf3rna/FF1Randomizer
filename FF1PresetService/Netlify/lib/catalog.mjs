import { randomUUID } from 'node:crypto';
import { visit } from 'jsonc-parser';

const manifest = 'events/current_events.json';
const reasons = { upload: 'replaced', restore: 'restored', rename: 'renamed', unpublish: 'unpublished', archive: 'archived' };

export function check(condition, message, status = 400) {
    if (!condition) throw new Response(message, { status });
}

function validFile(file) {
    return typeof file === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9 _'(),!&+\-]{0,119}\.json$/.test(file)
        && !/^(default|current_events|con|prn|aux|nul|com[0-9]|lpt[0-9]) *\./i.test(file);
}

function fields(value, allowed) {
    return value && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).every(key => allowed.includes(key));
}

function validFlag(name, value, rule) {
    if (!rule) return false;
    if (value === null) return rule.nullable;
    if (name === 'ShufflePravokaShops' && value === false) return true;
    if (rule.kind === 'boolean') return typeof value === 'boolean';
    if (rule.kind === 'enum') return rule.values.includes(value) ||
        (typeof value === 'string' && rule.names.some(n => n.toLowerCase() === value.toLowerCase()));
    if (typeof value !== 'number' || value < rule.min || value > rule.max) return false;
    const steps = (value - rule.min) / rule.step;
    return Math.abs(steps - Math.round(steps)) < 1e-8;
}

async function upload(req) {
    check(/^application\/json(?:\s*;|$)/i.test(req.headers.get('content-type')), 'Expected JSON.', 415);
    const bytes = await req.arrayBuffer();
    check(bytes.byteLength <= 131072, 'File exceeds 128 KiB.', 413);
    let data;
    try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        // Reject duplicates before JSON.parse can silently overwrite earlier values.
        const stack = [];
        const enter = () => check(stack.push(new Set()) <= 8, 'JSON is too deeply nested.');
        visit(text, {
            onObjectBegin: enter, onArrayBegin: enter,
            onObjectEnd: () => stack.pop(), onArrayEnd: () => stack.pop(),
            onObjectProperty(name) {
                const keys = stack.at(-1);
                check(!keys.has(name), 'Duplicate JSON field.');
                keys.add(name);
            },
            onError: () => check(false, 'Invalid JSON.')
        }, { disallowComments: true });
        data = JSON.parse(text);
    } catch {
        throw new Response('Invalid JSON, duplicate field or excessive nesting.', { status: 400 });
    }
    return data;
}

function hasName(data) {
    return typeof data?.Name === 'string' && data.Name.trim().length > 0;
}

function withoutEvents(schedule, excluded) {
    const remove = names => names.filter(name => !excluded.has(name));
    return {
        current: schedule.current.map(g => ({ name: g.name, files: remove(g.files) })).filter(g => g.files.length),
        weekly: remove(schedule.weekly), monthly: remove(schedule.monthly)
    };
}

// Keep skipped records separate so an unrelated edit cannot delete them.
export function loadFiles(stored, repairs = {}) {
    const files = { ...stored };
    const skipped = {};
    for (const [key, data] of Object.entries(stored)) {
        if (key === manifest || hasName(data) || repairs[key]) continue;
        skipped[key] = data;
        delete files[key];
    }
    const unavailable = new Set();
    catalog(files, unavailable);
    if (unavailable.size) files[manifest] = withoutEvents(files[manifest], unavailable);
    return { files, skipped, originalSchedule: stored[manifest] };
}

function validatePreset(data, rules) {
    check(hasName(data), 'Expected a nonempty Name string.');
    check(fields(data, ['Name', 'Description', 'Flags']) &&
        (!('Description' in data) || (typeof data.Description === 'string' && data.Description.length <= 4096)) &&
        data.Flags && typeof data.Flags === 'object' && !Array.isArray(data.Flags) &&
        Object.keys(data.Flags).length, 'Invalid preset fields.');
    for (const [name, value] of Object.entries(data.Flags)) {
        check(Object.hasOwn(rules, name), 'Unknown flag ' + name);
        check(validFlag(name, value, rules[name]), 'Invalid flag value for ' + name);
    }
}

// Recheck each release against its own flag definitions. Never rewrite the source JSON.
export async function migrationIssues(files, rules) {
    const repairs = {};
    for (const [key, data] of Object.entries(files)) {
        if (key === manifest) continue;
        try {
            validatePreset(data, rules);
        } catch (error) {
            if (!(error instanceof Response) || error.status !== 400) throw error;
            repairs[key] = await error.text();
        }
    }
    return repairs;
}

// Filter only the playable copy. The manager keeps every schedule reference,
// so replacing a broken event puts it back in its original group and position.
export function publishedCatalog({ files, repairs = {} }) {
    const playable = { ...files };
    for (const key of Object.keys(repairs)) delete playable[key];
    return catalog(loadFiles(playable).files);
}

export function catalog(files, unavailable) {
    const schedule = files[manifest];
    check(fields(schedule, ['current', 'weekly', 'monthly']) &&
        [schedule.current, schedule.weekly, schedule.monthly].every(Array.isArray), 'Invalid event schedule.');
    const visible = Object.fromEntries(Object.entries(files).filter(([key]) => !key.includes('/') || key === manifest));
    const groups = schedule.current.map(group => {
        check(fields(group, ['name', 'files']) && typeof group.name === 'string' && group.name.trim() &&
            group.name.length <= 120 && !/\p{Cc}/u.test(group.name) && Array.isArray(group.files) && group.files.length,
            'Invalid event group.');
        return group.files;
    });
    for (const name of [...groups, schedule.weekly, schedule.monthly].flat()) {
        check(validFile(name), 'Invalid event filename.');
        const key = 'events/' + name;
        if (unavailable && !files[key] && !unavailable.has(name)) {
            unavailable.add(name);
            continue;
        }
        check(files[key] && !visible[key], 'Missing or repeated event file: ' + name);
        visible[key] = files[key];
    }
    return visible;
}

function entry(key, published, version = null) {
    const [scope, file] = key.includes('/') ? key.split('/') : ['starter', key];
    return { scope, file, published, version };
}

export function entries({ files, history, repairs = {} }) {
    const listed = catalog(files);
    const current = Object.keys(files).sort().map(key => {
        if (!repairs[key]) return entry(key, !!listed[key]);
        return { ...entry(key, false), issue: repairs[key], scheduled: key.startsWith('events/') && !!listed[key] };
    });
    return [...current, ...history];
}

// Commit the entire index with one conditional write. Immutable history objects
// referenced by the index must already exist before the new catalog is visible.
export async function manage(req, store, snapshot, rules, route) {
    const { files, history, release, repairs = {} } = snapshot.data;
    const historyPrefix = 'history/' + release + '/';
    const { searchParams } = new URL(req.url);
    if (route === '/manage' && req.method === 'GET') return Response.json(entries(snapshot.data));
    const match = /^\/manage\/(starter|events)\/([^/]+)$/.exec(route);
    check(match, 'Unknown route.', 404);
    const [, scope, file] = match;
    let key = scope === 'events' ? 'events/' + file : file;
    check(key === manifest || validFile(file), 'Invalid filename.');
    const previous = async version => {
        check(version && history.some(h => h.scope === scope && h.file === file && h.version === version),
            'Unknown version.', 404);
        const data = await store.get(historyPrefix + version, { type: 'json' });
        check(data, 'Missing version.', 404);
        return data;
    };
    if (req.method === 'GET') {
        const data = searchParams.has('version') ? await previous(searchParams.get('version')) : files[key];
        check(data, 'Unknown file.', 404);
        return Response.json(data, { headers: { 'Content-Disposition': 'attachment; filename="' + file + '"' } });
    }

    const action = req.method === 'PUT' ? 'upload' : searchParams.get('action');
    const arg = searchParams.get('argument');
    check(req.method === 'PUT' || (req.method === 'POST' && action !== 'upload' && Object.hasOwn(reasons, action)),
        'Invalid action.');
    if (action !== 'upload' && action !== 'restore') check(files[key] && key !== manifest, 'Invalid target.');
    let old = files[key] ?? snapshot.skipped[key];
    if (action === 'upload' || action === 'restore') {
        const data = action === 'upload' ? await upload(req) : await previous(arg);
        if (key !== manifest) validatePreset(data, rules);
        files[key] = data;
        delete repairs[key];
    } else if (action === 'unpublish' && scope === 'events') {
        check(catalog(files)[key], 'Event already unlisted.');
        key = manifest;
        old = files[key];
        files[key] = withoutEvents(old, new Set([file]));
    } else {
        if (action === 'rename') {
            check(validFile(arg), 'Invalid new filename.');
            const target = scope === 'events' ? 'events/' + arg : arg;
            check(!files[target] && !snapshot.skipped[target], 'Name already in use.');
            files[target] = old;
            if (repairs[key]) repairs[target] = repairs[key];
        }
        delete files[key];
        delete repairs[key];
    }
    catalog(files);
    if (old) {
        const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
        const version = stamp + 'Z-' + reasons[action] + '-' + randomUUID().replaceAll('-', '');
        await store.setJSON(historyPrefix + version, old);
        history.unshift(entry(key, false, version));
    }
    const stored = { ...snapshot.skipped, ...files };
    if (key !== manifest) stored[manifest] = snapshot.originalSchedule;
    const result = await store.setJSON('active', { release, files: stored, history, repairs }, { onlyIfMatch: snapshot.etag });
    check(result.modified, 'Another maintainer updated the catalog. Reload before retrying.', 409);
    if (req.headers.get('Prefer') === 'return=representation') return Response.json(entries(snapshot.data));
    return new Response(null, { status: 204 });
}
