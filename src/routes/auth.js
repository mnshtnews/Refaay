// routes/auth.js
const express = require('express');
const bcrypt = require('bcryptjs');
const router = express.Router();
const { get, run, all } = require('../db/database');
const { getOwnerEmail, maskOwnerEmail, hashOwnerEmailCode, sendOwnerLoginCode } = require('../utils/ownerOtp');
const ownerFeatures = require('../utils/ownerFeatures');
const { EMAIL_RE } = require('../utils/ownerOtp');
const { generateToken, authenticate, JWT_SECRET } = require('../middleware/auth');
const { getLoginVideoPayload } = require('../utils/loginVideo');
const { createSession, revokeSession, IDLE_MINUTES } = require('../utils/sessions');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const rateLimit = require('express-rate-limit');
const { logAction } = require('../utils/auditLog');
const { asyncHandler } = require('../utils/asyncHandler');
const multer = require('multer');
const { randomUUID } = require('crypto');
const { getStorageConfig, storageAuthHeaders } = require('../utils/supabaseStorage');

const avatarUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) cb(null, true);
    else cb(new Error('الصورة يجب أن تكون JPG أو PNG أو WEBP'));
  },
});

async function uploadAvatarToStorage(userId, file) {
  const config = getStorageConfig();
  if (!config) throw Object.assign(new Error('إعداد Supabase Storage غير مكتمل على السيرفر'), { status: 503 });
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[file.mimetype];
  const objectPath = String(userId) + '/' + randomUUID() + '.' + ext;
  const response = await fetch(config.url + '/storage/v1/object/user-avatars/' + objectPath, {
    method: 'POST',
    headers: storageAuthHeaders(config, { 'Content-Type': file.mimetype, 'x-upsert': 'false' }),
    body: file.buffer,
  });
  if (!response.ok) {
    const responseText = (await response.text()).slice(0, 700);
    let details = responseText;
    try { const parsed = JSON.parse(responseText); details = parsed.message || parsed.error || parsed.error_description || responseText; } catch (_) {}
    const missingBucket = response.status === 404 || /bucket.*not found/i.test(details);
    const message = missingBucket
      ? 'Bucket باسم user-avatars غير موجود في Supabase Storage'
      : (response.status === 401 || response.status === 403
        ? 'Supabase رفض مفتاح الرفع أو صلاحياته'
        : 'تعذر رفع الصورة إلى التخزين السحابي (HTTP ' + response.status + ')');
    throw Object.assign(new Error(message), { status: missingBucket ? 503 : 502, storageStatus: response.status, storageError: String(details).slice(0, 500) });
  }
  const publicPath = objectPath.split('/').map(encodeURIComponent).join('/');
  return { url: config.url + '/storage/v1/object/public/user-avatars/' + publicPath, objectPath, config };
}

async function deleteAvatarFromStorage(config, avatarUrl) {
  if (!config || !avatarUrl) return;
  try {
    const parsed = new URL(avatarUrl);
    const prefix = '/storage/v1/object/public/user-avatars/';
    if (parsed.origin !== new URL(config.url).origin || !parsed.pathname.startsWith(prefix)) return;
    const objectPath = parsed.pathname.slice(prefix.length).split('/').map(decodeURIComponent).join('/');
    await fetch(config.url + '/storage/v1/object/user-avatars', {
      method: 'DELETE',
      headers: storageAuthHeaders(config, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ prefixes: [objectPath] }),
    });
  } catch (_) {}
}

