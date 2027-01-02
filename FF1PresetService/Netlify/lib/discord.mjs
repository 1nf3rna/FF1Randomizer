import { randomBytes, createHash } from 'node:crypto';
import { sealData, unsealData } from 'iron-session';
import { check } from './catalog.mjs';

const random = () => randomBytes(32).toString('hex');
const lifetime = 7200;
const name = '__Host-FF1Presets';
const stateName = '__Host-FF1DiscordState';
const cookie = (key, value, age) => key + '=' + value + '; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=' + age;
const redirect = location => new Response(null, { status: 302, headers: { Location: location } });

export async function discord(req, route, store, env, send, listEntries, version, game) {
    const { origin, searchParams } = new URL(req.url);
    const manager = game + '/manage-presets';
    const client_id = env.Discord__ClientId;
    const client_secret = env.Discord__ClientSecret;
    const guild = env.Discord__GuildId;
    const roles = Object.entries(env).filter(([key]) => /^Discord__RoleIds__\d+$/.test(key)).map(([, id]) => id);
    const valid = id => /^[1-9]\d{0,19}$/.test(id) && BigInt(id) <= 18446744073709551615n;
    check(client_id && client_secret && valid(guild) && roles.length && roles.every(r => valid(r) && r !== guild),
        'Discord role access is not configured.', 503);
    const cookies = new Map((req.headers.get('cookie') || '').split(/;\s*/).map(pair => pair.split('=')));
    const redirect_uri = origin + '/api/presets/callback';
    // Distinguish a temporary login failure from a missing role.
    const unavailable = Symbol('unavailable');
    async function member(token, allowRetry = true) {
        try {
            const response = await send('https://discord.com/api/v10/users/@me/guilds/' + guild + '/member', {
                headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(6000)
            });
            if (allowRetry && response.status === 429) {
                const seconds = response.headers.get('Retry-After');
                if (seconds && /^\d+$/.test(seconds) && Number(seconds) <= 3) {
                    await new Promise(resolve => setTimeout(resolve, Number(seconds) * 1000));
                    return member(token, false);
                }
            }
            if ([408, 429].includes(response.status) || response.status >= 500) return unavailable;
            if (!response.ok) return null;
            const data = await response.json();
            if (!valid(data?.user?.id) || !Array.isArray(data.roles)) return unavailable;
            return !data.pending && data.roles.some(r => roles.includes(r)) ? data.user.id : null;
        } catch (error) {
            if (error instanceof TypeError || error instanceof SyntaxError || error.name === 'TimeoutError')
                return unavailable;
            throw error;
        }
    }

    if (route === '/login' && req.method === 'GET') {
        const state = version + '.' + random();
        const response = redirect('https://discord.com/oauth2/authorize?' + new URLSearchParams({
            client_id, redirect_uri, response_type: 'code', scope: 'identify guilds.members.read', state
        }));
        response.headers.append('Set-Cookie', cookie(stateName, state, 600));
        return response;
    }

    const sessionKey = secret => 'sessions/' + version + '/' + createHash('sha256').update(secret).digest('hex');
    if (route === '/callback' && req.method === 'GET') {
        const response = redirect(manager + '?login=failed');
        response.headers.append('Set-Cookie', cookie(stateName, '', 0));
        const code = searchParams.get('code');
        if (!code || !cookies.get(stateName)?.startsWith(version + '.') || cookies.get(stateName) !== searchParams.get('state')) return response;
        const result = await send('https://discord.com/api/oauth2/token', {
            method: 'POST', signal: AbortSignal.timeout(6000),
            body: new URLSearchParams({ client_id, client_secret, grant_type: 'authorization_code', code, redirect_uri })
        });
        if (!result.ok) return response;
        const { access_token } = await result.json();
        const id = access_token && await member(access_token);
        if (id === unavailable) {
            response.headers.set('Location', manager + '?login=unavailable');
            return response;
        }
        if (!id) return response;

        // Store only the sealed session on the server. Its random secret is held by the HttpOnly cookie.
        const secret = random();
        const data = { id, maintainer: true, csrf: random(), expires: Date.now() + lifetime * 1000 };
        await store.set(sessionKey(secret), await sealData(data, { password: secret, ttl: lifetime }));
        response.headers.append('Set-Cookie', cookie(name, secret, lifetime));
        response.headers.set('Location', manager);
        return response;
    }

    const secret = cookies.get(name);
    check(/^[a-f0-9]{64}$/.test(secret), 'Sign in required.', 401);
    const key = sessionKey(secret);
    const sealed = await store.get(key);
    const session = sealed && await unsealData(sealed, { password: secret, ttl: lifetime });
    if (session?.maintainer !== true || !valid(session.id) || !session.csrf ||
        !Number.isFinite(session.expires) || session.expires <= Date.now()) {
        await store.delete(key);
        throw new Response('Preset session expired.', { status: 401, headers: {
            'Set-Cookie': cookie(name, '', 0), 'X-Preset-Session': 'expired'
        } });
    }
    if (req.method !== 'GET') check(req.headers.get('X-CSRF-Token') === session.csrf, 'Access denied.', 403);
    if (route === '/session' && req.method === 'GET') return Response.json({
        id: session.id, token: session.csrf,
        entries: searchParams.get('include') === 'entries' ? await listEntries() : null
    });
    if (route === '/logout' && req.method === 'POST') {
        await store.delete(key);
        return new Response(null, { status: 204, headers: { 'Set-Cookie': cookie(name, '', 0) } });
    }
    return null;
}
