import { getStore } from '@netlify/blobs';
import { serve } from '../lib/api.mjs';
import seed from '../lib/seed.mjs';
import release from '../lib/release.json' with { type: 'json' };

export const config = { path: ['/api/presets', '/api/presets/*'] };

export default function presets(request) {
    const store = getStore({ name: 'ff1-presets', consistency: 'strong' });
    return serve(request, store, seed.rules, process.env, release);
}
