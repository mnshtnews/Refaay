// utils/ownerAdmin.js — منطق إدارة المالكين (إنشاء / صلاحيات / كلمة مرور / مصادقة ثنائية)
// مفصول عن الـ routes عشان يتختبر لوحده. كل الدوال بترمي httpError (status + message) لو العملية مرفوضة.
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { get, all, run, insert } = require('../db/database');
const F = require('./ownerFeatures');
const { logAction } = require('./auditLog');
const { revokeUserSessions } = require('./sessions');
const otp = require('./ownerOtp');

const httpError = (status, message) => Object.assign(new Error(message), { status });
const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,32}$/;
const MIN_PASSWORD = 8;

async function loadOwner(id) {
  const row = await get(`SELECT u.id, u.full_name, u.username, u.role, u.is_active, COALESCE(u.is_root,0) AS is_root, u.created_at,
                                COALESCE(u.two_factor_enabled,0) AS two_factor_enabled, u.two_factor_email, p.permissions
                           FROM users u LEFT JOIN owner_permissions p ON p.user_id = u.id WHERE u.id = ? AND u.role = 'owner'`, [id]);
  return row || null;
}
function shape(row) {
  let stored = null; try { stored = row.permissions ? JSON.parse(row.permissions) : null; } catch (_) {}
  const isRoot = Number(row.is_root) === 1;
  return {
    id: row.id, full_name: row.full_name, username: row.username, is_active: !!row.is_active, is_root: isRoot, created_at: row.created_at,
    two_factor_enabled: Number(row.two_factor_enabled) === 1, two_factor_email: row.two_factor_email ? otp.maskOwnerEmail(row.two_factor_email) : null,
    permissions: isRoot ? F.fullPermissions() : F.normalizePermissions(stored),
  };
}
// قواعد حماية: المالك الأساسي ما حدش يقدر يعدّل عليه غير نفسه، ومحدش يعدّل صلاحيات نفسه (منع قفل الحساب بالغلط)
function assertTargetManageable(caller, target, { allowSelf = false } = {}) {
  if (!target) throw httpError(404, 'المالك غير موجود');
  if (Number(target.is_root) === 1 && Number(target.id) !== caller.userId) throw httpError(403, 'المالك الأساسي محمي ولا يمكن تعديله من مالك آخر');
  if (!allowSelf && Number(target.id) === caller.userId) throw httpError(400, 'لا يمكنك تعديل حسابك من هنا (استخدم صفحتي لتغيير كلمة المرور والمصادقة الثنائية)');
}

async function listOwners() {
  const rows = await all(`SELECT u.id, u.full_name, u.username, u.role, u.is_active, COALESCE(u.is_root,0) AS is_root, u.created_at,
                                 COALESCE(u.two_factor_enabled,0) AS two_factor_enabled, u.two_factor_email, p.permissions
                            FROM users u LEFT JOIN owner_permissions p ON p.user_id = u.id WHERE u.role = 'owner' ORDER BY u.id`);
  return rows.map(shape);
}

async function createOwner(caller, actorId, body) {
  const full_name = String(body.full_name || '').trim(), username = String(body.username || '').trim(), password = String(body.password || '');
  if (full_name.length < 2 || full_name.length > 100) throw httpError(400, 'الاسم مطلوب (2 إلى 100 حرف)');
  if (!USERNAME_RE.test(username)) throw httpError(400, 'اسم المستخدم 3 إلى 32 حرف (إنجليزي/أرقام/. _ -) بدون مسافات');
  if (password.length < MIN_PASSWORD) throw httpError(400, `كلمة المرور لازم تكون ${MIN_PASSWORD} حروف/أرقام على الأقل`);
  if (await get('SELECT id FROM users WHERE lower(username) = lower(?)', [username])) throw httpError(409, 'اسم المستخدم مستخدم بالفعل');
  const id = await insert(`INSERT INTO users (full_name, username, password_hash, role, can_view_cost_price, is_active, two_factor_enabled, is_root)
                           VALUES (?, ?, ?, 'owner', 1, 1, 0, 0)`, [full_name, username, bcrypt.hashSync(password, 10)]);
  // المالك الجديد بيبدأ بكل الصلاحيات (زي شروق) إلا لو اتحددت صلاحيات؛ وبنقطعها على صلاحيات المانح (منع تصعيد الصلاحيات)
  const perms = F.clampToGrantor(body.permissions == null ? F.fullPermissions() : body.permissions, caller.perms);
  await F.savePermissions(id, perms);
  await logAction(actorId, 'owner_create', 'user', id, { username });
  return shape(await loadOwner(id));
}

