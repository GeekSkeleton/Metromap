/* MetroSketch online parts: short share links, the gallery and the online backup.
   Everything else is served as normal files. The app works without this; it only adds to it.
   Needs in the Cloudflare project settings:
   - a KV namespace binding called MAPS
   - a secret called ADMIN_KEY (your own password for approving gallery maps at yoursite/#owner) */
const J = (d, status = 200, extra = {}) => new Response(JSON.stringify(d), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra } });
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
const sha = async t => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t)));
const clean = (v, n) => String(v ?? '').replace(/[\u0000-\u001f<>]/g, ' ').trim().slice(0, n);
const INDEX = 'gallery-index';

/* Reads a map sent by a visitor. Only something that looks like a map, and not too big, is kept. */
async function readMap(text, max) {
  if (text.length > max) return null;
  try {
    const d = JSON.parse(text);
    if (!d || d.format !== 'metro-map-builder' || !Array.isArray(d.lines) || !Array.isArray(d.stations)) return null;
    if (d.lines.length > 400 || d.stations.length > 6000) return null;
    return d;
  } catch { return null; }
}
async function isOwner(req, env) {
  const given = req.headers.get('x-owner') || '';
  return !!env.ADMIN_KEY && given.length > 0 && await sha(given) === await sha(env.ADMIN_KEY);
}

async function api(req, env, url) {
  const kv = env.MAPS, path = url.pathname.slice(5).split('/').filter(Boolean), [what, id] = path, is = m => req.method === m;
  if (what === 'ping') return J({ app: 'metrosketch', ok: !!kv, owner: !!env.ADMIN_KEY });
  if (!kv) return J({ error: 'setup' }, 503);
  if (!is('GET')) {                        /* only pages of this very site may write */
    const from = req.headers.get('origin');
    if (from && from !== url.origin) return J({ error: 'origin' }, 403);
  }

  /* Short links. The id comes from the map itself, so the same map is stored once. */
  if (what === 'map' && is('POST')) {
    const text = await req.text(), d = await readMap(text, 1500000);
    if (!d) return J({ error: 'map' }, 400);
    const short = BigInt('0x' + (await sha(text)).slice(0, 13)).toString(36), key = `m:${short}`;
    if (await kv.get(key) === null) await kv.put(key, text);
    return J({ id: short });
  }
  if (what === 'map' && id && is('GET')) {
    const text = /^[a-z0-9]{4,20}$/.test(id) && await kv.get(`m:${id}`, { cacheTtl: 3600 });
    return text ? new Response(text, { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=3600' } }) : J({ error: 'gone' }, 404);
  }

  /* Gallery. New maps wait until the owner approves them. */
  if (what === 'gallery' && !id && is('GET')) return J(await kv.get(INDEX, { type: 'json' }) || []);
  if (what === 'gallery' && id && is('GET')) {
    const text = /^[a-z0-9]{6,30}$/.test(id) && await kv.get(`g:${id}`, { cacheTtl: 600 });
    return text ? new Response(text, { headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=600' } }) : J({ error: 'gone' }, 404);
  }
  if (what === 'gallery' && !id && is('POST')) {
    let b;
    try { b = JSON.parse(await req.text()); } catch { return J({ error: 'map' }, 400); }
    const text = JSON.stringify(b?.map ?? null), d = await readMap(text, 900000), name = clean(b?.name, 60), by = clean(b?.by, 30);
    if (!d || !name) return J({ error: 'map' }, 400);
    if ((await kv.list({ prefix: 'p:', limit: 200 })).keys.length >= 200) return J({ error: 'full' }, 429);
    const key = Date.now().toString(36) + (await sha(text)).slice(0, 8);
    await kv.put(`p:${key}`, text, { expirationTtl: 90 * 86400, metadata: { name, by, lines: d.lines.filter(l => !l.of).length, stations: d.stations.length, at: Date.now() } });
    return J({ ok: true });
  }
  if (what === 'report' && id && is('POST')) {
    if (!/^[a-z0-9]{6,30}$/.test(id) || await kv.get(`g:${id}`) === null) return J({ error: 'gone' }, 404);
    if (await kv.get(`r:${id}`) === null) await kv.put(`r:${id}`, '1', { expirationTtl: 90 * 86400 });
    return J({ ok: true });
  }

  /* The owner's list. */
  if (what === 'owner') {
    if (!await isOwner(req, env)) return J({ error: 'owner' }, 403);
    if (is('GET') && !id) {
      const [p, r] = await Promise.all([kv.list({ prefix: 'p:', limit: 200 }), kv.list({ prefix: 'r:', limit: 200 })]);
      return J({ waiting: p.keys.map(k => ({ id: k.name.slice(2), ...k.metadata })), reported: r.keys.map(k => k.name.slice(2)) });
    }
    if (is('GET') && id) { const text = await kv.get(`p:${id}`); return text ? new Response(text, { headers: { 'content-type': 'application/json' } }) : J({ error: 'gone' }, 404); }
    if (is('POST') && id) {
      const act = url.searchParams.get('do'), list = await kv.get(INDEX, { type: 'json' }) || [];
      if (act === 'approve') {
        const { value, metadata } = await kv.getWithMetadata(`p:${id}`);
        if (value === null) return J({ error: 'gone' }, 404);
        await kv.put(`g:${id}`, value);
        await kv.put(INDEX, JSON.stringify([{ id, ...metadata }, ...list.filter(x => x.id !== id)].slice(0, 2000)));
        await kv.delete(`p:${id}`);
      } else if (act === 'refuse') await kv.delete(`p:${id}`);
      else if (act === 'keep') await kv.delete(`r:${id}`);
      else if (act === 'remove') {
        await kv.put(INDEX, JSON.stringify(list.filter(x => x.id !== id)));
        await kv.delete(`g:${id}`); await kv.delete(`r:${id}`);
      } else return J({ error: 'do' }, 400);
      return J({ ok: true });
    }
  }

  /* Online backup. It arrives locked with the person's code, which is never sent here, so nobody else can read it. */
  if (what === 'backup' && /^[a-f0-9]{64}$/.test(id || '')) {
    if (is('GET')) { const b = await kv.get(`b:${id}`, { type: 'arrayBuffer' }); return b ? new Response(b, { headers: { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' } }) : J({ error: 'gone' }, 404); }
    if (is('PUT')) {
      const b = await req.arrayBuffer();
      if (b.byteLength < 30 || b.byteLength > 12e6) return J({ error: 'size' }, 413);
      await kv.put(`b:${id}`, b);
      return J({ ok: true });
    }
    if (is('DELETE')) { await kv.delete(`b:${id}`); return J({ ok: true }); }
  }
  return J({ error: 'unknown' }, 404);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(req);
    try { return await api(req, env, url); } catch { return J({ error: 'server' }, 500); }
  }
};
