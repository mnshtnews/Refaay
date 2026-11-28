const express = require('express');
const router = express.Router();
const { authenticate, authorize } = require('../middleware/auth');
const { all, get, insert, run } = require('../db/database');
const multer = require('multer');
const path = require('path');
const { randomUUID } = require('crypto');
const { Readable } = require('stream');
const { getStorageConfig, storageAuthHeaders } = require('../utils/supabaseStorage');
const { normalizeVideoLink, getLink, VIDEO_BUCKET, MAX_VIDEO_MB, MAX_VIDEO_SIZE, VIDEO_TYPES, isOwnerUser, ownerHasLoginVideo, getVideoRow, streamUrl, verifyStreamToken, sniffVideo } = require('../utils/loginVideo');

// بث فيديو الدخول: متاح قبل الـ authenticate لأن <video> مش بيبعت Authorization header.
// الأمان: توكن JWT قصير العمر (purpose=login_video) + نتأكد من الداتابيز إن صاحبه شروق/owner/نشط.
router.get('/login-video/stream', async (req, res) => {
  const userId = verifyStreamToken(req.query.t);
  if (!userId) return res.status(401).json({ error: 'انتهت صلاحية رابط الفيديو' });
  const user = await get('SELECT id,username,role,is_active FROM users WHERE id=?', [userId]);
  if (!user || !user.is_active || !isOwnerUser(user) || !(await ownerHasLoginVideo(user.id))) return res.status(404).json({ error: 'المورد غير موجود' });
  const row = await getVideoRow(userId);
  if (!row) return res.status(404).json({ error: 'لا يوجد فيديو' });
  await pipePrivateSong(req, res, row, row.video_path, row.video_mime, VIDEO_BUCKET);
});

router.use(authenticate, authorize('owner'));
// كل ميزة في مساحة المالك بتتفعّل/تتقفل لكل مالك من صفحة "المالكون" (req.ownerPerms بيتحط في authenticate)
const { hasExtra } = require('../utils/ownerFeatures');
const needExtra = (key) => (req, res, next) => (hasExtra(req.ownerPerms, key)
  ? next()
  : res.status(403).json({ error: 'هذه الميزة غير مفعّلة لحسابك', code: 'FEATURE_DENIED', feature: key }));
router.use('/songs', needExtra('owner_songs'));
router.use('/notes', needExtra('owner_notes'));

router.get('/notes', async (req,res)=>{const notes=await all('SELECT id,title,body,color,is_pinned,created_at,updated_at FROM owner_notes WHERE user_id=? ORDER BY is_pinned DESC, updated_at DESC',[req.user.id]);res.json({notes});});
router.post('/notes', async (req,res)=>{const title=String(req.body.title||'').trim();const body=String(req.body.body||'');const color=['rose','lavender','peach','mint'].includes(req.body.color)?req.body.color:'rose';if(!title||title.length>160||body.length>20000)return res.status(400).json({error:'عنوان الملاحظة مطلوب والنص محدود بـ20 ألف حرف'});const id=await insert('INSERT INTO owner_notes(user_id,title,body,color) VALUES(?,?,?,?)',[req.user.id,title,body,color]);const note=await get('SELECT id,title,body,color,is_pinned,created_at,updated_at FROM owner_notes WHERE id=? AND user_id=?',[id,req.user.id]);res.status(201).json({note});});
router.put('/notes/:id', async (req,res)=>{const current=await get('SELECT id FROM owner_notes WHERE id=? AND user_id=?',[req.params.id,req.user.id]);if(!current)return res.status(404).json({error:'الملاحظة غير موجودة'});const fields=[];const values=[];if(Object.hasOwn(req.body,'title')){const title=String(req.body.title||'').trim();if(!title||title.length>160)return res.status(400).json({error:'العنوان مطلوب وبحد أقصى 160 حرفاً'});fields.push('title=?');values.push(title);}if(Object.hasOwn(req.body,'body')){const body=String(req.body.body||'');if(body.length>20000)return res.status(400).json({error:'النص يتجاوز الحد المسموح'});fields.push('body=?');values.push(body);}if(Object.hasOwn(req.body,'color')){if(!['rose','lavender','peach','mint'].includes(req.body.color))return res.status(400).json({error:'اللون غير مدعوم'});fields.push('color=?');values.push(req.body.color);}if(Object.hasOwn(req.body,'is_pinned')){fields.push('is_pinned=?');values.push(req.body.is_pinned?1:0);}if(!fields.length)return res.status(400).json({error:'لا توجد تغييرات'});fields.push("updated_at=datetime('now')");values.push(req.params.id,req.user.id);await run('UPDATE owner_notes SET '+fields.join(',')+' WHERE id=? AND user_id=?',values);res.json({note:await get('SELECT id,title,body,color,is_pinned,created_at,updated_at FROM owner_notes WHERE id=? AND user_id=?',[req.params.id,req.user.id])});});
router.delete('/notes/:id', async (req,res)=>{const current=await get('SELECT id FROM owner_notes WHERE id=? AND user_id=?',[req.params.id,req.user.id]);if(!current)return res.status(404).json({error:'الملاحظة غير موجودة'});await run('DELETE FROM owner_notes WHERE id=? AND user_id=?',[req.params.id,req.user.id]);res.json({ok:true});});

