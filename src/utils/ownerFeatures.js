// utils/ownerFeatures.js — سجل الصلاحيات الموحّد للمالكين (Owners)
//
// المالك الأساسي (is_root = شروق) عنده كل الصلاحيات دائمًا ومحمي من تعديل أي مالك تاني.
// أي مالك جديد بيبدأ بكل الصلاحيات (زي شروق بالظبط)، والمالك يقدر يقفل/يفتح أي ميزة لمالك تاني من صفحة "المالكون".
//
// الصلاحيات نوعين:
//   1) modules: كل قسم/صفحة في النظام × 4 إجراءات: view (عرض) / create (إضافة) / edit (تعديل) / delete (حذف)
//      بتتطبّق على السيرفر على كل طلب API (مش بس إخفاء زراير).
//   2) extras: ميزات فردية (صفحتي، ملاحظات، فيديو ترحيب، أغاني، تجربة الموبايل، رؤية سعر التكلفة …).
const { get, run } = require('../db/database');

const ACTIONS = ['view', 'create', 'edit', 'delete'];
const ACTION_LABELS = { view: 'عرض', create: 'إضافة', edit: 'تعديل', delete: 'حذف' };

// api: بادئات مسارات الـ API اللي بيغطيها القسم | pages: صفحات الواجهة | lookupFor: أقسام تانية محتاجة "قراءة" القسم ده كبيانات مرجعية
// (مثال: صفحة الفواتير محتاجة قراءة العملاء والمنتجات حتى لو المالك مش عنده صفحة العملاء)
const MODULES = [
  { key: 'dashboard', group: 'عام', label: 'لوحة التحكم', pages: ['dashboard'], api: [], lookupFor: [] },
  { key: 'products', group: 'المخزون', label: 'المنتجات', pages: ['products'], api: ['/api/products'], lookupFor: ['invoices', 'sales_returns', 'purchase_orders', 'supplier_returns', 'transfers', 'inventory', 'inventory_count', 'dashboard', 'import', 'reports', 'collections'] },
  { key: 'inventory', group: 'المخزون', label: 'المخزون وحركات المخزون', pages: ['inventory', 'movements'], api: ['/api/inventory'], lookupFor: ['invoices', 'sales_returns', 'transfers', 'inventory_count', 'products', 'dashboard', 'purchase_orders', 'reports'] },
  { key: 'transfers', group: 'المخزون', label: 'التحويلات بين المخازن', pages: ['transfers'], api: ['/api/transfers'], lookupFor: [] },
  { key: 'locations', group: 'المخزون', label: 'المواقع والمخازن', pages: ['locations'], api: ['/api/locations'], lookupFor: ['*'] },
  { key: 'inventory_count', group: 'المخزون', label: 'جرد المخزون', pages: ['inventory-count'], api: ['/api/inventory-counts'], lookupFor: [] },
  { key: 'categories', group: 'المخزون', label: 'التصنيفات', pages: ['categories'], api: ['/api/categories'], lookupFor: ['products', 'import', 'reports', 'invoices', 'inventory'] },
  { key: 'customers', group: 'المبيعات', label: 'العملاء', pages: ['customers'], api: ['/api/customers'], lookupFor: ['invoices', 'sales_returns', 'collections', 'customer_installments', 'outstanding_balances', 'dashboard', 'reports', 'commissions', 'party_groups'] },
  { key: 'invoices', group: 'المبيعات', label: 'الفواتير (عمل أوردر / فاتورة بيع)', pages: ['invoices'], api: ['/api/invoices'], lookupFor: ['sales_returns', 'collections', 'customer_installments', 'dashboard', 'reports', 'outstanding_balances', 'customers'] },
  { key: 'sales_returns', group: 'المبيعات', label: 'مرتجعات العملاء', pages: ['sales-returns'], api: ['/api/sales-returns'], lookupFor: ['supplier_returns'] },
  { key: 'customer_installments', group: 'المبيعات', label: 'أقساط العملاء', pages: ['cust-installments'], api: ['/api/customer-installments'], lookupFor: [] },
  { key: 'suppliers', group: 'المشتريات', label: 'الموردون', pages: ['suppliers'], api: ['/api/suppliers'], lookupFor: ['purchase_orders', 'supplier_returns', 'supplier_installments', 'outstanding_balances', 'dashboard', 'reports', 'party_groups'] },
  { key: 'purchase_orders', group: 'المشتريات', label: 'أوامر الشراء والاستلام', pages: ['purchase-orders'], api: ['/api/purchase-orders', '/api/purchase-receipts'], lookupFor: ['supplier_returns', 'supplier_installments', 'dashboard', 'reports'] },
  { key: 'supplier_returns', group: 'المشتريات', label: 'مرتجعات الموردين', pages: ['supplier-returns'], api: ['/api/supplier-returns'], lookupFor: [] },
  { key: 'supplier_installments', group: 'المشتريات', label: 'الأقساط ومدفوعات الموردين', pages: ['installments'], api: ['/api/installments', '/api/supplier-payments'], lookupFor: ['suppliers', 'purchase_orders', 'dashboard', 'outstanding_balances'] },
  { key: 'party_groups', group: 'المشتريات', label: 'مجموعات العملاء والموردين', pages: [], api: ['/api/party-groups'], lookupFor: ['customers', 'suppliers', 'outstanding_balances'] },
  { key: 'collections', group: 'المالية', label: 'تحصيل أقساط العملاء', pages: ['collections'], api: ['/api/customer-payments'], lookupFor: ['customers', 'invoices', 'customer_installments', 'dashboard', 'outstanding_balances'] },
  { key: 'outstanding_balances', group: 'المالية', label: 'الأرصدة المستحقة', pages: ['outstanding-balances'], api: [], lookupFor: [] },
  { key: 'expenses', group: 'المالية', label: 'المصروفات', pages: ['expenses'], api: ['/api/expenses'], lookupFor: ['dashboard', 'reports'] },
  { key: 'commissions', group: 'المالية', label: 'العمولات', pages: ['commissions'], api: ['/api/commissions'], lookupFor: ['dashboard', 'reports'] },
  { key: 'reports', group: 'المالية', label: 'التقارير', pages: ['reports'], api: ['/api/reports'], lookupFor: ['dashboard'] },
  { key: 'settings', group: 'الإدارة', label: 'إعدادات الشركة', pages: ['settings'], api: ['/api/settings'], lookupFor: ['*'] },
  { key: 'users', group: 'الإدارة', label: 'المستخدمون (غير المالكين)', pages: ['users'], api: ['/api/users'], lookupFor: ['invoices', 'commissions', 'reports', 'expenses'] },
  { key: 'import', group: 'الإدارة', label: 'استيراد Excel', pages: ['import'], api: ['/api/import'], lookupFor: [] },
  { key: 'auditlog', group: 'الإدارة', label: 'سجل التدقيق', pages: ['auditlog'], api: [], lookupFor: [] },
];