// POST /api/auth/login
router.post('/login', asyncHandler(async (req, res) => {
  const { username, password } = req.body;

  if (!username || !password) {
    return res.status(400).json({ error: 'يرجى إدخال اسم المستخدم وكلمة المرور' });
  }

  const user = await get(`SELECT * FROM users WHERE username = ?`, [username]);

  if (!user) {
    return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
  }

  if (!user.is_active) {
    return res.status(403).json({ error: 'هذا الحساب معطّل، يرجى التواصل مع مدير النظام' });
  }

  const passwordMatches = bcrypt.compareSync(password, user.password_hash);
  if (!passwordMatches) {
    // أمان: تسجيل محاولات الدخول الفاشلة (لحساب موجود) في سجل التدقيق
    // لإتاحة رصد محاولات brute-force أو اختراق حسابات لاحقاً
    await logAction(user.id, 'login_failed', 'user', user.id, null);
    return res.status(401).json({ error: 'اسم المستخدم أو كلمة المرور غير صحيحة' });
  }

  if (user.role === 'owner' && Number(user.two_factor_enabled) !== 1) {
    // مالك بدون مصادقة ثنائية (اختيارية): دخول مباشر بنفس إمكانيات الجلسة (فيديو الترحيب + الصلاحيات)
    await logAction(user.id, 'login', 'user', user.id, { method: 'password' });
    return issueOwnerSession(user, req, res);
  }
  if (user.role === 'owner') {
    let to;
    const lastSentAt = user.owner_email_otp_sent_at ? Date.parse(user.owner_email_otp_sent_at) : 0;
    if (lastSentAt && Date.now() - lastSentAt < 60_000) {
      return res.status(429).json({ error: 'تم إرسال رمز مؤخرًا. انتظر دقيقة قبل طلب رمز جديد.' });
    }
    const code = String(crypto.randomInt(100000, 1000000));
    try {
      to = (user.two_factor_email && EMAIL_RE.test(user.two_factor_email)) ? user.two_factor_email : getOwnerEmail(); // بريد المالك الخاص، أو بريد النظام الافتراضي (شروق)
      await sendOwnerLoginCode(to, code);
    } catch (error) {
      console.error('Owner email OTP delivery failed', { code: error.code || null, responseCode: error.responseCode || null, command: error.command || null });
      await logAction(user.id, 'login_email_otp_send_failed', 'user', user.id, { code: error.code || null, response_code: error.responseCode || null });
      if (error.code === 'OWNER_EMAIL_NOT_CONFIGURED') return res.status(503).json({ error: 'إعداد بريد الإرسال غير مكتمل على الخادم' });
      if (error.code === 'EAUTH' || [534, 535].includes(Number(error.responseCode))) return res.status(503).json({ error: 'Gmail رفض بيانات الدخول. تأكد من GMAIL_USER وأن GMAIL_APP_PASSWORD هي كلمة مرور تطبيق صالحة.' });
      if (error.code === 'ERESEND' && [401, 403].includes(Number(error.responseCode))) return res.status(503).json({ error: 'مفتاح Resend غير صالح أو لا يملك صلاحية إرسال البريد.' });
      if (error.code === 'ERESEND' && [400, 422].includes(Number(error.responseCode))) return res.status(503).json({ error: 'عنوان الإرسال في Resend غير مقبول. استخدم عنوانًا تابعًا لنطاق موثّق في Resend.' });
      if (error.code === 'ERESEND') return res.status(503).json({ error: 'Resend لم يقبل إرسال الرسالة. راجع حالة الخدمة وسجلاتها.' });
      if (['ETIMEDOUT', 'ESOCKET', 'ECONNECTION', 'ECONNREFUSED', 'ENETUNREACH'].includes(error.code)) return res.status(503).json({ error: 'الخادم لم يستطع الاتصال بخادم البريد. راجع اتصال الشبكة والسجلات.' });
      if (error.code === 'ERESEND_NETWORK') return res.status(503).json({ error: 'تعذر اتصال الخادم بواجهة Resend عبر HTTPS. راجع اتصال الشبكة والسجلات.' });
      return res.status(503).json({ error: 'تعذر إرسال الرمز. كود التشخيص: ' + String(error.code || error.responseCode || 'UNKNOWN') });
    }
    const expiresAt = new Date(Date.now() + 5 * 60_000).toISOString();
    await run('UPDATE users SET owner_email_otp_hash=?, owner_email_otp_expires_at=?, owner_email_otp_sent_at=?, owner_email_otp_attempts=0 WHERE id=?', [hashOwnerEmailCode(code), expiresAt, new Date().toISOString(), user.id]);
    const challenge_token = jwt.sign({ id: user.id, username: user.username, purpose: 'owner_email_otp' }, JWT_SECRET, { expiresIn: '5m' });
    await logAction(user.id, 'login_email_otp_sent', 'user', user.id, null);
    return res.json({ requires_2fa: true, challenge_token, destination: maskOwnerEmail(to), user: { username: user.username } });
  }

  const sid = await createSession(user, req);
  const token = generateToken(user, sid);
  await logAction(user.id, 'login', 'user', user.id, null);

  res.json({
    token,
    idle_minutes: IDLE_MINUTES,
    user: {
      id: user.id,
      full_name: user.full_name,
      username: user.username,
      role: user.role,
      can_view_cost_price: !!user.can_view_cost_price,
      avatar_url: user.avatar_url || null,
    },
  });
}));