const MUSIC_BUCKET = 'owner-music';
const MAX_AUDIO_SIZE = 25 * 1024 * 1024;
const AUDIO_TYPES = {
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.mp4': 'audio/mp4', '.aac': 'audio/aac',
  '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.flac': 'audio/flac', '.webm': 'audio/webm',
};
const COVER_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif']);
const musicUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_AUDIO_SIZE, files: 2 },
  fileFilter(_req, file, callback) {
    if (file.fieldname === 'audio') {
      const ext = path.extname(file.originalname || '').toLowerCase();
      if (!AUDIO_TYPES[ext] || (!file.mimetype.startsWith('audio/') && file.mimetype !== 'application/octet-stream')) {
        return callback(Object.assign(new Error('صيغة الملف الصوتي غير مدعومة'), { status: 400 }));
      }
      return callback(null, true);
    }
    if (file.fieldname === 'cover' && COVER_TYPES.has(file.mimetype)) return callback(null, true);
    callback(Object.assign(new Error('ملف الغلاف يجب أن يكون صورة JPG أو PNG أو WEBP أو AVIF'), { status: 400 }));
  },
});
function acceptMusicUpload(req, res, next) {
  musicUpload.fields([{ name: 'audio', maxCount: 1 }, { name: 'cover', maxCount: 1 }])(req, res, error => {
    if (!error) return next();
    const tooLarge = error.code === 'LIMIT_FILE_SIZE';
    return res.status(tooLarge ? 413 : 400).json({
      error: tooLarge ? 'حجم الأغنية يتجاوز 25 ميجابايت' : error.message || 'تعذر قراءة ملفات الأغنية',
    });
  });
}

function musicObjectUrl(config, objectPath, bucket = MUSIC_BUCKET) {
  const encoded = objectPath.split('/').map(encodeURIComponent).join('/');
  return `${config.url}/storage/v1/object/${bucket}/${encoded}`;
}

function safeStorageError(response, details) {
  const missingCredentials = response.status === 401 || response.status === 403;
  return Object.assign(new Error(missingCredentials
    ? 'Supabase رفض مفتاح التخزين. راجع إعدادات Supabase Storage على الخادم.'
    : `تعذر الوصول إلى تخزين الموسيقى (HTTP ${response.status})`), {
    status: missingCredentials ? 503 : 502,
    storageStatus: response.status,
    storageError: String(details || '').slice(0, 500),
  });
}

async function ensurePrivateMusicBucket(config, bucketId = MUSIC_BUCKET, sizeLimit = MAX_AUDIO_SIZE, mimeTypes = [...new Set([...Object.values(AUDIO_TYPES), ...COVER_TYPES])]) {
  const endpoint = `${config.url}/storage/v1/bucket/${bucketId}`;
  const current = await fetch(endpoint, { headers: storageAuthHeaders(config) });
  if (current.ok) {
    const bucket = await current.json().catch(() => ({}));
    if (!bucket.public) return;
    const makePrivate = await fetch(endpoint, {
      method: 'PUT',
      headers: storageAuthHeaders(config, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({ public: false }),
    });
    if (!makePrivate.ok) throw safeStorageError(makePrivate, await makePrivate.text());
    return;
  }
  // Supabase Storage may expose a missing bucket as HTTP 400 while its
  // legacy response body reports statusCode 404 / code NoSuchBucket.
  const currentBody = await current.json().catch(() => ({}));
  const missingBucket = current.status === 404
    || Number(currentBody.statusCode ?? currentBody.status) === 404
    || currentBody.code === 'NoSuchBucket';
  if (!missingBucket) throw safeStorageError(current, JSON.stringify(currentBody));
  const create = await fetch(`${config.url}/storage/v1/bucket`, {
    method: 'POST',
    headers: storageAuthHeaders(config, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      id: bucketId,
      name: bucketId,
      public: false,
      file_size_limit: sizeLimit,
      allowed_mime_types: mimeTypes,
    }),
  });
  if (!create.ok && create.status !== 409) throw safeStorageError(create, await create.text());
}

