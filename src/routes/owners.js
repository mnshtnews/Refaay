// routes/owners.js — إدارة المالكين (Owners) — متاحة للمالكين فقط
// أي دور تاني (أدمن…) بيشوف المسار ده "غير موجود" (404): ما يعرفش إن فيه مالكين أصلًا.
const express = require('express');
const router = express.Router();
const { authenticate } = require('../middleware/auth');
const { asyncHandler } = require('../utils/asyncHandler');
const F = require('../utils/ownerFeatures');
const A = require('../utils/ownerAdmin');

router.use(authenticate);
router.use((req, res, next) => (req.user.role === 'owner' ? next() : res.status(404).json({ error: 'المسار غير موجود' })));
const wrap = (fn) => asyncHandler(async (req, res) => {
  try { res.json(await fn(req, res)); }
  catch (e) { if (e.status) return res.status(e.status).json({ error: e.message }); throw e; }
});

// ───── خدمة ذاتية: كل مالك على حسابه (مصادقة ثنائية) ─────
router.get('/me/2fa', wrap((req) => A.twoFactorStatus(req.user.id)));
router.post('/me/2fa/start', wrap((req) => A.twoFactorStart(req.user.id, req.body.email)));
router.post('/me/2fa/confirm', wrap((req) => A.twoFactorConfirm(req.user.id, req.user.id, req.body.code)));
router.post('/me/2fa/disable', wrap((req) => A.twoFactorDisable(req.user.id, req.user.id, req.body.password)));

// ───── من هنا: لازم صلاحية "إدارة المالكين" ─────
router.use((req, res, next) => (F.hasExtra(req.ownerPerms, 'owners_manage')
  ? next()
  : res.status(403).json({ error: 'هذه الميزة غير مفعّلة لحسابك', code: 'FEATURE_DENIED', feature: 'owners_manage' })));

router.get('/features', wrap(() => F.describe()));
router.get('/', wrap(async () => ({ owners: await A.listOwners() })));
router.post('/', wrap(async (req, res) => { res.status(201); return { owner: await A.createOwner(req.ownerCtx, req.user.id, req.body) }; }));
router.put('/:id', wrap(async (req) => ({ owner: await A.updateOwner(req.ownerCtx, req.user.id, Number(req.params.id), req.body) })));
router.put('/:id/permissions', wrap(async (req) => ({ owner: await A.setPermissions(req.ownerCtx, req.user.id, Number(req.params.id), req.body.permissions) })));
router.post('/:id/reset-password', wrap((req) => A.resetPassword(req.ownerCtx, req.user.id, Number(req.params.id), req.body.password)));

module.exports = router;
