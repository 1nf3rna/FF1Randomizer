// Run only from CircleCI. Browser requests cannot activate a release or prune history.
import { getStore } from '@netlify/blobs';
import { readFile, writeFile } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { migrationIssues, publishedCatalog } from './catalog.mjs';
import release from './release.json' with { type: 'json' };
import seed from './seed.mjs';

const [, , action, siteID, version] = process.argv;
if (!siteID || !process.env.NETLIFY_AUTH_TOKEN || !release.origin || version !== release.version ||
    !/^(?:\d+-\d+-\d+|beta-[0-9a-f]{8})$/.test(version))
    throw new Error('Invalid preset release configuration.');

const store = getStore({ name: 'ff1-presets', siteID, token: process.env.NETLIFY_AUTH_TOKEN, consistency: 'strong' });
const expected = new URL('../previous-release', import.meta.url);
const active = await store.getWithMetadata('active', { type: 'json' });
const previous = active?.data.release ?? '';
const archived = id => 'archives/' + id;
// Only a new installation should seed from the bundle. Older installations may
// still have an unversioned catalog from before release-specific storage.
const fallback = active ? null : await store.get('catalog', { type: 'json' }) ?? seed;

if (action === 'prepare') {
    if (previous !== version && await store.getMetadata(archived(version)))
        throw new Error('This release is already archived. Publish a new game version.');
    publishedCatalog(active?.data ?? fallback);
    await writeFile(expected, previous);
} else if (action === 'activate') {
    if (previous === version && !active.data.locked) {
        console.log('Keeping existing presets for ' + version);
    } else {
        if (previous !== await readFile(expected, 'utf8') || await store.getMetadata(archived(version)))
            throw new Error('The active release changed during deployment.');
        let current = active;
        if (current) {
            // Compare-and-swap prevents in-flight uploads from being lost during retirement.
            if (!current.data.locked) {
                const result = await store.setJSON('active', { ...current.data, locked: true }, { onlyIfMatch: current.etag });
                if (!result.modified) throw new Error('Catalog changed during retirement. Retry activation.');
                current = await store.getWithMetadata('active', { type: 'json' });
            }
            if (current.data.release !== previous || !current.data.locked)
                throw new Error('Unexpected active preset release.');
            const files = publishedCatalog(current.data);
            const archive = await store.setJSON(archived(previous), files, { onlyIfNew: true });
            // An activation retry may find the archive already saved.
            if (!archive.modified && !isDeepStrictEqual(files, await store.get(archived(previous), { type: 'json' })))
                throw new Error('The saved archive differs from the outgoing catalog.');
        }
        // Take the complete file set at the lock, including unlisted events and
        // the original schedule. Merging the seed would resurrect removed files.
        const files = (current?.data ?? fallback).files;
        const repairs = await migrationIssues(files, seed.rules);
        const initial = { release: version, files, repairs, history: [] };
        publishedCatalog(initial);
        const result = await store.setJSON('active', initial, current ? { onlyIfMatch: current.etag } : { onlyIfNew: true });
        if (!result.modified) throw new Error('Another deployment changed the active release.');
        console.log('Activated presets for ' + version);
        if (Object.keys(repairs).length)
            console.warn(Object.keys(repairs).length + ' preset(s) need repair in Manage presets.');
        // Only prune the retired release after both the archive and the new catalog are durable.
        for (const item of current?.data.history ?? []) {
            await store.delete('history/' + previous + '/' + item.version);
        }
    }
} else {
    throw new Error('Expected prepare or activate.');
}
