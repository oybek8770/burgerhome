// Admin: statistika, mijozlar, filiallar, promokodlar, adminlar
import express from 'express';
import { db } from './db.js';
import { config } from './config.js';
import { HttpError } from './auth.js';
import { today, normalizeCode, promoUses } from './promo.js';

export const adminExtra = express.Router();

const DAY = 24 * 3600 * 1000;
const TZ = 5 * 3600 * 1000; // Asia/Tashkent
const local = (iso) => new Date(new Date(iso).getTime() + TZ);

// ---------------------------------------------------------------- Statistika
adminExtra.get('/stats', (req, res) => {
  const days = [1, 7, 30, 90, 365].includes(Number(req.query.days)) ? Number(req.query.days) : 1;
  const start = new Date(Date.now() + TZ);
  start.setUTCHours(0, 0, 0, 0);
  const since = start.getTime() - (days - 1) * DAY - TZ;
  const iso = (t) => new Date(t).toISOString();

  const rows = db.prepare('SELECT * FROM orders WHERE created_at >= ?').all(iso(since));
  const prev = db
    .prepare("SELECT COUNT(*) AS orders, COALESCE(SUM(total), 0) AS revenue FROM orders WHERE created_at >= ? AND created_at < ? AND status != 'cancelled'")
    .get(iso(since - days * DAY), iso(since));
  const ok = rows.filter((o) => o.status !== 'cancelled');
  const sum = (list, f) => list.reduce((s, x) => s + f(x), 0);
  const revenue = sum(ok, (o) => o.total);

  const group = (key) => {
    const m = new Map();
    for (const o of ok) {
      const k = key(o);
      if (k === null) continue;
      const g = m.get(k) || { name: k, orders: 0, revenue: 0 };
      g.orders += 1;
      g.revenue += o.total;
      m.set(k, g);
    }
    return [...m.values()].sort((a, b) => b.revenue - a.revenue);
  };

  const chartDays = Math.min(Math.max(days, 7), 30);
  const series = [];
  for (let i = chartDays - 1; i >= 0; i--) {
    series.push({ day: new Date(start.getTime() - i * DAY).toISOString().slice(0, 10), orders: 0, revenue: 0 });
  }
  const chartRows = db
    .prepare("SELECT created_at, total FROM orders WHERE created_at >= ? AND status != 'cancelled'")
    .all(iso(start.getTime() - (chartDays - 1) * DAY - TZ));
  for (const o of chartRows) {
    const d = series.find((x) => x.day === local(o.created_at).toISOString().slice(0, 10));
    if (d) { d.orders += 1; d.revenue += o.total; }
  }

  const hours = Array.from({ length: 24 }, () => 0);
  const weekdays = Array.from({ length: 7 }, () => 0);
  for (const o of ok) {
    hours[local(o.created_at).getUTCHours()] += 1;
    weekdays[local(o.created_at).getUTCDay()] += 1;
  }

  const items = db
    .prepare(
      `SELECT oi.name, p.category, oi.qty, oi.price FROM order_items oi
         JOIN orders o ON o.id = oi.order_id LEFT JOIN products p ON p.id = oi.product_id
        WHERE o.created_at >= ? AND o.status != 'cancelled'`
    )
    .all(iso(since));
  const itemGroup = (key) => {
    const m = new Map();
    for (const i of items) {
      const k = key(i);
      const g = m.get(k) || { name: k, qty: 0, revenue: 0 };
      g.qty += i.qty;
      g.revenue += i.qty * i.price;
      m.set(k, g);
    }
    return [...m.values()].sort((a, b) => b.qty - a.qty);
  };

  // O'rtacha vaqtlar (daqiqa): holat o'zgarishlari tarixidan
  const events = db
    .prepare('SELECT e.order_id, e.to_status, e.created_at FROM order_events e JOIN orders o ON o.id = e.order_id WHERE o.created_at >= ?')
    .all(iso(since));
  const byOrder = new Map();
  for (const e of events) {
    const t = byOrder.get(e.order_id) || {};
    t[e.to_status] = new Date(e.created_at).getTime();
    byOrder.set(e.order_id, t);
  }
  const avgMin = (from, to) => {
    const list = [...byOrder.values()].filter((t) => t[from] && t[to]).map((t) => (t[to] - t[from]) / 60000);
    return list.length ? Math.round(sum(list, (x) => x) / list.length) : null;
  };

  const buyers = new Set(ok.map((o) => o.user_id));
  const hadBefore = db.prepare("SELECT 1 FROM orders WHERE user_id = ? AND created_at < ? AND status != 'cancelled' LIMIT 1");
  const returning = [...buyers].filter((id) => hadBefore.get(id, iso(since))).length;

  res.json({
    days,
    orders: ok.length,
    revenue,
    avg: ok.length ? Math.round(revenue / ok.length) : 0,
    prev,
    cancelled: rows.length - ok.length,
    cancelRate: rows.length ? Math.round(((rows.length - ok.length) / rows.length) * 100) : 0,
    discounts: sum(ok, (o) => o.discount),
    deliveryIncome: sum(ok, (o) => o.delivery_fee),
    itemsSold: sum(items, (i) => i.qty),
    active: db.prepare("SELECT COUNT(*) AS c FROM orders WHERE status NOT IN ('done', 'cancelled')").get().c,
    customers: {
      total: db.prepare('SELECT COUNT(*) AS c FROM users').get().c,
      joined: db.prepare('SELECT COUNT(*) AS c FROM users WHERE created_at >= ?').get(iso(since)).c,
      buyers: buyers.size,
      returning,
    },
    times: { accept: avgMin('new', 'accepted'), cook: avgMin('cooking', 'ready'), delivery: avgMin('delivering', 'done'), total: avgMin('new', 'done') },
    series,
    hours,
    weekdays,
    types: group((o) => (o.type === 'delivery' ? 'Yetkazish' : 'Olib ketish')),
    branches: group((o) => (o.type === 'takeaway' ? o.branch_name || "Filialsiz" : null)),
    promos: group((o) => o.promo_code || null),
    top: itemGroup((i) => i.name).slice(0, 10),
    categories: itemGroup((i) => i.category || 'boshqa'),
    topCustomers: group((o) => o.user_name || String(o.user_id)).slice(0, 5),
  });
});