async function uploadMusicObject(config, objectPath, file, bucket = MUSIC_BUCKET) {
  if (bucket === MUSIC_BUCKET) await ensurePrivateMusicBucket(config);
  else await ensurePrivateMusicBucket(config, bucket, MAX_VIDEO_SIZE, Object.values(VIDEO_TYPES));
  const response = await fetch(musicObjectUrl(config, objectPath, bucket), {
    method: 'POST',
    headers: storageAuthHeaders(config, { 'Content-Type': file.mimetype, 'x-upsert': 'false' }),
    body: file.buffer,
  });
  if (!response.ok) throw safeStorageError(response, await response.text());
}

async function deleteMusicObjects(config, objectPaths, bucket = MUSIC_BUCKET) {
  const prefixes = objectPaths.filter(Boolean);
  if (!prefixes.length) return;
  const response = await fetch(`${config.url}/storage/v1/object/${bucket}`, {
    method: 'DELETE',
    headers: storageAuthHeaders(config, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ prefixes }),
  });
  if (!response.ok) throw safeStorageError(response, await response.text());
}

function publicSong(song) {
  return {
    id: song.id,
    title: song.title,
    artist: song.artist,
    audio_mime: song.audio_mime,
    audio_size: song.audio_size,
    is_favorite: Boolean(song.is_favorite),
    has_cover: Boolean(song.cover_path),
    is_seeded: Boolean(song.seed_key),
    created_at: song.created_at,
    audio_url: `/owner-workspace/songs/${song.id}/audio`,
    cover_url: song.cover_path ? `/owner-workspace/songs/${song.id}/cover` : null,
  };
}

async function findOwnerSong(id, ownerId) {
  if (!/^\d+$/.test(String(id))) return null;
  return get('SELECT * FROM owner_songs WHERE id=? AND user_id=?', [Number(id), ownerId]);
}

async function pipePrivateSong(req, res, song, objectPath, mimeType, bucket = MUSIC_BUCKET) {
  const config = getStorageConfig();
  if (!config) return res.status(503).json({ error: 'إعداد Supabase Storage غير مكتمل على الخادم' });
  const url = musicObjectUrl(config, objectPath, bucket).replace('/object/', '/object/authenticated/');
  const headers = storageAuthHeaders(config);
  const range = req.headers.range;
  if (range && /^bytes=\d*-\d*$/.test(range)) headers.Range = range;
  const upstream = await fetch(url, { headers });
  if (!upstream.ok) {
    const details = (await upstream.text()).slice(0, 500);
    throw safeStorageError(upstream, details);
  }
  res.status(upstream.status);
  res.set('Content-Type', mimeType);
  res.set('Cache-Control', 'private, no-store');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Accept-Ranges', 'bytes');
  for (const header of ['content-length', 'content-range']) {
    const value = upstream.headers.get(header);
    if (value) res.set(header, value);
  }
  if (!upstream.body) return res.end();
  Readable.fromWeb(upstream.body).pipe(res);
}

router.get('/songs', async (req, res) => {
  // Remove the previously bundled starter track on its next owner-library
  // visit, then leave the library empty until Shrouk uploads her own songs.
  const starterTracks = await all(
    'SELECT id,audio_path,cover_path FROM owner_songs WHERE user_id=? AND seed_key=?',
    [req.user.id, 'owner-first-track-v1']
  );
  if (starterTracks.length) {
    const config = getStorageConfig();
    if (config) {
      try {
        await deleteMusicObjects(config, starterTracks.flatMap(song => [song.audio_path, song.cover_path]));
        await run('DELETE FROM owner_songs WHERE user_id=? AND seed_key=?', [req.user.id, 'owner-first-track-v1']);
      } catch (error) {
        console.warn('Could not remove the owner starter song from private storage:', error.message);
      }
    }
  }
  const songs = await all(
    "SELECT id,title,artist,audio_mime,audio_size,cover_path,is_favorite,seed_key,created_at FROM owner_songs WHERE user_id=? AND (seed_key IS NULL OR seed_key <> 'owner-first-track-v1') ORDER BY is_favorite DESC, created_at DESC",
    [req.user.id]
  );
  res.json({ songs: songs.map(publicSong) });
});

