// utils/loginVideo.js — فيديو الترحيب الخاص بحساب المالكة "شروق" فقط
// يُعرض مرة واحدة بعد كل تسجيل دخول كامل (باسورد + OTP) ولا يظهر لأي حساب آخر.
const jwt = require('jsonwebtoken');
const { get } = require('../db/database');
const { JWT_SECRET } = require('../middleware/auth');

const VIDEO_BUCKET = 'owner-login-video';
const MAX_VIDEO_MB = Math.max(1, Number(process.env.LOGIN_VIDEO_MAX_MB) || 50); // سقف Supabase المجاني 50MB للملف
const MAX_VIDEO_SIZE = MAX_VIDEO_MB * 1024 * 1024;
const VIDEO_TYPES = { '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm' };

// ───────── رابط خارجي (Google Drive / YouTube / Vimeo): بدل رفع الملف ─────────
// أمان: بنقبل https فقط ومن دومينات معروفة فقط (مش أي رابط) عشان "التحويل بعد الدخول" ما يتحولش لرابط تصيّد لو الحساب اتخترق.
const LINK_HOSTS = new Set(['drive.google.com', 'docs.google.com', 'youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be', 'vimeo.com', 'www.vimeo.com', 'player.vimeo.com']);
const linkError = (m) => Object.assign(new Error(m), { status: 400 });
function normalizeVideoLink(input) {
  const raw = String(input || '').trim();
  if (!raw || raw.length > 500) throw linkError('الرابط غير صالح');
  let u; try { u = new URL(raw); } catch (_) { throw linkError('الرابط غير صالح'); }
  if (u.protocol !== 'https:') throw linkError('لازم الرابط يبدأ بـ https://');
  const host = u.hostname.toLowerCase();
  if (!LINK_HOSTS.has(host)) throw linkError('الرابط لازم يكون من Google Drive أو YouTube أو Vimeo');
  if (host === 'drive.google.com' || host === 'docs.google.com') {
    if (/\/folders\//.test(u.pathname)) throw linkError('ده رابط مجلد، مش رابط فيديو. افتحي الفيديو نفسه وخدي رابطه');
    const id = (/\/file\/d\/([A-Za-z0-9_-]{10,})/.exec(u.pathname) || [])[1] || u.searchParams.get('id');
    if (!id || !/^[A-Za-z0-9_-]{10,}$/.test(id)) throw linkError('مش قادر أستخرج رقم الفيديو من رابط درايف. انسخي الرابط من زرار "مشاركة ← نسخ الرابط"');
    return `https://drive.google.com/file/d/${id}/view`; // صيغة موحّدة بتفتح مشغّل درايف
  }
  return u.toString();
}
async function getLink(userId) { return get('SELECT user_id, url, created_at FROM owner_login_video_link WHERE user_id = ?', [userId]); }

// أي مالك (role=owner). ميزة الفيديو نفسها بتتفعّل/تتقفل لكل مالك من صلاحيات "login_video" (صفحة المالكون).
function isOwnerUser(user) { return !!user && user.role === 'owner'; }
async function ownerHasLoginVideo(userId) {
  const ctx = await require('./ownerFeatures').getOwnerContext(userId);
  return !!ctx && require('./ownerFeatures').hasExtra(ctx.perms, 'login_video');
}
async function getVideoRow(userId) {
  return get('SELECT user_id,video_path,video_mime,video_size,title,created_at FROM owner_login_video WHERE user_id=?', [userId]);
}
// رابط بث بتوكن قصير العمر: عنصر <video> مش بيقدر يبعت Authorization header، فالتوكن في الـ query.
function signStreamToken(userId) {
  return jwt.sign({ id: userId, purpose: 'login_video' }, JWT_SECRET, { expiresIn: '30m' });
}
function streamUrl(userId) {
  return `/api/owner-workspace/login-video/stream?t=${encodeURIComponent(signStreamToken(userId))}`;
}
function verifyStreamToken(token) {
  try {
    const p = jwt.verify(String(token || ''), JWT_SECRET);
    return p && p.purpose === 'login_video' ? Number(p.id) : null;
  } catch (_) { return null; }
}
// magic bytes: يمنع رفع ملف غريب باسم .mp4
function sniffVideo(buffer) {
  if (!buffer || buffer.length < 12) return false;
  if (buffer.slice(4, 8).toString('latin1') === 'ftyp') return true;               // mp4 / mov / m4v
  return buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3; // webm / mkv (EBML)
}
// الحمولة اللي بترجع مع استجابة OTP الناجحة (أو null). أي خطأ هنا لازم ما يعطّلش تسجيل الدخول.
async function getLoginVideoPayload(user) {
  try {
    if (!isOwnerUser(user) || !(await ownerHasLoginVideo(user.id))) return null;
    const link = await getLink(user.id); // الرابط الخارجي له الأولوية على الفيديو المرفوع
    if (link) return { link: link.url };
    const row = await getVideoRow(user.id);
    if (!row) return null;
    return { url: streamUrl(user.id), mime: row.video_mime, size: row.video_size, title: row.title || '' };
  } catch (e) { console.warn('login video lookup failed:', e.message); return null; }
}
module.exports = { normalizeVideoLink, getLink, VIDEO_BUCKET, MAX_VIDEO_MB, MAX_VIDEO_SIZE, VIDEO_TYPES, isOwnerUser, ownerHasLoginVideo, getVideoRow, streamUrl, verifyStreamToken, sniffVideo, getLoginVideoPayload };