const EXTRAS = [
  { key: 'owners_manage', group: 'المالكون', label: 'إدارة المالكين (إضافة مالك وتحديد صلاحياته)' },
  { key: 'owner_profile', group: 'صفحتي', label: 'صفحتي الشخصية (الملف الشخصي والمساحة الخاصة)' },
  { key: 'owner_notes', group: 'صفحتي', label: 'الملاحظات' },
  { key: 'owner_calculator', group: 'صفحتي', label: 'الآلة الحاسبة' },
  { key: 'owner_songs', group: 'صفحتي', label: 'الأغاني ومشغّل الموسيقى' },
  { key: 'owner_sound', group: 'صفحتي', label: 'اختيار صوت الإشعارات' },
  { key: 'login_video', group: 'صفحتي', label: 'فيديو الترحيب بعد تسجيل الدخول (رفع أو رابط)' },
  { key: 'mobile_ux', group: 'تجربة الاستخدام', label: 'تجربة الموبايل/iOS المطوّرة (بحث شامل، اسحب للتحديث، شاشة الافتتاح…)' },
  { key: 'fast_lists', group: 'تجربة الاستخدام', label: 'القوائم السريعة (تحميل العملاء بسرعة)' },
  { key: 'see_cost_price', group: 'صلاحيات حساسة', label: 'رؤية سعر التكلفة' },
  { key: 'override_credit_limit', group: 'صلاحيات حساسة', label: 'تجاوز حد الائتمان للعميل' },
  { key: 'backdate_documents', group: 'صلاحيات حساسة', label: 'تعديل تاريخ/وقت الفواتير يدويًا' },
];

const MODULE_BY_KEY = new Map(MODULES.map((m) => [m.key, m]));
const EXTRA_KEYS = new Set(EXTRAS.map((e) => e.key));
const PAGE_TO_MODULE = {};
for (const m of MODULES) for (const p of m.pages) PAGE_TO_MODULE[p] = m.key;

function fullPermissions() {
  const modules = {};
  for (const m of MODULES) modules[m.key] = { view: true, create: true, edit: true, delete: true };
  const extras = {};
  for (const e of EXTRAS) extras[e.key] = true;
  return { modules, extras };
}

// تنظيف أي مدخل: مفاتيح معروفة فقط، القيم الناقصة = مفعّلة، و(إضافة/تعديل/حذف) تتطلب (عرض)
function normalizePermissions(input) {
  const base = fullPermissions();
  const src = input && typeof input === 'object' ? input : {};
  for (const m of MODULES) {
    const given = src.modules && typeof src.modules[m.key] === 'object' ? src.modules[m.key] : null;
    if (!given) continue;
    for (const a of ACTIONS) if (a in given) base.modules[m.key][a] = given[a] === true || given[a] === 1 || given[a] === 'true';
    if (!base.modules[m.key].view) for (const a of ACTIONS) base.modules[m.key][a] = false;
  }
  for (const e of EXTRAS) if (src.extras && e.key in src.extras) base.extras[e.key] = src.extras[e.key] === true || src.extras[e.key] === 1 || src.extras[e.key] === 'true';
  return base;
}

