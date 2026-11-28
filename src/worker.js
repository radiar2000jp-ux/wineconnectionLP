// ワインコネクション チケット・受付API
import { EVENTS } from './events.js';
// KVのキー:
//   cust:<customerId>        → Stripe顧客のメールアドレス
//   pending:<customerId>     → メール不明のまま届いた支払い（顧客イベント待ち）
//   paid:<email>             → { email, name, items:[{id, desc, amount, created, refunded}] }
//   ticket:<email>           → { no, userId, name }
//   no:<ticketNo>            → email
//   entry:<eventKey>:<email> → { at }

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

const norm = (e) => (e || '').trim().toLowerCase();

async function sha256hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function ticketNo(userId) {
  return 'WC-' + (await sha256hex('WC:' + userId)).slice(0, 6).toUpperCase();
}

// ---------- Stripe ----------

async function verifyStripe(request, body, secrets) {
  const header = request.headers.get('stripe-signature') || '';
  const parts = Object.fromEntries(
    header.split(',').map((p) => {
      const i = p.indexOf('=');
      return [p.slice(0, i), p.slice(i + 1)];
    })
  );
  const sigs = header.split(',').filter((p) => p.startsWith('v1=')).map((p) => p.slice(3));
  const t = parts.t;
  if (!t || !sigs.length) return false;
  if (Math.abs(Date.now() / 1000 - Number(t)) > 600) return false;
  for (const secret of secrets.filter(Boolean)) {
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${body}`));
    const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('');
    if (sigs.includes(hex)) return true;
  }
  return false;
}

async function recordPayment(env, email, p) {
  const key = 'paid:' + norm(email);
  const rec = (await env.DB.get(key, 'json')) || { email: norm(email), name: '', items: [] };
  if (p.name && !rec.name) rec.name = p.name;
  const existing = rec.items.find((i) => i.id === p.id);
  if (existing) Object.assign(existing, p.item);
  else rec.items.push({ id: p.id, ...p.item });
  await env.DB.put(key, JSON.stringify(rec));
}

async function handleStripe(request, env) {
  const body = await request.text();
  const ok = await verifyStripe(request, body, [env.STRIPE_WEBHOOK_SECRET, env.STRIPE_WEBHOOK_SECRET_TEST]);
  if (!ok) return json({ error: 'bad signature' }, 400);
  const ev = JSON.parse(body);
  const obj = ev.data && ev.data.object;

  if (ev.type === 'customer.created' || ev.type === 'customer.updated') {
    if (obj.email) {
      await env.DB.put('cust:' + obj.id, norm(obj.email));
      const pend = await env.DB.get('pending:' + obj.id, 'json');
      if (pend) {
        for (const p of pend) await recordPayment(env, obj.email, p);
        await env.DB.delete('pending:' + obj.id);
      }
    }
    return json({ ok: true });
  }

  if (ev.type === 'charge.succeeded' || ev.type === 'charge.refunded') {
    const p = {
      id: obj.id,
      name: (obj.billing_details && obj.billing_details.name) || '',
      item: {
        desc: obj.description || '',
        amount: obj.amount,
        created: obj.created,
        refunded: !!obj.refunded || ev.type === 'charge.refunded',
      },
    };
    let email = (obj.billing_details && obj.billing_details.email) || obj.receipt_email || '';
    if (!email && obj.customer) email = (await env.DB.get('cust:' + obj.customer)) || '';
    if (email) {
      await recordPayment(env, email, p);
    } else if (obj.customer) {
      const list = (await env.DB.get('pending:' + obj.customer, 'json')) || [];
      list.push(p);
      await env.DB.put('pending:' + obj.customer, JSON.stringify(list));
    }
    return json({ ok: true });
  }
  return json({ ok: true, ignored: ev.type });
}

// ---------- 参加者の状態 ----------

function eventItems(rec, key) {
  return (rec ? rec.items : []).filter((i) => !i.refunded && (i.desc || '').toUpperCase().includes(key.toUpperCase()));
}

function findEvent(key) {
  return EVENTS.find((e) => e.key === key) || EVENTS[0];
}

function summarize(items) {
  const d = items.map((i) => i.desc.toUpperCase()).join(' ');
  return {
    paid: items.some((i) => !/SP[EÉ]CIALIT[EÉ]/.test(i.desc.toUpperCase())),
    gender: /\(WOMAN\)/.test(d) ? '女性' : /\(MAN\)/.test(d) ? '男性' : '',
    specialite: /SP[EÉ]CIALIT[EÉ]/.test(d),
    reception: /RECEPTION/.test(d),
  };
}

// ---------- チケット（LINEで開く画面から） ----------

async function handleTicket(request, env) {
  const { idToken } = await request.json().catch(() => ({}));
  if (!idToken) return json({ error: 'no token' }, 400);
  const res = await fetch('https://api.line.me/oauth2/v2.1/verify', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id_token: idToken, client_id: env.LINE_CHANNEL_ID }),
  });
  if (!res.ok) return json({ error: 'line verify failed' }, 401);
  const claims = await res.json();
  const userId = claims.sub;
  const name = claims.name || '';
  const email = norm(claims.email);
  const no = await ticketNo(userId);
  if (email) {
    await env.DB.put('ticket:' + email, JSON.stringify({ no, userId, name }));
    await env.DB.put('no:' + no, email);
  }
  const rec = email ? await env.DB.get('paid:' + email, 'json') : null;
  const events = [];
  for (const ev of EVENTS) {
    const s = summarize(eventItems(rec, ev.key));
    if (!s.paid && !s.reception && !s.specialite) continue;
    const entry = await env.DB.get(`entry:${ev.key}:${email}`, 'json');
    events.push({ ...ev, ...s, entered: entry ? entry.at : null });
  }
  return json({ no, name, hasEmail: !!email, events, next: EVENTS[0] || null });
}

// ---------- 受付（スタッフ） ----------

function staffOk(request, env) {
  const pin = request.headers.get('x-staff-pin') || '';
  return env.STAFF_PIN && pin === env.STAFF_PIN;
}

async function listAll(env, prefix) {
  const keys = [];
  let cursor;
  do {
    const r = await env.DB.list({ prefix, cursor });
    keys.push(...r.keys.map((k) => k.name));
    cursor = r.list_complete ? null : r.cursor;
  } while (cursor);
  return keys;
}

async function handleList(env, key) {
  const ev = findEvent(key);
  const rows = [];
  for (const key of await listAll(env, 'paid:')) {
    const rec = await env.DB.get(key, 'json');
    const items = eventItems(rec, ev.key);
    if (!items.length) continue;
    const email = rec.email;
    const s = summarize(items);
    const t = await env.DB.get('ticket:' + email, 'json');
    const entry = await env.DB.get(`entry:${ev.key}:${email}`, 'json');
    rows.push({
      email,
      no: t ? t.no : '',
      name: (t && t.name) || rec.name || email.split('@')[0],
      gender: s.gender,
      specialite: s.specialite,
      paid: s.paid,
      entered: entry ? entry.at : null,
    });
  }
  return json({ event: ev, events: EVENTS, rows });
}

async function handleCheckin(request, env) {
  const body = await request.json().catch(() => ({}));
  const ev = findEvent(body.event);
  let email = norm(body.email);
  if (!email && body.code) {
    const m = String(body.code).match(/WC-[0-9A-F]{6}/);
    if (!m) return json({ status: 'invalid' });
    email = (await env.DB.get('no:' + m[0])) || '';
    if (!email) return json({ status: 'notpaid', no: m[0] });
  }
  if (!email) return json({ status: 'invalid' });
  const rec = await env.DB.get('paid:' + email, 'json');
  const items = eventItems(rec, ev.key);
  const s = summarize(items);
  const t = await env.DB.get('ticket:' + email, 'json');
  const who = { no: t ? t.no : '', name: (t && t.name) || (rec && rec.name) || email.split('@')[0], ...s };
  if (!s.paid) {
    const other = EVENTS.filter((e) => e.key !== ev.key && summarize(eventItems(rec, e.key)).paid).map((e) => e.label);
    return json({ status: other.length ? 'otherevent' : 'notpaid', other, ...who });
  }
  const key = `entry:${ev.key}:${email}`;
  if (body.undo) {
    await env.DB.delete(key);
    return json({ status: 'undone', ...who });
  }
  const entry = await env.DB.get(key, 'json');
  if (entry) return json({ status: 'already', at: entry.at, ...who });
  const at = new Date().toISOString();
  await env.DB.put(key, JSON.stringify({ at }));
  return json({ status: 'ok', at, ...who });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/api/stripe-webhook' && request.method === 'POST') return await handleStripe(request, env);
      if (url.pathname === '/api/ticket' && request.method === 'POST') return await handleTicket(request, env);
      if (url.pathname.startsWith('/api/staff/')) {
        if (!staffOk(request, env)) return json({ error: 'pin' }, 401);
        if (url.pathname === '/api/staff/list') return await handleList(env, url.searchParams.get('event'));
        if (url.pathname === '/api/staff/checkin' && request.method === 'POST') return await handleCheckin(request, env);
      }
      if (url.pathname.startsWith('/api/')) return json({ error: 'not found' }, 404);
      return env.ASSETS.fetch(request);
    } catch (e) {
      return json({ error: String(e && e.message ? e.message : e) }, 500);
    }
  },
};
