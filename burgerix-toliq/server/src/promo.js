import { db } from './db.js';
import { HttpError } from './auth.js';

/** Toshkent vaqti bilan bugungi sana: YYYY-MM-DD */
export const today = () => new Date(Date.now() + 5 * 3600 * 1000).toISOString().slice(0, 10);

export const normalizeCode = (v) => String(v || '').trim().toUpperCase().slice(0, 30);

export function promoUses(code) {
  return db
    .prepare("SELECT COUNT(*) AS uses, COUNT(DISTINCT user_id) AS users, COALESCE(SUM(discount), 0) AS given FROM orders WHERE promo_code = ? AND status != 'cancelled'")
    .get(code);
}

/** Kod shu mijoz va shu summa uchun yaroqli bo'lsa, chegirmani qaytaradi. Aks holda xato. */
export function applyPromo(rawCode, userId, subtotal) {
  const p = db.prepare('SELECT * FROM promos WHERE code = ?').get(normalizeCode(rawCode));
  if (!p || !p.active) throw new HttpError(400, 'Bunday promokod topilmadi');
  const now = today();
  if (now < p.start_date) throw new HttpError(400, `Promokod ${p.start_date} dan boshlab amal qiladi`);
  if (now > p.end_date) throw new HttpError(400, 'Promokod muddati tugagan');
  if (subtotal < p.min_subtotal) {
    throw new HttpError(400, `Promokod ${p.min_subtotal.toLocaleString('en-US')} so'mdan boshlab amal qiladi`);
  }
  const used = db
    .prepare("SELECT COUNT(*) AS c FROM orders WHERE promo_code = ? AND user_id = ? AND status != 'cancelled'")
    .get(p.code, userId).c;
  if (p.once_per_user && used) throw new HttpError(400, 'Siz bu promokoddan foydalangansiz');
  if (p.max_users != null && !used && promoUses(p.code).users >= p.max_users) {
    throw new HttpError(400, 'Promokoddan foydalanuvchilar soni tugagan');
  }
  const raw = p.type === 'percent' ? Math.floor((subtotal * p.value) / 100) : p.value;
  return { code: p.code, type: p.type, value: p.value, minSubtotal: p.min_subtotal, discount: Math.min(raw, subtotal) };
}