adminExtra.get('/customers', (req, res) => {
  res.json(
    db.prepare(
      `SELECT u.id, u.first_name, u.last_name, u.username, u.phone, u.tg_phone, u.address, u.created_at,
              COUNT(o.id) AS orders,
              COALESCE(SUM(CASE WHEN o.status != 'cancelled' THEN o.total END), 0) AS spent,
              MAX(o.created_at) AS last_order
         FROM users u LEFT JOIN orders o ON o.user_id = u.id
        GROUP BY u.id
        ORDER BY last_order IS NULL, last_order DESC, u.created_at DESC
        LIMIT 500`
    ).all()
  );
});

// ---------------------------------------------------------------- Filiallar
const coord = (v, max) => (v === '' || v == null || !Number.isFinite(Number(v)) || Math.abs(Number(v)) > max ? null : Number(v));
function readBranch(b) {
  const name = String(b?.name || '').trim().slice(0, 80);
  const address = String(b?.address || '').trim().slice(0, 200);
  if (!name) throw new HttpError(400, 'Filial nomi kerak');
  if (!address) throw new HttpError(400, 'Filial manzili kerak');
  return {
    name, address,
    phone: String(b?.phone || '').trim().slice(0, 30),
    hours: String(b?.hours || '').trim().slice(0, 40),
    lat: coord(b?.lat, 90),
    lon: coord(b?.lon, 180),
    active: b?.active === false || b?.active === 0 ? 0 : 1,
  };
}
adminExtra.get('/branches', (req, res) => res.json(db.prepare('SELECT * FROM branches ORDER BY id').all()));
adminExtra.post('/branches', (req, res) => {
  const r = db
    .prepare('INSERT INTO branches (name, address, phone, hours, lat, lon, active) VALUES (@name, @address, @phone, @hours, @lat, @lon, @active)')
    .run(readBranch(req.body));
  res.status(201).json({ id: Number(r.lastInsertRowid) });
});
adminExtra.put('/branches/:id', (req, res) => {
  const r = db
    .prepare('UPDATE branches SET name=@name, address=@address, phone=@phone, hours=@hours, lat=@lat, lon=@lon, active=@active WHERE id=@id')
    .run({ ...readBranch(req.body), id: Number(req.params.id) });
  if (!r.changes) throw new HttpError(404, 'Filial topilmadi');
  res.json({ ok: true });
});
adminExtra.delete('/branches/:id', (req, res) => {
  db.prepare('DELETE FROM branches WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

// ---------------------------------------------------------------- Promokodlar
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);
/** Bir oy keyingi sana (31-yanvar + 1 oy = fevral oxiri) */
function plusMonth(date) {
  const [y, m, d] = date.split('-').map(Number);
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(d, last))).toISOString().slice(0, 10);
}
function readPromo(b) {
  const code = normalizeCode(b?.code);
  if (!/^[A-Z0-9_-]{3,30}$/.test(code)) throw new HttpError(400, 'Kod 3-30 ta lotin harfi yoki raqam bo\'lsin');
  const type = b?.type === 'sum' ? 'sum' : 'percent';
  const value = Math.floor(Number(b?.value));
  if (!(value > 0) || (type === 'percent' && value > 100)) throw new HttpError(400, "Chegirma qiymati noto'g'ri");
  const min = Math.floor(Number(b?.minSubtotal || 0));
  if (!(min >= 0)) throw new HttpError(400, "Minimal summa noto'g'ri");
  let maxUsers = null;
  if (b?.maxUsers !== null && b?.maxUsers !== undefined && b?.maxUsers !== '') {
    maxUsers = Math.floor(Number(b.maxUsers));
    if (!(maxUsers >= 1)) throw new HttpError(400, "Foydalanuvchilar soni noto'g'ri");
  }
  const start = b?.startDate || today();
  const end = b?.endDate || plusMonth(start);
  if (!isDate(start) || !isDate(end) || end < start) throw new HttpError(400, "Sanalar noto'g'ri");
  return {
    code, type, value, min_subtotal: min, max_users: maxUsers,
    once_per_user: b?.oncePerUser === false ? 0 : 1,
    start_date: start, end_date: end,
    active: b?.active === false ? 0 : 1,
  };
}
const uniqueCode = (fn) => {
  try { return fn(); } catch (err) {
    if (String(err.code).startsWith('SQLITE_CONSTRAINT')) throw new HttpError(409, 'Bunday kod allaqachon bor');
    throw err;
  }
};
adminExtra.get('/promos', (req, res) => {
  const list = db.prepare('SELECT * FROM promos ORDER BY id DESC').all().map((p) => ({
    id: p.id, code: p.code, type: p.type, value: p.value, minSubtotal: p.min_subtotal, maxUsers: p.max_users,
    oncePerUser: !!p.once_per_user, startDate: p.start_date, endDate: p.end_date, active: !!p.active, ...promoUses(p.code),
  }));
  res.json({ promos: list, today: today(), monthLater: plusMonth(today()) });
});
adminExtra.post('/promos', (req, res) => {
  const p = readPromo(req.body);
  uniqueCode(() => db.prepare(
    `INSERT INTO promos (code, type, value, min_subtotal, max_users, once_per_user, start_date, end_date, active, created_at)
     VALUES (@code, @type, @value, @min_subtotal, @max_users, @once_per_user, @start_date, @end_date, @active, @created_at)`
  ).run({ ...p, created_at: new Date().toISOString() }));
  res.status(201).json({ ok: true });
});
adminExtra.put('/promos/:id', (req, res) => {
  const p = readPromo(req.body);
  const r = uniqueCode(() => db.prepare(
    `UPDATE promos SET code=@code, type=@type, value=@value, min_subtotal=@min_subtotal, max_users=@max_users,
       once_per_user=@once_per_user, start_date=@start_date, end_date=@end_date, active=@active WHERE id=@id`
  ).run({ ...p, id: Number(req.params.id) }));
  if (!r.changes) throw new HttpError(404, 'Promokod topilmadi');
  res.json({ ok: true });
});
adminExtra.delete('/promos/:id', (req, res) => {
  db.prepare('DELETE FROM promos WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

// ---------------------------------------------------------------- Adminlar (faqat egalar qo'shadi/o'chiradi)
const ownerOnly = (req) => {
  if (!req.admin.owner) throw new HttpError(403, "Adminlarni faqat egasi (.env dagi ADMIN_IDS) boshqaradi");
};
adminExtra.get('/admins', (req, res) => {
  const name = db.prepare('SELECT first_name, last_name FROM users WHERE id = ?');
  const owners = config.adminIds.map((id) => {
    const u = name.get(id);
    return { id, name: u ? `${u.first_name} ${u.last_name}`.trim() : '', owner: true };
  });
  const added = db.prepare('SELECT id, name FROM admins ORDER BY created_at').all()
    .filter((a) => !config.adminIds.includes(a.id));
  res.json({ canManage: req.admin.owner, admins: [...owners, ...added.map((a) => ({ ...a, owner: false }))] });
});
adminExtra.post('/admins', (req, res) => {
  ownerOnly(req);
  const id = Number(req.body?.id);
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(400, "Telegram ID noto'g'ri");
  db.prepare('INSERT INTO admins (id, name, created_at) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name')
    .run(id, String(req.body?.name || '').trim().slice(0, 60), new Date().toISOString());
  res.status(201).json({ ok: true });
});
adminExtra.delete('/admins/:id', (req, res) => {
  ownerOnly(req);
  db.prepare('DELETE FROM admins WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});