// المانح ما يقدرش يدّي أكتر مما عنده (منع تصعيد الصلاحيات)
function clampToGrantor(requested, grantor) {
  const out = normalizePermissions(requested); const g = normalizePermissions(grantor);
  for (const m of MODULES) for (const a of ACTIONS) out.modules[m.key][a] = out.modules[m.key][a] && g.modules[m.key][a];
  for (const e of EXTRAS) out.extras[e.key] = out.extras[e.key] && g.extras[e.key];
  return out;
}

function moduleForBaseUrl(baseUrl) {
  const url = String(baseUrl || '').toLowerCase();
  for (const m of MODULES) for (const p of m.api) if (url === p || url.startsWith(p + '/')) return m;
  return null;
}
const STATE_CHANGE_RE = /\/(confirm|cancel|approve|reject|receive|complete|reverse|post|void|finalize|close|reopen|submit|apply|settle)(\/|$)/i;
function actionForRequest(method, path) {
  const m = String(method || 'GET').toUpperCase();
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return 'view';
  if (m === 'DELETE') return 'delete';
  if (m === 'PUT' || m === 'PATCH') return 'edit';
  return STATE_CHANGE_RE.test(String(path || '')) ? 'edit' : 'create';
}
function hasModuleAction(perms, moduleKey, action) {
  return !!(perms && perms.modules && perms.modules[moduleKey] && perms.modules[moduleKey][action]);
}
function canReadModule(perms, mod) {
  if (hasModuleAction(perms, mod.key, 'view')) return true;
  return MODULES.some((o) => o.key !== mod.key && hasModuleAction(perms, o.key, 'view') && (mod.lookupFor.includes(o.key) || mod.lookupFor.includes('*')));
}
// يرجّع null لو مسموح، أو { feature, action, label } لو ممنوع
function checkAccess(perms, { baseUrl, method, path }) {
  const mod = moduleForBaseUrl(baseUrl);
  if (!mod) return null;
  const action = actionForRequest(method, path);
  if (action === 'view') return canReadModule(perms, mod) ? null : { feature: mod.key, action, label: mod.label };
  return hasModuleAction(perms, mod.key, action) ? null : { feature: mod.key, action, label: mod.label };
}
const hasExtra = (perms, key) => !!(perms && perms.extras && perms.extras[key]);

const CACHE_MS = 5000;
const cache = new Map();
async function getOwnerContext(userId) {
  const hit = cache.get(userId);
  if (hit && hit.until > Date.now()) return hit.ctx;
  const row = await get(`SELECT u.id, u.role, u.is_active, COALESCE(u.is_root, 0) AS is_root, p.permissions
                           FROM users u LEFT JOIN owner_permissions p ON p.user_id = u.id WHERE u.id = ?`, [userId]);
  let ctx = null;
  if (row && row.role === 'owner' && row.is_active) {
    let stored = null; try { stored = row.permissions ? JSON.parse(row.permissions) : null; } catch (_) { stored = null; }
    ctx = { userId: Number(row.id), isRoot: Number(row.is_root) === 1, perms: Number(row.is_root) === 1 ? fullPermissions() : normalizePermissions(stored) };
  }
  cache.set(userId, { until: Date.now() + CACHE_MS, ctx });
  return ctx;
}
function invalidate(userId) { if (userId == null) cache.clear(); else cache.delete(Number(userId)); }
async function savePermissions(userId, perms) {
  const json = JSON.stringify(normalizePermissions(perms));
  const existing = await get('SELECT user_id FROM owner_permissions WHERE user_id = ?', [userId]);
  if (existing) await run("UPDATE owner_permissions SET permissions = ?, updated_at = datetime('now') WHERE user_id = ?", [json, userId]);
  else await run('INSERT INTO owner_permissions (user_id, permissions) VALUES (?, ?)', [userId, json]);
  invalidate(userId);
}

const describe = () => ({ actions: ACTIONS.map((a) => ({ key: a, label: ACTION_LABELS[a] })), modules: MODULES.map(({ key, group, label, pages }) => ({ key, group, label, pages })), extras: EXTRAS, page_to_module: PAGE_TO_MODULE });

// مساعدات صلاحيات حساسة (للمالك: حسب صلاحياته، للأدمن: زي ما كان) — user = req.user
const canSeeCost = (user) => (user.role === 'owner' ? hasExtra(user.ownerPerms, 'see_cost_price') : !!(user.can_view_cost_price || user.role === 'admin'));
const canOverrideCredit = (user) => user.role === 'admin' || (user.role === 'owner' && hasExtra(user.ownerPerms, 'override_credit_limit'));
const canBackdate = (user) => user.role === 'admin' || (user.role === 'owner' && hasExtra(user.ownerPerms, 'backdate_documents'));

module.exports = {
  canSeeCost, canOverrideCredit, canBackdate,
  ACTIONS, MODULES, EXTRAS, EXTRA_KEYS, MODULE_BY_KEY, PAGE_TO_MODULE,
  fullPermissions, normalizePermissions, clampToGrantor, moduleForBaseUrl, actionForRequest, checkAccess, canReadModule, hasModuleAction, hasExtra,
  getOwnerContext, invalidate, savePermissions, describe,
};