// بريد المالك: رمز OTP قصير العمر، محفوظ كـ HMAC ولا يُخزَّن كنص صريح.
async function getOwnerEmailChallenge(req, res) {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) { res.status(401).json({ error: 'جلسة التحقق غير صالحة' }); return null; }
  try {
    const payload = jwt.verify(header.slice(7), JWT_SECRET);
    if (payload.purpose !== 'owner_email_otp') throw new Error();
    const user = await get('SELECT id,username,role,is_active,owner_email_otp_hash,owner_email_otp_expires_at,owner_email_otp_attempts FROM users WHERE id=?', [payload.id]);
    if (!user || user.role !== 'owner' || !user.is_active) throw new Error();
    return user;
  } catch (_) { res.status(401).json({ error: 'انتهت جلسة التحقق، أعد تسجيل الدخول' }); return null; }
}
async function issueOwnerSession(user, req, res) {
  const sid = await createSession(user, req);
  const token = generateToken({ ...user, role: 'owner', can_view_cost_price: 1 }, sid);
  // فيديو الترحيب (لكل مالك مفعّل له الميزة). بنرجّعه بس عند إكمال تسجيل الدخول، فبيتعرض مرة واحدة لكل دخول.
  const login_video = await getLoginVideoPayload({ id: user.id, role: 'owner', username: user.username });
  const ctx = await ownerFeatures.getOwnerContext(user.id);
  return res.json({ token, idle_minutes: IDLE_MINUTES, login_video, user: { id: user.id, full_name: user.full_name, username: user.username, role: 'owner', can_view_cost_price: !ctx || ctx.perms.extras.see_cost_price !== false, avatar_url: user.avatar_url || null, is_root: !!(ctx && ctx.isRoot), permissions: ctx ? ctx.perms : ownerFeatures.fullPermissions() } });
}

const ownerEmailOtpLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 8, standardHeaders: true, legacyHeaders: false, message: { error: 'محاولات تحقق كثيرة، حاول بعد 15 دقيقة' } });
router.post('/owner-2fa/verify', ownerEmailOtpLimiter, asyncHandler(async (req, res) => {
  const user = await getOwnerEmailChallenge(req, res); if (!user) return;
  const storedHash = String(user.owner_email_otp_hash || '');
  const expiresAt = Date.parse(user.owner_email_otp_expires_at || '');
  if (!storedHash || !expiresAt || Date.now() >= expiresAt) {
    await run('UPDATE users SET owner_email_otp_hash=NULL, owner_email_otp_expires_at=NULL, owner_email_otp_attempts=0 WHERE id=?', [user.id]);
    return res.status(410).json({ error: 'انتهت صلاحية الرمز. ابدأ تسجيل الدخول من جديد.' });
  }
  if (Number(user.owner_email_otp_attempts || 0) >= 5) return res.status(429).json({ error: 'تم تجاوز عدد المحاولات. ابدأ تسجيل الدخول من جديد.' });
  const code = String(req.body.code || '').replace(/\s/g, '');
  const validFormat = /^\d{6}$/.test(code);
  const candidate = validFormat ? hashOwnerEmailCode(code) : '';
  const matches = validFormat && /^[a-f0-9]{64}$/.test(storedHash) && crypto.timingSafeEqual(Buffer.from(candidate, 'hex'), Buffer.from(storedHash, 'hex'));
  if (!matches) {
    await all('UPDATE users SET owner_email_otp_attempts=owner_email_otp_attempts+1 WHERE id=? AND owner_email_otp_hash=? AND owner_email_otp_expires_at>? AND owner_email_otp_attempts<5 RETURNING id', [user.id, storedHash, new Date().toISOString()]);
    await logAction(user.id, 'login_email_otp_failed', 'user', user.id, null);
    return res.status(401).json({ error: 'رمز التحقق غير صحيح' });
  }
  const consumed = await all('UPDATE users SET owner_email_otp_hash=NULL, owner_email_otp_expires_at=NULL, owner_email_otp_attempts=0 WHERE id=? AND owner_email_otp_hash=? AND owner_email_otp_expires_at>? AND owner_email_otp_attempts<5 RETURNING id', [user.id, storedHash, new Date().toISOString()]);
  if (!consumed.length) return res.status(401).json({ error: 'الرمز غير صالح أو استُخدم بالفعل' });
  const current = await get('SELECT id,username,full_name,avatar_url FROM users WHERE id=?', [user.id]);
  await logAction(user.id, 'login', 'user', user.id, { method: 'email_otp' });
  await issueOwnerSession(current, req, res);
}));

