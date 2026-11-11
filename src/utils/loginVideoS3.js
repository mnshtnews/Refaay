// utils/loginVideoS3.js — تخزين فيديو الترحيب الكبير على تخزين متوافق مع S3 (Cloudflare R2 مجاني حتى 10GB)
// الرفع والتشغيل بيحصلوا مباشرة بين المتصفح والتخزين (روابط موقّعة)، فالسيرفر مابيحمّلش الفيديو في الذاكرة
// ومفيش حد 50MB بتاع Supabase. السيرفر بس بيوقّع الروابط ويتحقق من الملف بعد الرفع.
const crypto = require('crypto');
const path = require('path');
const { presign } = require('./s3presign');
const { VIDEO_TYPES, sniffVideo } = require('./loginVideo');

const env = () => ({
  host: process.env.VIDEO_S3_HOST || '', region: process.env.VIDEO_S3_REGION || 'auto', bucket: process.env.VIDEO_S3_BUCKET || '',
  accessKey: process.env.VIDEO_S3_ACCESS_KEY_ID || '', secretKey: process.env.VIDEO_S3_SECRET_ACCESS_KEY || '',
});
const enabled = () => { const c = env(); return !!(c.host && c.bucket && c.accessKey && c.secretKey); };
const maxMb = () => Math.max(1, Number(process.env.LOGIN_VIDEO_MAX_MB_S3) || 2000);
const MAX_BYTES = () => maxMb() * 1024 * 1024;

function url(method, key, expires, query) {
  const c = env();
  return presign({ method, host: c.host, path: `/${c.bucket}/${key}`, region: c.region, accessKey: c.accessKey, secretKey: c.secretKey, expires, query });
}
const putUrl = (key, expires = 7200) => url('PUT', key, expires);
const getUrl = (key, expires = 7200) => url('GET', key, expires);

// مفتاح الملف: userId/uuid.ext (المستخدم ما يقدرش يختار مسار تاني)
function newKey(userId, filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (!VIDEO_TYPES[ext]) throw Object.assign(new Error('صيغة الفيديو غير مدعومة (MP4 أو MOV أو WEBM)'), { status: 400 });
  return { key: `${userId}/${crypto.randomUUID()}${ext}`, mime: VIDEO_TYPES[ext] };
}
const keyBelongsTo = (userId, key) => new RegExp(`^${Number(userId)}/[0-9a-f-]{36}\\.(mp4|m4v|mov|webm)$`).test(String(key || ''));

async function head(key) {
  const r = await fetch(url('HEAD', key, 300), { method: 'HEAD' });
  if (!r.ok) return null;
  return { size: Number(r.headers.get('content-length')) || 0 };
}
async function sniff(key) {
  const r = await fetch(getUrl(key, 300), { headers: { Range: 'bytes=0-31' } });
  if (!r.ok && r.status !== 206) return false;
  return sniffVideo(Buffer.from(await r.arrayBuffer()));
}
async function remove(key) {
  try { await fetch(url('DELETE', key, 300), { method: 'DELETE' }); } catch (e) { console.warn('s3 delete failed:', e.message); }
}

// يتحقق من الملف بعد الرفع المباشر: موجود، حجمه مقبول، وفعلاً فيديو (magic bytes). لو لأ يتمسح.
async function verifyUploaded(userId, key) {
  if (!keyBelongsTo(userId, key)) throw Object.assign(new Error('مفتاح الملف غير صالح'), { status: 400 });
  const h = await head(key);
  if (!h || h.size <= 0) throw Object.assign(new Error('لم يتم العثور على الملف المرفوع. أعد المحاولة'), { status: 400 });
  if (h.size > MAX_BYTES()) { await remove(key); throw Object.assign(new Error(`حجم الفيديو يتجاوز ${maxMb()} ميجابايت`), { status: 413 }); }
  if (!(await sniff(key))) { await remove(key); throw Object.assign(new Error('الملف ليس فيديو صالحًا'), { status: 400 }); }
  return { size: h.size, mime: VIDEO_TYPES[path.extname(key).toLowerCase()] };
}

module.exports = { enabled, maxMb, MAX_BYTES, putUrl, getUrl, newKey, keyBelongsTo, verifyUploaded, remove };