async function updateOwner(caller, actorId, id, body) {
  const target = await loadOwner(id); assertTargetManageable(caller, target);
  const sets = [], params = [];
  if (body.full_name !== undefined) { const n = String(body.full_name).trim(); if (n.length < 2 || n.length > 100) throw httpError(400, 'الاسم غير صالح'); sets.push('full_name = ?'); params.push(n); }
  if (body.is_active !== undefined) { sets.push('is_active = ?'); params.push(body.is_active ? 1 : 0); }
  if (!sets.length) throw httpError(400, 'لا يوجد تغييرات');
  await run(`UPDATE users SET ${sets.join(', ')}, updated_at = datetime('now') WHERE id = ?`, [...params, id]);
  if (body.is_active !== undefined && !body.is_active) await revokeUserSessions(Number(id), 'owner_deactivated');
  F.invalidate(id);
  await logAction(actorId, 'owner_update', 'user', id, { full_name: body.full_name, is_active: body.is_active });
  return shape(await loadOwner(id));
}

async function setPermissions(caller, actorId, id, permissions) {
  const target = await loadOwner(id); assertTargetManageable(caller, target);
  const next = F.clampToGrantor(permissions, caller.perms);
  await F.savePermissions(id, next);
  await logAction(actorId, 'owner_permissions', 'user', id, null);
  return shape(await loadOwner(id));
}

async function resetPassword(caller, actorId, id, password) {
  const target = await loadOwner(id); assertTargetManageable(caller, target);
  if (String(password || '').length < MIN_PASSWORD) throw httpError(400, `كلمة المرور لازم تكون ${MIN_PASSWORD} حروف/أرقام على الأقل`);
  await run("UPDATE users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?", [bcrypt.hashSync(String(password), 10), id]);
  await revokeUserSessions(Number(id), 'owner_password_reset');
  await logAction(actorId, 'owner_password_reset', 'user', id, null);
  return { ok: true };
}