// PUT /api/auth/profile — تغيير الاسم والصورة من إعدادات الحساب الشخصي.
router.put('/profile', authenticate, (req, res, next) => {
  avatarUpload.single('avatar')(req, res, err => {
    if (err) {
      const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      return res.status(status).json({ error: err.code === 'LIMIT_FILE_SIZE' ? 'حجم الصورة بعد القص يجب ألا يتجاوز 5 ميجابايت' : err.message });
    }
    next();
  });
}, asyncHandler(async (req, res) => {
  const fullName = String(req.body.full_name || '').trim();
  if (!fullName || fullName.length > 100) return res.status(400).json({ error: 'الاسم مطلوب ويجب ألا يزيد عن 100 حرف' });

  const current = await get('SELECT id, full_name, username, role, can_view_cost_price, avatar_url FROM users WHERE id = ?', [req.user.id]);
  if (!current) return res.status(404).json({ error: 'الحساب غير موجود' });

  const removeAvatar = req.body.remove_avatar === 'true';
  let uploaded = null;
  if (req.file) uploaded = await uploadAvatarToStorage(req.user.id, req.file);
  const avatarUrl = uploaded ? uploaded.url : (removeAvatar ? null : current.avatar_url);
  try {
    await run('UPDATE users SET full_name = ?, avatar_url = ?, updated_at = datetime(\'now\') WHERE id = ?', [fullName, avatarUrl, req.user.id]);
  } catch (error) {
    if (uploaded) await deleteAvatarFromStorage(uploaded.config, uploaded.url);
    throw error;
  }

  if (uploaded || removeAvatar) await deleteAvatarFromStorage(uploaded?.config || getStorageConfig(), current.avatar_url);
  const user = { ...current, full_name: fullName, avatar_url: avatarUrl };
  const token = generateToken(user, req.user.sid); // نفس الجلسة (تحديث الاسم/الصورة مش تسجيل دخول جديد)
  await logAction(req.user.id, 'update_profile', 'user', req.user.id, { full_name: fullName, avatar_changed: Boolean(req.file || removeAvatar) });
  res.json({ token, user: { id: user.id, full_name: user.full_name, username: user.username, role: user.role, can_view_cost_price: !!user.can_view_cost_price, avatar_url: user.avatar_url } });
}));

// GET /api/auth/me
router.get('/me', authenticate, asyncHandler(async (req, res) => {
  const user = await get('SELECT id, full_name, username, role, can_view_cost_price, avatar_url, is_active FROM users WHERE id = ?', [req.user.id]);
  if (!user || !user.is_active) return res.status(401).json({ error: 'الحساب غير متاح، يرجى تسجيل الدخول مرة أخرى' });
  const ownerCtx = user.role === 'owner' ? await ownerFeatures.getOwnerContext(user.id) : null;
  res.json({ idle_minutes: IDLE_MINUTES, user: { id: user.id, full_name: user.full_name, username: user.username, role: user.role, can_view_cost_price: !!user.can_view_cost_price, avatar_url: user.avatar_url || null, ...(ownerCtx ? { is_root: ownerCtx.isRoot, permissions: ownerCtx.perms } : {}) } });
}));

// POST /api/auth/heartbeat — الواجهة بتبعته (كل بضع دقايق) طالما المستخدم بيتفاعل فعلًا مع الشاشة،
// عشان القراءة/الكتابة في فورم من غير طلبات API ما تتحسبش خمول.
router.post('/heartbeat', authenticate, (req, res) => res.json({ ok: true, idle_minutes: IDLE_MINUTES }));

// POST /api/auth/change-password — تغيير كلمة المرور من جوا الحساب (كلمة المرور الحالية مطلوبة)
// بيقفل باقي جلسات نفس المستخدم (الجلسة الحالية بس هي اللي تفضل).
const changePwLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false, message: { error: 'محاولات كتير. حاول بعد شوية' } });
router.post('/change-password', changePwLimiter, authenticate, asyncHandler(async (req, res) => {
  const current = String(req.body.current_password || ''), next = String(req.body.new_password || '');
  if (next.length < 8) return res.status(400).json({ error: 'كلمة المرور الجديدة لازم تكون 8 حروف/أرقام على الأقل' });
  if (next === current) return res.status(400).json({ error: 'كلمة المرور الجديدة لازم تختلف عن الحالية' });
  const user = await get('SELECT id, password_hash FROM users WHERE id = ?', [req.user.id]);
  if (!user || !bcrypt.compareSync(current, user.password_hash)) {
    await logAction(req.user.id, 'change_password_failed', 'user', req.user.id, null);
    return res.status(401).json({ error: 'كلمة المرور الحالية غير صحيحة' });
  }
  await run("UPDATE users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?", [bcrypt.hashSync(next, 10), req.user.id]);
  await require('../utils/sessions').revokeUserSessions(req.user.id, 'password_changed', req.sid);
  await logAction(req.user.id, 'change_password', 'user', req.user.id, null);
  res.json({ ok: true });
}));

// POST /api/auth/logout — إنهاء الجلسة على السيرفر (مش مجرد مسح التوكن من المتصفح)
router.post('/logout', authenticate, asyncHandler(async (req, res) => {
  await revokeSession(req.sid, 'logout');
  await logAction(req.user.id, 'logout', 'user', req.user.id, null);
  res.json({ ok: true });
}));

module.exports = router;
