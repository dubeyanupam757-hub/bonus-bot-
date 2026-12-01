// Bonus Bot on Cloudflare Workers.
// Secrets: BOT_TOKEN, ADMIN_IDS (comma separated), WEBHOOK_SECRET (letters/numbers/_/- only)
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });
const rid = n => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const UPI = /^[\w.\-]{2,}@[a-zA-Z]{2,}$/;
const pub = c => ({ id: c.id, title: c.title, kind: c.kind, link: c.link });

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/setup') { // open once: https://YOUR-WORKER/setup?key=WEBHOOK_SECRET
      if (u.searchParams.get('key') !== env.WEBHOOK_SECRET) return new Response('forbidden', { status: 403 });
      const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/setWebhook`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: u.origin + '/tg', secret_token: env.WEBHOOK_SECRET, allowed_updates: ['message', 'chat_join_request'] })
      });
      return new Response(await r.text());
    }
    if (u.pathname === '/tg' || u.pathname.startsWith('/api/')) return env.BONUS.get(env.BONUS.idFromName('main')).fetch(req);
    return env.ASSETS.fetch(req);
  }
};

export class Bonus {
  constructor(state, env) {
    this.state = state; this.env = env;
    this.admins = (env.ADMIN_IDS || '').split(',').map(s => Number(s.trim())).filter(Boolean);
    state.blockConcurrencyWhile(async () => {
      this.db = (await state.storage.get('db')) || { channels: [], codes: {}, requests: {} };
    });
  }
  save() { this.state.storage.put('db', this.db); }
  getUser(id) { return this.state.storage.get('u:' + id); }
  putUser(id, v) { return this.state.storage.put('u:' + id, v); }
  async tg(method, params = {}) {
    const r = await fetch(`https://api.telegram.org/bot${this.env.BOT_TOKEN}/${method}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params)
    });
    return r.json();
  }
  say(chat_id, text, extra = {}) { return this.tg('sendMessage', { chat_id, text, parse_mode: 'HTML', ...extra }); }

  async fetch(req) {
    const u = new URL(req.url); this.appUrl = u.origin;
    if (u.pathname === '/tg') {
      if (req.headers.get('x-telegram-bot-api-secret-token') !== this.env.WEBHOOK_SECRET) return new Response('forbidden', { status: 403 });
      try { await this.onUpdate(await req.json()); } catch (e) { console.error(e); }
      return new Response('ok');
    }
    const user = await this.auth(req);
    if (!user) return json({ error: 'unauthorized' }, 401);
    let body = {}; try { body = await req.json(); } catch {}
    try { return json(await this.api(u.pathname, body, user)); } catch (e) { console.error(e); return json({ error: 'server' }, 500); }
  }

  /* ---------- Bot: contact verification only ---------- */
  async onUpdate(up) {
    const openBtn = { inline_keyboard: [[{ text: '🎁 Open Mini App', web_app: { url: this.appUrl } }]] };
    const ok = '<b>You Are Successfully Verified ✅</b>\nOpen Mini App And Claim Bonus';
    if (up.chat_join_request) { // request-type channels
      const k = String(up.chat_join_request.chat.id), id = up.chat_join_request.from.id;
      const list = (this.db.requests[k] ||= []);
      if (!list.includes(id)) { list.push(id); this.save(); }
      return;
    }
    const m = up.message; if (!m || m.chat.type !== 'private') return;
    const id = m.from.id;
    if (m.contact) {
      if (m.contact.user_id !== id) return this.say(id, 'Please share your own contact using the button below.');
      await this.putUser(id, { ...((await this.getUser(id)) || {}), phone: m.contact.phone_number, name: m.from.first_name || '', username: m.from.username || '' });
      return this.say(id, ok, { reply_markup: openBtn });
    }
    if ((m.text || '').startsWith('/start')) {
      if ((await this.getUser(id))?.phone) return this.say(id, ok, { reply_markup: openBtn });
      return this.say(id, 'Welcome! Please share your contact to get verified.', {
        reply_markup: { keyboard: [[{ text: '📱 Share Contact', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true }
      });
    }
  }

  /* ---------- Mini App API ---------- */
  async auth(req) {
    const q = new URLSearchParams(req.headers.get('x-init') || '');
    const hash = q.get('hash'); q.delete('hash');
    const s = [...q.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
    const enc = new TextEncoder();
    const sign = async (k, m) => new Uint8Array(await crypto.subtle.sign('HMAC',
      await crypto.subtle.importKey('raw', k, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), enc.encode(m)));
    const key = await sign(enc.encode('WebAppData'), this.env.BOT_TOKEN);
    const hex = [...(await sign(key, s))].map(b => b.toString(16).padStart(2, '0')).join('');
    if (!hash || hex !== hash || Date.now() / 1000 - Number(q.get('auth_date')) > 86400) return null;
    try { return JSON.parse(q.get('user')); } catch { return null; }
  }
  async joined(c, uid) {
    if (c.kind === 'request' && (this.db.requests[String(c.chat)] || []).includes(uid)) return true;
    const r = await this.tg('getChatMember', { chat_id: c.chat, user_id: uid });
    if (!r.ok) return false;
    const s = r.result.status;
    return ['member', 'administrator', 'creator'].includes(s) || (s === 'restricted' && r.result.is_member);
  }
  async missing(uid) {
    const res = await Promise.all(this.db.channels.map(c => this.joined(c, uid)));
    return this.db.channels.filter((_, i) => !res[i]).map(c => c.id);
  }

  async api(url, body, u) {
    const db = this.db, isAdmin = this.admins.includes(u.id), usr = await this.getUser(u.id);
    if (url === '/api/state') return { verified: !!usr?.phone, isAdmin, channels: db.channels.map(pub) };
    if (!usr?.phone) return { status: 'not_verified' };

    if (url === '/api/check') { const m = await this.missing(u.id); return { status: m.length ? 'missing' : 'ok', missing: m }; }

    if (url === '/api/claim') {
      const m = await this.missing(u.id);
      if (m.length) return { status: 'missing', missing: m };
      const upi = String(body.upi || '').trim(), code = String(body.code || '').trim().toUpperCase();
      if (!UPI.test(upi)) return { status: 'bad_upi' };
      // everything below is synchronous until the response, so claims cannot race
      const g = db.codes[code];
      if (!g) return { status: 'invalid' };
      if (g.exp || g.used.length >= g.max || g.used.includes(u.id)) return { status: 'gone' };
      g.used.push(u.id); if (g.used.length >= g.max) g.exp = true;
      this.save(); this.putUser(u.id, { ...usr, upi });
      const nm = esc(usr.name || 'User');
      const msg = `🎁 <b>New Claim</b>\n\nName: <a href="tg://user?id=${u.id}">${nm}</a>\nUsername: ${usr.username ? '@' + esc(usr.username) : '—'}\nAmount: ₹${g.amt}\nUPI ID: <code>${esc(upi)}</code>`;
      for (const a of this.admins) this.say(a, msg);
      return { status: 'ok', amt: g.amt };
    }

    if (!isAdmin) return { status: 'forbidden' };
    if (url === '/api/admin') return {
      channels: db.channels.map(pub),
      codes: Object.entries(db.codes).map(([code, g]) => ({ code, amt: g.amt, max: g.max, used: g.used.length, exp: g.exp }))
    };
    if (url === '/api/admin/channel') {
      const kind = ['public', 'private', 'request'].includes(body.kind) ? body.kind : 'public';
      const raw = String(body.chat || '').trim();
      const chat = /^-?\d+$/.test(raw) ? Number(raw) : raw;
      const r = await this.tg('getChat', { chat_id: chat });
      if (!r.ok) return { error: 'Bot cannot see this chat. Add the bot as admin there first.' };
      const link = String(body.link || '').trim() || (r.result.username ? `https://t.me/${r.result.username}` : '');
      if (!link) return { error: 'Invite link is required for private/request channels.' };
      db.channels.push({ id: rid(4), chat: r.result.id, title: r.result.title, kind, link });
      this.save(); return { ok: true };
    }
    if (url === '/api/admin/channel/del') { db.channels = db.channels.filter(c => c.id !== body.id); this.save(); return { ok: true }; }
    if (url === '/api/admin/code') {
      const code = String(body.code || '').trim().toUpperCase() || rid(3).toUpperCase();
      const amt = Number(body.amt), max = Number(body.max);
      if (!(amt > 0) || !(max > 0) || db.codes[code]) return { error: 'Invalid amount/users, or code already exists.' };
      db.codes[code] = { amt, max, used: [], exp: false }; this.save(); return { ok: true, code };
    }
    if (url === '/api/admin/expire') { if (db.codes[body.code]) db.codes[body.code].exp = true; this.save(); return { ok: true }; }
    return { error: 'not_found' };
  }
}
