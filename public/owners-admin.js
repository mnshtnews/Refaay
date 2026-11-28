/* ═══════════════════════════════════════════════════════════════════════
   owners-admin.js — المالكون (Owners): صلاحيات + صفحة الإدارة + أمان الحساب
   ───────────────────────────────────────────────────────────────────────
   1) OwnerPerms: بوابة الصلاحيات في الواجهة (إخفاء الصفحات/الأزرار). السيرفر هو اللي بيفرض الصلاحيات فعليًا
      (403 FEATURE_DENIED)، وده بس عشان المالك ما يشوفش حاجة مش مسموحة له.
   2) صفحة "المالكون": إضافة مالك + اختيار كل ميزة له (قسم × عرض/إضافة/تعديل/حذف + ميزات إضافية).
   3) OwnerSecurity: كارت في "صفحتي" لتفعيل المصادقة الثنائية (OTP بالبريد) وتغيير كلمة المرور.
   ═══════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';
  if (window.OwnerPerms) return;

  // نسخة من خريطة (صفحة ← قسم) في src/utils/ownerFeatures.js — لازم تفضل متطابقة (في اختبار بيتأكد من ده)
  const PAGE_TO_MODULE = {"dashboard":"dashboard","products":"products","inventory":"inventory","movements":"inventory","transfers":"transfers","locations":"locations","inventory-count":"inventory_count","categories":"categories","customers":"customers","invoices":"invoices","sales-returns":"sales_returns","cust-installments":"customer_installments","suppliers":"suppliers","purchase-orders":"purchase_orders","supplier-returns":"supplier_returns","installments":"supplier_installments","collections":"collections","outstanding-balances":"outstanding_balances","expenses":"expenses","commissions":"commissions","reports":"reports","settings":"settings","users":"users","import":"import","auditlog":"auditlog"};

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const notify = (m, t) => { try { window.toast ? toast(m, t) : alert(m); } catch (_) {} };
  const $ = (s, r) => (r || document).querySelector(s);
  const user = () => { try { return state.user; } catch (_) { return null; } };
  const permsOf = () => { const u = user(); return u && u.role === 'owner' ? (u.permissions || null) : null; };

  /* ───────────── 1) OwnerPerms ───────────── */
  const OwnerPerms = {
    isOwner: () => !!user() && user().role === 'owner',
    extra(key) { const p = permsOf(); return !p || !p.extras || p.extras[key] !== false; },
    can(module, action) { const p = permsOf(); if (!p) return true; const m = p.modules && p.modules[module]; return !m || m[action || 'view'] !== false; },
    canPage(page) {
      if (!this.isOwner()) return true;
      if (page === 'owners') return this.extra('owners_manage');
      const m = PAGE_TO_MODULE[page]; return !m || this.can(m, 'view');
    },
    firstAllowedPage() {
      for (const p of ['dashboard', 'invoices', 'products', 'customers', 'inventory']) if (this.canPage(p)) return p;
      return Object.keys(PAGE_TO_MODULE).find(p => this.canPage(p)) || (this.canPage('owners') ? 'owners' : null);
    },
    PAGE_TO_MODULE,
  };
  window.OwnerPerms = OwnerPerms;

  const pageOfNode = (el) => { const m = /navigate\('([^']+)'/.exec(el.getAttribute('onclick') || ''); return m ? m[1] : null; };
  function applyNavGates() {
    if (!OwnerPerms.isOwner()) return;
    document.querySelectorAll('[onclick*="navigate("]').forEach(el => {
      const page = pageOfNode(el); if (!page) return;
      if (!OwnerPerms.canPage(page)) el.style.display = 'none';
    });
    document.querySelectorAll('.nav-section-label').forEach(label => {
      let n = label.nextElementSibling, any = false;
      while (n && !n.classList.contains('nav-section-label')) { if (n.classList.contains('nav-item') && n.style.display !== 'none') any = true; n = n.nextElementSibling; }
      if (label.style.display !== 'none') label.style.display = any ? '' : 'none';
    });
    document.querySelectorAll('.more-section').forEach(sec => {
      const items = sec.querySelectorAll('.more-item'); if (!items.length) return;
      if ([...items].every(i => i.style.display === 'none')) sec.style.display = 'none';
    });
    const launcher = document.getElementById('ownerStudioLauncher'); if (launcher && !OwnerPerms.extra('owner_profile')) launcher.style.display = 'none';
  }
  // إخفاء أزرار الإضافة/الحذف/التعديل داخل الصفحة لو الصلاحية ناقصة (تجميلي — السيرفر بيمنعها فعليًا)
  function applyActionGates(page) {
    if (!OwnerPerms.isOwner()) return;
    const m = PAGE_TO_MODULE[page]; if (!m) return;
    const el = document.getElementById('page-' + page); if (!el) return;
    const hideAll = (nodes) => nodes.forEach(n => { n.style.display = 'none'; });
    if (!OwnerPerms.can(m, 'create')) hideAll(el.querySelectorAll('.page-header .btn-primary'));
    if (!OwnerPerms.can(m, 'delete')) hideAll([...el.querySelectorAll('button[onclick]')].filter(b => /(^|[^a-z])(delete|remove)/i.test(b.getAttribute('onclick'))));
    if (!OwnerPerms.can(m, 'edit')) hideAll([...el.querySelectorAll('button[onclick]')].filter(b => /(^|[^a-z])edit/i.test(b.getAttribute('onclick'))));
  }
  let actionObserver = null;
  function watchPage(page) {
    if (actionObserver) actionObserver.disconnect();
    const el = document.getElementById('page-' + page); if (!el || !OwnerPerms.isOwner()) return;
    let t = 0; actionObserver = new MutationObserver(() => { clearTimeout(t); t = setTimeout(() => applyActionGates(page), 120); });
    actionObserver.observe(el, { childList: true, subtree: true });
    applyActionGates(page);
  }
  let navGuardInstalled = false; // علم داخلي: طبقات تانية (تجربة الموبايل) بتلف navigate وبتخفي علامة __owp، فما نعتمدش عليها
  function installNavigateGuard() {
    if (navGuardInstalled || typeof window.navigate !== 'function') return;
    navGuardInstalled = true;
    const orig = window.navigate;
    const w = function (page, entity) {
      if (OwnerPerms.isOwner() && !OwnerPerms.canPage(page)) {
        notify('ليس لديك صلاحية لفتح هذه الصفحة', 'warning');
        const fb = OwnerPerms.firstAllowedPage();
        if (fb && fb !== page && OwnerPerms.canPage(fb)) return orig.call(this, fb);
        return;
      }
      const r = orig.apply(this, arguments);
      try { if (page === 'owners') OwnersPage.render(); watchPage(page); } catch (e) { console.warn('[owners]', e); }
      return r;
    };
    w.__owp = true; Object.keys(orig).forEach(k => { w[k] = orig[k]; }); window.navigate = w;
  }
  function installNavApply() {
    if (typeof window.applyNavPermissions !== 'function' || window.applyNavPermissions.__owp) return;
    const orig = window.applyNavPermissions;
    const w = function () { const r = orig.apply(this, arguments); try { applyNavGates(); } catch (_) {} return r; };
    w.__owp = true; window.applyNavPermissions = w;
  }
  // أول 8 ثواني بعد التحميل: ما نظهرش إشعارات "ليس لديك صلاحية" الناتجة عن تحميل بيانات الإقلاع (قوائم/مراجع)
  function quietBootToasts() {
    if (typeof window.toast !== 'function' || window.toast.__owq) return;
    const orig = window.toast; const t0 = Date.now();
    const w = function (msg) { if (Date.now() - t0 < 8000 && /^ليس لديك صلاحية/.test(String(msg || ''))) return; return orig.apply(this, arguments); };
    w.__owq = true; window.toast = w;
  }

  // مزامنة الصلاحيات: لو مالك تاني غيّر صلاحياتك، الواجهة بتتحدّث (السيرفر بيطبّق التغيير فورًا من أول طلب)
  let lastPermsJson = null;
  async function refreshPerms() {
    if (!OwnerPerms.isOwner() || !state.token) return;
    try {
      const res = await fetch('/api/auth/me', { headers: { Authorization: 'Bearer ' + state.token } });
      if (!res.ok) return; const d = await res.json(); const u = d.user; if (!u || !u.permissions) return;
      const json = JSON.stringify(u.permissions);
      if (!permsOf()) { // جلسة قديمة (قبل نظام الصلاحيات): نحمّل الصلاحيات أول مرة من غير إعادة تحميل
        state.user = { ...state.user, permissions: u.permissions, is_root: u.is_root, can_view_cost_price: u.permissions.extras.see_cost_price !== false };
        try { localStorage.setItem('arUser', JSON.stringify(state.user)); } catch (_) {}
        lastPermsJson = json; applyNavGates(); return;
      }
      if (lastPermsJson !== null && json !== lastPermsJson) {
        const prev = permsOf(); state.user = { ...state.user, permissions: u.permissions, is_root: u.is_root, can_view_cost_price: u.permissions.extras.see_cost_price !== false };
        try { localStorage.setItem('arUser', JSON.stringify(state.user)); } catch (_) {}
        const extrasChanged = JSON.stringify((prev || {}).extras) !== JSON.stringify(u.permissions.extras);
        if (extrasChanged) { notify('تم تحديث صلاحيات حسابك', 'info'); setTimeout(() => location.reload(), 900); return; }
        applyNavGates(); const cur = state.currentPage;
        if (cur && !OwnerPerms.canPage(cur)) { const fb = OwnerPerms.firstAllowedPage(); if (fb) navigate(fb); }
        notify('تم تحديث صلاحيات حسابك', 'info');
      }
      lastPermsJson = json;
    } catch (_) {}
  }

  /* ───────────── مودال بسيط ───────────── */
  const css = `
  .ow-ov{position:fixed;inset:0;z-index:100003;background:rgba(8,6,3,.62);display:flex;align-items:center;justify-content:center;padding:16px;backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px)}
  .ow-md{width:min(920px,100%);max-height:92vh;display:flex;flex-direction:column;background:var(--ink-1,#14110c);color:var(--cream-1,#f3ead8);border:1px solid var(--overlay-10,rgba(255,255,255,.1));border-radius:20px;box-shadow:0 30px 80px -20px rgba(0,0,0,.7);overflow:hidden}
  .ow-md.sm{width:min(480px,100%)}
  .ow-mh{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px 20px;border-bottom:1px solid var(--overlay-10,rgba(255,255,255,.08))}
  .ow-mh h3{margin:0;font-size:1.1rem}.ow-x{width:40px;height:40px;border:0;border-radius:50%;background:var(--ink-3,#241f16);color:inherit;font-size:20px;cursor:pointer}
  .ow-mb{padding:18px 20px;overflow:auto;-webkit-overflow-scrolling:touch}
  .ow-mf{display:flex;gap:10px;justify-content:flex-end;padding:14px 20px;border-top:1px solid var(--overlay-10,rgba(255,255,255,.08));padding-bottom:calc(14px + env(safe-area-inset-bottom,0px))}
  .ow-f{display:flex;flex-direction:column;gap:6px;margin-bottom:14px}.ow-f label{font-size:.82rem;color:var(--cream-4,#a99f8c)}
  .ow-in{min-height:46px;padding:0 14px;border-radius:12px;border:1px solid var(--overlay-10,rgba(255,255,255,.14));background:var(--ink-2,#1b1710);color:inherit;font:inherit;font-size:16px}
  .ow-in:focus{outline:2px solid #c9972a;outline-offset:1px}
  .ow-row{display:flex;gap:8px}.ow-row .ow-in{flex:1;min-width:0}
  .ow-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(310px,1fr));gap:14px}
  .ow-card{padding:18px;border-radius:18px;border:1px solid var(--overlay-10,rgba(255,255,255,.09));background:var(--ink-2,#1b1710)}
  .ow-card .btn,.ow-md .btn:not(.btn-primary){background:var(--ink-3,#241f16);color:var(--cream-1,#f3ead8);border:1px solid var(--overlay-10,rgba(255,255,255,.12))}
  .ow-top{display:flex;align-items:center;gap:12px}.ow-av{width:48px;height:48px;border-radius:50%;display:grid;place-items:center;font-weight:800;font-size:1.1rem;background:linear-gradient(135deg,#ffd55f,#f4a02d);color:#2b1700}
  .ow-name{font-weight:800}.ow-un{font-size:.8rem;color:var(--cream-4,#a99f8c);direction:ltr;text-align:right}
  .ow-badges{display:flex;flex-wrap:wrap;gap:6px;margin:12px 0}.ow-b{padding:3px 10px;border-radius:12px;font-size:.74rem;font-weight:700;background:var(--ink-3,#241f16)}
  .ow-b.gold{background:rgba(244,160,45,.18);color:#f4b64d}.ow-b.green{background:rgba(46,125,82,.2);color:#6cd09b}.ow-b.red{background:rgba(168,48,48,.22);color:#ff8f8f}
  .ow-acts{display:flex;flex-wrap:wrap;gap:8px}.ow-acts .btn{flex:1 1 auto;min-height:42px}
  .ow-sum{font-size:.78rem;color:var(--cream-4,#a99f8c);margin-top:10px}
  .ow-tools{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px}
  .ow-grp{margin:18px 0 8px;font-weight:800;color:#f4b64d;font-size:.95rem}
  .ow-tbl{width:100%;border-collapse:collapse}.ow-tbl th,.ow-tbl td{padding:9px 8px;border-bottom:1px solid var(--overlay-05,rgba(255,255,255,.06));text-align:center;font-size:.86rem}
  .ow-tbl th:first-child,.ow-tbl td:first-child{text-align:right}.ow-tbl th{color:var(--cream-4,#a99f8c);font-weight:700}
  .ow-ck{width:22px;height:22px;accent-color:#d9a21f;cursor:pointer}.ow-ck:disabled{opacity:.3;cursor:not-allowed}
  .ow-ex{display:flex;align-items:center;gap:10px;padding:9px 4px;border-bottom:1px solid var(--overlay-05,rgba(255,255,255,.06));font-size:.9rem}
  .ow-note{padding:10px 12px;border-radius:12px;background:rgba(244,160,45,.1);color:#f4b64d;font-size:.82rem;line-height:1.7;margin-bottom:12px}
  @media(max-width:640px){.ow-ov{padding:0;align-items:flex-end}.ow-md,.ow-md.sm{width:100%;max-height:94vh;border-radius:22px 22px 0 0}.ow-tbl th,.ow-tbl td{padding:8px 3px;font-size:.78rem}}
  .osc{margin:0 0 16px}.osc h4{margin:0 0 6px;font-size:1rem}.osc-sec{padding:14px;border:1px solid #eadfc9;border-radius:16px;background:#fffdf8;margin-top:12px}
  .osc-p{margin:4px 0 10px;font-size:.82rem;color:#8b7b69;line-height:1.7}
  .osc-row{display:flex;gap:8px;flex-wrap:wrap}.osc-in{flex:1 1 160px;min-width:0;min-height:46px;padding:0 12px;border:1px solid #e3d5bd;border-radius:12px;background:#fff;color:#3d3022;font:500 .9rem system-ui,sans-serif}
  .osc-btn{min-height:46px;padding:0 16px;border:1px solid #e3d5bd;border-radius:12px;background:#fffaf2;color:#5c4a33;font:700 .86rem Tajawal,system-ui,sans-serif;cursor:pointer}
  .osc-btn.primary{border:0;background:linear-gradient(135deg,#ffd55f,#f4a02d);color:#2b1700}.osc-btn.danger{color:#b4424f;border-color:#efc9ce;background:#fff6f7}.osc-btn:disabled{opacity:.55;pointer-events:none}
  .osc-st{display:inline-block;padding:4px 12px;border-radius:14px;font-size:.78rem;font-weight:700;background:#f1e7d7;color:#8a5e2a}.osc-st.on{background:#dff3e4;color:#2f7a45}
  `;
  function injectCss() { if (document.getElementById('owStyle')) return; const s = document.createElement('style'); s.id = 'owStyle'; s.textContent = css; document.head.appendChild(s); }
  function modal(title, bodyHTML, footerHTML, { small = false } = {}) {
    injectCss();
    const ov = document.createElement('div'); ov.className = 'ow-ov';
    ov.innerHTML = `<div class="ow-md${small ? ' sm' : ''}" role="dialog" aria-modal="true"><div class="ow-mh"><h3>${esc(title)}</h3><button type="button" class="ow-x" aria-label="إغلاق">✕</button></div><div class="ow-mb">${bodyHTML}</div>${footerHTML ? `<div class="ow-mf">${footerHTML}</div>` : ''}</div>`;
    const close = () => { ov.remove(); document.removeEventListener('keydown', onKey); };
    const onKey = e => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    ov.addEventListener('mousedown', e => { if (e.target === ov) close(); });
    ov.querySelector('.ow-x').addEventListener('click', close);
    document.body.appendChild(ov); ov.close = close; return ov;
  }
  const genPassword = () => { const a = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; const r = crypto.getRandomValues(new Uint32Array(12)); return Array.from(r, n => a[n % a.length]).join(''); };

  /* ───────────── 2) صفحة المالكون ───────────── */
  let FEATURES = null, OWNERS = [];
  async function loadFeatures() { if (!FEATURES) FEATURES = await API.get('/owners/features'); return FEATURES; }

  const OwnersPage = {
    async render() {
      injectCss();
      const root = document.getElementById('ownersRoot'); if (!root) return;
      root.innerHTML = `<div class="page-header"><div><h2 class="page-title" style="margin:0">المالكون</h2><p style="margin:4px 0 0;color:var(--cream-4,#a99f8c);font-size:.88rem">أضف مالكًا جديدًا وحدّد بالظبط الميزات المتاحة له. المالكون مخفيون تمامًا عن باقي المستخدمين (الأدمن وغيره).</p></div><div class="flex gap-sm"><button class="btn btn-primary" id="owAdd" type="button">+ مالك جديد</button></div></div><div id="owList"><div style="padding:40px;text-align:center"><div class="spinner"></div></div></div>`;
      $('#owAdd', root).addEventListener('click', () => this.openCreate());
      try { await loadFeatures(); const r = await API.get('/owners'); OWNERS = r.owners; this.renderList(); }
      catch (e) { $('#owList', root).innerHTML = `<div class="ow-note">${esc(e.message || 'تعذر تحميل المالكين')}</div>`; }
    },
    summary(o) {
      if (o.is_root) return 'كل الصلاحيات (محمي)';
      const mods = FEATURES.modules; const full = mods.filter(m => ['view', 'create', 'edit', 'delete'].every(a => o.permissions.modules[m.key][a])).length;
      const off = mods.filter(m => !o.permissions.modules[m.key].view).length; const exOff = FEATURES.extras.filter(e => !o.permissions.extras[e.key]).length;
      return `${full} قسم كامل · ${off} قسم مقفول · ${exOff} ميزة إضافية مقفولة`;
    },
    renderList() {
      const me = user().id, host = $('#owList'); if (!host) return;
      host.innerHTML = `<div class="ow-grid">${OWNERS.map(o => {
        const self = o.id === me, locked = o.is_root && !self;
        return `<div class="ow-card" data-id="${o.id}"><div class="ow-top"><div class="ow-av">${esc((o.full_name || '?').trim().charAt(0))}</div><div><div class="ow-name">${esc(o.full_name)}${self ? ' <small style="opacity:.6">(أنت)</small>' : ''}</div><div class="ow-un">@${esc(o.username)}</div></div></div>
          <div class="ow-badges">${o.is_root ? '<span class="ow-b gold">المالك الأساسي</span>' : ''}<span class="ow-b ${o.is_active ? 'green' : 'red'}">${o.is_active ? 'مفعّل' : 'موقوف'}</span><span class="ow-b">${o.two_factor_enabled ? '🔐 OTP مفعّل' : 'بدون OTP'}</span></div>
          <div class="ow-sum">${esc(this.summary(o))}</div>
          <div class="ow-acts" style="margin-top:12px">${locked || self ? `<span class="ow-sum">${locked ? 'محمي — لا يمكن تعديله' : 'عدّل كلمة المرور والأمان من «صفحتي»'}</span>` : `<button class="btn" data-a="perm" type="button">الصلاحيات</button><button class="btn" data-a="pw" type="button">كلمة المرور</button><button class="btn" data-a="act" type="button">${o.is_active ? 'إيقاف' : 'تفعيل'}</button>`}</div></div>`;
      }).join('')}</div>`;
      host.querySelectorAll('.ow-card [data-a]').forEach(b => b.addEventListener('click', () => {
        const o = OWNERS.find(x => x.id === Number(b.closest('.ow-card').dataset.id)); const a = b.dataset.a;
        if (a === 'perm') this.openPermissions(o); else if (a === 'pw') this.openPassword(o); else this.toggleActive(o);
      }));
    },
    matrixHTML(perms) {
      const mine = user().permissions || null; const iHave = (m, a) => !mine || mine.modules[m][a] !== false; const iHaveX = k => !mine || mine.extras[k] !== false;
      const groups = {}; FEATURES.modules.forEach(m => { (groups[m.group] = groups[m.group] || []).push(m); });
      const head = `<tr><th>القسم</th>${FEATURES.actions.map(a => `<th>${a.label}</th>`).join('')}<th>الكل</th></tr>`;
      const modHTML = Object.keys(groups).map(g => `<div class="ow-grp">${esc(g)}</div><table class="ow-tbl">${head}${groups[g].map(m => `<tr data-m="${m.key}"><td>${esc(m.label)}</td>${FEATURES.actions.map(a => `<td><input type="checkbox" class="ow-ck" data-m="${m.key}" data-a="${a.key}" ${perms.modules[m.key][a.key] ? 'checked' : ''} ${iHave(m.key, a.key) ? '' : 'disabled title="ليست متاحة لحسابك"'}></td>`).join('')}<td><input type="checkbox" class="ow-ck" data-all="${m.key}" ${FEATURES.actions.every(a => perms.modules[m.key][a.key]) ? 'checked' : ''}></td></tr>`).join('')}</table>`).join('');
      const eg = {}; FEATURES.extras.forEach(e => { (eg[e.group] = eg[e.group] || []).push(e); });
      const exHTML = Object.keys(eg).map(g => `<div class="ow-grp">${esc(g)}</div>${eg[g].map(e => `<label class="ow-ex"><input type="checkbox" class="ow-ck" data-x="${e.key}" ${perms.extras[e.key] ? 'checked' : ''} ${iHaveX(e.key) ? '' : 'disabled title="ليست متاحة لحسابك"'}> <span>${esc(e.label)}</span></label>`).join('')}`).join('');
      return `<div class="ow-tools"><button type="button" class="btn" data-preset="all">تفعيل الكل</button><button type="button" class="btn" data-preset="view">قراءة فقط</button><button type="button" class="btn" data-preset="none">إيقاف الكل</button></div><div class="ow-note">«عرض» لازم يكون مفعّل عشان الإضافة/التعديل/الحذف تشتغل. بعض الأقسام بتقرأ بيانات أقسام تانية للتشغيل (مثلًا الفواتير بتقرأ المنتجات والعملاء) من غير ما تفتح لها صفحاتها.</div>${modHTML}<div class="ow-grp" style="margin-top:26px;font-size:1.05rem">ميزات إضافية</div>${exHTML}`;
    },
    bindMatrix(root) {
      const ck = (sel) => root.querySelectorAll(sel);
      const sync = (m) => { const row = root.querySelector(`tr[data-m="${m}"]`); const all = row.querySelector('[data-all]'); all.checked = [...row.querySelectorAll('[data-a]')].every(c => c.checked || c.disabled); };
      root.addEventListener('change', e => {
        const t = e.target; if (!t.classList.contains('ow-ck')) return;
        if (t.dataset.all) { root.querySelectorAll(`[data-m="${t.dataset.all}"][data-a]`).forEach(c => { if (!c.disabled) c.checked = t.checked; }); }
        else if (t.dataset.a) {
          const m = t.dataset.m, view = root.querySelector(`[data-m="${m}"][data-a="view"]`);
          if (t.dataset.a !== 'view' && t.checked && !view.disabled) view.checked = true;
          if (t.dataset.a === 'view' && !t.checked) root.querySelectorAll(`[data-m="${m}"][data-a]`).forEach(c => { c.checked = false; });
          sync(m);
        }
      });
      root.addEventListener('click', e => {
        const b = e.target.closest('[data-preset]'); if (!b) return; const p = b.dataset.preset;
        ck('[data-a]').forEach(c => { if (c.disabled) return; c.checked = p === 'all' || (p === 'view' && c.dataset.a === 'view'); });
        ck('[data-x]').forEach(c => { if (!c.disabled && p !== 'view') c.checked = p === 'all'; });
        FEATURES.modules.forEach(m => sync(m.key));
      });
    },
    readMatrix(root) {
      const modules = {}, extras = {};
      FEATURES.modules.forEach(m => { modules[m.key] = {}; FEATURES.actions.forEach(a => { const c = root.querySelector(`[data-m="${m.key}"][data-a="${a.key}"]`); modules[m.key][a.key] = !!(c && c.checked); }); });
      FEATURES.extras.forEach(e => { const c = root.querySelector(`[data-x="${e.key}"]`); extras[e.key] = !!(c && c.checked); });
      return { modules, extras };
    },
    openCreate() {
      const full = { modules: {}, extras: {} }; FEATURES.modules.forEach(m => { full.modules[m.key] = { view: true, create: true, edit: true, delete: true }; }); FEATURES.extras.forEach(e => { full.extras[e.key] = true; });
      const pw = genPassword();
      const ov = modal('إضافة مالك جديد', `<div class="ow-f"><label>الاسم الكامل</label><input class="ow-in" id="ocName" maxlength="100" placeholder="مثال: عمر"></div><div class="ow-f"><label>اسم المستخدم (إنجليزي بدون مسافات)</label><input class="ow-in" id="ocUser" dir="ltr" autocapitalize="off" autocomplete="off" maxlength="32" placeholder="omar"></div><div class="ow-f"><label>كلمة المرور المؤقتة (8 حروف على الأقل)</label><div class="ow-row"><input class="ow-in" id="ocPass" dir="ltr" value="${esc(pw)}" autocomplete="new-password"><button type="button" class="btn" id="ocGen">توليد</button></div></div><div class="ow-note">المالك الجديد بيبدأ <b>بكل الميزات</b> وبدون رمز OTP (يقدر يفعّله من «صفحتي»). غيّر الصلاحيات من الأسفل لو عايز تقيّده.</div><details><summary style="cursor:pointer;font-weight:800;margin-bottom:10px">تخصيص الصلاحيات</summary><div id="ocMatrix">${this.matrixHTML(full)}</div></details>`, `<button class="btn" type="button" id="ocCancel">إلغاء</button><button class="btn btn-primary" type="button" id="ocSave">إنشاء المالك</button>`);
      this.bindMatrix($('#ocMatrix', ov));
      $('#ocGen', ov).addEventListener('click', () => { $('#ocPass', ov).value = genPassword(); });
      $('#ocCancel', ov).addEventListener('click', ov.close);
      $('#ocSave', ov).addEventListener('click', async (e) => {
        const btn = e.currentTarget; btn.disabled = true;
        try {
          const r = await API.post('/owners', { full_name: $('#ocName', ov).value, username: $('#ocUser', ov).value, password: $('#ocPass', ov).value, permissions: this.readMatrix($('#ocMatrix', ov)) });
          notify(`تم إنشاء المالك ${r.owner.full_name}. كلمة المرور المؤقتة: ${$('#ocPass', ov).value} (سلّمها له وهو يغيّرها)`, 'success'); ov.close(); this.render();
        } catch (err) { notify(err.message || 'تعذر إنشاء المالك', 'danger'); btn.disabled = false; }
      });
      setTimeout(() => $('#ocName', ov).focus(), 50);
    },
    openPermissions(o) {
      const ov = modal(`صلاحيات ${o.full_name}`, `<div id="opMatrix">${this.matrixHTML(o.permissions)}</div>`, `<button class="btn" type="button" id="opCancel">إلغاء</button><button class="btn btn-primary" type="button" id="opSave">حفظ الصلاحيات</button>`);
      this.bindMatrix($('#opMatrix', ov));
      $('#opCancel', ov).addEventListener('click', ov.close);
      $('#opSave', ov).addEventListener('click', async (e) => {
        const btn = e.currentTarget; btn.disabled = true;
        try { await API.req('PUT', `/owners/${o.id}/permissions`, { permissions: this.readMatrix($('#opMatrix', ov)) }); notify('تم حفظ الصلاحيات — بتسري فورًا', 'success'); ov.close(); this.render(); }
        catch (err) { notify(err.message || 'تعذر الحفظ', 'danger'); btn.disabled = false; }
      });
    },
    openPassword(o) {
      const ov = modal(`كلمة مرور ${o.full_name}`, `<div class="ow-note">هتتقفل كل جلساته المفتوحة ويدخل بالكلمة الجديدة.</div><div class="ow-f"><label>كلمة المرور الجديدة (8 على الأقل)</label><div class="ow-row"><input class="ow-in" id="opwPass" dir="ltr" value="${esc(genPassword())}" autocomplete="new-password"><button class="btn" type="button" id="opwGen">توليد</button></div></div>`, `<button class="btn" type="button" id="opwCancel">إلغاء</button><button class="btn btn-primary" type="button" id="opwSave">تغيير</button>`, { small: true });
      $('#opwGen', ov).addEventListener('click', () => { $('#opwPass', ov).value = genPassword(); });
      $('#opwCancel', ov).addEventListener('click', ov.close);
      $('#opwSave', ov).addEventListener('click', async (e) => {
        const btn = e.currentTarget; btn.disabled = true;
        try { await API.post(`/owners/${o.id}/reset-password`, { password: $('#opwPass', ov).value }); notify(`تم تغيير كلمة المرور إلى: ${$('#opwPass', ov).value}`, 'success'); ov.close(); }
        catch (err) { notify(err.message || 'تعذر التغيير', 'danger'); btn.disabled = false; }
      });
    },
    async toggleActive(o) {
      if (!confirm(o.is_active ? `إيقاف حساب ${o.full_name}؟ هتتقفل جلساته فورًا ولن يستطيع الدخول.` : `تفعيل حساب ${o.full_name}؟`)) return;
      try { await API.req('PUT', `/owners/${o.id}`, { is_active: !o.is_active }); notify('تم'); this.render(); } catch (e) { notify(e.message || 'تعذر التنفيذ', 'danger'); }
    },
  };
  window.OwnersPage = OwnersPage;

  /* ───────────── 3) كارت الأمان في "صفحتي" ───────────── */
  const OwnerSecurity = {
    async mountCard(host) {
      if (!host || host.__osc) return; host.__osc = true; injectCss();
      host.innerHTML = `<section class="owner-feature-card osc"><h4>🔐 أمان الحساب</h4>
        <div class="osc-sec" id="oscTwo"><div class="owner-small">جارٍ التحميل…</div></div>
        <div class="osc-sec"><strong>تغيير كلمة المرور</strong><p class="osc-p">8 حروف/أرقام على الأقل. بعد التغيير بتتقفل باقي الأجهزة المسجّلة.</p>
          <div class="osc-row"><input class="osc-in" id="oscCur" type="password" autocomplete="current-password" placeholder="كلمة المرور الحالية"><input class="osc-in" id="oscNew" type="password" autocomplete="new-password" placeholder="كلمة المرور الجديدة"><input class="osc-in" id="oscNew2" type="password" autocomplete="new-password" placeholder="تأكيد الجديدة"></div>
          <div class="osc-row" style="margin-top:10px"><button class="osc-btn primary" type="button" id="oscPw">تغيير كلمة المرور</button></div></div></section>`;
      const $$ = s => host.querySelector(s);
      $$('#oscPw').addEventListener('click', async (e) => {
        const cur = $$('#oscCur').value, n1 = $$('#oscNew').value, n2 = $$('#oscNew2').value;
        if (n1.length < 8) return notify('كلمة المرور الجديدة 8 حروف/أرقام على الأقل', 'warning');
        if (n1 !== n2) return notify('تأكيد كلمة المرور غير مطابق', 'warning');
        const btn = e.currentTarget; btn.disabled = true;
        try { await API.post('/auth/change-password', { current_password: cur, new_password: n1 }); notify('تم تغيير كلمة المرور ✨'); $$('#oscCur').value = $$('#oscNew').value = $$('#oscNew2').value = ''; }
        catch (err) { notify(err.message || 'تعذر التغيير', 'danger'); } finally { btn.disabled = false; }
      });
      const two = $$('#oscTwo');
      const renderTwo = async () => {
        let st; try { st = await API.get('/owners/me/2fa'); } catch (e) { two.innerHTML = `<div class="owner-small">${esc(e.message)}</div>`; return; }
        if (st.enabled) {
          two.innerHTML = `<strong>المصادقة الثنائية</strong> <span class="osc-st on">مفعّلة</span><p class="osc-p">عند كل تسجيل دخول بنبعت رمز من 6 أرقام على <b dir="ltr">${esc(st.email || 'البريد المسجّل')}</b>${st.using_default_email ? ' (بريد النظام الافتراضي)' : ''}.</p><div class="osc-row"><input class="osc-in" id="oscOffPw" type="password" autocomplete="current-password" placeholder="كلمة المرور لإيقافها"><button class="osc-btn danger" type="button" id="oscOff">إيقاف المصادقة الثنائية</button></div>`;
          $$('#oscOff').addEventListener('click', async (e) => { const btn = e.currentTarget; btn.disabled = true; try { await API.post('/owners/me/2fa/disable', { password: $$('#oscOffPw').value }); notify('تم إيقاف المصادقة الثنائية'); renderTwo(); } catch (err) { notify(err.message || 'تعذر الإيقاف', 'danger'); btn.disabled = false; } });
        } else {
          two.innerHTML = `<strong>المصادقة الثنائية</strong> <span class="osc-st">غير مفعّلة</span><p class="osc-p">فعّلها لحماية حسابك: بعد الباسورد هنبعت رمز من 6 أرقام على بريدك الإلكتروني لازم تكتبه عشان تدخل. محتاج بريد إلكتروني بتفتحه فعلًا.</p><div class="osc-row"><input class="osc-in" id="oscMail" type="email" dir="ltr" autocomplete="email" placeholder="you@example.com"><button class="osc-btn primary" type="button" id="oscSend">إرسال رمز التحقق</button></div><div id="oscCodeBox" style="display:none;margin-top:10px"><p class="osc-p" id="oscSentTo"></p><div class="osc-row"><input class="osc-in" id="oscCode" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="الرمز (6 أرقام)"><button class="osc-btn primary" type="button" id="oscConfirm">تأكيد وتفعيل</button></div></div>`;
          let cool = 0;
          $$('#oscSend').addEventListener('click', async (e) => {
            const btn = e.currentTarget; btn.disabled = true;
            try { const r = await API.post('/owners/me/2fa/start', { email: $$('#oscMail').value }); $$('#oscCodeBox').style.display = 'block'; $$('#oscSentTo').textContent = `تم إرسال الرمز إلى ${r.sent_to} (صالح 10 دقايق).`; $$('#oscCode').focus(); cool = 60; const t = setInterval(() => { cool--; btn.textContent = cool > 0 ? `إعادة الإرسال (${cool})` : 'إعادة إرسال الرمز'; if (cool <= 0) { clearInterval(t); btn.disabled = false; } }, 1000); }
            catch (err) { notify(err.message || 'تعذر إرسال الرمز', 'danger'); btn.disabled = false; }
          });
          $$('#oscConfirm').addEventListener('click', async (e) => { const btn = e.currentTarget; btn.disabled = true; try { await API.post('/owners/me/2fa/confirm', { code: $$('#oscCode').value }); notify('تم تفعيل المصادقة الثنائية 🔐'); renderTwo(); } catch (err) { notify(err.message || 'الرمز غير صحيح', 'danger'); btn.disabled = false; } });
        }
      };
      renderTwo();
    },
  };
  window.OwnerSecurity = OwnerSecurity;

  /* ───────────── تشغيل ───────────── */
  function boot() {
    installNavApply(); installNavigateGuard(); quietBootToasts();
    if (OwnerPerms.isOwner()) {
      lastPermsJson = permsOf() ? JSON.stringify(permsOf()) : null;
      if (!permsOf()) refreshPerms(); else applyNavGates();
      setTimeout(() => { try { if (state.currentPage) { if (!OwnerPerms.canPage(state.currentPage)) { const fb = OwnerPerms.firstAllowedPage(); if (fb) navigate(fb); } else { watchPage(state.currentPage); if (state.currentPage === 'owners') OwnersPage.render(); } } } catch (_) {} }, 600);
      setInterval(refreshPerms, 120000);
      document.addEventListener('visibilitychange', () => { if (!document.hidden) refreshPerms(); });
    }
  }
  const wrapInit = () => { if (typeof window.initApp !== 'function' || window.initApp.__owp) return; const o = window.initApp; window.initApp = function () { const r = o.apply(this, arguments); setTimeout(boot, 0); return r; }; window.initApp.__owp = true; };
  wrapInit();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
