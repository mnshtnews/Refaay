// utils/ownerMask.js — إخفاء هوية المالكين عن غير المالكين
// الأدمن (وأي دور تاني) "ما يعرفش" إن فيه مالكين: قوائم المستخدمين بتستبعدهم، وهنا بنستبدل أسماءهم
// في حقول "اتعمل بواسطة" داخل أي استجابة (فواتير، مرتجعات، جرد…) بكلمة محايدة.
const { all } = require('../db/database');

const NEUTRAL = 'الإدارة';
const NAME_KEYS = new Set(['created_by', 'created_by_name', 'user_name', 'received_by', 'received_by_name', 'started_by_name', 'completed_by_name', 'approved_by_name', 'username']);
let cache = { at: 0, names: new Set() };

async function getOwnerNames() {
  if (Date.now() - cache.at < 30000) return cache.names;
  const rows = await all(`SELECT full_name, username FROM users WHERE role = 'owner'`);
  const names = new Set();
  for (const r of rows) { if (r.full_name) names.add(String(r.full_name)); if (r.username) names.add(String(r.username)); }
  cache = { at: Date.now(), names };
  return names;
}
function maskDeep(v, names, depth = 0) {
  if (depth > 8 || v == null || typeof v !== 'object') return v;
  if (Array.isArray(v)) { for (let i = 0; i < v.length; i++) v[i] = maskDeep(v[i], names, depth + 1); return v; }
  for (const k of Object.keys(v)) {
    const val = v[k];
    if (typeof val === 'string') { if (NAME_KEYS.has(k) && names.has(val)) v[k] = NEUTRAL; }
    else if (val && typeof val === 'object') v[k] = maskDeep(val, names, depth + 1);
  }
  return v;
}
function installMask(res, names) {
  if (!names || !names.size || res.__ownerMask) return;
  res.__ownerMask = true;
  const orig = res.json.bind(res);
  res.json = (body) => orig(maskDeep(body, names));
}
function resetCache() { cache = { at: 0, names: new Set() }; }
module.exports = { getOwnerNames, installMask, maskDeep, resetCache, NEUTRAL };
