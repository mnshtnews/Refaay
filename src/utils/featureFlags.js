// utils/featureFlags.js — تفعيل تحسينات الأداء/تجربة الموبايل
// "القوائم السريعة": مفعّلة لأي مالك عنده ميزة fast_lists (الافتراضي لكل المالكين)، ولكل المستخدمين لو FAST_LISTS=all.
function isOwnerUser(user) { return !!user && user.role === 'owner'; }
function useFastLists(user, ownerPerms) {
  if (process.env.FAST_LISTS === 'all') return true;
  if (!isOwnerUser(user)) return false;
  return !ownerPerms || !ownerPerms.extras || ownerPerms.extras.fast_lists !== false;
}
module.exports = { isOwnerUser, useFastLists };
