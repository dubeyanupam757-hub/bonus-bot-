// Bonus Bot on Cloudflare Workers.
// Secrets: BOT_TOKEN, ADMIN_IDS (comma separated, FIRST id = owner), WEBHOOK_SECRET (letters/numbers/_/- only)
const json = (o, s = 200) => new Response(JSON.stringify(o), { status: s, headers: { 'content-type': 'application/json' } });
const rid = n => [...crypto.getRandomValues(new Uint8Array(n))].map(b => b.toString(16).padStart(2, '0')).join('');
const esc = s => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const UPI = /^[\w.\-]{2,}@[a-zA-Z]{2,}$/;
const pub = c => ({ id: c.id, title: c.title, kind: c.kind, link: c.link });
const UPDATES = ['message', 'chat_join_request', 'callback_query'];

// "Text - https://link" per line, ' | ' for two buttons in one row
function parseButtons(t) {
  const rows = [];
  for (const line of t.split('\n').map(s => s.trim()).filter(Boolean)) {
    const row = [];
    for (const part of line.split('|')) {
      const m = part.trim().match(/^(.+?)\s+-\s+((?:https?|tg):\/\/\S+)$/);
      if (!m) return null;
      row.push({ text: m[1].trim(), url: m[2] });
    }
    rows.push(row);
  }
  return rows.length ? { inline_keyboard: rows } : null;
}