router.post('/songs', acceptMusicUpload, async (req, res) => {
  const audio = req.files?.audio?.[0];
  const cover = req.files?.cover?.[0];
  if (!audio) return res.status(400).json({ error: 'اختاري ملف الأغنية أولاً' });
  if (cover && cover.size > 4 * 1024 * 1024) return res.status(400).json({ error: 'حجم صورة الغلاف يجب ألا يتجاوز 4 ميجابايت' });
  const ext = path.extname(audio.originalname || '').toLowerCase();
  const mime = AUDIO_TYPES[ext];
  const title = String(req.body.title || path.basename(audio.originalname, ext)).trim().slice(0, 120);
  const artist = String(req.body.artist || '').trim().slice(0, 120);
  if (!title) return res.status(400).json({ error: 'اكتبي اسم الأغنية' });
  const config = getStorageConfig();
  if (!config) return res.status(503).json({ error: 'إعداد Supabase Storage غير مكتمل على الخادم' });
  const audioPath = `${req.user.id}/${randomUUID()}${ext}`;
  const coverExt = cover ? ({ 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/avif': '.avif' }[cover.mimetype]) : null;
  const coverPath = cover ? `${req.user.id}/${randomUUID()}${coverExt}` : null;
  await uploadMusicObject(config, audioPath, { ...audio, mimetype: mime });
  try {
    if (cover) await uploadMusicObject(config, coverPath, cover);
    const id = await insert('INSERT INTO owner_songs(user_id,title,artist,audio_path,audio_mime,audio_size,cover_path,is_favorite) VALUES(?,?,?,?,?,?,?,1)',
      [req.user.id, title, artist, audioPath, mime, audio.size, coverPath]);
    const song = await get('SELECT * FROM owner_songs WHERE id=? AND user_id=?', [id, req.user.id]);
    res.status(201).json({ song: publicSong(song) });
  } catch (error) {
    await deleteMusicObjects(config, [audioPath, coverPath]).catch(() => {});
    throw error;
  }
});

router.put('/songs/:id', async (req, res) => {
  const song = await findOwnerSong(req.params.id, req.user.id);
  if (!song) return res.status(404).json({ error: 'الأغنية غير موجودة' });
  if (typeof req.body.is_favorite !== 'boolean') return res.status(400).json({ error: 'حالة المفضلة غير صالحة' });
  await run('UPDATE owner_songs SET is_favorite=? WHERE id=? AND user_id=?', [req.body.is_favorite ? 1 : 0, song.id, req.user.id]);
  const updated = await get('SELECT * FROM owner_songs WHERE id=? AND user_id=?', [song.id, req.user.id]);
  res.json({ song: publicSong(updated) });
});

router.get('/songs/:id/audio', async (req, res) => {
  const song = await findOwnerSong(req.params.id, req.user.id);
  if (!song) return res.status(404).json({ error: 'الأغنية غير موجودة' });
  await pipePrivateSong(req, res, song, song.audio_path, song.audio_mime);
});

router.get('/songs/:id/cover', async (req, res) => {
  const song = await findOwnerSong(req.params.id, req.user.id);
  if (!song?.cover_path) return res.status(404).json({ error: 'غلاف الأغنية غير موجود' });
  const ext = path.extname(song.cover_path).toLowerCase();
  const mime = { '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.avif': 'image/avif' }[ext];
  await pipePrivateSong(req, res, song, song.cover_path, mime);
});

router.delete('/songs/:id', async (req, res) => {
  const song = await findOwnerSong(req.params.id, req.user.id);
  if (!song) return res.status(404).json({ error: 'الأغنية غير موجودة' });
  const config = getStorageConfig();
  if (!config) return res.status(503).json({ error: 'إعداد Supabase Storage غير مكتمل على الخادم' });
  await deleteMusicObjects(config, [song.audio_path, song.cover_path]);
  await run('DELETE FROM owner_songs WHERE id=? AND user_id=?', [song.id, req.user.id]);
  res.json({ ok: true });
});

// ───────── فيديو الترحيب عند الدخول (شروق فقط) ─────────
router.use('/login-video', needExtra('login_video'));
const videoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_VIDEO_SIZE, files: 1 },
  fileFilter(_req, file, callback) {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const okMime = file.mimetype.startsWith('video/') || file.mimetype === 'application/octet-stream';
    if (file.fieldname !== 'video' || !VIDEO_TYPES[ext] || !okMime) {
      return callback(Object.assign(new Error('صيغة الفيديو غير مدعومة (MP4 أو MOV أو WEBM)'), { status: 400 }));
    }
    callback(null, true);
  },
});
function acceptVideoUpload(req, res, next) {
  videoUpload.single('video')(req, res, error => {
    if (!error) return next();
    const tooLarge = error.code === 'LIMIT_FILE_SIZE';
    res.status(tooLarge ? 413 : 400).json({ error: tooLarge ? `حجم الفيديو يتجاوز ${MAX_VIDEO_MB} ميجابايت` : error.message || 'تعذر قراءة الفيديو' });
  });
}
function publicLoginVideo(row, userId) {
  return row ? { title: row.title || '', mime: row.video_mime, size: row.video_size, created_at: row.created_at, url: streamUrl(userId) } : null;
}
router.get('/login-video', async (req, res) => {
  res.json({ video: publicLoginVideo(await getVideoRow(req.user.id), req.user.id), max_mb: MAX_VIDEO_MB });
});
// رابط فيديو خارجي (Drive/YouTube/Vimeo): بعد الدخول بالـ OTP المستخدمة تتحوّل للرابط بدل ما النظام يفتح
router.get('/login-video/link', async (req, res) => {
  const link = await getLink(req.user.id);
  res.json({ link: link ? { url: link.url, created_at: link.created_at } : null });
});
router.put('/login-video/link', async (req, res) => {
  let url;
  try { url = normalizeVideoLink(req.body.url); } catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
  const existing = await getLink(req.user.id);
  if (existing) await run("UPDATE owner_login_video_link SET url=?, created_at=datetime('now') WHERE user_id=?", [url, req.user.id]);
  else await run('INSERT INTO owner_login_video_link(user_id, url) VALUES(?, ?)', [req.user.id, url]);
  res.json({ link: { url } });
});
router.delete('/login-video/link', async (req, res) => {
  await run('DELETE FROM owner_login_video_link WHERE user_id=?', [req.user.id]);
  res.json({ link: null });
});
router.post('/login-video', acceptVideoUpload, async (req, res) => {
  const file = req.file;
  if (!file) return res.status(400).json({ error: 'اختاري ملف الفيديو أولاً' });
  if (!sniffVideo(file.buffer)) return res.status(400).json({ error: 'الملف ليس فيديو صالحًا' });
  const config = getStorageConfig();
  if (!config) return res.status(503).json({ error: 'إعداد Supabase Storage غير مكتمل على الخادم' });
  const ext = path.extname(file.originalname || '').toLowerCase();
  const mime = VIDEO_TYPES[ext];
  const title = String(req.body.title || path.basename(file.originalname, ext)).trim().slice(0, 120);
  const objectPath = `${req.user.id}/${randomUUID()}${ext}`;
  const previous = await getVideoRow(req.user.id);
  await uploadMusicObject(config, objectPath, { ...file, mimetype: mime }, VIDEO_BUCKET);
  try {
    if (previous) await run('UPDATE owner_login_video SET video_path=?,video_mime=?,video_size=?,title=?,created_at=datetime(\'now\') WHERE user_id=?', [objectPath, mime, file.size, title, req.user.id]);
    else await run('INSERT INTO owner_login_video(user_id,video_path,video_mime,video_size,title) VALUES(?,?,?,?,?)', [req.user.id, objectPath, mime, file.size, title]);
  } catch (error) {
    await deleteMusicObjects(config, [objectPath], VIDEO_BUCKET).catch(() => {});
    throw error;
  }
  if (previous) await deleteMusicObjects(config, [previous.video_path], VIDEO_BUCKET).catch(e => console.warn('old login video cleanup failed:', e.message));
  res.status(201).json({ video: publicLoginVideo(await getVideoRow(req.user.id), req.user.id) });
});
router.delete('/login-video', async (req, res) => {
  const row = await getVideoRow(req.user.id);
  if (!row) return res.json({ ok: true });
  const config = getStorageConfig();
  if (!config) return res.status(503).json({ error: 'إعداد Supabase Storage غير مكتمل على الخادم' });
  await deleteMusicObjects(config, [row.video_path], VIDEO_BUCKET);
  await run('DELETE FROM owner_login_video WHERE user_id=?', [req.user.id]);
  res.json({ ok: true });
});

module.exports=router;