// ───────── المصادقة الثنائية (من جوا حساب المالك نفسه) ─────────
async function twoFactorStatus(userId) {
  const u = await get('SELECT COALESCE(two_factor_enabled,0) AS en, two_factor_email, two_factor_pending_email FROM users WHERE id = ? AND role = \'owner\'', [userId]);
  if (!u) throw httpError(404, 'غير موجود');
  let email = u.two_factor_email;
  let usingDefault = false;
  if (Number(u.en) === 1 && !email) { try { email = otp.getOwnerEmail(); usingDefault = true; } catch (_) { email = null; } }
  return { enabled: Number(u.en) === 1, email: email ? otp.maskOwnerEmail(email) : null, using_default_email: usingDefault, pending: !!u.two_factor_pending_email };
}
async function twoFactorStart(userId, email) {
  const to = String(email || '').trim().toLowerCase();
  if (!otp.EMAIL_RE.test(to) || to.length > 254) throw httpError(400, 'اكتب بريد إلكتروني صحيح');
  const u = await get('SELECT owner_email_otp_sent_at FROM users WHERE id = ?', [userId]);
  const last = u && u.owner_email_otp_sent_at ? Date.parse(u.owner_email_otp_sent_at) : 0;
  if (last && Date.now() - last < 60000) throw httpError(429, 'استنى دقيقة قبل إرسال رمز جديد');
  const code = String(crypto.randomInt(100000, 1000000));
  try { await otp.sendOwnerLoginCode(to, code); }
  catch (e) { console.error('2FA enable email failed', e.code || e.message); throw httpError(503, e.code === 'OWNER_EMAIL_NOT_CONFIGURED' ? 'إعداد إرسال البريد غير مكتمل على الخادم (RESEND_API_KEY أو GMAIL_APP_PASSWORD)' : 'تعذر إرسال الرمز للبريد. تأكد من البريد وحاول تاني'); }
  await run('UPDATE users SET two_factor_pending_email = ?, owner_email_otp_hash = ?, owner_email_otp_expires_at = ?, owner_email_otp_sent_at = ?, owner_email_otp_attempts = 0 WHERE id = ?',
    [to, otp.hashOwnerEmailCode(code), new Date(Date.now() + 10 * 60000).toISOString(), new Date().toISOString(), userId]);
  return { sent_to: otp.maskOwnerEmail(to), expires_in: 600 };
}
async function twoFactorConfirm(userId, actorId, code) {
  const u = await get('SELECT two_factor_pending_email, owner_email_otp_hash, owner_email_otp_expires_at, owner_email_otp_attempts FROM users WHERE id = ?', [userId]);
  if (!u || !u.two_factor_pending_email || !u.owner_email_otp_hash) throw httpError(400, 'ابدأ التفعيل أولًا (أرسل الرمز لبريدك)');
  if (Date.now() >= Date.parse(u.owner_email_otp_expires_at || 0)) { await run('UPDATE users SET owner_email_otp_hash = NULL WHERE id = ?', [userId]); throw httpError(410, 'انتهت صلاحية الرمز، أرسل رمز جديد'); }
  if (Number(u.owner_email_otp_attempts || 0) >= 5) throw httpError(429, 'محاولات كتير. أرسل رمز جديد');
  const c = String(code || '').replace(/\s/g, '');
  const stored = String(u.owner_email_otp_hash);
  const ok = /^\d{6}$/.test(c) && /^[a-f0-9]{64}$/.test(stored) && crypto.timingSafeEqual(Buffer.from(otp.hashOwnerEmailCode(c), 'hex'), Buffer.from(stored, 'hex'));
  if (!ok) { await run('UPDATE users SET owner_email_otp_attempts = owner_email_otp_attempts + 1 WHERE id = ?', [userId]); throw httpError(401, 'الرمز غير صحيح'); }
  await run('UPDATE users SET two_factor_enabled = 1, two_factor_email = two_factor_pending_email, two_factor_pending_email = NULL, owner_email_otp_hash = NULL, owner_email_otp_expires_at = NULL, owner_email_otp_attempts = 0 WHERE id = ?', [userId]);
  await logAction(actorId, 'owner_2fa_enabled', 'user', userId, null);
  return twoFactorStatus(userId);
}
async function twoFactorDisable(userId, actorId, password) {
  const u = await get('SELECT password_hash FROM users WHERE id = ?', [userId]);
  if (!u || !bcrypt.compareSync(String(password || ''), u.password_hash)) throw httpError(401, 'كلمة المرور غير صحيحة');
  await run('UPDATE users SET two_factor_enabled = 0, two_factor_pending_email = NULL, owner_email_otp_hash = NULL, owner_email_otp_expires_at = NULL WHERE id = ?', [userId]);
  await logAction(actorId, 'owner_2fa_disabled', 'user', userId, null);
  return twoFactorStatus(userId);
}

module.exports = { listOwners, createOwner, updateOwner, setPermissions, resetPassword, twoFactorStatus, twoFactorStart, twoFactorConfirm, twoFactorDisable, httpError, loadOwner, shape };