export default {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (u.pathname === '/setup') { // open once: https://YOUR-WORKER/setup?key=WEBHOOK_SECRET
      if (u.searchParams.get('key') !== env.WEBHOOK_SECRET) return new Response('forbidden', { status: 403 });
      const r = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/setWebhook`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ url: u.origin + '/tg', secret_token: env.WEBHOOK_SECRET, allowed_updates: UPDATES })
      });
      return new Response(await r.text());
    }
    if (u.pathname === '/tg' || u.pathname.startsWith('/api/')) return env.BONUS.get(env.BONUS.idFromName('main')).fetch(req);
    return env.ASSETS.fetch(req);
  }
};

export class Bonus {
  constructor(state, env) {
    this.state = state; this.env = env; this.appUrl = env.APP_URL;
    this.admins = (env.ADMIN_IDS || '').split(',').map(s => Number(s.trim())).filter(Boolean);
    state.blockConcurrencyWhile(async () => {
      this.db = { on: false, offText: null, channels: [], codes: {}, requests: {}, ...((await state.storage.get('db')) || {}) };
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
  async ownerOk() { return !!(await this.getUser(this.admins[0]))?.phone; }
  // Bot stays OFF until the owner has verified (shared contact) in the bot
  async isOn() { return this.db.on && (await this.ownerOk()); }
  sendOff(id) {
    const o = this.db.offText;
    return o ? this.tg('sendMessage', { chat_id: id, text: o.text, entities: o.entities })
             : this.say(id, 'Bot is currently OFF. Please try again later.');
  }

  async fetch(req) {
    const u = new URL(req.url); this.appUrl = this.env.APP_URL || u.origin;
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

  /* ---------------- BOT ---------------- */
  async panel(chat, editId) {
    const on = this.db.on, ok = await this.ownerOk();
    const n = (await this.state.storage.list({ prefix: 'u:' })).size;
    const text = `<b>Admin Panel</b>\n\nBot: ${on ? 'ON ✅' : 'OFF ❌'}\nOwner verified: ${ok ? 'Yes ✅' : 'No ❌'}\nUsers: ${n}`;
    const reply_markup = { inline_keyboard: [
      [{ text: on ? '🔴 Turn OFF' : '🟢 Turn ON', callback_data: 'tg' }],
      [{ text: '✏️ Set OFF text', callback_data: 'ot' }],
      [{ text: '📢 Broadcast', callback_data: 'bc' }]
    ] };
    return editId
      ? this.tg('editMessageText', { chat_id: chat, message_id: editId, text, parse_mode: 'HTML', reply_markup })
      : this.say(chat, text, { reply_markup });
  }

  async onUpdate(up) {
    if (up.chat_join_request) { // request-type channels
      const k = String(up.chat_join_request.chat.id), id = up.chat_join_request.from.id;
      const list = (this.db.requests[k] ||= []);
      if (!list.includes(id)) { list.push(id); this.save(); }
      return;
    }
    if (up.callback_query) return this.onCb(up.callback_query);
    const m = up.message; if (!m || m.chat.type !== 'private') return;
    const id = m.from.id, isAdm = this.admins.includes(id), text = m.text || '', S = this.state.storage;

    if (isAdm) {
      if (text === '/cancel') { await S.delete('st:' + id); return this.say(id, 'Cancelled.'); }
      const st = await S.get('st:' + id);
      if (st) return this.onState(id, st, m);
      const fc = m.forward_origin?.type === 'channel' ? m.forward_origin.chat : m.forward_from_chat;
      if (fc) return this.say(id, `Channel: <b>${esc(fc.title)}</b>\nID: <code>${fc.id}</code>`);
      if (text.startsWith('/admin')) return this.panel(id);
      if (text.startsWith('/verifyuserdata')) {
        if (id !== this.admins[0]) return this.say(id, 'Only the owner can use this command.');
        const uid = text.split(/\s+/)[1];
        if (!/^\d+$/.test(uid || '')) return this.say(id, 'Usage: <code>/verifyuserdata 123456789</code>');
        const d = await this.getUser(uid);
        if (!d) return this.say(id, 'No data found for this user ID.');
        const total = (d.claims || []).reduce((a, c) => a + c.amt, 0);
        return this.say(id, `👤 <b>User Data</b>\n\nName: <a href="tg://user?id=${uid}">${esc(d.name || 'User')}</a>\nUsername: ${d.username ? '@' + esc(d.username) : '—'}\nUser ID: <code>${uid}</code>\nPhone: <code>${esc(d.phone || '—')}</code>\nUPI ID: <code>${esc(d.upi || '—')}</code>\nVerified: ${d.phone ? '✅' : '❌'}\nTotal claimed: ₹${total} (${(d.claims || []).length} claims)`);
      }
    }
    if (!isAdm && !(await this.isOn())) return this.sendOff(id);

    const openBtn = { inline_keyboard: [[{ text: '🎁 Open Mini App', web_app: { url: this.appUrl } }]] };
    const ok = '<b>You Are Successfully Verified ✅</b>\nOpen Mini App And Claim Bonus' + (isAdm ? '\n\nAdmin: send /admin' : '');
    const prev = (await this.getUser(id)) || {};
    if (m.contact) {
      if (m.contact.user_id !== id) return this.say(id, 'Please share your own contact using the button below.');
      await this.putUser(id, { ...prev, phone: m.contact.phone_number, name: m.from.first_name || '', username: m.from.username || '' });
      return this.say(id, ok, { reply_markup: openBtn });
    }
    if (text.startsWith('/start')) {
      await this.putUser(id, { ...prev, name: m.from.first_name || '', username: m.from.username || '' });
      if (prev.phone) return this.say(id, ok, { reply_markup: openBtn });
      return this.say(id, 'Welcome! Please share your contact to get verified.', {
        reply_markup: { keyboard: [[{ text: '📱 Share Contact', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true }
      });
    }
  }

  async onState(id, st, m) {
    const S = this.state.storage;
    if (st.mode === 'off') {
      if (!m.text) return this.say(id, 'Please send text only. /cancel to stop.');
      this.db.offText = { text: m.text, entities: m.entities || [] }; this.save();
      await S.delete('st:' + id);
      await this.say(id, 'OFF message saved ✅ Preview:');
      await this.sendOff(id);
      return this.panel(id);
    }
    if (st.mode === 'bcmsg') {
      await S.put('st:' + id, { mode: 'bcbtn', chat: m.chat.id, mid: m.message_id });
      return this.say(id, 'Now send buttons, one per line:\n<code>Button text - https://example.com</code>\nTwo buttons in one row: separate with <code> | </code>\nSend <code>skip</code> for no buttons.');
    }
    if (st.mode === 'bcbtn') {
      let markup = null;
      if ((m.text || '').trim().toLowerCase() !== 'skip') {
        markup = parseButtons(m.text || '');
        if (!markup) return this.say(id, 'Invalid format. Use <code>Text - https://link</code> or send <code>skip</code>.');
      }
      await S.put('st:' + id, { mode: 'bcgo', chat: st.chat, mid: st.mid, markup });
      await this.tg('copyMessage', { chat_id: id, from_chat_id: st.chat, message_id: st.mid, ...(markup ? { reply_markup: markup } : {}) });
      return this.say(id, '☝️ Preview. Send this to all users?', { reply_markup: { inline_keyboard: [[{ text: '✅ Send', callback_data: 'go' }, { text: '❌ Cancel', callback_data: 'no' }]] } });
    }
    return this.say(id, 'Use the buttons above, or send /cancel.');
  }

  async onCb(cq) {
    const id = cq.from.id, S = this.state.storage, d = cq.data;
    const chat = cq.message.chat.id, mid = cq.message.message_id;
    const ack = (extra = {}) => this.tg('answerCallbackQuery', { callback_query_id: cq.id, ...extra });
    if (!this.admins.includes(id)) return ack();
    if (d === 'tg') {
      if (!this.db.on && !(await this.ownerOk())) return ack({ text: 'Owner must verify first: send /start and share contact.', show_alert: true });
      this.db.on = !this.db.on; this.save(); await ack();
      return this.panel(chat, mid);
    }
    await ack();
    if (d === 'ot') { await S.put('st:' + id, { mode: 'off' }); return this.say(id, 'Send the new OFF message. You can use Telegram formatting (bold, italic, links...). /cancel to stop.'); }
    if (d === 'bc') { await S.put('st:' + id, { mode: 'bcmsg' }); return this.say(id, 'Send the broadcast message (text, photo or video, with any Telegram formatting). /cancel to stop.'); }
    if (d === 'go') {
      const st = await S.get('st:' + id);
      if (st?.mode !== 'bcgo') return;
      if (await S.get('job')) return this.say(id, 'A broadcast is already running.');
      await S.put('job', { chat: st.chat, mid: st.mid, markup: st.markup, cursor: '', sent: 0, failed: 0, admin: id });
      await S.delete('st:' + id); await S.setAlarm(Date.now() + 200);
      return this.tg('editMessageText', { chat_id: chat, message_id: mid, text: '📢 Broadcast started. You will get a report when it finishes.' });
    }
    if (d === 'no') {
      await S.delete('st:' + id);
      return this.tg('editMessageText', { chat_id: chat, message_id: mid, text: 'Broadcast cancelled.' });
    }
  }

  // sends the broadcast in small batches (keeps within Worker subrequest limits)
  async alarm() {
    const S = this.state.storage, job = await S.get('job');
    if (!job) return;
    const opts = { prefix: 'u:', limit: 20 }; if (job.cursor) opts.startAfter = job.cursor;
    const keys = [...(await S.list(opts)).keys()];
    if (!keys.length) {
      await S.delete('job');
      return this.say(job.admin, `📢 <b>Broadcast finished</b>\nSent: ${job.sent}\nFailed: ${job.failed}`);
    }
    const res = await Promise.all(keys.map(k => this.tg('copyMessage', {
      chat_id: Number(k.slice(2)), from_chat_id: job.chat, message_id: job.mid, ...(job.markup ? { reply_markup: job.markup } : {})
    }).then(r => !!r.ok).catch(() => false)));
    job.sent += res.filter(Boolean).length; job.failed += res.filter(x => !x).length; job.cursor = keys[keys.length - 1];
    await S.put('job', job); await S.setAlarm(Date.now() + 1500);
  }

  /* ---------------- Mini App API ---------------- */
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
    if (!isAdmin && !(await this.isOn())) return url === '/api/state' ? { off: true } : { status: 'off' };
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
      this.save(); this.putUser(u.id, { ...usr, upi, claims: [...(usr.claims || []), { code, amt: g.amt }] });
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
      let raw = String(body.chat || '').trim();
      const lm = raw.match(/^(?:https?:\/\/)?t\.me\/([A-Za-z]\w{3,})\/?$/i);
      if (lm) raw = '@' + lm[1];
      else if (/t\.me\/(\+|joinchat)/i.test(raw)) return { error: 'An invite link does not contain the channel ID. Forward any post from that channel to the bot to get its ID, then paste the ID here.' };
      else if (/^\d{6,}$/.test(raw)) raw = '-100' + raw;
      else if (/^[A-Za-z]\w{3,}$/.test(raw)) raw = '@' + raw;
      const chat = /^-?\d+$/.test(raw) ? Number(raw) : raw;
      const r = await this.tg('getChat', { chat_id: chat });
      if (!r.ok) return { error: `Telegram says: ${r.description || 'unknown error'}. Check the ID/username and make sure the bot is an admin there.` };
      let link = String(body.link || '').trim();
      if (kind === 'request') { // must be an invite link with "Request admin approval" ON, otherwise users join directly
        if (!/t\.me\/(\+|joinchat\/)/i.test(link)) return { error: 'Request channels need a private invite link (t.me/+...) created with "Request admin approval" ON. Public @username links make users join directly.' };
      } else if (!link) link = r.result.username ? `https://t.me/${r.result.username}` : '';
      if (!link) return { error: 'Invite link is required for private channels.' };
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
