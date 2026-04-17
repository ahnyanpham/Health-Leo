// ============ FOOD LIBRARY (loaded from API) ============
// Replaces old hardcoded FOOD_CATEGORIES — now server-driven with override support
let _foodLibItems = [];       // merged list from GET /api/food-library
let _foodLibCats = {};        // {catId: label} from API categories
let _foodLibByCat = {};       // {catId: [items...]} grouped for rendering
let _foodLibLoaded = false;
let FOOD_DB = [];             // flattened for backward-compat search (meal modal autocomplete)

async function loadFoodLibrary() {
  try {
    const data = await API.get('/food-library');
    _foodLibItems = data.items || [];
    _foodLibCats = data.categories || {};
    // Group items by category
    _foodLibByCat = {};
    for (const catId in _foodLibCats) _foodLibByCat[catId] = [];
    _foodLibItems.forEach(item => {
      if (!_foodLibByCat[item.category]) _foodLibByCat[item.category] = [];
      _foodLibByCat[item.category].push(item);
    });
    // Rebuild flat search DB
    FOOD_DB = _foodLibItems.map(f => ({n: f.name, c: f.cal, p: f.protein}));
    _foodLibLoaded = true;
  } catch(e) {
    console.warn('[food-library] load failed', e);
  }
}

// ---- Bulk import/export (admin only) ----
async function foodLibExportCSV() {
  try {
    const res = await API.get('/food-library/export');
    if (res.error) throw new Error(res.error);
    const items = res.items || [];
    const header = 'category,name,cal,protein,carb,fat,fiber,unit';
    const rows = items.map(i =>
      [i.category, `"${(i.name||'').replace(/"/g,'""')}"`, i.cal, i.protein, i.carb, i.fat, i.fiber, i.unit].join(',')
    );
    const csv = header + '\n' + rows.join('\n');
    const blob = new Blob(['\uFEFF' + csv], {type: 'text/csv;charset=utf-8'});
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'food_library_export.csv';
    a.click();
    URL.revokeObjectURL(a.href);
  } catch(e) {
    await uxNotify({title: 'Lỗi export', message: e.message, type: 'error'});
  }
}

async function foodLibImportCSV() {
  const inp = document.createElement('input');
  inp.type = 'file';
  inp.accept = '.csv,.json';
  inp.onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const text = await file.text();
    let items = [];

    if (file.name.endsWith('.json')) {
      try {
        const parsed = JSON.parse(text);
        items = Array.isArray(parsed) ? parsed : (parsed.items || []);
      } catch(err) {
        await uxNotify({title: 'Lỗi', message: 'File JSON không hợp lệ', type: 'error'});
        return;
      }
    } else {
      // Parse CSV
      const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
      if (lines.length < 2) { await uxNotify({title: 'Lỗi', message: 'CSV rỗng', type: 'error'}); return; }
      const hdr = lines[0].toLowerCase().split(',').map(h => h.trim());
      const nameIdx = hdr.indexOf('name');
      const catIdx = hdr.indexOf('category');
      if (nameIdx < 0 || catIdx < 0) { await uxNotify({title: 'Lỗi', message: 'CSV cần cột "name" và "category"', type: 'error'}); return; }
      for (let i = 1; i < lines.length; i++) {
        const cols = _parseCSVLine(lines[i]);
        if (cols.length <= Math.max(nameIdx, catIdx)) continue;
        items.push({
          name: cols[nameIdx],
          category: cols[catIdx],
          cal: parseFloat(cols[hdr.indexOf('cal')] || 0) || 0,
          protein: parseFloat(cols[hdr.indexOf('protein')] || 0) || 0,
          carb: parseFloat(cols[hdr.indexOf('carb')] || 0) || 0,
          fat: parseFloat(cols[hdr.indexOf('fat')] || 0) || 0,
          fiber: parseFloat(cols[hdr.indexOf('fiber')] || 0) || 0,
          unit: cols[hdr.indexOf('unit')] || '100g',
        });
      }
    }

    if (!items.length) { await uxNotify({title: 'Lỗi', message: 'Không tìm thấy món nào', type: 'error'}); return; }
    const ok = await uxConfirm({title: 'Import thực phẩm', message: `Tìm thấy <strong>${items.length} món</strong>. Import vào hệ thống?`, confirmLabel: `Import ${items.length} món`});
    if (!ok) return;

    try {
      const res = await API.post('/food-library/bulk-import', {items});
      if (res.error) throw new Error(res.error);
      await uxNotify({title: 'Import thành công', message: `Đã thêm ${res.added} món, bỏ qua ${res.skipped} trùng.`, type: 'success'});
      await loadFoodLibrary();
      renderFoodCats();
    } catch(e) {
      await uxNotify({title: 'Lỗi import', message: e.message, type: 'error'});
    }
  };
  inp.click();
}

function _parseCSVLine(line) {
  const result = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i+1] === '"') { current += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else current += ch;
    } else {
      if (ch === '"') inQuotes = true;
      else if (ch === ',') { result.push(current.trim()); current = ''; }
      else current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

const PLANNED_MENU = [
  {d:"Thứ 2",s:"2 trứng ốp + ½ khoai lang + rau bina + hạt chia",t:"Thịt + rau xào (tự do, không cơm)",o:"Đậu hũ sốt cà + rau cải bó xôi + 1 trứng + sữa chua"},
  {d:"Thứ 3",s:"Cháo yến mạch mặn + ức gà xé + hạt lanh",t:"Cá + rau xào (không cơm)",o:"Ức gà luộc + canh rau đay + sữa chua"},
  {d:"Thứ 4",s:"2 trứng luộc + đậu hũ + rau mồng tơi + ½ khoai lang",t:"Tôm/đậu hũ + rau (không cơm)",o:"Cá nục hấp + bông cải xanh + sữa chua"},
  {d:"Thứ 5",s:"Trứng tráng rau bina + nấm + bánh mì đen",t:"Thịt bò + rau (không cơm)",o:"Đậu hũ chiên + canh mồng tơi + sữa chua"},
  {d:"Thứ 6",s:"Yến mạch mặn + cá nục + rau đay + hạt chia",t:"Gà + rau (không cơm)",o:"2 trứng luộc + salad dầu olive + sữa chua"},
  {d:"Thứ 7",s:"2 trứng luộc + đậu đen + rau cải bó xôi",t:"Cá rô phi + rau (không cơm)",o:"Cá kho nghệ + rau lang + sữa chua"},
  {d:"CN",s:"Cháo yến mạch mặn + thịt bằm + trứng",t:"Lẩu/canh nhiều rau",o:"Súp gà rau củ + sữa chua"},
];
const PLANNED_EX = [
  "Kháng lực toàn thân nhẹ-vừa (40 phút)",
  "Yoga 40 phút (xoắn người chống táo bón)",
  "Đi bộ nhanh ngoài trời 45 phút",
  "Kháng lực thân dưới + core (40 phút)",
  "Yoga / thở sâu 30 phút",
  "Đi bộ dài 60 phút hoặc đạp xe nhẹ",
  "Nghỉ hoàn toàn hoặc đi bộ thư giãn 20 phút",
];
const EX_DB = [
  {n:"Đi bộ nhanh",c:4},{n:"Đi bộ thường",c:3},
  {n:"Chạy bộ",c:8},{n:"Đạp xe",c:6},
  {n:"Yoga",c:3},{n:"Pilates",c:4},
  {n:"Tập kháng lực (tạ nhẹ)",c:5},{n:"HIIT",c:10},
  {n:"Bơi",c:7},{n:"Aerobic",c:6},
  {n:"Plank/core",c:4},{n:"Cardio nhẹ",c:5},
];

// ============ API ============
const API = {
  async get(p) { const r = await fetch('/api' + p); return r.json(); },
  async post(p, d) { const r = await fetch('/api' + p, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(d)}); return r.json(); },
  async patch(p, d) { const r = await fetch('/api' + p, {method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(d)}); return r.json(); },
  async del(p) { const r = await fetch('/api' + p, {method:'DELETE'}); return r.json(); },
  async delete(p) { const r = await fetch('/api' + p, {method:'DELETE'}); return r.json(); },
  async upload(file) {
    const fd = new FormData(); fd.append('image', file);
    const r = await fetch('/api/upload', {method:'POST', body:fd});
    return r.json();
  }
};

// ============ STATE ============
let currentDate = new Date();
let viewYear = currentDate.getFullYear();
let viewMonth = currentDate.getMonth();
let modalDate = null;
let profile = { weight: null, goal: null, height: null, age: null, tdee: 1500 };
const charts = {};

// Date range picker state
let dateRange = { days: 30, start: null, end: null };
let miniCalDate = new Date();

function ymd(d) {
  return d.getFullYear() + "-" + String(d.getMonth()+1).padStart(2,"0") + "-" + String(d.getDate()).padStart(2,"0");
}
function parseYmd(s) { const [y,m,d] = s.split("-").map(Number); return new Date(y, m-1, d); }

// ============ INIT ============
async function init() {
  profile = {...profile, ...(await API.get('/profile'))};

  const mSel = document.getElementById("cal-month");
  const ySel = document.getElementById("cal-year");
  const months = ["Tháng 1","Tháng 2","Tháng 3","Tháng 4","Tháng 5","Tháng 6","Tháng 7","Tháng 8","Tháng 9","Tháng 10","Tháng 11","Tháng 12"];
  months.forEach((m,i)=>{const o=document.createElement("option");o.value=i;o.textContent=m;mSel.appendChild(o);});
  for (let y = currentDate.getFullYear() - 1; y <= currentDate.getFullYear() + 9; y++) {
    const o = document.createElement("option"); o.value = y; o.textContent = y; ySel.appendChild(o);
  }
  mSel.value = viewMonth; ySel.value = viewYear;
  mSel.onchange = () => { viewMonth = +mSel.value; renderCalendar(); };
  ySel.onchange = () => { viewYear = +ySel.value; renderCalendar(); };

  document.querySelectorAll(".nav-item").forEach(el => {
    el.onclick = () => {
      document.querySelectorAll(".nav-item").forEach(n => n.classList.remove("active"));
      el.classList.add("active");
      const v = el.dataset.view;
      document.querySelectorAll(".view").forEach(view => view.classList.remove("active"));
      document.getElementById("view-" + v).classList.add("active");
      document.getElementById("view-title").textContent = el.textContent.trim();
      if (v === "calendar") renderCalendar();
      if (v === "dashboard") { renderDashboard(); renderQuota(); setTimeout(resizeCharts, 100); }
      if (v === "menu") renderMenu();
      if (v === "gym") loadExLib();
      if (v === "cycle") renderCycleView();
      if (v === "settings") loadSettings();
      if (v === "chat") {
        loadChatSessions();
        setupChatDragDrop();
        setTimeout(() => document.getElementById('chat-input')?.focus(), 50);
      }
      if (v === "admin") loadAdmin();
    };
  });

  window.addEventListener('resize', resizeCharts);
  updateNow(); setInterval(updateNow, 1000);

  // Restore sidebar collapsed state (default: collapsed/closed)
  if (localStorage.getItem('sidebar_collapsed') !== '0') {
    document.getElementById('sidebar').classList.add('collapsed');
  }

  // Load current user info for avatar/menu
  try {
    const authData = await API.get('/auth/me');
    if (authData && authData.user) {
      _currentUser = authData.user;
      renderUserAvatar(_currentUser);
      // Show admin nav if user is admin
      if (_currentUser.role === 'admin') {
        document.querySelectorAll('.nav-admin-only').forEach(el => el.style.display = '');
      }
      // Show cycle nav if user is female
      updateCycleNavVisibility();
    }
  } catch(e) { /* ignore */ }

  // Pre-load food library for meal autocomplete (FOOD_DB)
  loadFoodLibrary();

  // Fix chat file input to accept all image formats including HEIC
  const chatFileInput = document.getElementById('chat-file-input');
  if (chatFileInput) chatFileInput.accept = 'image/*';

  // Date picker setup
  setupDatePicker();
  updateDateLabel();

  // Quota chart range buttons
  setupQuotaTsButtons();

  renderCalendar();
  renderDashboard();
  renderQuota();
  // Auto-refresh quota every 15 seconds (countdown updates every 1s separately)
  setInterval(renderQuota, 15000);
  renderMenu();
}

// ============ SIDEBAR TOGGLE ============
function toggleSidebar() {
  const sb = document.getElementById('sidebar');
  const overlay = document.getElementById('sidebar-overlay');
  const isCollapsed = sb.classList.contains('collapsed');
  if (isCollapsed) {
    sb.classList.remove('collapsed');
    overlay.classList.add('show');
    localStorage.setItem('sidebar_collapsed', '0');
  } else {
    sb.classList.add('collapsed');
    overlay.classList.remove('show');
    localStorage.setItem('sidebar_collapsed', '1');
  }
  setTimeout(resizeCharts, 280);
}
function closeSidebar() {
  const sb = document.getElementById('sidebar');
  const overlay = document.getElementById('sidebar-overlay');
  sb.classList.add('collapsed');
  overlay.classList.remove('show');
  localStorage.setItem('sidebar_collapsed', '1');
  setTimeout(resizeCharts, 280);
}

// ============ USER MENU ============
const AVATAR_COLORS = {
  A:'#E53935',B:'#D81B60',C:'#8E24AA',D:'#5E35B1',E:'#3949AB',
  F:'#1E88E5',G:'#039BE5',H:'#00ACC1',I:'#00897B',J:'#43A047',
  K:'#7CB342',L:'#F9A825',M:'#FB8C00',N:'#E53935',O:'#6D4C41',
  P:'#546E7A',Q:'#00897B',R:'#1E88E5',S:'#8E24AA',T:'#D81B60',
  U:'#43A047',V:'#F9A825',W:'#FB8C00',X:'#5E35B1',Y:'#3949AB',Z:'#039BE5'
};
function getAvatarColor(name) {
  const ch = (name || 'U').trim()[0].toUpperCase();
  return AVATAR_COLORS[ch] || '#6b7280';
}
function getInitials(name) {
  if (!name) return '?';
  const parts = name.trim().split(/\s+/);
  if (parts.length >= 2) return (parts[0][0] + parts[parts.length-1][0]).toUpperCase();
  return parts[0][0].toUpperCase();
}
function renderUserAvatar(user) {
  if (!user) return;
  const name = user.full_name || user.username || '?';
  const color = getAvatarColor(name);
  const initials = getInitials(name);
  // Sidebar avatar icon
  const icon = document.getElementById('user-avatar-icon');
  if (icon) {
    if (user.avatar) {
      icon.style.backgroundImage = `url('/avatars/${user.avatar}')`;
      icon.style.backgroundSize = 'cover';
      icon.textContent = '';
    } else {
      icon.style.background = color;
      icon.style.backgroundImage = '';
      icon.textContent = initials;
      icon.style.color = 'white';
    }
  }
  // Sidebar name/email
  const dn = document.getElementById('user-display-name');
  const de = document.getElementById('user-display-email');
  if (dn) dn.textContent = user.full_name || user.username || '—';
  if (de) de.textContent = user.email || '';
  // Popup header email
  const ph = document.getElementById('popup-email-header');
  if (ph) ph.textContent = user.email || user.username || '';
}

let _userPopupOpen = false;
function toggleUserPopup(e) {
  if (e) e.stopPropagation();
  const popup = document.getElementById('user-popup');
  _userPopupOpen = !_userPopupOpen;
  popup.classList.toggle('show', _userPopupOpen);
  // hide lang submenu
  const ls = document.getElementById('lang-submenu');
  if (ls) ls.classList.remove('show');
}
function closeUserPopup() {
  _userPopupOpen = false;
  const popup = document.getElementById('user-popup');
  if (popup) popup.classList.remove('show');
  const ls = document.getElementById('lang-submenu');
  if (ls) ls.classList.remove('show');
}

let _langHideTimer = null;
function showLangSubmenu() {
  clearTimeout(_langHideTimer);
  document.getElementById('lang-submenu').classList.add('show');
}
function hideLangSubmenuDelayed() {
  _langHideTimer = setTimeout(() => {
    const ls = document.getElementById('lang-submenu');
    if (ls) ls.classList.remove('show');
  }, 200);
}
function cancelHideLang() { clearTimeout(_langHideTimer); }

// ============ THEME ============
function setTheme(mode) {
  localStorage.setItem('theme', mode);
  const actual = mode === 'system'
    ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
    : mode;
  document.documentElement.setAttribute('data-theme', actual);
  document.querySelectorAll('[data-theme-opt]').forEach(el =>
    el.classList.toggle('active', el.dataset.themeOpt === mode));
  if (typeof resizeCharts === 'function') setTimeout(resizeCharts, 50);
}
if (window.matchMedia) {
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (localStorage.getItem('theme') === 'system') setTheme('system');
  });
}

// ============ I18N ============
const I18N = {
  vi: {'nav.dashboard':'Dashboard','nav.calendar':'Lịch','nav.menu':'Thực đơn','nav.settings':'Cài đặt',
       'settings.title':'Cài đặt','settings.general':'Chung','settings.profile':'Hồ sơ','settings.data':'Dữ liệu','settings.about':'Về ứng dụng',
       'settings.theme':'Giao diện','settings.language':'Ngôn ngữ','settings.language.desc':'Ngôn ngữ hiển thị trong toàn bộ ứng dụng',
       'theme.light':'Sáng','theme.dark':'Tối','theme.system':'Hệ thống',
       'profile.displayName':'Tên hiển thị','profile.save':'Lưu thay đổi','cancel':'Hủy','settings.account':'Tài khoản',
       'profile.password':'Mật khẩu','profile.currentPassword':'Mật khẩu hiện tại','profile.newPassword':'Mật khẩu mới',
       'profile.confirmPassword':'Xác nhận mật khẩu mới','profile.changePassword':'Đổi mật khẩu',
       'data.management':'Quản lý dữ liệu','data.export':'Xuất dữ liệu','data.export.desc':'Tải xuống toàn bộ dữ liệu sức khỏe của bạn (JSON)',
       'data.download':'Tải xuống','data.cache':'Bộ nhớ đệm','data.cache.desc':'Xóa dữ liệu lưu trữ cục bộ trên trình duyệt','data.clear':'Xóa bộ nhớ',
       'about.app':'Về ứng dụng','about.desc':'Ứng dụng theo dõi sức khỏe, cân nặng, calo và macro cá nhân.','about.builtWith':'Xây dựng bằng ECharts, Gemini API và rất nhiều ☕.',
       'kpi.weight':'Cân hiện tại','kpi.goal':'Mục tiêu','kpi.caloIn':'Calo nạp hôm nay','kpi.caloOut':'Calo đốt hôm nay',
       'kpi.noData':'Chưa có dữ liệu','kpi.toReach':'Cần đạt',
       'chart.weightTrend':'Xu hướng cân nặng (30 ngày)','chart.macro':'Macro hôm nay','chart.calInOut':'Calo nạp vs đốt (14 ngày)',
       'chart.weightLog':'Cập nhật cân hôm nay','chart.topFoods':'Top món ăn (30 ngày)','chart.compliance':'Mức tuân thủ TDEE (30 ngày)',
       'btn.save':'Lưu','user.logout':'Đăng xuất',
       'date.absolute':'Tuyệt đối','date.relative':'Tương đối','date.today':'Hôm nay','date.from':'Từ ngày','date.to':'Đến ngày',
       'date.hint':'Click 2 ngày trên lịch để chọn nhanh khoảng thời gian.','date.apply':'Áp dụng',
       'date.todayOnly':'Chỉ hôm nay','date.todayDesc':'Hiển thị dữ liệu của ngày hiện tại',
       'date.last7':'7 ngày qua','date.last14':'14 ngày qua','date.last30':'30 ngày qua','date.last60':'60 ngày qua',
       'date.last90':'90 ngày qua','date.last180':'180 ngày qua','date.last365':'1 năm qua','date.last730':'2 năm qua',
       'cal.today':'Hôm nay','cal.eaten':'Đã ăn','cal.exercised':'Đã tập','cal.weighed':'Cân'},
  en: {'nav.dashboard':'Dashboard','nav.calendar':'Calendar','nav.menu':'Menu','nav.settings':'Settings',
       'settings.title':'Settings','settings.general':'General','settings.profile':'Profile','settings.data':'Data','settings.about':'About',
       'settings.theme':'Theme','settings.language':'Language','settings.language.desc':'Display language across the app',
       'theme.light':'Light','theme.dark':'Dark','theme.system':'System',
       'profile.displayName':'Display name','profile.save':'Save changes','cancel':'Cancel','settings.account':'Account',
       'profile.password':'Password','profile.currentPassword':'Current password','profile.newPassword':'New password',
       'profile.confirmPassword':'Confirm new password','profile.changePassword':'Change password',
       'data.management':'Data management','data.export':'Export data','data.export.desc':'Download all your health data (JSON)',
       'data.download':'Download','data.cache':'Local cache','data.cache.desc':'Clear locally stored browser data','data.clear':'Clear cache',
       'about.app':'About','about.desc':'A personal health, weight, calorie and macro tracker.','about.builtWith':'Built with ECharts, Gemini API and lots of ☕.',
       'kpi.weight':'Current weight','kpi.goal':'Goal','kpi.caloIn':'Calories in today','kpi.caloOut':'Calories burned today',
       'kpi.noData':'No data yet','kpi.toReach':'Target',
       'chart.weightTrend':'Weight trend (30 days)','chart.macro':"Today's macros",'chart.calInOut':'Calories in vs out (14 days)',
       'chart.weightLog':"Log today's weight",'chart.topFoods':'Top foods (30 days)','chart.compliance':'TDEE compliance (30 days)',
       'btn.save':'Save','user.logout':'Log out',
       'date.absolute':'Absolute','date.relative':'Relative','date.today':'Today','date.from':'From','date.to':'To',
       'date.hint':'Click two dates on the calendar to pick a range quickly.','date.apply':'Apply',
       'date.todayOnly':'Today only','date.todayDesc':"Show today's data",
       'date.last7':'Last 7 days','date.last14':'Last 14 days','date.last30':'Last 30 days','date.last60':'Last 60 days',
       'date.last90':'Last 90 days','date.last180':'Last 180 days','date.last365':'Last year','date.last730':'Last 2 years',
       'cal.today':'Today','cal.eaten':'Ate','cal.exercised':'Exercised','cal.weighed':'Weight'},
  zh: {'nav.dashboard':'仪表板','nav.calendar':'日历','nav.menu':'菜单','nav.settings':'设置',
       'settings.title':'设置','settings.general':'通用','settings.profile':'个人资料','settings.data':'数据','settings.about':'关于',
       'settings.theme':'主题','settings.language':'语言','settings.language.desc':'整个应用的显示语言',
       'theme.light':'浅色','theme.dark':'深色','theme.system':'系统',
       'profile.displayName':'显示名称','profile.save':'保存更改','cancel':'取消','settings.account':'账户',
       'profile.password':'密码','profile.currentPassword':'当前密码','profile.newPassword':'新密码',
       'profile.confirmPassword':'确认新密码','profile.changePassword':'修改密码',
       'data.management':'数据管理','data.export':'导出数据','data.export.desc':'下载您的所有健康数据 (JSON)',
       'data.download':'下载','data.cache':'本地缓存','data.cache.desc':'清除本地浏览器数据','data.clear':'清除缓存',
       'about.app':'关于','about.desc':'个人健康、体重、卡路里和宏量营养素追踪器。','about.builtWith':'使用 ECharts、Gemini API 和大量 ☕ 构建。',
       'kpi.weight':'当前体重','kpi.goal':'目标','kpi.caloIn':'今日摄入卡路里','kpi.caloOut':'今日消耗卡路里',
       'kpi.noData':'暂无数据','kpi.toReach':'待达成',
       'chart.weightTrend':'体重趋势 (30 天)','chart.macro':'今日宏量营养素','chart.calInOut':'摄入 vs 消耗 (14 天)',
       'chart.weightLog':'今日体重记录','chart.topFoods':'热门食物 (30 天)','chart.compliance':'TDEE 达成率 (30 天)',
       'btn.save':'保存','user.logout':'退出登录',
       'date.absolute':'绝对','date.relative':'相对','date.today':'今天','date.from':'从','date.to':'到',
       'date.hint':'在日历上点击两个日期快速选择范围。','date.apply':'应用',
       'date.todayOnly':'仅今天','date.todayDesc':'显示今天的数据',
       'date.last7':'最近 7 天','date.last14':'最近 14 天','date.last30':'最近 30 天','date.last60':'最近 60 天',
       'date.last90':'最近 90 天','date.last180':'最近 180 天','date.last365':'最近一年','date.last730':'最近两年',
       'cal.today':'今天','cal.eaten':'已吃','cal.exercised':'已运动','cal.weighed':'体重'},
  ja: {'nav.dashboard':'ダッシュボード','nav.calendar':'カレンダー','nav.menu':'メニュー','nav.settings':'設定',
       'settings.title':'設定','settings.general':'一般','settings.profile':'プロフィール','settings.data':'データ','settings.about':'情報',
       'settings.theme':'テーマ','settings.language':'言語','settings.language.desc':'アプリ全体の表示言語',
       'theme.light':'ライト','theme.dark':'ダーク','theme.system':'システム',
       'profile.displayName':'表示名','profile.save':'変更を保存','cancel':'キャンセル','settings.account':'アカウント',
       'profile.password':'パスワード','profile.currentPassword':'現在のパスワード','profile.newPassword':'新しいパスワード',
       'profile.confirmPassword':'新しいパスワードを確認','profile.changePassword':'パスワードを変更',
       'data.management':'データ管理','data.export':'データをエクスポート','data.export.desc':'すべての健康データをダウンロード (JSON)',
       'data.download':'ダウンロード','data.cache':'ローカルキャッシュ','data.cache.desc':'ブラウザに保存されたデータを削除','data.clear':'キャッシュをクリア',
       'about.app':'情報','about.desc':'個人の健康、体重、カロリー、マクロのトラッカー。','about.builtWith':'ECharts、Gemini API、そしてたくさんの ☕ で構築。',
       'kpi.weight':'現在の体重','kpi.goal':'目標','kpi.caloIn':'今日の摂取カロリー','kpi.caloOut':'今日の消費カロリー',
       'kpi.noData':'データなし','kpi.toReach':'目標値',
       'chart.weightTrend':'体重の推移 (30日)','chart.macro':'今日のマクロ','chart.calInOut':'摂取 vs 消費 (14日)',
       'chart.weightLog':'今日の体重を記録','chart.topFoods':'人気の食べ物 (30日)','chart.compliance':'TDEE 達成率 (30日)',
       'btn.save':'保存','user.logout':'ログアウト',
       'date.absolute':'絶対','date.relative':'相対','date.today':'今日','date.from':'開始日','date.to':'終了日',
       'date.hint':'カレンダーで2つの日付をクリックして範囲を素早く選択。','date.apply':'適用',
       'date.todayOnly':'今日のみ','date.todayDesc':'今日のデータを表示',
       'date.last7':'過去7日','date.last14':'過去14日','date.last30':'過去30日','date.last60':'過去60日',
       'date.last90':'過去90日','date.last180':'過去180日','date.last365':'過去1年','date.last730':'過去2年',
       'cal.today':'今日','cal.eaten':'食事','cal.exercised':'運動','cal.weighed':'体重'},
  ko: {'nav.dashboard':'대시보드','nav.calendar':'달력','nav.menu':'메뉴','nav.settings':'설정',
       'settings.title':'설정','settings.general':'일반','settings.profile':'프로필','settings.data':'데이터','settings.about':'정보',
       'settings.theme':'테마','settings.language':'언어','settings.language.desc':'앱 전체 표시 언어',
       'theme.light':'라이트','theme.dark':'다크','theme.system':'시스템',
       'profile.displayName':'표시 이름','profile.save':'변경 사항 저장','cancel':'취소','settings.account':'계정',
       'profile.password':'비밀번호','profile.currentPassword':'현재 비밀번호','profile.newPassword':'새 비밀번호',
       'profile.confirmPassword':'새 비밀번호 확인','profile.changePassword':'비밀번호 변경',
       'data.management':'데이터 관리','data.export':'데이터 내보내기','data.export.desc':'모든 건강 데이터 다운로드 (JSON)',
       'data.download':'다운로드','data.cache':'로컬 캐시','data.cache.desc':'브라우저 로컬 데이터 삭제','data.clear':'캐시 지우기',
       'about.app':'정보','about.desc':'개인 건강, 체중, 칼로리, 매크로 추적기.','about.builtWith':'ECharts, Gemini API 및 많은 ☕로 제작.',
       'kpi.weight':'현재 체중','kpi.goal':'목표','kpi.caloIn':'오늘 섭취 칼로리','kpi.caloOut':'오늘 소모 칼로리',
       'kpi.noData':'데이터 없음','kpi.toReach':'목표치',
       'chart.weightTrend':'체중 추이 (30일)','chart.macro':'오늘의 매크로','chart.calInOut':'섭취 vs 소모 (14일)',
       'chart.weightLog':'오늘 체중 기록','chart.topFoods':'인기 음식 (30일)','chart.compliance':'TDEE 달성률 (30일)',
       'btn.save':'저장','user.logout':'로그아웃',
       'date.absolute':'절대','date.relative':'상대','date.today':'오늘','date.from':'시작일','date.to':'종료일',
       'date.hint':'달력에서 두 날짜를 클릭하여 빠르게 범위 선택.','date.apply':'적용',
       'date.todayOnly':'오늘만','date.todayDesc':'오늘의 데이터 표시',
       'date.last7':'최근 7일','date.last14':'최근 14일','date.last30':'최근 30일','date.last60':'최근 60일',
       'date.last90':'최근 90일','date.last180':'최근 180일','date.last365':'최근 1년','date.last730':'최근 2년',
       'cal.today':'오늘','cal.eaten':'식사','cal.exercised':'운동','cal.weighed':'체중'}
};
const LANG_LABELS = { vi:'Tiếng Việt', en:'English', zh:'中文', ja:'日本語', ko:'한국어' };

function applyI18n(lang) {
  const dict = I18N[lang] || I18N.vi;
  document.querySelectorAll('[data-i18n]').forEach(el => {
    const k = el.getAttribute('data-i18n');
    if (dict[k]) el.textContent = dict[k];
  });
  document.documentElement.setAttribute('lang', lang);
  const lbl = document.getElementById('lang-select-label');
  if (lbl) lbl.textContent = LANG_LABELS[lang] || lang;
  document.querySelectorAll('[data-lang-opt]').forEach(el => {
    const a = el.dataset.langOpt === lang;
    el.classList.toggle('active', a);
    const c = el.querySelector('.check'); if (c) c.style.display = a ? '' : 'none';
  });
}

function setLanguage(code) {
  localStorage.setItem('lang', code);
  applyI18n(code);
  const m = document.getElementById('lang-select-menu');
  if (m) m.classList.remove('show');
  if (typeof closeUserPopup === 'function') closeUserPopup();
}

function toggleLangSelect(e) {
  e.stopPropagation();
  document.getElementById('lang-select-menu').classList.toggle('show');
}
document.addEventListener('click', e => {
  const sel = document.querySelector('.sm-select');
  const menu = document.getElementById('lang-select-menu');
  if (sel && menu && !sel.contains(e.target)) menu.classList.remove('show');
});

async function doLogout() {
  try { await API.post('/auth/logout', {}); } catch(e){}
  _cycLoaded = false;
  _cycleData = { bleedDays: [], dayDetails: {}, bbtData: {}, settings: { lutealPhase: 14, lutealSource: 'default' } };
  // Sweep any user-scoped legacy mirrors so a re-login can't resurrect old data
  try {
    const toRemove = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!k) continue;
      if (k.startsWith('_cycle_') || k === '_weekMenuEdits') {
        toRemove.push(k);
      }
    }
    toRemove.forEach(k => localStorage.removeItem(k));
  } catch(e){}
  _currentUser = null;
  window.location.href = '/login';
}

// Close popup on outside click
document.addEventListener('click', function(e) {
  const userSection = document.getElementById('sidebar-user');
  if (userSection && !userSection.contains(e.target)) closeUserPopup();
});

// ============ SETTINGS MODAL ============
let _currentUser = null;

function openSettings() {
  closeUserPopup();
  const modal = document.getElementById('settings-modal-bg');
  modal.classList.add('show');
  switchSettingsPanel('general');
  // Fill fields
  if (_currentUser) {
    document.getElementById('sm-full-name').value = _currentUser.full_name || '';
    document.getElementById('sm-email').value = _currentUser.email || '';
  }
  // Clear messages
  ['sm-profile-msg','sm-pw-msg'].forEach(id => {
    const el = document.getElementById(id);
    if (el) { el.className = 'sm-msg'; el.textContent = ''; }
  });
  // Clear password fields
  ['sm-pw-current','sm-pw-new','sm-pw-confirm'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
}
function closeSettingsModal() {
  document.getElementById('settings-modal-bg').classList.remove('show');
}
function switchSettingsPanel(name) {
  document.querySelectorAll('.sm-nav-item').forEach(n =>
    n.classList.toggle('active', n.dataset.spanel === name));
  document.querySelectorAll('.sm-panel').forEach(p =>
    p.classList.toggle('active', p.id === 'spanel-' + name));
}
// Legacy alias (kept in case other code calls it)
function switchSettingsTab(tab) {
  if (tab === 'profile' || tab === 'password') switchSettingsPanel('profile');
  else switchSettingsPanel(tab);
}
async function exportUserData() {
  try {
    const data = await API.get('/profile');
    const blob = new Blob([JSON.stringify(data, null, 2)], {type:'application/json'});
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'health-data-' + Date.now() + '.json';
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
  } catch(e) { await uxNotify({title: 'Export thất bại', message: e.message || String(e), type: 'error'}); }
}
async function clearLocalCache() {
  const ok = await uxConfirm({title: 'Xóa cache', message: 'Xóa toàn bộ dữ liệu lưu trữ cục bộ trên trình duyệt?', confirmLabel: 'Xóa', cancelLabel: 'Hủy', danger: true});
  if (!ok) return;
  const lang = localStorage.getItem('lang'), theme = localStorage.getItem('theme');
  localStorage.clear();
  if (lang) localStorage.setItem('lang', lang);
  if (theme) localStorage.setItem('theme', theme);
  location.reload();
}
async function saveProfileSettings() {
  const full_name = document.getElementById('sm-full-name').value.trim();
  const email = document.getElementById('sm-email').value.trim();
  const msg = document.getElementById('sm-profile-msg');
  try {
    const res = await API.patch('/auth/me', {full_name, email});
    if (res.error) { msg.className = 'sm-msg err'; msg.textContent = '✗ ' + res.error; return; }
    msg.className = 'sm-msg ok'; msg.textContent = '✓ Đã lưu thông tin';
    if (_currentUser) { _currentUser.full_name = full_name; _currentUser.email = email; }
    renderUserAvatar(_currentUser);
  } catch(e) { msg.className = 'sm-msg err'; msg.textContent = '✗ Lỗi lưu thông tin'; }
}
async function savePasswordSettings() {
  const cur = document.getElementById('sm-pw-current').value;
  const nw = document.getElementById('sm-pw-new').value;
  const cf = document.getElementById('sm-pw-confirm').value;
  const msg = document.getElementById('sm-pw-msg');
  if (!cur || !nw) { msg.className = 'sm-msg err'; msg.textContent = '✗ Vui lòng điền đầy đủ'; return; }
  if (nw !== cf) { msg.className = 'sm-msg err'; msg.textContent = '✗ Mật khẩu xác nhận không khớp'; return; }
  if (nw.length < 8) { msg.className = 'sm-msg err'; msg.textContent = '✗ Mật khẩu tối thiểu 8 ký tự'; return; }
  try {
    const res = await API.post('/auth/change-password', {old_password: cur, new_password: nw});
    if (res.error) { msg.className = 'sm-msg err'; msg.textContent = '✗ ' + res.error; return; }
    msg.className = 'sm-msg ok'; msg.textContent = '✓ Đã đổi mật khẩu thành công';
    ['sm-pw-current','sm-pw-new','sm-pw-confirm'].forEach(id => document.getElementById(id).value = '');
  } catch(e) { msg.className = 'sm-msg err'; msg.textContent = '✗ Lỗi đổi mật khẩu'; }
}

// Legacy aliases for any old code that might still reference these
function openProfileModal() { openSettings(); }
function closeProfileModal() { closeSettingsModal(); }
function toggleUserMenu(e) { toggleUserPopup(e); }
function closeUserMenu() { closeUserPopup(); }
function setLang(code) { setLanguage(code); }


// ============ DATE RANGE PICKER ============
function setupDatePicker() {
  // Tab switching
  document.querySelectorAll('.date-tab').forEach(t => {
    t.onclick = () => {
      document.querySelectorAll('.date-tab').forEach(x => x.classList.remove('active'));
      document.querySelectorAll('.date-tab-content').forEach(x => x.classList.remove('active'));
      t.classList.add('active');
      document.getElementById('tab-' + t.dataset.tab).classList.add('active');
    };
  });
  // Relative buttons
  document.querySelectorAll('.relative-options button').forEach(b => {
    b.onclick = () => {
      document.querySelectorAll('.relative-options button').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      dateRange = { days: +b.dataset.days, start: null, end: null };
      updateDateLabel();
    };
  });
  // Date input listeners
  const sIn = document.getElementById('date-start');
  const eIn = document.getElementById('date-end');
  if (sIn) sIn.addEventListener('change', e => {
    dateRange.start = e.target.value || null;
    dateRange.days = null;
    updateDateLabel(); renderMiniCal();
  });
  if (eIn) eIn.addEventListener('change', e => {
    dateRange.end = e.target.value || null;
    dateRange.days = null;
    updateDateLabel(); renderMiniCal();
  });
  // Click outside to close
  document.addEventListener('click', e => {
    const wrap = document.querySelector('.date-picker-wrap');
    if (wrap && !wrap.contains(e.target)) {
      document.getElementById('date-popup').classList.remove('show');
    }
  });
}

function toggleDatePopup(e) {
  if (e) e.stopPropagation();
  const popup = document.getElementById('date-popup');
  popup.classList.toggle('show');
  if (popup.classList.contains('show')) renderMiniCal();
}

function renderMiniCal() {
  const y = miniCalDate.getFullYear(), m = miniCalDate.getMonth();
  const months = ['Tháng 1','Tháng 2','Tháng 3','Tháng 4','Tháng 5','Tháng 6','Tháng 7','Tháng 8','Tháng 9','Tháng 10','Tháng 11','Tháng 12'];
  document.getElementById('mini-cal-title').textContent = months[m] + ' ' + y;
  const grid = document.getElementById('mini-cal-days');
  grid.innerHTML = '';
  ['CN','T2','T3','T4','T5','T6','T7'].forEach(n => {
    const el = document.createElement('div');
    el.className = 'h'; el.textContent = n; grid.appendChild(el);
  });
  const first = new Date(y, m, 1);
  const startDow = first.getDay();
  const daysInMonth = new Date(y, m+1, 0).getDate();
  const prevDays = new Date(y, m, 0).getDate();
  const todayStr = ymd(new Date());
  for (let i = startDow - 1; i >= 0; i--) {
    const el = document.createElement('div');
    el.className = 'd other'; el.textContent = prevDays - i;
    grid.appendChild(el);
  }
  for (let i = 1; i <= daysInMonth; i++) {
    const ds = ymd(new Date(y, m, i));
    const el = document.createElement('div');
    el.className = 'd' + (ds === todayStr ? ' today' : '');
    el.textContent = i;
    if (dateRange.start && ds === dateRange.start) el.classList.add('selected');
    if (dateRange.end && ds === dateRange.end) el.classList.add('selected');
    if (dateRange.start && dateRange.end && ds > dateRange.start && ds < dateRange.end) {
      el.classList.add('in-range');
    }
    el.onclick = () => {
      if (!dateRange.start || (dateRange.start && dateRange.end)) {
        dateRange = { days: null, start: ds, end: null };
      } else {
        if (ds < dateRange.start) {
          dateRange.end = dateRange.start;
          dateRange.start = ds;
        } else {
          dateRange.end = ds;
        }
      }
      document.getElementById('date-start').value = dateRange.start || '';
      document.getElementById('date-end').value = dateRange.end || '';
      renderMiniCal();
      updateDateLabel();
    };
    grid.appendChild(el);
  }
}

function miniCalNav(d) {
  miniCalDate.setMonth(miniCalDate.getMonth() + d);
  renderMiniCal();
}

function setNowRange() {
  const t = ymd(new Date());
  dateRange = { days: null, start: t, end: t };
  updateDateLabel();
  applyDateRange();
}

function updateDateLabel() {
  let label, info;
  if (dateRange.start && dateRange.end) {
    if (dateRange.start === dateRange.end) {
      label = dateRange.start;
    } else {
      label = dateRange.start + ' → ' + dateRange.end;
    }
    info = label;
  } else if (dateRange.days != null) {
    label = dateRange.days + ' ngày qua';
    const end = new Date();
    const start = new Date();
    start.setDate(start.getDate() - dateRange.days + 1);
    info = ymd(start) + ' → ' + ymd(end);
  } else {
    label = '—'; info = '—';
  }
  document.getElementById('date-range-label').textContent = label;
  document.getElementById('date-info').textContent = info;
}

function applyDateRange() {
  document.getElementById('date-popup').classList.remove('show');
  renderDashboard();
}

function resizeCharts() {
  Object.values(charts).forEach(c => c && c.resize());
}

function updateNow() {
  const d = new Date();
  const days = ["Chủ nhật","Thứ 2","Thứ 3","Thứ 4","Thứ 5","Thứ 6","Thứ 7"];
  document.getElementById("now").textContent =
    days[d.getDay()] + " · " + d.toLocaleDateString("vi-VN") + " · " + d.toLocaleTimeString("vi-VN");
}

// ============ CALENDAR ============
async function renderCalendar() {
  document.getElementById("cal-month").value = viewMonth;
  document.getElementById("cal-year").value = viewYear;
  const grid = document.getElementById("cal-grid");
  grid.innerHTML = "";
  const dayNames = ["CN","T2","T3","T4","T5","T6","T7"];
  dayNames.forEach(n => {
    const el = document.createElement("div");
    el.className = "cal-day-name"; el.textContent = n;
    grid.appendChild(el);
  });

  const first = new Date(viewYear, viewMonth, 1);
  const startDow = first.getDay();
  const daysInMonth = new Date(viewYear, viewMonth+1, 0).getDate();
  const prevDays = new Date(viewYear, viewMonth, 0).getDate();
  const todayStr = ymd(new Date());

  const monthData = await API.get(`/month/${viewYear}/${viewMonth+1}`);

  for (let i = startDow - 1; i >= 0; i--) {
    const el = document.createElement("div");
    el.className = "cal-day other";
    el.innerHTML = `<div class="num">${prevDays - i}</div>`;
    grid.appendChild(el);
  }
  for (let i = 1; i <= daysInMonth; i++) {
    const ds = ymd(new Date(viewYear, viewMonth, i));
    const data = monthData[ds] || {};
    const el = document.createElement("div");
    el.className = "cal-day-flip" + (ds === todayStr ? " today" : "");
    el.dataset.date = ds;

    // FRONT
    let dots = "";
    if (data.meal_cnt) dots += '<span class="dot meal"></span>';
    if (data.ex_cnt) dots += '<span class="dot ex"></span>';
    if (data.weight) dots += '<span class="dot weight"></span>';
    let summary = "";
    if (data.meal_cal) summary += `${Math.round(data.meal_cal)} kcal`;
    if (data.weight) summary += (summary ? "<br>" : "") + data.weight + " kg";

    // BACK
    const meals = data.meals || {};
    const exs = data.exercises || [];
    const MEAL_CFG = [
      {k: 'sang',  icon: '🌅'},
      {k: 'trua',  icon: '☀'},
      {k: 'toi',   icon: '🌙'},
      {k: 'snack', icon: '🍎'},
    ];
    let backRows = '';
    let hasAny = false;
    MEAL_CFG.forEach(m => {
      const items = meals[m.k] || [];
      items.forEach(x => {
        hasAny = true;
        const nm = escapeHtml(x.name || '').substring(0, 22);
        backRows += `<div class="cdf-item"><span class="cdf-ico">${m.icon}</span><span class="cdf-nm">${nm}</span><span class="cdf-cal">${x.cal}</span></div>`;
      });
    });
    exs.slice(0, 3).forEach(x => {
      hasAny = true;
      const nm = escapeHtml(x.name || '').substring(0, 22);
      backRows += `<div class="cdf-item ex"><span class="cdf-ico">🏃</span><span class="cdf-nm">${nm}</span><span class="cdf-cal">-${x.cal}</span></div>`;
    });
    const backBody = hasAny ? backRows : '<div class="cdf-empty">Chưa có dữ liệu</div>';

    el.innerHTML = `
      <div class="cal-day-inner">
        <div class="cal-day-face cal-day-front">
          <div class="num">${i}</div>
          <div class="dots">${dots}</div>
          <div class="summary">${summary}</div>
        </div>
        <div class="cal-day-face cal-day-back">
          <div class="cdf-head">
            <span class="cdf-date">${i}/${viewMonth + 1}</span>
            <button class="cdf-open" title="Mở chi tiết" onclick="event.stopPropagation(); openModal('${ds}')">⤢</button>
          </div>
          <div class="cdf-body">${backBody}</div>
        </div>
      </div>
    `;
    el.addEventListener('click', () => el.classList.toggle('flipped'));
    el.addEventListener('dblclick', (e) => {
      e.preventDefault();
      openModal(ds);
    });
    grid.appendChild(el);
  }
  const total = startDow + daysInMonth;
  const trail = (7 - (total % 7)) % 7;
  for (let i = 1; i <= trail; i++) {
    const el = document.createElement("div");
    el.className = "cal-day other";
    el.innerHTML = `<div class="num">${i}</div>`;
    grid.appendChild(el);
  }
}

function navMonth(delta) {
  viewMonth += delta;
  if (viewMonth < 0) { viewMonth = 11; viewYear--; }
  if (viewMonth > 11) { viewMonth = 0; viewYear++; }
  renderCalendar();
}
function goToday() {
  const d = new Date();
  viewMonth = d.getMonth(); viewYear = d.getFullYear();
  renderCalendar();
}

// ============ MODAL ============
async function openModal(ds) {
  modalDate = ds;
  const d = parseYmd(ds);
  const days = ["Chủ nhật","Thứ 2","Thứ 3","Thứ 4","Thứ 5","Thứ 6","Thứ 7"];
  document.getElementById("modal-date").textContent =
    d.toLocaleDateString("vi-VN", {day:"numeric",month:"long",year:"numeric"});
  document.getElementById("modal-sub").textContent = days[d.getDay()];

  // Day relative pill: Hôm nay / Hôm qua / Ngày mai / etc.
  const pill = document.getElementById("modal-day-pill");
  if (pill) {
    const today = new Date(); today.setHours(0,0,0,0);
    const target = new Date(d); target.setHours(0,0,0,0);
    const diff = Math.round((target - today) / 86400000);
    let label = '', cls = 'dm-day-pill';
    if (diff === 0) { label = '✨ Hôm nay'; cls += ' today'; }
    else if (diff === -1) label = '◀ Hôm qua';
    else if (diff === 1) label = 'Ngày mai ▶';
    else if (diff < 0)   label = `${-diff} ngày trước`;
    else                 label = `${diff} ngày nữa`;
    pill.textContent = label;
    pill.className = cls;
    pill.style.display = '';
  }

  const idx = (d.getDay() + 6) % 7;
  const plan = PLANNED_MENU[idx];
  document.getElementById("modal-planned").innerHTML =
    `<strong>📋 Kế hoạch ${plan.d}:</strong><br>
    🌅 Sáng: ${plan.s}<br>
    ☀ Trưa: ${plan.t}<br>
    🌙 Tối: ${plan.o}<br>
    🏃 Tập: ${PLANNED_EX[idx]}`;

  await renderDay();
  document.getElementById("modal-bg").classList.add("show");
  ["sang","trua","toi","snack","ex"].forEach(t =>
    document.getElementById("form-"+t).classList.remove("show"));
}

function closeModal() {
  document.getElementById("modal-bg").classList.remove("show");
  renderCalendar(); renderDashboard();
}

// Build a food item element with modern macro-pill design
function _buildFoodItemEl(m) {
  const el = document.createElement("div");
  el.className = "food-item";
  const imgHtml = m.image ? `<img src="${m.image}">` : '';
  const pills = [];
  pills.push(`<span class="dm-macro-pill grams">${m.grams}g</span>`);
  if ((m.protein || 0) > 0) pills.push(`<span class="dm-macro-pill pro">P ${(m.protein||0).toFixed(1)}</span>`);
  if ((m.carb || 0) > 0)    pills.push(`<span class="dm-macro-pill carb">C ${(m.carb||0).toFixed(1)}</span>`);
  if ((m.fat || 0) > 0)     pills.push(`<span class="dm-macro-pill fat">F ${(m.fat||0).toFixed(1)}</span>`);
  if ((m.fiber || 0) > 0)   pills.push(`<span class="dm-macro-pill fiber">♦ ${(m.fiber||0).toFixed(1)}</span>`);
  el.innerHTML =
    `${imgHtml}` +
    `<div class="info"><strong>${m.name}</strong><div class="dm-macros">${pills.join('')}</div></div>` +
    `<div class="cal">${Math.round(m.cal)}<small>kcal</small></div>` +
    `<button class="del" onclick="delMeal(${m.id})">×</button>`;
  return el;
}
function _buildExerciseItemEl(e) {
  const el = document.createElement("div");
  el.className = "food-item exercise";
  el.innerHTML =
    `<div class="info"><strong>${e.name}</strong><div class="dm-macros"><span class="dm-macro-pill minutes">⏱ ${e.minutes} phút</span></div></div>` +
    `<div class="cal">-${Math.round(e.cal)}<small>kcal</small></div>` +
    `<button class="del" onclick="delEx(${e.id})">×</button>`;
  return el;
}

async function renderDay() {
  const data = await API.get('/day/' + modalDate);
  let totalCal = 0, totalPro = 0, totalCarb = 0, totalFat = 0, totalFiber = 0;
  const mealLabels = { sang: 'Chưa có món sáng', trua: 'Chưa có món trưa', toi: 'Chưa có món tối', snack: 'Chưa có snack' };

  ["sang","trua","toi","snack"].forEach(type => {
    const list = document.getElementById("list-" + type);
    list.innerHTML = "";
    const items = data.meals.filter(m => m.type === type);
    let mealCal = 0, mealCount = 0;
    items.forEach(m => {
      totalCal += m.cal; mealCal += m.cal; mealCount++;
      totalPro += m.protein || 0;
      totalCarb += m.carb || 0;
      totalFat += m.fat || 0;
      totalFiber += m.fiber || 0;
      list.appendChild(_buildFoodItemEl(m));
    });
    if (mealCount === 0) {
      const empty = document.createElement('div');
      empty.className = 'dm-empty';
      empty.innerHTML = `<span>🍽</span> ${mealLabels[type]} · Nhấn <strong>+ Thêm món</strong> phía trên`;
      list.appendChild(empty);
    }
    const meta = document.getElementById("meta-" + type);
    if (meta) {
      meta.innerHTML = mealCount === 0
        ? 'Chưa có món'
        : `${mealCount} món · <b>${Math.round(mealCal)} kcal</b>`;
    }
  });

  // Exercises
  const exList = document.getElementById("list-ex");
  exList.innerHTML = "";
  let totalOut = 0, exCount = 0;
  data.exercises.forEach(e => {
    totalOut += e.cal; exCount++;
    exList.appendChild(_buildExerciseItemEl(e));
  });
  if (exCount === 0) {
    const empty = document.createElement('div');
    empty.className = 'dm-empty';
    empty.innerHTML = `<span>🏃</span> Chưa có bài tập · Nhấn <strong>+ Thêm bài tập</strong> phía trên`;
    exList.appendChild(empty);
  }
  const metaEx = document.getElementById("meta-ex");
  if (metaEx) {
    metaEx.innerHTML = exCount === 0
      ? 'Chưa có bài tập'
      : `${exCount} bài · <b>-${Math.round(totalOut)} kcal</b>`;
  }

  // Weight
  document.getElementById("modal-weight").value = data.weight || "";

  // Footer pills
  const net = totalCal - totalOut;
  document.getElementById("t-in").textContent  = Math.round(totalCal);
  document.getElementById("t-out").textContent = Math.round(totalOut);
  document.getElementById("t-net").textContent = Math.round(net);
  document.getElementById("t-pro").textContent  = Math.round(totalPro)  + "g";
  document.getElementById("t-carb").textContent = Math.round(totalCarb) + "g";
  document.getElementById("t-fat").textContent  = Math.round(totalFat)  + "g";
  document.getElementById("t-fiber").textContent= Math.round(totalFiber)+ "g";

  // Calo progress bar vs TDEE
  const tdee = (typeof profile !== 'undefined' && profile.tdee) || 0;
  const bar = document.getElementById("dm-cal-bar");
  const target = document.getElementById("dm-cal-target");
  if (bar && target) {
    if (tdee > 0) {
      const pct = Math.min(150, Math.max(0, (net / tdee) * 100));
      bar.style.width = Math.min(100, pct) + '%';
      bar.classList.remove('warn', 'over');
      if (pct > 100) bar.classList.add('over');
      else if (pct > 85) bar.classList.add('warn');
      target.textContent = `${Math.round(pct)}% / ${tdee} TDEE`;
    } else {
      bar.style.width = '0%';
      target.textContent = '/ Cài TDEE trong Hồ sơ';
    }
  }
}

function showAddForm(type) {
  const form = document.getElementById("form-" + type);
  form.classList.toggle("show");
  if (!form.classList.contains("show")) return;
  form.innerHTML = `
    <div class="ai-section">
      <label class="dm-upload" id="upload-${type}">
        <input type="file" id="img-${type}" accept="image/*" style="display:none;">
        <div class="dm-upload-content">
          <div class="dm-upload-icon">📷</div>
          <div class="dm-upload-text">
            <strong>Chọn ảnh món ăn</strong>
            <small id="img-name-${type}">Nhấn để chọn ảnh từ thiết bị</small>
          </div>
        </div>
      </label>
      <button type="button" class="ai-btn" id="ai-btn-${type}" onclick="recognizeFood('${type}')" style="width:100%;">
        🤖 Nhận diện AI
      </button>
      <div id="ai-status-${type}" class="ai-status"></div>
    </div>

    <div class="dm-or-divider">hoặc tìm thủ công</div>

    <label class="dm-form-label">Tìm trong DB</label>
    <div class="dm-search-wrap">
      <input type="text" id="search-${type}" placeholder="Ức gà, trứng, ổi, bún bò...">
    </div>
    <div id="db-${type}" class="food-db"></div>

    <label class="dm-form-label">Thông tin món</label>
    <div class="row">
      <input type="text" id="name-${type}" placeholder="Tên món">
      <input type="number" id="grams-${type}" placeholder="Khẩu phần (gram)" step="1">
    </div>

    <label class="dm-form-label">Giá trị dinh dưỡng / 100g</label>
    <div class="macro-grid">
      <input type="number" id="cal100-${type}" placeholder="kcal" step="0.1" title="kcal/100g">
      <input type="number" id="pro-${type}" placeholder="P" step="0.1" title="Protein/100g">
      <input type="number" id="carb-${type}" placeholder="C" step="0.1" title="Carb/100g">
      <input type="number" id="fat-${type}" placeholder="F" step="0.1" title="Fat/100g">
      <input type="number" id="fiber-${type}" placeholder="Xơ" step="0.1" title="Fiber/100g">
    </div>

    <div class="macro-preview" id="preview-${type}">
      <div class="mp-row"><span>Tổng calo</span><strong>0 kcal</strong></div>
      <div class="mp-row"><span>Protein</span><strong>0 g</strong></div>
      <div class="mp-row"><span>Carb</span><strong>0 g</strong></div>
      <div class="mp-row"><span>Fat</span><strong>0 g</strong></div>
      <div class="mp-row"><span>Chất xơ</span><strong>0 g</strong></div>
    </div>

    <button class="save" onclick="saveMeal('${type}')">💾 Lưu món vào ${type === 'sang' ? 'bữa sáng' : type === 'trua' ? 'bữa trưa' : type === 'toi' ? 'bữa tối' : 'snack'}</button>
  `;

  // Update upload label when file selected
  document.getElementById('img-'+type).onchange = (e) => {
    const f = e.target.files[0];
    const nameEl = document.getElementById('img-name-'+type);
    const wrapEl = document.getElementById('upload-'+type);
    if (f) {
      nameEl.textContent = `✓ ${f.name}`;
      wrapEl.classList.add('has-file');
    } else {
      nameEl.textContent = 'Nhấn để chọn ảnh từ thiết bị';
      wrapEl.classList.remove('has-file');
    }
  };

  const searchInput = document.getElementById("search-"+type);
  const db = document.getElementById("db-"+type);
  searchInput.oninput = () => {
    const q = searchInput.value.toLowerCase().trim();
    if (!q) { db.style.display = "none"; return; }
    const matches = FOOD_DB.filter(f => f.n.toLowerCase().includes(q)).slice(0, 8);
    if (!matches.length) { db.style.display = "none"; return; }
    db.innerHTML = matches.map(f =>
      `<div onclick="pickFood('${type}','${f.n}',${f.c},${f.p})"><span>${f.n}</span><small>${f.c} kcal/100g</small></div>`
    ).join("");
    db.style.display = "block";
  };
  // Auto-focus search when form opens
  setTimeout(() => searchInput.focus(), 100);

  const calc = () => {
    const g = +document.getElementById("grams-"+type).value || 0;
    const factor = g / 100;
    const cal = (+document.getElementById("cal100-"+type).value || 0) * factor;
    const pro = (+document.getElementById("pro-"+type).value || 0) * factor;
    const carb = (+document.getElementById("carb-"+type).value || 0) * factor;
    const fat = (+document.getElementById("fat-"+type).value || 0) * factor;
    const fiber = (+document.getElementById("fiber-"+type).value || 0) * factor;
    const preview = document.getElementById("preview-"+type);
    preview.innerHTML = `
      <div class="mp-row"><span>Tổng calo</span><strong>${cal.toFixed(0)} kcal</strong></div>
      <div class="mp-row"><span>Protein</span><strong>${pro.toFixed(1)} g</strong></div>
      <div class="mp-row"><span>Carb</span><strong>${carb.toFixed(1)} g</strong></div>
      <div class="mp-row"><span>Fat</span><strong>${fat.toFixed(1)} g</strong></div>
      <div class="mp-row"><span>Chất xơ</span><strong>${fiber.toFixed(1)} g</strong></div>
    `;
  };
  ["cal100","pro","carb","fat","fiber","grams"].forEach(field => {
    document.getElementById(field+"-"+type).oninput = calc;
  });
}

async function recognizeFood(type) {
  const fileInput = document.getElementById("img-"+type);
  const file = fileInput.files[0];
  const status = document.getElementById("ai-status-"+type);
  const btn = document.getElementById("ai-btn-"+type);

  if (!file) {
    status.innerHTML = '<span style="color:var(--red);">⚠ Chọn ảnh trước khi bấm nhận diện</span>';
    return;
  }

  // Resize image to max 768px before upload (saves bandwidth + faster API call)
  const resized = await resizeImage(file, 768);

  btn.disabled = true;
  btn.textContent = "⏳ Đang phân tích...";
  status.innerHTML = '<span style="color:var(--muted);">🔄 AI đang nhận diện món ăn...</span>';

  try {
    const fd = new FormData();
    fd.append('image', resized, file.name);
    const r = await fetch('/api/recognize', { method: 'POST', body: fd });
    const data = await r.json();

    if (!r.ok) {
      status.innerHTML = `<div style="background:#fef2f2; border-left:3px solid var(--red); padding:10px; border-radius:4px;">
        <strong style="color:var(--red);">❌ ${data.error || 'Lỗi không xác định'}</strong>
        ${data.detail ? `<div style="font-size:11px; color:#888; margin-top:6px; font-family:monospace; word-break:break-all;">${data.detail.substring(0,400)}</div>` : ''}
      </div>`;
      return;
    }

    // Auto-fill ALL macro fields
    document.getElementById("name-"+type).value = data.name;
    document.getElementById("cal100-"+type).value = data.cal_per_100g;
    document.getElementById("pro-"+type).value = data.protein_per_100g;
    document.getElementById("carb-"+type).value = data.carb_per_100g || 0;
    document.getElementById("fat-"+type).value = data.fat_per_100g || 0;
    document.getElementById("fiber-"+type).value = data.fiber_per_100g || 0;
    document.getElementById("search-"+type).value = data.name;

    // Trigger preview recalc
    document.getElementById("grams-"+type).dispatchEvent(new Event('input'));

    // Verify macro consistency: protein*4 + carb*4 + fat*9 should ≈ cal
    const calculated = data.protein_per_100g*4 + (data.carb_per_100g||0)*4 + (data.fat_per_100g||0)*9;
    const drift = Math.abs(calculated - data.cal_per_100g) / data.cal_per_100g * 100;
    const driftWarn = drift > 20 ? ` <span style="color:var(--orange);">(macro lệch ${drift.toFixed(0)}%)</span>` : '';

    // Show confidence badge with full breakdown
    const confColor = {high:'#5a8a5a', medium:'#fac858', low:'#ee6666'}[data.confidence] || '#888';
    const confLabel = {high:'Tin cậy cao', medium:'Tin cậy vừa', low:'Tin cậy thấp'}[data.confidence] || data.confidence;
    status.innerHTML = `
      <div style="background:#f0fdfa; border-left:3px solid var(--accent); padding:10px; border-radius:4px;">
        <strong>✓ ${data.name}</strong>
        <span style="background:${confColor}; color:white; padding:1px 8px; border-radius:10px; font-size:10px; margin-left:6px;">${confLabel}</span>
        <table style="width:100%; font-size:11px; margin-top:8px; border-collapse:collapse;">
          <tr><td style="color:var(--muted); padding:2px 6px;">Calo</td><td style="text-align:right; font-weight:600;">${data.cal_per_100g} kcal/100g</td></tr>
          <tr><td style="color:var(--muted); padding:2px 6px;">Protein</td><td style="text-align:right; font-weight:600;">${data.protein_per_100g} g/100g</td></tr>
          <tr><td style="color:var(--muted); padding:2px 6px;">Carb</td><td style="text-align:right; font-weight:600;">${data.carb_per_100g || 0} g/100g</td></tr>
          <tr><td style="color:var(--muted); padding:2px 6px;">Fat</td><td style="text-align:right; font-weight:600;">${data.fat_per_100g || 0} g/100g</td></tr>
          <tr><td style="color:var(--muted); padding:2px 6px;">Chất xơ</td><td style="text-align:right; font-weight:600;">${data.fiber_per_100g || 0} g/100g</td></tr>
        </table>
        <div style="font-size:10px; color:var(--muted); margin-top:6px; padding-top:6px; border-top:1px solid #ccfbf1;">
          Atwater check: ${calculated.toFixed(0)} kcal${driftWarn}
        </div>
        ${data.note ? `<div style="font-size:11px; color:var(--muted); margin-top:6px; font-style:italic;">💡 ${data.note}</div>` : ''}
        <div style="font-size:11px; color:var(--orange); margin-top:6px;">
          ⚠ AI ước lượng có sai số ±25-40%. Hãy nhập gram và kiểm tra trước khi lưu.
        </div>
      </div>
    `;

    // Focus on grams field for user to input portion
    const gIn = document.getElementById("grams-"+type);
    gIn.focus();
  } catch (err) {
    status.innerHTML = `<div style="background:#fef2f2; border-left:3px solid var(--red); padding:10px; border-radius:4px;"><strong style="color:var(--red);">❌ Lỗi mạng:</strong> ${err.message}</div>`;
  } finally {
    btn.disabled = false;
    btn.textContent = "🤖 Nhận diện AI";
    // Refresh quota immediately so user sees the updated count
    if (typeof renderQuota === 'function') renderQuota();
  }
}

// Resize image client-side to reduce upload size
async function resizeImage(file, maxDim) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = e => {
      const img = new Image();
      img.onload = () => {
        let w = img.width, h = img.height;
        if (w > h && w > maxDim) { h *= maxDim / w; w = maxDim; }
        else if (h > maxDim) { w *= maxDim / h; h = maxDim; }
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        canvas.toBlob(blob => resolve(blob), 'image/jpeg', 0.85);
      };
      img.onerror = reject;
      img.src = e.target.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function pickFood(type, name, cal, pro) {
  document.getElementById("name-"+type).value = name;
  document.getElementById("cal100-"+type).value = cal;
  document.getElementById("pro-"+type).value = pro;
  document.getElementById("db-"+type).style.display = "none";
  document.getElementById("search-"+type).value = name;
  document.getElementById("grams-"+type).focus();
}

async function saveMeal(type) {
  const name = document.getElementById("name-"+type).value.trim();
  const cal100 = +document.getElementById("cal100-"+type).value;
  const grams = +document.getElementById("grams-"+type).value;
  const pro100 = +document.getElementById("pro-"+type).value || 0;
  const carb100 = +document.getElementById("carb-"+type).value || 0;
  const fat100 = +document.getElementById("fat-"+type).value || 0;
  const fiber100 = +document.getElementById("fiber-"+type).value || 0;
  if (!name || !cal100 || !grams) { await uxNotify({title: 'Thiếu thông tin', message: 'Vui lòng nhập đầy đủ tên, kcal/100g và gram.', type: 'warn'}); return; }
  const factor = grams / 100;
  const cal = cal100 * factor;
  const protein = pro100 * factor;
  const carb = carb100 * factor;
  const fat = fat100 * factor;
  const fiber = fiber100 * factor;
  let imageUrl = null;
  const fileInput = document.getElementById("img-"+type);
  if (fileInput.files[0]) {
    const r = await API.upload(fileInput.files[0]);
    imageUrl = r.url;
  }
  await API.post('/meal', {
    date: modalDate, type, name, grams, cal, protein, carb, fat, fiber,
    image: imageUrl
  });
  document.getElementById("form-"+type).classList.remove("show");
  renderDay();
}

async function delMeal(id) {
  await API.del('/meal/' + id);
  renderDay();
}

let _exLibCacheDay = null;   // cache dùng trong modal ngày (lọc theo giới tính)
async function _loadExLibForDay() {
  if (_exLibCacheDay) return _exLibCacheDay;
  const gender = (_currentUser && _currentUser.gender === 'male') ? 'nam'
               : (_currentUser && _currentUser.gender === 'female') ? 'nu'
               : 'all';
  const qs = gender !== 'all' ? ('?gender=' + gender) : '';
  try {
    _exLibCacheDay = await API.get('/exercise-library' + qs);
  } catch(e) { _exLibCacheDay = []; }
  return _exLibCacheDay;
}

async function showExForm() {
  const form = document.getElementById("form-ex");
  form.classList.toggle("show");
  if (!form.classList.contains("show")) return;

  const lib = await _loadExLibForDay();
  // Gộp thêm EX_DB (cardio nhẹ, đi bộ...) cho tương thích cũ
  const fallback = EX_DB.map(e => ({name:e.n, calories_per_min:e.c, icon:'🏃', category:'gym', gender:'all'}));
  const merged = lib.length ? lib : fallback;

  // Group theo category
  const groups = {gym: [], yoga: []};
  merged.forEach(e => { (groups[e.category] || groups.gym).push(e); });

  const optGroup = (label, arr) => arr.length
    ? `<optgroup label="${label}">` +
      arr.map(e => `<option value="${e.name}|${e.calories_per_min}">${e.icon||''} ${e.name} (~${e.calories_per_min} kcal/phút)</option>`).join("") +
      `</optgroup>` : '';

  form.innerHTML = `
    <label class="dm-form-label">Loại bài tập</label>
    <select id="ex-pick">
      <option value="">— Chọn bài tập —</option>
      ${optGroup('💪 Gym', groups.gym)}
      ${optGroup('🧘 Yoga', groups.yoga)}
      <option value="custom">+ Tự nhập</option>
    </select>
    <div id="ex-custom" style="display:none;">
      <label class="dm-form-label">Tự nhập</label>
      <input type="text" id="ex-name" placeholder="Tên bài tập">
      <input type="number" id="ex-calmin" placeholder="kcal/phút" step="0.1">
    </div>
    <label class="dm-form-label">Thời gian</label>
    <input type="number" id="ex-min" placeholder="Số phút">
    <div class="preview-cal" id="ex-preview">🔥 Calo đốt: 0 kcal</div>
    <button class="save" onclick="saveEx()">💾 Lưu bài tập</button>
  `;
  document.getElementById("ex-pick").onchange = (e) => {
    document.getElementById("ex-custom").style.display = e.target.value === "custom" ? "block" : "none";
    updateExPreview();
  };
  document.getElementById("ex-min").oninput = updateExPreview;
}
function updateExPreview() {
  const pick = document.getElementById("ex-pick").value;
  const min = +document.getElementById("ex-min").value || 0;
  let cm = 0;
  if (pick === "custom") cm = +document.getElementById("ex-calmin").value || 0;
  else if (pick) cm = +pick.split("|")[1];
  document.getElementById("ex-preview").textContent = `🔥 Calo đốt: ${Math.round(cm*min)} kcal`;
}
async function saveEx() {
  const pick = document.getElementById("ex-pick").value;
  const min = +document.getElementById("ex-min").value;
  if (!pick || !min) { await uxNotify({title: 'Thiếu thông tin', message: 'Vui lòng chọn bài tập và số phút.', type: 'warn'}); return; }
  let name, cm;
  if (pick === "custom") {
    name = document.getElementById("ex-name").value.trim();
    cm = +document.getElementById("ex-calmin").value;
    if (!name || !cm) { await uxNotify({title: 'Thiếu thông tin', message: 'Nhập tên bài tập và kcal/phút.', type: 'warn'}); return; }
  } else {
    [name, cm] = pick.split("|"); cm = +cm;
  }
  await API.post('/exercise', {date: modalDate, name, minutes: min, cal: cm * min});
  document.getElementById("form-ex").classList.remove("show");
  renderDay();
}
async function delEx(id) {
  await API.del('/exercise/' + id);
  renderDay();
}

// ============ GYM LIBRARY VIEW ============
let _gymCache = [];
let _gymFilter = { category: 'all', gender: 'all', muscle_group: '' };
let _gymDeleteMode = false;
let _gymSelected = new Set();
let _gymLogCurrent = null; // bài tập đang mở log modal

async function loadExLib() {
  const p = new URLSearchParams();
  if (_gymFilter.category !== 'all') p.set('category', _gymFilter.category);
  if (_gymFilter.gender !== 'all') p.set('gender', _gymFilter.gender);
  if (_gymFilter.muscle_group) p.set('muscle_group', _gymFilter.muscle_group);
  try {
    const qs = p.toString();
    _gymCache = await API.get('/exercise-library' + (qs ? '?' + qs : ''));
    if (!Array.isArray(_gymCache)) _gymCache = [];
  } catch(e) {
    console.error('loadExLib error', e);
    _gymCache = [];
  }
  renderGymGrid();
  _exLibCacheDay = null;
}

function renderGymGrid() {
  const grid = document.getElementById('exercise-grid');
  if (!grid) return;
  if (_gymDeleteMode) grid.classList.add('gym-delete-mode');
  else grid.classList.remove('gym-delete-mode');

  if (!_gymCache.length) {
    grid.innerHTML = '<div style="grid-column:1/-1;padding:40px;text-align:center;color:var(--muted);font-size:13px;">🔍 Không có bài tập nào phù hợp với bộ lọc này.<br><br><button class="btn-primary" style="padding:6px 14px;font-size:12px;border-radius:20px;" onclick="openExLibModal(null)">+ Thêm bài tập đầu tiên</button></div>';
    return;
  }

  const genderIcon = {nam: '♂', nu: '♀', all: '👥'};
  const diffIcon = {easy: '🟢', medium: '🟡', hard: '🔴'};

  const cards = _gymCache.map(e => {
    const catCls = e.category === 'yoga' ? 'yoga' : 'gym';
    const selected = _gymSelected.has(e.id) ? 'selected' : '';
    // Owner badge
    const ownerBadge = e.is_own ? '<span class="fc-badge fc-badge-custom" style="top:2px;left:2px;">🔒 Của tôi</span>' : '';
    return `
      <div class="gym-card ${catCls} ${selected}" data-id="${e.id}" data-own="${e.is_own ? 1 : 0}" data-shared="${e.is_shared ? 1 : 0}">
        <div class="gym-card-front">
          ${ownerBadge}
          <div class="gym-card-bg ${catCls}">
            <div class="gym-card-icon">${e.icon || '💪'}</div>
          </div>
          <div class="gym-card-badges">
            <span class="gym-badge-mini ${catCls}">${e.category === 'yoga' ? '🧘' : '💪'}</span>
            <span class="gym-badge-mini gender-${e.gender}">${genderIcon[e.gender] || '👥'}</span>
            <span class="gym-badge-mini diff">${diffIcon[e.difficulty] || '🟡'}</span>
          </div>
          <div class="gym-card-name-bar">${escHtmlEx(e.name)}</div>
          <div class="gym-card-checkbox"><span>✓</span></div>
        </div>
      </div>
    `;
  }).join('');

  const addBtn = !_gymDeleteMode
    ? `<div class="gym-card gym-card-add" data-action="add">
         <div class="gym-card-add-inner">
           <div style="font-size:32px;line-height:1;">+</div>
           <div style="font-size:11px;margin-top:6px;">Thêm bài tập</div>
         </div>
       </div>`
    : '';

  grid.innerHTML = cards + addBtn;
}

function escHtmlEx(s) {
  if (s == null) return '';
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

// ===== Event delegation cho toàn bộ view-gym =====
document.addEventListener('click', (ev) => {
  // Filter tabs
  const tab = ev.target.closest('#view-gym .food-cat-tab');
  if (tab) {
    const key = tab.dataset.gf;
    const group = tab.parentElement;
    group.querySelectorAll('.food-cat-tab').forEach(c => c.classList.remove('active'));
    tab.classList.add('active');
    if (key) _gymFilter[key] = tab.dataset.val;
    loadExLib();
    return;
  }

  // Add button
  const addBtn = ev.target.closest('#view-gym .gym-card-add');
  if (addBtn) {
    openExLibModal(null);
    return;
  }

  // Card click
  const card = ev.target.closest('#view-gym .gym-card[data-id]');
  if (card) {
    const id = +card.dataset.id;
    if (_gymDeleteMode) {
      if (_gymSelected.has(id)) _gymSelected.delete(id);
      else _gymSelected.add(id);
      card.classList.toggle('selected');
      _gymUpdateDeleteCount();
    } else {
      openExLogModal(id);
    }
  }
});

// Long-press trên card → sửa bài tập (desktop: right-click)
document.addEventListener('contextmenu', (ev) => {
  const card = ev.target.closest('#view-gym .gym-card[data-id]');
  if (!card) return;
  ev.preventDefault();
  if (_gymDeleteMode) return;
  openExLibModal(+card.dataset.id);
});

// ===== Quick log modal =====
function openExLogModal(id) {
  const ex = _gymCache.find(x => x.id === id);
  if (!ex) return;
  _gymLogCurrent = ex;
  document.getElementById('exlog-icon').textContent = ex.icon || '💪';
  document.getElementById('exlog-name').textContent = ex.name;
  document.getElementById('exlog-desc').textContent = ex.description || '';
  const genderLabel = ex.gender === 'nam' ? '♂ Nam' : ex.gender === 'nu' ? '♀ Nữ' : '👥 Cả hai';
  const catLabel = ex.category === 'yoga' ? '🧘 Yoga' : '💪 Gym';
  document.getElementById('exlog-meta').textContent = `${catLabel} · ${genderLabel} · ${ex.muscle_group || '-'} · 🔥 ${ex.calories_per_min} kcal/phút`;
  document.getElementById('exlog-date').value = ymd(new Date());
  document.getElementById('exlog-min').value = ex.duration_default || 20;
  _updateExLogPreview();
  const ytBtn = document.getElementById('exlog-yt');
  if (ex.youtube_url) { ytBtn.href = ex.youtube_url; ytBtn.style.display = 'block'; }
  else ytBtn.style.display = 'none';
  // Toolbar sửa/xóa — permission-aware
  let toolbar = document.getElementById('exlog-edit-toolbar');
  if (!toolbar) {
    toolbar = document.createElement('div');
    toolbar.id = 'exlog-edit-toolbar';
    toolbar.style.cssText = 'display:flex;gap:6px;margin-top:8px;';
    document.querySelector('#exlog-modal-overlay .food-modal-actions').before(toolbar);
  }
  const isAdmin = _currentUser && _currentUser.role === 'admin';
  const canEdit = isAdmin || ex.is_own || ex.is_shared;
  const canDelete = isAdmin || ex.is_own;
  toolbar.innerHTML = canEdit
    ? `<button style="flex:1;padding:6px;font-size:12px;border-radius:8px;background:var(--bg);border:1px solid var(--border);cursor:pointer;" onclick="editExLogCurrent()">✏️ Sửa bài tập</button>`
      + (canDelete ? `<button style="flex:1;padding:6px;font-size:12px;border-radius:8px;background:#fff5f5;color:var(--red);border:1px solid var(--red);cursor:pointer;" onclick="deleteExLogCurrent()">🗑 Xóa</button>` : '')
    : '';
  toolbar.style.display = canEdit ? 'flex' : 'none';
  document.getElementById('exlog-modal-overlay').classList.add('show');
}
function closeExLogModal() {
  document.getElementById('exlog-modal-overlay').classList.remove('show');
  _gymLogCurrent = null;
}
function _updateExLogPreview() {
  if (!_gymLogCurrent) return;
  const min = +document.getElementById('exlog-min').value || 0;
  const cal = Math.round(min * _gymLogCurrent.calories_per_min * 10) / 10;
  document.getElementById('exlog-cal-preview').textContent = `🔥 Calo đốt: ${cal} kcal`;
}
document.addEventListener('input', (ev) => {
  if (ev.target.id === 'exlog-min') _updateExLogPreview();
});

async function confirmExLog() {
  if (!_gymLogCurrent) return;
  const date = document.getElementById('exlog-date').value;
  const minutes = +document.getElementById('exlog-min').value;
  if (!date || !minutes || minutes <= 0) {
    await uxNotify({title:'Thiếu thông tin', message:'Vui lòng nhập ngày và số phút.', type:'warn'});
    return;
  }
  const cal = Math.round(minutes * _gymLogCurrent.calories_per_min * 10) / 10;
  await API.post('/exercise', { date, name: _gymLogCurrent.name, minutes, cal });
  await uxNotify({title:'✅ Đã ghi bài tập', message:`${_gymLogCurrent.name} — ${minutes} phút — ${cal} kcal`, type:'success'});
  closeExLogModal();
  if (typeof renderDay === 'function' && modalDate === date) renderDay();
}

function editExLogCurrent() {
  if (!_gymLogCurrent) return;
  const id = _gymLogCurrent.id;
  closeExLogModal();
  openExLibModal(id);
}
async function deleteExLogCurrent() {
  if (!_gymLogCurrent) return;
  const ok = await uxConfirm({title: 'Xóa bài tập', message: `Xóa bài "<strong>${escHtmlEx(_gymLogCurrent.name)}</strong>"?`, confirmLabel: 'Xóa', danger: true});
  if (!ok) return;
  try {
    const res = await API.del('/exercise-library/' + _gymLogCurrent.id);
    if (res.error) throw new Error(res.error);
  } catch(e) {
    await uxNotify({title: 'Lỗi', message: e.message || 'Không xóa được', type: 'error'});
  }
  closeExLogModal();
  loadExLib();
}

// ===== Emoji picker cho Gym icon =====
const GYM_EMOJIS = [
  // People working out
  '💪','🏋️','🏋️‍♀️','🏋️‍♂️','🤸','🤸‍♀️','🤸‍♂️','🧘','🧘‍♀️','🧘‍♂️',
  '🏃','🏃‍♀️','🏃‍♂️','🚴','🚴‍♀️','🚴‍♂️','🚶','🚶‍♀️','🚶‍♂️','🏊',
  '🏊‍♀️','🏊‍♂️','⛹️','⛹️‍♀️','⛹️‍♂️','🤾','🤾‍♀️','🤾‍♂️','🤺','🤼',
  // Equipment & sports
  '🥊','🥋','🤿','🏸','🏓','🎾','🏀','⚽','🏈','⚾',
  '🥎','🏐','🏉','🎽','🎯','🎳','⛳','🥅','🛹','🛼',
  // Body & muscles
  '🦵','🦶','💃','🕺','👟','🧦','🎒','⏱️','⌚',
  // Energy & effort
  '🔥','⚡','💦','💧','😤','💢','✨','⭐','🌟','💫',
  // Nature/outdoor
  '🏔️','⛰️','🌄','🏖️','🏝️','🌊','🏞️','🛶','⛰️','🧗',
  // Misc
  '❤️','💖','💗','💚','💙','🎵','🎧','📱','🏆','🥇',
  '🥈','🥉','🏅','🎖️',
];

function toggleEmojiPicker(e) {
  if (e) e.stopPropagation();
  const panel = document.getElementById('emoji-picker-panel');
  if (!panel) return;
  if (panel.classList.contains('show')) {
    panel.classList.remove('show');
    return;
  }
  // Render grid
  panel.innerHTML = GYM_EMOJIS.map(em =>
    `<button type="button" class="emoji-cell" onclick="pickEmoji(event, '${em}')">${em}</button>`
  ).join('');
  panel.classList.add('show');
}

function pickEmoji(e, emoji) {
  if (e) e.stopPropagation();
  const input = document.getElementById('exlib-icon');
  if (input) input.value = emoji;
  document.getElementById('emoji-picker-panel')?.classList.remove('show');
}

// Close picker when clicking outside
document.addEventListener('click', (e) => {
  const panel = document.getElementById('emoji-picker-panel');
  const wrap = e.target.closest('.emoji-picker-wrap');
  if (panel && panel.classList.contains('show') && !wrap) {
    panel.classList.remove('show');
  }
});

// ===== Add/Edit library modal =====
function openExLibModal(id) {
  const overlay = document.getElementById('exlib-modal-overlay');
  const title = document.getElementById('exlib-modal-title');
  document.getElementById('exlib-id').value = id || '';
  if (id) {
    const e = _gymCache.find(x => x.id === id);
    if (!e) return;
    title.textContent = 'Sửa bài tập';
    document.getElementById('exlib-name').value = e.name || '';
    document.getElementById('exlib-category').value = e.category || 'gym';
    document.getElementById('exlib-gender').value = e.gender || 'all';
    document.getElementById('exlib-muscle').value = e.muscle_group || 'full_body';
    document.getElementById('exlib-difficulty').value = e.difficulty || 'medium';
    document.getElementById('exlib-duration').value = e.duration_default || 20;
    document.getElementById('exlib-cpm').value = e.calories_per_min || 6;
    document.getElementById('exlib-icon').value = e.icon || '';
    document.getElementById('exlib-yt').value = e.youtube_url || '';
    document.getElementById('exlib-desc').value = e.description || '';
  } else {
    title.textContent = 'Thêm bài tập';
    ['exlib-name','exlib-icon','exlib-yt','exlib-desc'].forEach(i => document.getElementById(i).value = '');
    document.getElementById('exlib-category').value = 'gym';
    document.getElementById('exlib-gender').value = 'all';
    document.getElementById('exlib-muscle').value = 'full_body';
    document.getElementById('exlib-difficulty').value = 'medium';
    document.getElementById('exlib-duration').value = 20;
    document.getElementById('exlib-cpm').value = 6;
  }
  overlay.classList.add('show');
}
function closeExLibModal() {
  document.getElementById('exlib-modal-overlay').classList.remove('show');
}

async function saveExLib() {
  const id = document.getElementById('exlib-id').value;
  const payload = {
    name: document.getElementById('exlib-name').value.trim(),
    category: document.getElementById('exlib-category').value,
    gender: document.getElementById('exlib-gender').value,
    muscle_group: document.getElementById('exlib-muscle').value,
    difficulty: document.getElementById('exlib-difficulty').value,
    duration_default: +document.getElementById('exlib-duration').value || 20,
    calories_per_min: +document.getElementById('exlib-cpm').value || 6,
    icon: document.getElementById('exlib-icon').value.trim() || '💪',
    youtube_url: document.getElementById('exlib-yt').value.trim() || null,
    description: document.getElementById('exlib-desc').value.trim() || null,
  };
  if (!payload.name) { await uxNotify({title:'Thiếu tên bài tập', type:'warn'}); return; }
  if (id) {
    await API.patch('/exercise-library/' + id, payload);
  } else {
    await API.post('/exercise-library', payload);
  }
  closeExLibModal();
  loadExLib();
}

// ===== Delete mode =====
function gymEnterDeleteMode() {
  _gymDeleteMode = true;
  _gymSelected.clear();
  document.getElementById('gym-delete-toolbar').style.display = 'flex';
  document.getElementById('gym-btn-delete-mode').style.display = 'none';
  _gymUpdateDeleteCount();
  renderGymGrid();
}
function gymExitDeleteMode() {
  _gymDeleteMode = false;
  _gymSelected.clear();
  document.getElementById('gym-delete-toolbar').style.display = 'none';
  document.getElementById('gym-btn-delete-mode').style.display = '';
  renderGymGrid();
}
function gymToggleSelectAll() {
  if (_gymSelected.size === _gymCache.length) _gymSelected.clear();
  else _gymCache.forEach(e => _gymSelected.add(e.id));
  _gymUpdateDeleteCount();
  renderGymGrid();
}
function _gymUpdateDeleteCount() {
  const el = document.getElementById('gym-delete-count');
  if (el) el.textContent = `${_gymSelected.size} đã chọn`;
}
async function gymConfirmDeleteSelected() {
  if (_gymSelected.size === 0) { await uxNotify({title:'Chưa chọn bài tập nào', type:'warn'}); return; }
  const ok = await uxConfirm({title: 'Xóa bài tập', message: `Xóa <strong>${_gymSelected.size} bài tập</strong> đã chọn?`, confirmLabel: 'Xóa', danger: true});
  if (!ok) return;
  let errors = 0;
  for (const id of _gymSelected) {
    try {
      const res = await API.del('/exercise-library/' + id);
      if (res.error) errors++;
    } catch(e) { errors++; }
  }
  if (errors > 0) await uxNotify({title: 'Cảnh báo', message: `${errors} bài tập không xóa được (không có quyền).`, type: 'warn'});
  gymExitDeleteMode();
  loadExLib();
}

// Backward-compat (nếu đâu đó còn gọi)
function gymApplyFilter() { loadExLib(); }
async function quickLogExercise(id) { openExLogModal(id); }
async function deleteExLib(id) {
  const ex = _gymCache.find(x => x.id === id);
  if (!ex) return;
  const ok = await uxConfirm({title: 'Xóa bài tập', message: `Xóa bài "<strong>${escHtmlEx(ex.name)}</strong>"?`, confirmLabel: 'Xóa', danger: true});
  if (!ok) return;
  try {
    const res = await API.del('/exercise-library/' + id);
    if (res.error) throw new Error(res.error);
  } catch(e) {
    await uxNotify({title: 'Lỗi', message: e.message || 'Không xóa được', type: 'error'});
  }
  loadExLib();
}
// Expose lên window (đề phòng module scope)
window.openExLibModal = openExLibModal;
window.closeExLibModal = closeExLibModal;
window.saveExLib = saveExLib;
window.openExLogModal = openExLogModal;
window.closeExLogModal = closeExLogModal;
window.confirmExLog = confirmExLog;
window.editExLogCurrent = editExLogCurrent;
window.deleteExLogCurrent = deleteExLogCurrent;
window.gymEnterDeleteMode = gymEnterDeleteMode;
window.gymExitDeleteMode = gymExitDeleteMode;
window.gymToggleSelectAll = gymToggleSelectAll;
window.gymConfirmDeleteSelected = gymConfirmDeleteSelected;
window.gymApplyFilter = gymApplyFilter;
window.loadExLib = loadExLib;
// ============ END GYM LIBRARY VIEW ============

async function logWeightModal() {
  const raw = document.getElementById("modal-weight").value;
  const v = _validateWeightOrAlert(raw, 'Cân nặng hôm nay');
  if (v === null) return;
  await API.post('/weight', {date: modalDate, value: v});
  await uxNotify({title: 'Đã lưu', message: `Cân nặng ${v} kg đã được ghi lại.`, type: 'success'});
}

// ============ DASHBOARD CHARTS ============
// ============ GEMINI QUOTA MONITOR ============
let quotaState = null;  // Latest /api/quota response
let quotaCountdownTimer = null;
let quotaTsRange = { hours: 24, bucket: 60 };  // Default time series range

async function renderQuota() {
  try {
    const data = await API.get('/quota');
    quotaState = data;

    // Model label
    document.getElementById('quota-model-label').textContent = data.model || '—';

    // RPM bar
    setQuotaBar('rpm', data.rpm_used, data.rpm_limit);
    // RPD bar
    setQuotaBar('rpd', data.rpd_used, data.rpd_limit);
    // TPM bar
    setQuotaBar('tpm', data.tpm_used, data.tpm_limit);

    // Status dot — based on highest pressure
    const pressures = [
      data.rpm_used / data.rpm_limit,
      data.rpd_used / data.rpd_limit,
      data.tpm_used / data.tpm_limit,
    ];
    const maxPressure = Math.max(...pressures);
    const dot = document.getElementById('quota-status-dot');
    dot.className = 'quota-dot ' + (
      maxPressure >= 0.85 ? 'quota-dot-danger' :
      maxPressure >= 0.5  ? 'quota-dot-warn' : 'quota-dot-ok'
    );
    dot.title = `Sử dụng cao nhất: ${(maxPressure*100).toFixed(0)}%`;

    // 24h stats
    document.getElementById('quota-24h-total').textContent = data.last_24h_total || 0;
    document.getElementById('quota-24h-success').textContent = data.last_24h_success || 0;
    document.getElementById('quota-24h-tokens').textContent = formatNum(data.last_24h_tokens || 0);
    const total = data.last_24h_total || 0;
    const success = data.last_24h_success || 0;
    document.getElementById('quota-24h-rate').textContent =
      total > 0 ? Math.round(success / total * 100) + '%' : '—';

    // Last error — chỉ hiện nếu lỗi trong 10 phút gần đây
    const errBox = document.getElementById('quota-last-error');
    if (data.last_error && data.last_error.error && data.last_error.ts_utc) {
      const errTime = new Date(data.last_error.ts_utc).getTime();
      const ageMin = (Date.now() - errTime) / 60000;
      if (ageMin <= 10 && ageMin >= 0) {
        const ts = data.last_error.ts_utc || '';
        errBox.style.display = 'block';
        errBox.innerHTML = `<strong style="color:var(--red);">⚠ Lỗi gần nhất:</strong> <code style="color:#666;">${escapeHtml(data.last_error.error)}</code><div style="color:#888; margin-top:2px; font-family:monospace;">${ts.substring(0,19).replace('T',' ')} UTC · ${Math.round(ageMin)} phút trước</div>`;
      } else {
        errBox.style.display = 'none';
      }
    } else {
      errBox.style.display = 'none';
    }

    // Start countdown timer (clears existing one)
    startQuotaCountdown();

    // Also refresh time series charts
    renderQuotaCharts();
  } catch (e) {
    console.error('renderQuota failed:', e);
  }
}

async function renderQuotaCharts() {
  try {
    const url = `/quota/timeseries?hours=${quotaTsRange.hours}&bucket=${quotaTsRange.bucket}`;
    const data = await API.get(url);

    // Build label arrays
    const labels = data.buckets.map(b => {
      const d = new Date(b.ts);
      if (quotaTsRange.hours <= 6) {
        return d.toLocaleTimeString('vi-VN', {hour:'2-digit', minute:'2-digit'});
      } else if (quotaTsRange.hours <= 24) {
        return d.toLocaleTimeString('vi-VN', {hour:'2-digit', minute:'2-digit'});
      } else {
        return d.toLocaleDateString('vi-VN', {day:'2-digit', month:'2-digit'}) + ' ' +
               d.toLocaleTimeString('vi-VN', {hour:'2-digit'});
      }
    });

    drawQuotaRequestsChart(labels, data.buckets);
    drawQuotaTokensChart(labels, data.buckets);
    drawQuotaErrorsChart(data.error_types);
    drawQuotaSummary(data);
  } catch (e) {
    console.error('renderQuotaCharts failed:', e);
  }
}

function drawQuotaRequestsChart(labels, buckets) {
  if (!charts.qreq) charts.qreq = echarts.init(document.getElementById('chart-quota-requests'));
  const requests = buckets.map(b => b.requests);
  const success = buckets.map(b => b.success);
  const errors = buckets.map(b => b.errors);
  const successRate = buckets.map(b => b.success_rate);
  charts.qreq.setOption({
    grid: { top: 30, right: 50, bottom: 25, left: 40 },
    tooltip: { trigger: 'axis' },
    legend: { top: 0, fontSize: 10, data:['Thành công','Lỗi','Success rate %'] },
    xAxis: { type: 'category', data: labels, axisLabel: { fontSize: 9, interval: 'auto' } },
    yAxis: [
      { type: 'value', name: 'Requests', nameTextStyle: { fontSize: 9 }, axisLabel: { fontSize: 9 } },
      { type: 'value', name: '%', max: 100, nameTextStyle: { fontSize: 9 }, axisLabel: { fontSize: 9, formatter: '{value}%' } }
    ],
    series: [
      { name: 'Thành công', type: 'bar', stack: 'r', data: success, itemStyle: {color:'#91cc75'}, barMaxWidth: 14 },
      { name: 'Lỗi', type: 'bar', stack: 'r', data: errors, itemStyle: {color:'#ee6666'}, barMaxWidth: 14 },
      { name: 'Success rate %', type: 'line', yAxisIndex: 1, data: successRate, connectNulls: true,
        smooth: true, symbol: 'circle', symbolSize: 4,
        lineStyle: {color:'#00bfa5', width: 2}, itemStyle: {color:'#00bfa5'} }
    ]
  });
}

function drawQuotaTokensChart(labels, buckets) {
  if (!charts.qtok) charts.qtok = echarts.init(document.getElementById('chart-quota-tokens'));
  const tokens = buckets.map(b => b.tokens);
  charts.qtok.setOption({
    grid: { top: 20, right: 20, bottom: 25, left: 50 },
    tooltip: { trigger: 'axis', formatter: p => p[0].name + '<br>Tokens: ' + p[0].value.toLocaleString() },
    xAxis: { type: 'category', data: labels, axisLabel: { fontSize: 9, interval: 'auto' } },
    yAxis: { type: 'value', axisLabel: { fontSize: 9, formatter: v => v >= 1000 ? (v/1000)+'k' : v } },
    series: [{
      data: tokens, type: 'line', smooth: true, symbol: 'circle', symbolSize: 4,
      lineStyle: { color: '#5470c6', width: 2 },
      itemStyle: { color: '#5470c6' },
      areaStyle: {
        color: new echarts.graphic.LinearGradient(0,0,0,1, [
          {offset:0, color:'rgba(84,112,198,0.4)'},
          {offset:1, color:'rgba(84,112,198,0.02)'}
        ])
      }
    }]
  });
}

function drawQuotaErrorsChart(errorTypes) {
  if (!charts.qerr) charts.qerr = echarts.init(document.getElementById('chart-quota-errors'));
  if (!errorTypes || errorTypes.length === 0) {
    charts.qerr.setOption({
      title: { text: '✓ Không có lỗi', left: 'center', top: 'center',
               textStyle: { color: '#91cc75', fontSize: 13, fontWeight: 'normal' } },
      series: []
    });
    return;
  }
  const colors = {'HTTP 429':'#ee6666','HTTP 400':'#fc8452','HTTP 401':'#fac858',
                  'HTTP 403':'#fac858','HTTP 500':'#9a60b4','blocked':'#ee6666',
                  'parse_error':'#fc8452','other':'#888'};
  charts.qerr.setOption({
    grid: { top: 10, right: 20, bottom: 25, left: 100 },
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    title: { show: false },
    xAxis: { type: 'value', axisLabel: { fontSize: 9 } },
    yAxis: { type: 'category', data: errorTypes.map(e => e.name), axisLabel: { fontSize: 10 } },
    series: [{
      type: 'bar',
      data: errorTypes.map(e => ({ value: e.count, itemStyle: { color: colors[e.name] || '#888' } })),
      label: { show: true, position: 'right', fontSize: 10 },
      barMaxWidth: 16
    }]
  });
}

function drawQuotaSummary(data) {
  const el = document.getElementById('quota-summary-stats');
  const succRate = data.total_requests > 0 ?
    (data.total_success / data.total_requests * 100).toFixed(1) : '—';
  const avgTokens = data.total_requests > 0 ?
    Math.round(data.total_tokens / data.total_requests) : 0;
  const rangeLabel = quotaTsRange.hours >= 24 ?
    (quotaTsRange.hours / 24) + ' ngày' : quotaTsRange.hours + ' giờ';
  el.innerHTML = `
    <div class="row"><span>Khoảng thời gian</span><strong>${rangeLabel}</strong></div>
    <div class="row"><span>Tổng requests</span><strong>${formatNum(data.total_requests)}</strong></div>
    <div class="row"><span>Thành công</span><strong>${formatNum(data.total_success)}</strong></div>
    <div class="row"><span>Lỗi</span><strong>${formatNum(data.total_errors)}</strong></div>
    <div class="row"><span>Success rate</span><strong>${succRate}${succRate !== '—' ? '%' : ''}</strong></div>
    <div class="row"><span>Tổng tokens</span><strong>${formatNum(data.total_tokens)}</strong></div>
    <div class="row"><span>Trung bình tokens/req</span><strong>${formatNum(avgTokens)}</strong></div>
  `;
}

function setupQuotaTsButtons() {
  // Init: default 24h relative
  kbSetRelative(24, 'hours', true);
}

// ===== Kibana-style time picker =====
function toggleKbTimePicker(e) {
  if (e) e.stopPropagation();
  const panel = document.getElementById('kb-time-panel');
  if (!panel) return;
  panel.classList.toggle('show');
}

function kbSwitchTab(e, tab) {
  if (e) e.stopPropagation();
  document.querySelectorAll('.kb-tab').forEach(t => t.classList.toggle('active', t.dataset.tab === tab));
  document.querySelectorAll('.kb-tab-content').forEach(c => c.classList.toggle('active', c.dataset.tab === tab));
  if (tab === 'absolute') {
    // Pre-fill with current range
    const now = new Date();
    const from = new Date(now.getTime() - quotaTsRange.hours * 3600000);
    const toIso = (d) => {
      const pad = n => String(n).padStart(2, '0');
      return `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };
    document.getElementById('kb-abs-from').value = toIso(from);
    document.getElementById('kb-abs-to').value = toIso(now);
  }
}

function _pickBucket(hours) {
  // Bucket size (minutes) based on range, targeting ~24-60 points
  if (hours <= 1) return 5;
  if (hours <= 6) return 15;
  if (hours <= 24) return 60;
  if (hours <= 72) return 180;
  if (hours <= 168) return 360;
  return 1440;  // 1 day
}

function kbSetRelative(value, unit, skipApply) {
  document.getElementById('kb-rel-value').value = value;
  document.getElementById('kb-rel-unit').value = unit;
  if (!skipApply) kbApplyRelative();
}

function kbApplyRelative() {
  const value = parseInt(document.getElementById('kb-rel-value').value) || 1;
  const unit = document.getElementById('kb-rel-unit').value;
  let hours;
  if (unit === 'minutes') hours = value / 60;
  else if (unit === 'days') hours = value * 24;
  else hours = value;

  const unitLabel = {minutes: 'phút', hours: 'giờ', days: 'ngày'}[unit];
  _kbUpdateLabel(`~ ${value} ${unitLabel} trước → hiện tại`);

  quotaTsRange = { hours, bucket: _pickBucket(hours) };
  document.getElementById('kb-time-panel')?.classList.remove('show');
  renderQuotaCharts();
}

function kbApplyAbsolute() {
  const fromStr = document.getElementById('kb-abs-from').value;
  const toStr = document.getElementById('kb-abs-to').value;
  if (!fromStr || !toStr) {
    alert('Vui lòng chọn đủ thời gian bắt đầu và kết thúc');
    return;
  }
  const from = new Date(fromStr);
  const to = new Date(toStr);
  if (to <= from) {
    alert('Thời gian kết thúc phải sau thời gian bắt đầu');
    return;
  }
  const hours = (to - from) / 3600000;
  const fmtLocal = (d) => d.toLocaleString('vi-VN', {day:'2-digit', month:'2-digit', hour:'2-digit', minute:'2-digit'});
  _kbUpdateLabel(`${fmtLocal(from)} → ${fmtLocal(to)}`);

  quotaTsRange = { hours, bucket: _pickBucket(hours) };
  document.getElementById('kb-time-panel')?.classList.remove('show');
  renderQuotaCharts();
}

function kbApplyNow() {
  // "Now" = auto-refresh → same as current relative range but ensures "ends at now"
  const hours = quotaTsRange.hours || 24;
  const unitLabel = hours < 1 ? `${Math.round(hours*60)} phút` : hours < 24 ? `${hours} giờ` : `${Math.round(hours/24)} ngày`;
  _kbUpdateLabel(`~ ${unitLabel} trước → hiện tại`);
  quotaTsRange = { hours, bucket: _pickBucket(hours) };
  document.getElementById('kb-time-panel')?.classList.remove('show');
  renderQuotaCharts();
}

function _kbUpdateLabel(text) {
  const el = document.getElementById('kb-time-label');
  if (el) el.textContent = text;
}

// Close picker when clicking outside
document.addEventListener('click', (e) => {
  const panel = document.getElementById('kb-time-panel');
  const wrap = e.target.closest('.kb-time-picker');
  if (panel && panel.classList.contains('show') && !wrap) {
    panel.classList.remove('show');
  }
});

function setQuotaBar(key, used, limit) {
  used = used || 0; limit = limit || 1;
  const pct = Math.min(100, (used / limit) * 100);
  document.getElementById('quota-' + key + '-text').textContent =
    `${formatNum(used)} / ${formatNum(limit)}`;
  const fill = document.getElementById('quota-' + key + '-fill');
  fill.style.width = pct + '%';
  fill.classList.remove('warn', 'danger');
  if (pct >= 85) fill.classList.add('danger');
  else if (pct >= 50) fill.classList.add('warn');
}

function startQuotaCountdown() {
  if (quotaCountdownTimer) clearInterval(quotaCountdownTimer);
  updateQuotaCountdown(); // immediate
  quotaCountdownTimer = setInterval(updateQuotaCountdown, 1000);
}

function updateQuotaCountdown() {
  if (!quotaState) return;
  const now = new Date();

  // RPM reset
  const rpmEl = document.getElementById('quota-rpm-reset');
  if (quotaState.rpm_reset_at) {
    const resetAt = new Date(quotaState.rpm_reset_at);
    const diffSec = Math.max(0, Math.round((resetAt - now) / 1000));
    if (diffSec > 0) {
      rpmEl.textContent = `Slot trống tiếp theo: ${diffSec}s`;
    } else {
      rpmEl.textContent = 'Reset xong, có thể gọi tiếp';
    }
  } else {
    rpmEl.textContent = 'Trống — sẵn sàng gọi';
  }

  // RPD reset (countdown to next PT midnight)
  const rpdEl = document.getElementById('quota-rpd-reset');
  if (quotaState.rpd_reset_at) {
    const resetAt = new Date(quotaState.rpd_reset_at);
    const diffMs = Math.max(0, resetAt - now);
    const h = Math.floor(diffMs / 3600000);
    const m = Math.floor((diffMs % 3600000) / 60000);
    const s = Math.floor((diffMs % 60000) / 1000);
    rpdEl.textContent = `Reset sau: ${h}h ${m}m ${s}s`;
  }
}

function formatNum(n) {
  if (n >= 1000000) return (n/1000000).toFixed(1) + 'M';
  if (n >= 1000) return (n/1000).toFixed(1) + 'k';
  return String(Math.round(n));
}

function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, c => ({
    '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
  })[c]);
}

async function renderDashboard() {
  const today = ymd(new Date());
  const dayData = await API.get('/day/' + today);
  const calIn = dayData.meals.reduce((s,m) => s + m.cal, 0);
  const calOut = dayData.exercises.reduce((s,e) => s + e.cal, 0);
  const proteinIn = dayData.meals.reduce((s,m) => s + (m.protein||0), 0);

  document.getElementById("kpi-in").textContent = Math.round(calIn).toLocaleString();
  document.getElementById("kpi-out").textContent = Math.round(calOut).toLocaleString();
  document.getElementById("kpi-weight").textContent = profile.weight ? profile.weight + " kg" : "— kg";
  document.getElementById("kpi-goal").textContent = profile.goal ? profile.goal + " kg" : "— kg";
  if (profile.weight && profile.goal) {
    const diff = (profile.weight - profile.goal).toFixed(1);
    const cls = diff > 0 ? "up" : "down";
    document.getElementById("kpi-weight-sub").textContent =
      diff > 0 ? `Cần giảm ${diff} kg` : "Đã đạt mục tiêu!";
    document.getElementById("kpi-weight-sub").className = "sub " + cls;
  }

  // Determine date range from dateRange state
  let start, end, days;
  if (dateRange.start && dateRange.end) {
    start = dateRange.start;
    end = dateRange.end;
    days = Math.round((parseYmd(end) - parseYmd(start)) / 86400000) + 1;
  } else {
    const d = dateRange.days != null ? dateRange.days : 30;
    days = d;
    end = ymd(new Date());
    const startD = new Date(); startD.setDate(startD.getDate() - d + 1);
    start = ymd(startD);
  }
  // Cap to avoid pulling absurd ranges
  if (days > 1000) days = 1000;

  const range = await API.get(`/range?start=${start}&end=${end}`);

  // Build daily arrays based on actual range
  const wDates = [], wVals = [];
  const cDates = [], cIn = [], cOut = [];
  const compDates = [], compVals = [];
  const endD = parseYmd(end);
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(endD);
    d.setDate(d.getDate() - i);
    const ds = ymd(d);
    // Compact label: show MM-DD if range <= 60 days, else MM/YY
    const label = days <= 60 ? ds.slice(5) : (ds.slice(5,7) + '/' + ds.slice(2,4));
    wDates.push(label);
    wVals.push(range.weights[ds] || null);
    cDates.push(label);
    cIn.push(Math.round((range.meals[ds]?.cal) || 0));
    cOut.push(-Math.round(range.exercises[ds] || 0));
    compDates.push(label);
    const c = (range.meals[ds]?.cal) || 0;
    compVals.push(c > 0 ? Math.round((c / profile.tdee) * 100) : null);
  }

  drawWeightChart(wDates, wVals);
  drawMacroChart(proteinIn, calIn);
  drawCalChart(cDates, cIn, cOut);
  drawTopFoodsChart(range.top_foods || []);
  drawComplianceChart(compDates, compVals);

  // Streak
  let streak = 0;
  const today_d = new Date();
  for (let i = 0; i < 60; i++) {
    const d = new Date(today_d); d.setDate(d.getDate() - i);
    if ((range.meals[ymd(d)]?.cal || 0) > 0) streak++;
    else if (i > 0) break;
  }
  const last7 = cIn.slice(-7);
  document.getElementById("streak-info").innerHTML =
    `🔥 <strong>${streak}</strong> ngày liên tục có log<br>` +
    `🎯 TDEE: <strong>${profile.tdee}</strong> kcal/ngày<br>` +
    `📊 TB ${last7.length} ngày: <strong>${Math.round(last7.reduce((a,b)=>a+b,0)/Math.max(1,last7.length))}</strong> kcal/ngày`;
}

function drawWeightChart(dates, vals) {
  if (!charts.weight) charts.weight = echarts.init(document.getElementById('chart-weight'));
  const targetLine = profile.goal ? [{
    name: 'Mục tiêu',
    yAxis: profile.goal,
    lineStyle: { color: '#ee6666', type: 'dashed', width: 2 },
    label: { formatter: 'Mục tiêu: {c} kg', color: '#ee6666' }
  }] : [];
  charts.weight.setOption({
    grid: { top: 20, right: 20, bottom: 30, left: 45 },
    tooltip: { trigger: 'axis' },
    xAxis: { type: 'category', data: dates, axisLabel: { fontSize: 10 } },
    yAxis: { type: 'value', scale: true, axisLabel: { fontSize: 10, formatter: '{value} kg' } },
    series: [{
      data: vals, type: 'line', smooth: true, connectNulls: true,
      symbol: 'circle', symbolSize: 6,
      lineStyle: { color: '#00bfa5', width: 3 },
      itemStyle: { color: '#00bfa5' },
      areaStyle: {
        color: new echarts.graphic.LinearGradient(0,0,0,1, [
          {offset:0, color:'rgba(0,191,165,0.4)'},
          {offset:1, color:'rgba(0,191,165,0.02)'}
        ])
      },
      markLine: { silent: true, symbol: 'none', data: targetLine }
    }]
  });
}

function drawMacroChart(protein, totalCal) {
  if (!charts.macro) charts.macro = echarts.init(document.getElementById('chart-macro'));
  const proCal = protein * 4;
  const fatCal = totalCal * 0.30; // estimate
  const carbCal = Math.max(0, totalCal - proCal - fatCal);
  charts.macro.setOption({
    tooltip: { trigger: 'item', formatter: '{b}: {c} kcal ({d}%)' },
    legend: { bottom: 0, fontSize: 11 },
    series: [{
      type: 'pie', radius: ['45%', '70%'],
      center: ['50%', '42%'],
      avoidLabelOverlap: false,
      label: { show: false },
      data: [
        { value: Math.round(proCal), name: 'Protein', itemStyle: {color:'#00bfa5'} },
        { value: Math.round(carbCal), name: 'Carb', itemStyle: {color:'#fac858'} },
        { value: Math.round(fatCal), name: 'Fat', itemStyle: {color:'#fc8452'} },
      ]
    }]
  });
}

function drawCalChart(dates, cIn, cOut) {
  if (!charts.cal) charts.cal = echarts.init(document.getElementById('chart-cal'));
  charts.cal.setOption({
    grid: { top: 30, right: 20, bottom: 30, left: 50 },
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    legend: { top: 0, fontSize: 11, data:['Calo nạp','Calo đốt'] },
    xAxis: { type: 'category', data: dates, axisLabel: { fontSize: 10 } },
    yAxis: { type: 'value', axisLabel: { fontSize: 10 } },
    series: [
      { name: 'Calo nạp', type: 'bar', data: cIn, itemStyle: {color:'#5470c6'}, barMaxWidth: 22 },
      { name: 'Calo đốt', type: 'bar', data: cOut, itemStyle: {color:'#91cc75'}, barMaxWidth: 22 },
    ]
  });
}

function drawTopFoodsChart(foods) {
  if (!charts.top) charts.top = echarts.init(document.getElementById('chart-top-foods'));
  const sorted = foods.slice(0, 8).reverse();
  charts.top.setOption({
    grid: { top: 10, right: 30, bottom: 20, left: 130 },
    tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
    xAxis: { type: 'value', axisLabel: { fontSize: 10 } },
    yAxis: { type: 'category', data: sorted.map(f => f.name), axisLabel: { fontSize: 10 } },
    series: [{
      type: 'bar', data: sorted.map(f => f.cnt),
      itemStyle: {
        color: new echarts.graphic.LinearGradient(0,0,1,0,[
          {offset:0, color:'#00bfa5'},{offset:1, color:'#5470c6'}
        ])
      },
      label: { show: true, position: 'right', fontSize: 10 },
      barMaxWidth: 18
    }]
  });
}

function drawComplianceChart(dates, vals) {
  if (!charts.comp) charts.comp = echarts.init(document.getElementById('chart-compliance'));
  charts.comp.setOption({
    grid: { top: 20, right: 20, bottom: 30, left: 45 },
    tooltip: { trigger: 'axis', formatter: p => p[0].name + ': ' + (p[0].value || 'không có') + '%' },
    xAxis: { type: 'category', data: dates, axisLabel: { fontSize: 10 } },
    yAxis: { type: 'value', max: 150, axisLabel: { fontSize: 10, formatter: '{value}%' } },
    series: [{
      data: vals, type: 'bar', connectNulls: false,
      itemStyle: {
        color: function(p) {
          const v = p.value;
          if (v == null) return '#e5e7eb';
          if (v < 80) return '#fac858';
          if (v <= 100) return '#91cc75';
          return '#ee6666';
        }
      },
      markLine: { silent: true, symbol: 'none', data: [
        { yAxis: 100, lineStyle: { color: '#ee6666', type: 'dashed' }, label: { formatter: 'TDEE 100%' } }
      ]}
    }]
  });
}

// ============ WEIGHT INPUT VALIDATION ============
function _normalizeWeight(raw) {
  if (raw === null || raw === undefined) return null;
  let s = String(raw).trim();
  if (!s) return null;
  s = s.replace(',', '.');
  const n = parseFloat(s);
  if (!isFinite(n)) return null;
  if (n <= 0 || n > 500) return null;
  return Math.round(n * 10) / 10;
}
function _validateWeightOrAlert(raw, label) {
  const v = _normalizeWeight(raw);
  if (v === null) {
    alert(`${label || 'Cân nặng'} không hợp lệ. Chỉ chấp nhận số từ 0.1 đến 500, làm tròn đến 1 chữ số thập phân (ví dụ: 63.1).`);
    return null;
  }
  return v;
}

async function logWeight() {
  const raw = document.getElementById("weight-today").value;
  const v = _validateWeightOrAlert(raw, 'Cân nặng hôm nay');
  if (v === null) return;
  await API.post('/weight', {date: ymd(new Date()), value: v});
  profile.weight = v;
  await API.post('/profile', profile);
  document.getElementById("weight-today").value = "";
  renderDashboard();
}

// ============ MENU ============
let _menuActiveCat = 'rau';
let _menuActiveDay = null;
// Week menu edits (in-memory, survives page nav but resets on reload — could persist to API later)
let _weekMenuEdits = JSON.parse(localStorage.getItem('_weekMenuEdits') || 'null') || null;
// Use edits if exist, else default
function getWeekMenu() {
  return _weekMenuEdits || PLANNED_MENU.map(p => ({...p}));
}

async function renderMenu() {
  loadDailyMenu();
  renderWeekGrid();
  // Load food library from API if not yet loaded
  if (!_foodLibLoaded) await loadFoodLibrary();
  renderFoodCats();
}

// ============ DAILY AI MENU (phase-aware) ============
let _dailyMenuItems = [];  // cache để edit modal đọc lại

async function loadDailyMenu() {
  const card = document.getElementById('daily-menu-card');
  const grid = document.getElementById('daily-menu-grid');
  const banner = document.getElementById('daily-menu-banner');
  const empty = document.getElementById('daily-menu-empty');
  const emoji = document.getElementById('daily-menu-emoji');
  if (!card || !grid) return;

  // Chỉ hiện cho user nữ
  if (!_currentUser || _currentUser.gender !== 'female') {
    card.style.display = 'none';
    return;
  }

  card.style.display = 'block';
  grid.innerHTML = '<div class="daily-menu-empty">Đang tải...</div>';
  empty.style.display = 'none';

  let data;
  try {
    data = await API.get('/menu-plan/today');
  } catch (e) {
    grid.innerHTML = '';
    empty.style.display = 'block';
    empty.textContent = 'Không tải được menu. Hãy thử lại sau.';
    return;
  }

  const phase = data.phase_info;
  // Banner theo phase
  if (phase) {
    const isMenstrual = phase.is_period_active;
    const isPMS = phase.in_pms;
    if (isMenstrual) {
      banner.className = 'daily-menu-banner menstrual';
      banner.innerHTML = `🩸 <b>Đang trong kỳ kinh</b> (ngày ${phase.day_in_cycle}/${phase.cycle_length}). 
        Menu hôm nay đã được điều chỉnh sang chế độ <b>bồi bổ</b> — tạm dừng giảm/tăng cân, 
        ưu tiên sắt và magie. Quay lại thực đơn mục tiêu sau ${phase.resume_goal_in || '~'} ngày.`;
      emoji.textContent = '🩸';
    } else if (isPMS) {
      banner.className = 'daily-menu-banner pms';
      banner.innerHTML = `⚠️ <b>Giai đoạn PMS</b> (ngày ${phase.day_in_cycle}/${phase.cycle_length}). 
        Giảm nhẹ cường độ, tăng canxi/B6/magie. Kỳ kinh tiếp theo trong ${phase.next_period_in} ngày.`;
      emoji.textContent = '🌙';
    } else {
      banner.className = 'daily-menu-banner normal';
      const phaseName = {follicular:'Nang trứng', ovulation:'Rụng trứng', luteal:'Hoàng thể'}[phase.phase] || phase.phase;
      banner.innerHTML = `✅ <b>${phaseName}</b> (ngày ${phase.day_in_cycle}/${phase.cycle_length}). 
        Menu theo mục tiêu của bạn. Kỳ kinh tiếp theo trong ${phase.next_period_in} ngày.`;
      emoji.textContent = '🌸';
    }
    banner.style.display = 'block';
  } else {
    banner.style.display = 'none';
  }

  // Items
  if (!data.items || data.items.length === 0) {
    grid.innerHTML = '';
    empty.style.display = 'block';
    if (data.reason === 'no_cycle_data') {
      empty.innerHTML = '🌸 Hãy <b>đánh dấu ngày hành kinh</b> trong tab Chu kỳ để AI sinh menu phù hợp với bạn.';
    } else if (data.reason === 'no_profile_or_tdee') {
      empty.innerHTML = '⚙️ Hãy cập nhật <b>cân nặng, chiều cao, tuổi, mục tiêu</b> trong Hồ sơ sức khỏe để AI biết tính TDEE.';
    } else if (data.reason && data.reason.startsWith('gemini_error')) {
      empty.innerHTML = '⚠️ Lỗi gọi AI. Hãy bấm 🔄 để thử lại sau.';
    } else {
      empty.textContent = 'Chưa có menu cho hôm nay.';
    }
    return;
  }

  empty.style.display = 'none';
  _dailyMenuItems = data.items;
  const MEAL_LABEL = {breakfast:'🌅 Sáng', lunch:'☀️ Trưa', dinner:'🌙 Tối'};
  grid.innerHTML = data.items.map(it => {
    const cls = it.consumed ? 'consumed' : (it.skipped ? 'skipped' : '');
    const badge = it.consumed ? '<div class="daily-menu-meal-badge">✓ Đã ăn</div>' : '';
    const stats = [
      `<span class="kcal">${Math.round(it.cal||0)} kcal</span>`,
      it.protein ? `P ${Math.round(it.protein)}g` : '',
      it.carb ? `C ${Math.round(it.carb)}g` : '',
      it.fat ? `F ${Math.round(it.fat)}g` : '',
      it.grams ? `${Math.round(it.grams)}g` : ''
    ].filter(Boolean).join(' · ');

    let actions = '';
    if (it.consumed) {
      actions = `<button class="btn-undo" onclick="undoConsumeMenu(${it.id})">↶ Hoàn tác</button>`;
    } else {
      actions = `
        <button class="btn-eat" onclick="consumeMenu(${it.id})">✓ Đã ăn</button>
        <button class="btn-edit-meal" onclick="editMenuItem(${it.id})" title="Chỉnh sửa">✏️</button>
        <button class="btn-swap-meal" onclick="swapMenuItem(${it.id})" title="Yêu cầu AI gợi ý món khác">🔀</button>
        <button class="btn-skip" onclick="skipMenu(${it.id})">Bỏ</button>`;
    }

    return `
      <div class="daily-menu-meal ${cls}">
        ${badge}
        <div class="daily-menu-meal-type">${MEAL_LABEL[it.meal_type] || it.meal_type}</div>
        <div class="daily-menu-meal-name">${escapeHtml(it.name)}</div>
        <div class="daily-menu-meal-stats">${stats}</div>
        ${it.reason ? `<div class="daily-menu-meal-reason">${escapeHtml(it.reason)}</div>` : ''}
        <div class="daily-menu-meal-actions">${actions}</div>
      </div>
    `;
  }).join('');
}

async function consumeMenu(pid) {
  try {
    await API.post(`/menu-plan/${pid}/consume`, {});
    loadDailyMenu();
    // Update dashboard if visible
    if (typeof renderDashboard === 'function') renderDashboard();
  } catch (e) {
    console.error('Không ghi nhận được: ' + (e.message || '')); alert('Không ghi nhận được: ' + (e.message || ''));
  }
}

async function skipMenu(pid) {
  try {
    await API.post(`/menu-plan/${pid}/skip`, {});
    loadDailyMenu();
  } catch (e) {
    console.error('Không bỏ qua được'); alert('Không bỏ qua được');
  }
}

async function undoConsumeMenu(pid) {
  try {
    await API.post(`/menu-plan/${pid}/unconsume`, {});
    loadDailyMenu();
    if (typeof renderDashboard === 'function') renderDashboard();
  } catch (e) {
    console.error('Không hoàn tác được'); alert('Không hoàn tác được');
  }
}

async function regenerateDailyMenu() {
  const btn = document.getElementById('daily-menu-refresh');
  const ok = await uxConfirm({
    title: 'Sinh lại menu?',
    message: 'AI sẽ tạo menu mới cho hôm nay. Các món đã đánh dấu "Đã ăn" sẽ bị giữ nguyên (không sinh lại nếu có món đã ăn).',
    confirmLabel: 'Sinh lại',
    cancelLabel: 'Hủy'
  });
  if (!ok) return;
  if (btn) { btn.disabled = true; btn.textContent = '⏳'; }
  try {
    await API.post('/menu-plan/regenerate', {});
    await loadDailyMenu();
  } catch (e) {
    console.error(e.message || 'Không sinh lại được'); alert(e.message || 'Không sinh lại được');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🔄'; }
  }
}

function editMenuItem(pid) {
  const it = _dailyMenuItems.find(x => x.id === pid);
  if (!it) return;
  const m = document.getElementById('menu-edit-modal');
  if (!m) return;
  document.getElementById('me-id').value = pid;
  document.getElementById('me-name').value = it.name || '';
  document.getElementById('me-grams').value = Math.round(it.grams || 0);
  document.getElementById('me-cal').value = Math.round(it.cal || 0);
  document.getElementById('me-protein').value = Math.round((it.protein || 0) * 10) / 10;
  document.getElementById('me-carb').value = Math.round((it.carb || 0) * 10) / 10;
  document.getElementById('me-fat').value = Math.round((it.fat || 0) * 10) / 10;
  document.getElementById('me-reason').value = it.reason || '';
  m.classList.add('show');
}

function closeMenuEditModal() {
  document.getElementById('menu-edit-modal')?.classList.remove('show');
}

async function saveMenuEdit() {
  const pid = parseInt(document.getElementById('me-id').value, 10);
  const payload = {
    name: document.getElementById('me-name').value.trim(),
    grams: parseFloat(document.getElementById('me-grams').value) || 0,
    cal: parseFloat(document.getElementById('me-cal').value) || 0,
    protein: parseFloat(document.getElementById('me-protein').value) || 0,
    carb: parseFloat(document.getElementById('me-carb').value) || 0,
    fat: parseFloat(document.getElementById('me-fat').value) || 0,
    reason: document.getElementById('me-reason').value.trim()
  };
  if (!payload.name) { alert('Tên món không được rỗng'); return; }
  const btn = document.getElementById('me-save-btn');
  if (btn) { btn.disabled = true; btn.textContent = 'Đang lưu...'; }
  try {
    const res = await fetch(`/api/menu-plan/${pid}`, {
      method: 'PATCH',
      headers: {'Content-Type': 'application/json'},
      credentials: 'same-origin',
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || 'Lưu thất bại');
    }
    closeMenuEditModal();
    await loadDailyMenu();
  } catch (e) {
    alert(e.message || 'Không lưu được');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '💾 Lưu'; }
  }
}

async function swapMenuItem(pid) {
  const it = _dailyMenuItems.find(x => x.id === pid);
  if (!it) return;
  const ok = await uxConfirm({
    title: 'Yêu cầu món khác?',
    message: `AI sẽ gợi ý món khác thay cho "${it.name}". Hai bữa còn lại không đổi.`,
    confirmLabel: 'Đổi món',
    cancelLabel: 'Hủy'
  });
  if (!ok) return;
  // Hiển thị loading state ngay trên card
  const card = document.querySelector(`.daily-menu-meal [onclick="swapMenuItem(${pid})"]`)?.closest('.daily-menu-meal');
  if (card) card.style.opacity = '0.5';
  try {
    await API.post(`/menu-plan/${pid}/regenerate-one`, {});
    await loadDailyMenu();
  } catch (e) {
    if (card) card.style.opacity = '';
    alert(e.message || 'Không đổi được món');
  }
}

// ---- WEEK GRID ----
function renderWeekGrid() {
  const grid = document.getElementById('week-grid');
  if (!grid) return;
  const today = ymd(new Date());
  const now = new Date();
  const dayOfWeek = now.getDay();
  const monday = new Date(now);
  monday.setDate(now.getDate() - (dayOfWeek === 0 ? 6 : dayOfWeek - 1));
  const DAY_LABELS = ['T2','T3','T4','T5','T6','T7','CN'];
  const DAY_FULL = ['Thứ 2','Thứ 3','Thứ 4','Thứ 5','Thứ 6','Thứ 7','Chủ nhật'];
  const menu = getWeekMenu();

  grid.innerHTML = menu.map((p, i) => {
    const d = new Date(monday);
    d.setDate(monday.getDate() + i);
    const ds = ymd(d);
    const isToday = ds === today;
    return `
      <div class="week-card${isToday ? ' active-day' : ''}" onclick="showWeekDay(${i}, '${DAY_FULL[i]}', '${ds}')">
        <button class="wc-edit-btn" onclick="event.stopPropagation();editWeekDay(${i})">✏️ Sửa</button>
        <div class="wc-day">${DAY_LABELS[i]}</div>
        <div class="wc-date">${d.getDate()}</div>
        <div class="wc-meal">
          🌅 ${p.s.substring(0,38)}${p.s.length>38?'…':''}<br>
          ☀ ${p.t.substring(0,30)}${p.t.length>30?'…':''}<br>
          🌙 ${p.o.substring(0,30)}${p.o.length>30?'…':''}
        </div>
        <div class="wc-ai-tag">✨ Gợi ý AI</div>
      </div>
    `;
  }).join('');
}

function showWeekDay(idx, dayName, dateStr) {
  const menu = getWeekMenu();
  const p = menu[idx];
  const ex = PLANNED_EX[idx];
  const detail = document.getElementById('week-detail');
  const title = document.getElementById('week-detail-title');
  const meals = document.getElementById('week-detail-meals');
  if (_menuActiveDay === idx && detail.classList.contains('show') && !detail.dataset.editing) {
    detail.classList.remove('show');
    _menuActiveDay = null;
    return;
  }
  _menuActiveDay = idx;
  detail.dataset.editing = '';
  title.textContent = `${dayName} — ${dateStr}`;
  meals.innerHTML = `
    <div class="wd-meal"><div class="wd-meal-icon">🌅</div><div class="wd-meal-body"><div class="wd-meal-label">Bữa sáng</div><div class="wd-meal-text">${p.s}</div></div></div>
    <div class="wd-meal"><div class="wd-meal-icon">☀️</div><div class="wd-meal-body"><div class="wd-meal-label">Bữa trưa</div><div class="wd-meal-text">${p.t}</div></div></div>
    <div class="wd-meal"><div class="wd-meal-icon">🌙</div><div class="wd-meal-body"><div class="wd-meal-label">Bữa tối</div><div class="wd-meal-text">${p.o}</div></div></div>
    <div class="wd-meal" style="border-left-color:var(--purple)"><div class="wd-meal-icon">🏃</div><div class="wd-meal-body"><div class="wd-meal-label">Vận động</div><div class="wd-meal-text">${ex}</div></div></div>
  `;
  detail.classList.add('show');
  detail.scrollIntoView({behavior:'smooth', block:'nearest'});
}

function editWeekDay(idx) {
  const menu = getWeekMenu();
  const p = menu[idx];
  const DAY_FULL = ['Thứ 2','Thứ 3','Thứ 4','Thứ 5','Thứ 6','Thứ 7','Chủ nhật'];
  const detail = document.getElementById('week-detail');
  const title = document.getElementById('week-detail-title');
  const meals = document.getElementById('week-detail-meals');
  _menuActiveDay = idx;
  detail.dataset.editing = '1';
  title.textContent = `✏️ Chỉnh sửa — ${DAY_FULL[idx]}`;
  meals.innerHTML = `
    <div class="wd-meal"><div class="wd-meal-icon">🌅</div><div class="wd-meal-body">
      <div class="wd-meal-label">Bữa sáng</div>
      <textarea class="wd-edit-input" id="wd-edit-s">${p.s}</textarea>
    </div></div>
    <div class="wd-meal"><div class="wd-meal-icon">☀️</div><div class="wd-meal-body">
      <div class="wd-meal-label">Bữa trưa</div>
      <textarea class="wd-edit-input" id="wd-edit-t">${p.t}</textarea>
    </div></div>
    <div class="wd-meal"><div class="wd-meal-icon">🌙</div><div class="wd-meal-body">
      <div class="wd-meal-label">Bữa tối</div>
      <textarea class="wd-edit-input" id="wd-edit-o">${p.o}</textarea>
    </div></div>
    <div style="display:flex;gap:8px;margin-top:8px;">
      <button class="btn-primary" style="flex:1;padding:8px;" onclick="saveWeekDay(${idx})">💾 Lưu</button>
      <button class="btn-secondary" style="flex:1;padding:8px;" onclick="resetWeekDay(${idx})">↩ Mặc định</button>
      <button class="btn-secondary" style="flex:1;padding:8px;" onclick="document.getElementById('week-detail').classList.remove('show');_menuActiveDay=null;">Đóng</button>
    </div>
  `;
  detail.classList.add('show');
  detail.scrollIntoView({behavior:'smooth', block:'nearest'});
}

function saveWeekDay(idx) {
  if (!_weekMenuEdits) _weekMenuEdits = getWeekMenu();
  _weekMenuEdits[idx].s = document.getElementById('wd-edit-s').value.trim() || _weekMenuEdits[idx].s;
  _weekMenuEdits[idx].t = document.getElementById('wd-edit-t').value.trim() || _weekMenuEdits[idx].t;
  _weekMenuEdits[idx].o = document.getElementById('wd-edit-o').value.trim() || _weekMenuEdits[idx].o;
  try { localStorage.setItem('_weekMenuEdits', JSON.stringify(_weekMenuEdits)); } catch(e){}
  document.getElementById('week-detail').classList.remove('show');
  document.getElementById('week-detail').dataset.editing = '';
  _menuActiveDay = null;
  renderWeekGrid();
}

function resetWeekDay(idx) {
  if (!_weekMenuEdits) return;
  _weekMenuEdits[idx] = {...PLANNED_MENU[idx]};
  try { localStorage.setItem('_weekMenuEdits', JSON.stringify(_weekMenuEdits)); } catch(e){}
  editWeekDay(idx); // re-render edit panel with defaults
}

// ---- FOOD FLIP CARDS (API-driven) ----
function getFoodItems(catId) {
  return _foodLibByCat[catId] || [];
}

function renderFoodCats() {
  const tabs = document.getElementById('food-cat-tabs');
  const grid = document.getElementById('food-cat-grid');
  if (!tabs || !grid) return;
  if (!_foodLibLoaded) { grid.innerHTML = '<div style="padding:24px;text-align:center;color:var(--muted);">Đang tải...</div>'; return; }

  const catEntries = Object.entries(_foodLibCats); // [{catId, label}]
  // If active cat not in list, pick first
  if (!_foodLibCats[_menuActiveCat] && catEntries.length) _menuActiveCat = catEntries[0][0];

  // Populate category select in modal
  const sel = document.getElementById('fm-cat');
  if (sel) {
    sel.innerHTML = '';
    catEntries.forEach(([id, label]) => {
      const o = document.createElement('option');
      o.value = id; o.textContent = label;
      sel.appendChild(o);
    });
  }

  const isAdmin = _currentUser && _currentUser.role === 'admin';

  // Search box (insert before tabs if not present)
  let searchWrap = document.getElementById('food-search-wrap');
  if (!searchWrap) {
    searchWrap = document.createElement('div');
    searchWrap.id = 'food-search-wrap';
    searchWrap.style.cssText = 'margin-bottom:8px;';
    searchWrap.innerHTML = `<input type="text" id="food-search-input" placeholder="🔍 Tìm món..." style="width:100%;padding:8px 12px;border:1.5px solid var(--border);border-radius:20px;font-size:13px;background:var(--bg);color:var(--text);outline:none;box-sizing:border-box;" oninput="filterFoodGrid()">`;
    tabs.parentNode.insertBefore(searchWrap, tabs);
  }

  // Admin bulk import/export buttons (inject once)
  if (isAdmin && !document.getElementById('food-bulk-btns')) {
    const toolbar = document.getElementById('food-toolbar-normal');
    if (toolbar) {
      const wrap = document.createElement('span');
      wrap.id = 'food-bulk-btns';
      wrap.style.cssText = 'display:inline-flex;gap:4px;';
      wrap.innerHTML = `
        <button style="padding:5px 10px;font-size:11px;border-radius:16px;background:var(--bg);border:1px solid var(--border);cursor:pointer;font-weight:600;color:var(--text);" onclick="foodLibImportCSV()" title="Import CSV/JSON">📥 Import</button>
        <button style="padding:5px 10px;font-size:11px;border-radius:16px;background:var(--bg);border:1px solid var(--border);cursor:pointer;font-weight:600;color:var(--text);" onclick="foodLibExportCSV()" title="Export CSV">📤 Export</button>`;
      toolbar.appendChild(wrap);
    }
  }

  tabs.innerHTML = catEntries.map(([id, label]) =>
    `<div class="food-cat-tab${id === _menuActiveCat ? ' active' : ''}" onclick="switchFoodCat('${id}')">${label}</div>`
  ).join('');

  const searchQ = (document.getElementById('food-search-input')?.value || '').toLowerCase().trim();
  let items = getFoodItems(_menuActiveCat);
  // Filter by search query across ALL categories if searching
  if (searchQ) {
    items = _foodLibItems.filter(f => f.name.toLowerCase().includes(searchQ));
  }

  const cards = items.map((f, i) => buildFlipCard(_menuActiveCat, f, i, isAdmin)).join('');

  grid.innerHTML = cards +
    `<div class="flip-card-add" onclick="openFoodModal(null)">
      <span style="font-size:28px;">＋</span>
      <span>Thêm món</span>
    </div>`;

  // Re-apply delete mode class if active
  if (_deleteMode) grid.classList.add('delete-mode');
}

function buildFlipCard(catId, f, idx, isAdmin) {
  const img = f.image_url || '';
  const emoji = getCatEmoji(catId);
  const frontImg = img
    ? `<img class="fc-img" src="${img}" alt="${escapeHtml(f.name)}" loading="lazy">`
    : `<div class="fc-img-placeholder">${emoji}</div>`;

  // Badge logic
  let badge = '';
  if (f.is_override) badge = '<span class="fc-badge fc-badge-override">✏️ Đã chỉnh</span>';
  else if (f.is_custom) badge = '<span class="fc-badge fc-badge-custom">🔒 Của tôi</span>';

  // Action buttons depend on item type + role
  let actions = '';
  if (isAdmin && !f.is_custom && !f.is_override) {
    // Admin on base item
    actions = `
      <button class="fc-btn fc-btn-edit" onclick="event.stopPropagation();openFoodModal('${catId}',${idx})">✏️ Sửa (chung)</button>
      <button class="fc-btn fc-btn-del" onclick="event.stopPropagation();deleteFoodItem(${f.id},${f.override_id || 'null'},${JSON.stringify(f.is_custom)})">🗑</button>`;
  } else if (f.is_override) {
    // Override item — can edit or reset
    actions = `
      <button class="fc-btn fc-btn-edit" onclick="event.stopPropagation();openFoodModal('${catId}',${idx})">✏️ Sửa</button>
      <button class="fc-btn fc-btn-reset" onclick="event.stopPropagation();resetFoodItem(${f.id})">🔄 Gốc</button>`;
  } else if (f.is_custom) {
    // User custom item — can edit or delete
    actions = `
      <button class="fc-btn fc-btn-edit" onclick="event.stopPropagation();openFoodModal('${catId}',${idx})">✏️ Sửa</button>
      <button class="fc-btn fc-btn-del" onclick="event.stopPropagation();deleteFoodItem(${f.id || 'null'},${f.override_id || 'null'},true)">🗑</button>`;
  } else {
    // Regular user on base item — edit creates override, can hide
    actions = `
      <button class="fc-btn fc-btn-edit" onclick="event.stopPropagation();openFoodModal('${catId}',${idx})">✏️ Sửa</button>
      <button class="fc-btn fc-btn-hide" onclick="event.stopPropagation();hideFoodItem(${f.id})">👁 Ẩn</button>`;
  }

  // Unique card ID using item's server id or override_id
  const cardKey = f.override_id ? `ov-${f.override_id}` : `b-${f.id}`;

  return `
    <div class="flip-card" id="fc-${cardKey}" onclick="flipCardOrSelect('${cardKey}',event)">
      <div class="fc-checkbox-wrap">
        <input type="checkbox" class="fc-checkbox" data-card-key="${cardKey}" data-fid="${f.id || ''}" data-ovid="${f.override_id || ''}" data-custom="${f.is_custom ? 1 : 0}"
          onclick="event.stopPropagation();toggleFoodSelect('${cardKey}')">
      </div>
      ${badge}
      <div class="flip-card-inner">
        <div class="flip-card-front">
          ${frontImg}
          <div class="fc-upload-hint" title="Upload ảnh" onclick="event.stopPropagation();triggerFoodImgUpload(${f.id || 'null'},${f.override_id || 'null'})">📷</div>
          <div class="fc-name-bar">${escapeHtml(f.name)}</div>
        </div>
        <div class="flip-card-back">
          <div class="fc-back-name">${escapeHtml(f.name)}</div>
          <div class="fc-back-unit">${f.unit || '100g'}</div>
          <div class="fc-nutrient"><span>Calo</span><strong style="color:var(--accent)">${f.cal} kcal</strong></div>
          <div class="fc-nutrient"><span>Protein</span><strong>${f.protein || 0}g</strong></div>
          ${f.carb != null ? `<div class="fc-nutrient"><span>Carb</span><strong>${f.carb}g</strong></div>` : ''}
          ${f.fat != null ? `<div class="fc-nutrient"><span>Fat</span><strong>${f.fat}g</strong></div>` : ''}
          <div class="fc-actions">
            ${actions}
          </div>
        </div>
      </div>
    </div>
  `;
}

function getCatEmoji(catId) {
  const map = {rau:'🥬',thit:'🥩',ca:'🐟',dau:'🫘',tinh_bot:'🍚',trai_cay:'🍎',hat:'🌰',sua:'🥛',canh:'🍲',do_uong:'🥤'};
  return map[catId] || '🍽';
}

let _deleteMode = false;
let _selectedItems = new Set(); // cardKey strings

function flipCardOrSelect(cardKey, event) {
  if (_deleteMode) {
    const cb = document.querySelector(`.fc-checkbox[data-card-key="${cardKey}"]`);
    if (cb) { cb.checked = !cb.checked; toggleFoodSelect(cardKey); }
    return;
  }
  flipCard(cardKey);
}

function flipCard(cardKey) {
  const el = document.getElementById(`fc-${cardKey}`);
  if (el) el.classList.toggle('flipped');
}

// ---- DELETE MODE ----
function enterDeleteMode() {
  _deleteMode = true;
  _selectedItems.clear();
  document.getElementById('food-toolbar-normal').style.display = 'none';
  document.getElementById('food-toolbar-delete').style.display = 'flex';
  const grid = document.getElementById('food-cat-grid');
  if (grid) grid.classList.add('delete-mode');
  updateDeleteCount();
  // Un-flip all cards
  document.querySelectorAll('.flip-card.flipped').forEach(c => c.classList.remove('flipped'));
}

function exitDeleteMode() {
  _deleteMode = false;
  _selectedItems.clear();
  document.getElementById('food-toolbar-normal').style.display = 'flex';
  document.getElementById('food-toolbar-delete').style.display = 'none';
  const grid = document.getElementById('food-cat-grid');
  if (grid) grid.classList.remove('delete-mode');
  // Uncheck all
  document.querySelectorAll('.fc-checkbox').forEach(cb => { cb.checked = false; });
  document.querySelectorAll('.flip-card.selected').forEach(c => c.classList.remove('selected'));
}

function toggleFoodSelect(cardKey) {
  const cb = document.querySelector(`.fc-checkbox[data-card-key="${cardKey}"]`);
  const card = document.getElementById(`fc-${cardKey}`);
  if (cb && cb.checked) {
    _selectedItems.add(cardKey);
    if (card) card.classList.add('selected');
  } else {
    _selectedItems.delete(cardKey);
    if (card) card.classList.remove('selected');
  }
  updateDeleteCount();
}

function updateDeleteCount() {
  const label = document.getElementById('delete-count-label');
  if (label) label.textContent = `${_selectedItems.size} đã chọn`;
}

let _selectAllState = false;
function toggleSelectAll() {
  _selectAllState = !_selectAllState;
  const grid = document.getElementById('food-cat-grid');
  if (!grid) return;
  const checkboxes = grid.querySelectorAll('.fc-checkbox');
  checkboxes.forEach(cb => {
    cb.checked = _selectAllState;
    const cardKey = cb.dataset.cardKey;
    const card = document.getElementById(`fc-${cardKey}`);
    if (_selectAllState) {
      _selectedItems.add(cardKey);
      if (card) card.classList.add('selected');
    } else {
      _selectedItems.delete(cardKey);
      if (card) card.classList.remove('selected');
    }
  });
  updateDeleteCount();
  const btns = document.querySelectorAll('#food-toolbar-delete button');
  btns.forEach(b => {
    if (b.textContent.includes('Chọn tất cả') || b.textContent.includes('Bỏ chọn')) {
      b.textContent = _selectAllState ? '☐ Bỏ chọn tất cả' : '☑ Chọn tất cả';
    }
  });
}

async function confirmDeleteSelected() {
  if (_selectedItems.size === 0) {
    await uxNotify({title: 'Chưa chọn món', message: 'Vui lòng tích chọn ít nhất 1 món để xóa.', type: 'warn'});
    return;
  }
  // Collect selected items' data from checkboxes
  const toDelete = [];
  _selectedItems.forEach(cardKey => {
    const cb = document.querySelector(`.fc-checkbox[data-card-key="${cardKey}"]`);
    if (!cb) return;
    toDelete.push({
      fid: cb.dataset.fid ? parseInt(cb.dataset.fid) : null,
      ovid: cb.dataset.ovid ? parseInt(cb.dataset.ovid) : null,
      isCustom: cb.dataset.custom === '1'
    });
  });

  const baseCount = toDelete.filter(d => d.fid && !d.isCustom && !d.ovid).length;
  let msg = `Bạn muốn xóa <strong>${_selectedItems.size} món</strong> đã chọn?`;
  if (baseCount > 0) {
    const isAdmin = _currentUser && _currentUser.role === 'admin';
    msg += `<br><br><span style="color:var(--orange);font-size:11px;">⚠ ${baseCount} món gốc sẽ ${isAdmin ? 'bị xóa cho tất cả user' : 'bị ẩn cho riêng bạn'}.</span>`;
  }
  const ok = await uxConfirm({title: 'Xác nhận xóa', message: msg, confirmLabel: 'Xóa', cancelLabel: 'Hủy', danger: true});
  if (!ok) return;

  // Delete each item via API
  for (const d of toDelete) {
    try {
      const fid = d.fid || 0;
      await fetch(`/api/food-library/${fid}`, {
        method: 'DELETE',
        headers: {'Content-Type': 'application/json'},
        credentials: 'same-origin',
        body: JSON.stringify({override_id: d.ovid || undefined})
      });
    } catch(e) {
      console.warn('[food-library] batch delete error', e);
    }
  }

  _selectedItems.clear();
  _selectAllState = false;
  exitDeleteMode();
  await loadFoodLibrary();
  renderFoodCats();
}

async function triggerFoodImgUpload(fid, overrideId) {
  // fid = base food_library.id (or null for custom), overrideId = override id (or null)
  const itemId = fid || 0; // API needs a numeric fid
  if (!itemId && !overrideId) {
    alert('Không thể upload ảnh cho item không xác định.');
    return;
  }
  const inp = document.createElement('input');
  inp.type = 'file'; inp.accept = 'image/*';
  inp.onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;

    if (file.size > 9 * 1024 * 1024) {
      alert('Ảnh quá lớn (>9MB). Vui lòng chọn ảnh nhỏ hơn.');
      return;
    }

    try {
      const fd = new FormData();
      fd.append('image', file);
      const uploadRes = await fetch(`/api/food-library/${itemId}/image`, {
        method: 'POST',
        body: fd,
        credentials: 'same-origin'
      });
      if (!uploadRes.ok) {
        const err = await uploadRes.json().catch(() => ({}));
        throw new Error(err.error || 'Upload thất bại');
      }
      // Reload library to get updated image_url
      await loadFoodLibrary();
      renderFoodCats();
    } catch(err) {
      alert('Lỗi upload ảnh: ' + (err.message || err));
    }
  };
  inp.click();
}

function switchFoodCat(catId) {
  _menuActiveCat = catId;
  // Clear search when switching category
  const si = document.getElementById('food-search-input');
  if (si) si.value = '';
  renderFoodCats();
}

function filterFoodGrid() {
  renderFoodCats();
}

// ---- FOOD MODAL (add / edit) ----
let _foodModalMode = null; // null=add, {catId, idx, item}=edit

function openFoodModal(catId, idx) {
  const overlay = document.getElementById('food-modal-overlay');
  const title = document.getElementById('food-modal-title');
  // Populate cat select (renderFoodCats already does this, but ensure it's filled)
  const sel = document.getElementById('fm-cat');
  if (!sel.options.length) {
    Object.entries(_foodLibCats).forEach(([id, label]) => {
      const o = document.createElement('option'); o.value = id; o.textContent = label;
      sel.appendChild(o);
    });
  }
  // Reset AI zone
  _fmAiReset();

  if (catId !== null && idx !== undefined) {
    // Edit mode
    const items = getFoodItems(catId);
    const f = items[idx];
    if (!f) return;
    _foodModalMode = {catId, idx, item: f};
    title.textContent = '✏️ Chỉnh sửa thực phẩm';
    document.getElementById('fm-name').value = f.name || '';
    document.getElementById('fm-cal').value = f.cal || '';
    document.getElementById('fm-pro').value = f.protein || '';
    document.getElementById('fm-carb').value = f.carb != null ? f.carb : '';
    document.getElementById('fm-fat').value = f.fat != null ? f.fat : '';
    document.getElementById('fm-unit').value = f.unit || '100g';
    sel.value = catId;
    const imgSrc = f.image_url || '';
    const preview = document.getElementById('fm-img-preview');
    document.getElementById('fm-img-data').value = imgSrc;
    if (imgSrc) { preview.src = imgSrc; preview.classList.add('show'); }
    else preview.classList.remove('show');
  } else {
    // Add mode
    _foodModalMode = null;
    title.textContent = '+ Thêm món mới';
    ['fm-name','fm-cal','fm-pro','fm-carb','fm-fat','fm-img-data'].forEach(id => document.getElementById(id).value = '');
    document.getElementById('fm-unit').value = '100g';
    sel.value = _menuActiveCat;
    document.getElementById('fm-img-preview').classList.remove('show');
  }
  overlay.classList.add('show');
}

function closeFoodModal() {
  document.getElementById('food-modal-overlay').classList.remove('show');
  document.getElementById('fm-img-file').value = '';
  _fmAiReset();
}

function closeFoodModalOutside(e) {
  if (e.target === document.getElementById('food-modal-overlay')) closeFoodModal();
}

// ===== AI Food Recognition in Food Modal =====
let _fmAiFile = null;

function _fmAiReset() {
  _fmAiFile = null;
  const preview = document.getElementById('fm-ai-preview');
  const placeholder = document.getElementById('fm-ai-placeholder');
  const btn = document.getElementById('fm-ai-btn');
  const status = document.getElementById('fm-ai-status');
  if (preview) { preview.style.display = 'none'; preview.src = ''; }
  if (placeholder) placeholder.style.display = '';
  if (btn) { btn.disabled = true; btn.textContent = '🤖 Nhận diện AI'; }
  if (status) status.style.display = 'none';
  const fileInp = document.getElementById('fm-ai-file');
  if (fileInp) fileInp.value = '';
}

function fmAiPreview(inp) {
  const file = inp.files[0];
  if (!file) return;
  _fmAiFile = file;
  const preview = document.getElementById('fm-ai-preview');
  const placeholder = document.getElementById('fm-ai-placeholder');
  const btn = document.getElementById('fm-ai-btn');
  const reader = new FileReader();
  reader.onload = (ev) => {
    if (preview) { preview.src = ev.target.result; preview.style.display = 'block'; }
    if (placeholder) placeholder.style.display = 'none';
    if (btn) btn.disabled = false;
  };
  reader.readAsDataURL(file);
}

async function fmAiRecognize() {
  if (!_fmAiFile) return;
  const btn = document.getElementById('fm-ai-btn');
  const status = document.getElementById('fm-ai-status');
  btn.disabled = true;
  btn.textContent = '⏳ Đang nhận diện...';
  status.style.display = 'block';
  status.className = 'fm-ai-status';
  status.textContent = 'Đang gửi ảnh cho AI phân tích...';

  try {
    const fd = new FormData();
    fd.append('image', _fmAiFile);
    const res = await fetch('/api/recognize', {
      method: 'POST',
      body: fd,
      credentials: 'same-origin'
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || `HTTP ${res.status}`);
    }
    const data = await res.json();

    // Fill form with AI result
    document.getElementById('fm-name').value = data.name || '';
    document.getElementById('fm-cal').value = Math.round(data.cal_per_100g || 0);
    document.getElementById('fm-pro').value = Math.round((data.protein_per_100g || 0) * 10) / 10;
    document.getElementById('fm-carb').value = Math.round((data.carb_per_100g || 0) * 10) / 10;
    document.getElementById('fm-fat').value = Math.round((data.fat_per_100g || 0) * 10) / 10;
    document.getElementById('fm-unit').value = '100g';

    // Auto-attach: use server-saved URL (not base64) for image
    if (data.image_url) {
      document.getElementById('fm-img-data').value = data.image_url;
      const imgPreview = document.getElementById('fm-img-preview');
      imgPreview.src = data.image_url;
      imgPreview.classList.add('show');
    } else {
      // Fallback: use AI preview base64
      const aiPreview = document.getElementById('fm-ai-preview');
      if (aiPreview && aiPreview.src) {
        document.getElementById('fm-img-data').value = aiPreview.src;
        const imgPreview = document.getElementById('fm-img-preview');
        imgPreview.src = aiPreview.src;
        imgPreview.classList.add('show');
      }
    }

    const conf = data.confidence || 'medium';
    const confLabel = {high: '✅ Cao', medium: '⚠️ Trung bình', low: '❌ Thấp'}[conf] || conf;
    status.innerHTML = `<strong>AI nhận diện:</strong> ${escapeHtml(data.name)} — Độ tin cậy: ${confLabel}` +
      (data.note ? `<div style="font-size:11px;margin-top:4px;color:var(--muted);">${escapeHtml(data.note)}</div>` : '') +
      `<div style="font-size:11px;margin-top:4px;color:var(--accent);">Bạn có thể chỉnh sửa lại trước khi lưu.</div>`;
    status.className = 'fm-ai-status success';
    btn.textContent = '🤖 Nhận diện lại';
    btn.disabled = false;
  } catch(e) {
    status.textContent = 'Lỗi: ' + (e.message || 'Không nhận diện được');
    status.className = 'fm-ai-status error';
    btn.textContent = '🤖 Thử lại';
    btn.disabled = false;
  }
}

function previewFoodImg(inp) {
  const file = inp.files[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = (ev) => {
    const preview = document.getElementById('fm-img-preview');
    document.getElementById('fm-img-data').value = ev.target.result;
    preview.src = ev.target.result;
    preview.classList.add('show');
  };
  reader.readAsDataURL(file);
}

async function saveFoodItem() {
  const name = document.getElementById('fm-name').value.trim();
  if (!name) { await uxNotify({title: 'Thiếu thông tin', message: 'Vui lòng nhập tên món!', type: 'warn'}); return; }
  const category = document.getElementById('fm-cat').value;
  const cal = parseFloat(document.getElementById('fm-cal').value) || 0;
  const protein = parseFloat(document.getElementById('fm-pro').value) || 0;
  const carb = document.getElementById('fm-carb').value !== '' ? parseFloat(document.getElementById('fm-carb').value) : 0;
  const fat = document.getElementById('fm-fat').value !== '' ? parseFloat(document.getElementById('fm-fat').value) : 0;
  const unit = document.getElementById('fm-unit').value.trim() || '100g';
  const imgData = document.getElementById('fm-img-data').value;

  try {
    if (_foodModalMode) {
      // Edit existing
      const f = _foodModalMode.item;
      const fid = f.id || 0;
      const body = {name, category, cal, protein, carb, fat, unit};
      if (f.override_id) body.override_id = f.override_id;
      if (imgData && imgData !== f.image_url) body.image_url = imgData;
      const res = await API.patch(`/food-library/${fid}`, body);
      if (res.error) throw new Error(res.error);
    } else {
      // Add new
      const body = {name, category, cal, protein, carb, fat, unit};
      if (imgData) body.image_url = imgData;
      const res = await API.post('/food-library', body);
      if (res.error) throw new Error(res.error);
      _menuActiveCat = category;
    }
    closeFoodModal();
    await loadFoodLibrary();
    renderFoodCats();
  } catch(e) {
    await uxNotify({title: 'Lỗi lưu', message: e.message || 'Không lưu được', type: 'error'});
  }
}

async function deleteFoodItem(fid, overrideId, isCustom) {
  // Find name for confirm dialog
  const item = _foodLibItems.find(f =>
    (overrideId && f.override_id === overrideId) || (fid && f.id === fid)
  );
  const name = item ? item.name : 'món này';
  const ok = await uxConfirm({title: 'Xóa món', message: `Xóa <strong>${escapeHtml(name)}</strong> khỏi danh sách?`, confirmLabel: 'Xóa', cancelLabel: 'Hủy', danger: true});
  if (!ok) return;

  try {
    const id = fid || 0;
    const res = await fetch(`/api/food-library/${id}`, {
      method: 'DELETE',
      headers: {'Content-Type': 'application/json'},
      credentials: 'same-origin',
      body: JSON.stringify({override_id: overrideId || undefined})
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    await loadFoodLibrary();
    renderFoodCats();
  } catch(e) {
    await uxNotify({title: 'Lỗi xóa', message: e.message || 'Không xóa được', type: 'error'});
  }
}

async function resetFoodItem(fid) {
  const ok = await uxConfirm({
    title: 'Khôi phục gốc?',
    message: 'Xóa bản chỉnh sửa riêng và quay về dữ liệu gốc của admin.',
    confirmLabel: '🔄 Khôi phục',
    cancelLabel: 'Hủy'
  });
  if (!ok) return;
  try {
    const res = await API.post(`/food-library/${fid}/reset`, {});
    if (res.error) throw new Error(res.error);
    await loadFoodLibrary();
    renderFoodCats();
    await uxNotify({title: 'Đã khôi phục', message: 'Đã quay về bản gốc.', type: 'success'});
  } catch(e) {
    await uxNotify({title: 'Lỗi', message: e.message || 'Không khôi phục được', type: 'error'});
  }
}

async function hideFoodItem(fid) {
  const ok = await uxConfirm({
    title: 'Ẩn món này?',
    message: 'Món sẽ bị ẩn khỏi danh sách của bạn. Bạn có thể xem lại sau.',
    confirmLabel: '👁 Ẩn',
    cancelLabel: 'Hủy'
  });
  if (!ok) return;
  try {
    const res = await fetch(`/api/food-library/${fid}`, {
      method: 'DELETE',
      headers: {'Content-Type': 'application/json'},
      credentials: 'same-origin',
      body: JSON.stringify({})
    });
    const data = await res.json();
    if (data.error) throw new Error(data.error);
    await loadFoodLibrary();
    renderFoodCats();
  } catch(e) {
    await uxNotify({title: 'Lỗi', message: e.message || 'Không ẩn được', type: 'error'});
  }
}

// Food library is now loaded from API via loadFoodLibrary()

async function aiSuggestWeekMenu() {
  const btn = document.getElementById('btn-ai-menu');
  const result = document.getElementById('menu-ai-result');
  btn.disabled = true;
  btn.textContent = '⏳ Đang gợi ý...';
  result.classList.remove('show');
  const goal = profile.goal ? `mục tiêu cân nặng ${profile.goal}kg` : 'duy trì sức khỏe';
  const w = profile.weight ? `cân nặng hiện tại ${profile.weight}kg` : '';
  const tdee = profile.tdee ? `TDEE ${profile.tdee} kcal/ngày` : '';
  const prompt = `Bạn là chuyên gia dinh dưỡng. Người dùng có ${[w, tdee, goal].filter(Boolean).join(', ')}. Hãy gợi ý thực đơn 1 tuần (Thứ 2 đến Chủ nhật) gồm Sáng/Trưa/Tối phù hợp với mục tiêu. Dùng thực phẩm Việt Nam phổ biến, ngắn gọn, thực tế. Format: Thứ X: Sáng: ... | Trưa: ... | Tối: ...`;
  try {
    const res = await fetch('/api/ai/chat', {
      method: 'POST',
      headers: {'Content-Type':'application/json'},
      body: JSON.stringify({message: prompt, session_id: 'menu-suggest-' + Date.now()})
    });
    const data = await res.json();
    const text = data.reply || data.response || data.text || (data.error ? '❌ ' + data.error : 'Không có phản hồi');
    result.textContent = text;
    result.classList.add('show');
  } catch(e) {
    result.textContent = '❌ Lỗi kết nối: ' + e.message;
    result.classList.add('show');
  }
  btn.disabled = false;
  btn.innerHTML = '🤖 Gợi ý thực đơn theo mục tiêu của tôi';
}

// ============ SETTINGS ============
async function loadSettings() {
  // Health metrics
  document.getElementById("set-weight").value = profile.weight || "";
  document.getElementById("set-goal").value = profile.goal || "";
  document.getElementById("set-height").value = profile.height || "";
  document.getElementById("set-age").value = profile.age || "";
  document.getElementById("set-tdee").value = profile.tdee || 1500;
  // Personal info — fetch fresh if not yet loaded
  if (!_currentUser) {
    try {
      const authData = await API.get('/auth/me');
      if (authData && authData.user) _currentUser = authData.user;
    } catch(e) { /* ignore */ }
  }
  if (_currentUser) {
    const fn = document.getElementById("hp-full-name");
    if (fn) fn.value = _currentUser.full_name || "";
    // Gender radio
    const g = _currentUser.gender || "";
    document.querySelectorAll('input[name="hp-gender"]').forEach(r => {
      r.checked = (r.value === g);
    });
  }
}

async function savePersonalInfo() {
  const full_name = document.getElementById("hp-full-name").value.trim();
  const genderEl = document.querySelector('input[name="hp-gender"]:checked');
  const gender = genderEl ? genderEl.value : "";
  try {
    const res = await API.patch('/auth/me', {full_name, gender});
    if (res.error) {
      await uxNotify({title: 'Lưu thất bại', message: res.error, type: 'error'});
      return;
    }
    if (_currentUser) {
      _currentUser.full_name = full_name;
      _currentUser.gender = gender || null;
      renderUserAvatar(_currentUser);
      updateCycleNavVisibility();
    }
    await uxNotify({title: 'Đã lưu', message: 'Thông tin cá nhân đã được cập nhật', type: 'success'});
  } catch(e) {
    await uxNotify({title: 'Lỗi mạng', message: e.message || String(e), type: 'error'});
  }
}

async function saveProfile() {
  const rawW = document.getElementById("set-weight").value;
  const rawG = document.getElementById("set-goal").value;
  let w = null, g = null;
  if (rawW && rawW.trim()) {
    w = _validateWeightOrAlert(rawW, 'Cân nặng hiện tại');
    if (w === null) return;
  }
  if (rawG && rawG.trim()) {
    g = _validateWeightOrAlert(rawG, 'Cân nặng mục tiêu');
    if (g === null) return;
  }
  profile = {
    weight: w,
    goal: g,
    height: +document.getElementById("set-height").value || null,
    age: +document.getElementById("set-age").value || null,
    tdee: +document.getElementById("set-tdee").value || 1500,
  };
  try {
    await API.post('/profile', profile);
    await uxNotify({title: 'Đã lưu', message: 'Chỉ số sức khỏe đã được cập nhật', type: 'success'});
    renderDashboard();
  } catch(e) {
    await uxNotify({title: 'Lỗi', message: e.message || String(e), type: 'error'});
  }
}
async function exportData() {
  // Export by hitting the API for a wide date range
  const end = ymd(new Date());
  const startD = new Date(); startD.setFullYear(startD.getFullYear() - 10);
  const data = await API.get(`/range?start=${ymd(startD)}&end=${end}`);
  const blob = new Blob([JSON.stringify(data, null, 2)], {type: 'application/json'});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = 'health-data-' + Date.now() + '.json';
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
}

// ============ AI CHAT ============
let _chatSessions = [];       // [{id, title, updated_at, ...}]
let _chatCurrentId = null;    // currently open session id (null = not yet created)
let _chatMessages = [];       // messages of current session [{role, content, image_url}]
let _chatAttachment = null;   // {url, filename} if image attached

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}

function autoResizeChat(ta) {
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, 140) + 'px';
}

function renderChatMessages() {
  const box = document.getElementById('chat-messages');
  if (!box) return;
  if (_chatMessages.length === 0) {
    const empty = (I18N[localStorage.getItem('lang')||'vi']||I18N.vi)['chat.empty'] ||
                  'Hỏi bất kỳ điều gì về dinh dưỡng, calo, cân nặng hoặc thực đơn của bạn...';
    box.innerHTML = `<div class="chat-empty">${escapeHtml(empty)}</div>`;
    return;
  }
  const userInitial = (_currentUser && _currentUser.full_name || 'U')[0].toUpperCase();
  box.innerHTML = _chatMessages.map(m => {
    const isUser = m.role === 'user';
    const av = isUser ? escapeHtml(userInitial) : '🤖';
    const imgHtml = m.image_url
      ? `<img class="msg-image" src="${escapeHtml(m.image_url)}" alt="" onclick="window.open('${escapeHtml(m.image_url)}','_blank')">`
      : '';
    return `<div class="chat-msg ${isUser?'user':'ai'}">
      <div class="avatar">${av}</div>
      <div class="bubble">${imgHtml}${escapeHtml(m.content || '')}</div>
    </div>`;
  }).join('');
  box.scrollTop = box.scrollHeight;
}

function appendTypingIndicator() {
  const box = document.getElementById('chat-messages');
  if (!box) return;
  const div = document.createElement('div');
  div.className = 'chat-msg ai';
  div.id = 'chat-typing-msg';
  div.innerHTML = `<div class="avatar">🤖</div>
    <div class="bubble"><span class="chat-typing"><span></span><span></span><span></span></span></div>`;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
}
function removeTypingIndicator() {
  document.getElementById('chat-typing-msg')?.remove();
}

// ----- Sessions sidebar -----
async function loadChatSessions() {
  try {
    const res = await API.get('/chat/sessions');
    if (res.error) throw new Error(res.error);
    _chatSessions = res.sessions || [];
    renderChatSessions();
  } catch(e) {
    console.error('loadChatSessions:', e);
  }
}

function renderChatSessions() {
  const list = document.getElementById('chat-sessions-list');
  if (!list) return;
  if (!_chatSessions.length) {
    list.innerHTML = '<div class="chat-sessions-empty">Chưa có hội thoại nào.<br>Bấm "+ New chat" để bắt đầu.</div>';
    return;
  }
  list.innerHTML = _chatSessions.map(s => {
    const isActive = s.id === _chatCurrentId;
    const title = s.title || s.first_user_msg || 'Hội thoại';
    return `<div class="chat-session-item ${isActive?'active':''}" onclick="openChatSession(${s.id})">
      <span class="chat-session-title">${escapeHtml(title)}</span>
      <button class="chat-session-del" onclick="event.stopPropagation(); deleteChatSession(${s.id}, '${escapeHtml((title||'').replace(/'/g,'\\\''))}')" title="Xóa">🗑</button>
    </div>`;
  }).join('');
}

async function openChatSession(sid) {
  try {
    const res = await API.get(`/chat/sessions/${sid}`);
    if (res.error) throw new Error(res.error);
    _chatCurrentId = sid;
    _chatMessages = (res.messages || []).map(m => ({
      role: m.role,
      content: m.content,
      image_url: m.image_url || null
    }));
    // Update title in header
    const title = res.session?.title || 'Hội thoại';
    const titleEl = document.getElementById('chat-title');
    if (titleEl) titleEl.textContent = title;
    // Show delete btn
    const delBtn = document.getElementById('chat-delete-btn');
    if (delBtn) delBtn.style.display = '';
    renderChatMessages();
    renderChatSessions();
    removeChatAttachment();
  } catch(e) {
    await uxNotify({title: 'Lỗi', message: 'Không thể tải hội thoại: ' + (e.message||e), type: 'error'});
  }
}

function newChat() {
  _chatCurrentId = null;
  _chatMessages = [];
  removeChatAttachment();
  renderChatMessages();
  renderChatSessions();
  const titleEl = document.getElementById('chat-title');
  if (titleEl) titleEl.textContent = '💬 AI';
  const delBtn = document.getElementById('chat-delete-btn');
  if (delBtn) delBtn.style.display = 'none';
  document.getElementById('chat-input')?.focus();
}

async function deleteChatSession(sid, titleLabel) {
  const ok = await uxConfirm({
    title: 'Xóa hội thoại?',
    message: `Hội thoại "${titleLabel}" và mọi tin nhắn + ảnh đính kèm sẽ bị xóa vĩnh viễn.`,
    confirmLabel: 'Xóa',
    danger: true
  });
  if (!ok) return;
  try {
    const res = await API.delete(`/chat/sessions/${sid}`);
    if (res.error) throw new Error(res.error);
    if (_chatCurrentId === sid) {
      newChat();
    }
    await loadChatSessions();
  } catch(e) {
    await uxNotify({title: 'Lỗi', message: e.message||String(e), type: 'error'});
  }
}

async function deleteCurrentChat() {
  if (!_chatCurrentId) return;
  const sess = _chatSessions.find(s => s.id === _chatCurrentId);
  const title = sess?.title || 'Hội thoại hiện tại';
  await deleteChatSession(_chatCurrentId, title);
}

function toggleChatSidebar() {
  document.getElementById('chat-sidebar')?.classList.toggle('collapsed');
}

// ----- Image attachment -----
function onChatFilePicked(e) {
  const f = e.target.files?.[0];
  if (f) uploadChatImage(f);
  e.target.value = ''; // allow re-pick same file
}

function onChatPaste(e) {
  const items = e.clipboardData?.items;
  if (!items) return;
  for (const item of items) {
    if (item.type && item.type.startsWith('image/')) {
      const f = item.getAsFile();
      if (f) {
        e.preventDefault();
        uploadChatImage(f);
        break;
      }
    }
  }
}

async function uploadChatImage(file) {
  if (!file.type.startsWith('image/')) {
    await uxNotify({title: 'Lỗi', message: 'Chỉ chấp nhận file ảnh', type: 'warn'});
    return;
  }
  if (file.size > 5 * 1024 * 1024) {
    await uxNotify({title: 'Ảnh quá lớn', message: 'Tối đa 5MB', type: 'warn'});
    return;
  }
  try {
    const fd = new FormData();
    fd.append('image', file);
    const r = await fetch('/api/chat/upload', {method:'POST', body: fd});
    const data = await r.json();
    if (!r.ok || data.error) throw new Error(data.error || 'Upload failed');
    _chatAttachment = {url: data.url, filename: data.filename};
    // Show preview
    const prev = document.getElementById('chat-attach-preview');
    const img = document.getElementById('chat-attach-img');
    if (img) img.src = data.url;
    if (prev) prev.style.display = '';
  } catch(e) {
    await uxNotify({title: 'Upload thất bại', message: e.message||String(e), type: 'error'});
  }
}

function removeChatAttachment() {
  _chatAttachment = null;
  const prev = document.getElementById('chat-attach-preview');
  if (prev) prev.style.display = 'none';
  const img = document.getElementById('chat-attach-img');
  if (img) img.src = '';
}

// ----- Drag & drop setup (called once when chat view ready) -----
let _chatDragSetupDone = false;
function setupChatDragDrop() {
  if (_chatDragSetupDone) return;
  _chatDragSetupDone = true;
  const main = document.querySelector('.chat-main');
  const overlay = document.getElementById('chat-drop-overlay');
  if (!main || !overlay) return;
  let dragCounter = 0;
  main.addEventListener('dragenter', e => {
    if (e.dataTransfer?.types?.includes('Files')) {
      dragCounter++;
      overlay.classList.add('show');
    }
  });
  main.addEventListener('dragover', e => { e.preventDefault(); });
  main.addEventListener('dragleave', e => {
    dragCounter--;
    if (dragCounter <= 0) {
      dragCounter = 0;
      overlay.classList.remove('show');
    }
  });
  main.addEventListener('drop', e => {
    e.preventDefault();
    dragCounter = 0;
    overlay.classList.remove('show');
    const f = e.dataTransfer?.files?.[0];
    if (f && f.type.startsWith('image/')) uploadChatImage(f);
  });
}

// ----- Send message -----
async function sendChat() {
  const input = document.getElementById('chat-input');
  const btn = document.getElementById('chat-send-btn');
  const text = (input.value || '').trim();
  if (!text && !_chatAttachment) return;
  if (text.length > 4000) {
    await uxNotify({title: 'Câu hỏi quá dài', message: 'Tối đa 4000 ký tự', type: 'warn'});
    return;
  }
  // Append user message to local state
  const userMsg = {
    role: 'user',
    content: text || '(Phân tích ảnh này giúp tôi)',
    image_url: _chatAttachment?.url || null
  };
  _chatMessages.push(userMsg);
  input.value = '';
  autoResizeChat(input);
  const hadAttachment = !!_chatAttachment;
  removeChatAttachment();
  renderChatMessages();
  appendTypingIndicator();
  btn.disabled = true;
  try {
    const res = await API.post('/chat', {
      session_id: _chatCurrentId,
      messages: _chatMessages
    });
    removeTypingIndicator();
    if (res.error) {
      _chatMessages.push({role: 'assistant', content: '⚠ Lỗi: ' + res.error});
    } else {
      _chatMessages.push({role: 'assistant', content: res.reply || '(empty)'});
      // If this was the first message of a new session, remember the new id
      if (!_chatCurrentId && res.session_id) {
        _chatCurrentId = res.session_id;
        const delBtn = document.getElementById('chat-delete-btn');
        if (delBtn) delBtn.style.display = '';
      }
      const ks = document.getElementById('chat-key-status');
      if (ks && res.key_used) ks.textContent = `key: ${res.key_used} · ${res.tokens_in||0}↓ ${res.tokens_out||0}↑`;
      // Refresh sessions list to show new/updated session
      await loadChatSessions();
      // Update title
      const sess = _chatSessions.find(s => s.id === _chatCurrentId);
      if (sess) {
        const titleEl = document.getElementById('chat-title');
        if (titleEl) titleEl.textContent = sess.title || 'Hội thoại';
      }
    }
    renderChatMessages();
  } catch(e) {
    removeTypingIndicator();
    _chatMessages.push({role: 'assistant', content: '⚠ Network error: ' + (e.message||e)});
    renderChatMessages();
  } finally {
    btn.disabled = false;
    input.focus();
  }
}

// ============ CUSTOM MODAL HELPERS (replaces alert/confirm/prompt) ============
function _uxModalClose() {
  document.querySelectorAll('.ux-modal-bg').forEach(el => el.remove());
}
function _uxBuildModal({icon, iconType, title, body, html, input, result, buttons}) {
  _uxModalClose();
  const bg = document.createElement('div');
  bg.className = 'ux-modal-bg';
  bg.tabIndex = -1;
  const modal = document.createElement('div');
  modal.className = 'ux-modal';
  let inner = '';
  if (icon) inner += `<div class="ux-modal-icon ${iconType||'info'}">${icon}</div>`;
  if (title) inner += `<div class="ux-modal-title">${escapeHtml(title)}</div>`;
  if (html) inner += `<div class="ux-modal-body">${html}</div>`;
  else if (body) inner += `<div class="ux-modal-body">${escapeHtml(body)}</div>`;
  if (input) inner += `<div class="ux-modal-input-wrap"><input class="ux-modal-input" id="_ux_input" type="${input.type||'text'}" placeholder="${escapeHtml(input.placeholder||'')}" value="${escapeHtml(input.value||'')}"></div>`;
  if (result) {
    inner += `<div class="ux-modal-result" id="_ux_result">${escapeHtml(result)}</div>`;
    inner += `<button class="ux-modal-copy-btn" onclick="_uxCopyResult()">📋 Sao chép</button>`;
  }
  inner += `<div class="ux-modal-actions">`;
  buttons.forEach((b, i) => {
    inner += `<button class="ux-btn ux-btn-${b.style||'primary'}" data-idx="${i}">${escapeHtml(b.label)}</button>`;
  });
  inner += `</div>`;
  modal.innerHTML = inner;
  bg.appendChild(modal);
  document.body.appendChild(bg);
  return {bg, modal};
}
function _uxCopyResult() {
  const el = document.getElementById('_ux_result');
  if (!el) return;
  navigator.clipboard?.writeText(el.textContent).then(() => {
    const btn = document.querySelector('.ux-modal-copy-btn');
    if (btn) { const t = btn.textContent; btn.textContent = '✓ Đã sao chép'; setTimeout(() => btn.textContent = t, 1500); }
  });
}

function uxNotify(opts) {
  // opts: {title, message, type: 'info'|'success'|'warn'|'error'}
  return new Promise(resolve => {
    const icons = {info:'ⓘ', success:'✓', warn:'⚠', error:'✕'};
    const t = opts.type || 'info';
    const {bg, modal} = _uxBuildModal({
      icon: icons[t], iconType: t,
      title: opts.title, body: opts.message,
      buttons: [{label: 'OK', style: t==='error'?'danger':'primary'}]
    });
    modal.querySelector('.ux-btn').onclick = () => { _uxModalClose(); resolve(true); };
    bg.addEventListener('keydown', e => { if (e.key==='Escape'||e.key==='Enter') { _uxModalClose(); resolve(true); } });
    setTimeout(() => bg.focus(), 10);
  });
}

function uxConfirm(opts) {
  // opts: {title, message, confirmLabel, cancelLabel, danger: bool}
  // message can contain HTML
  return new Promise(resolve => {
    const isHtml = /<[a-z]/i.test(opts.message || '');
    const {bg, modal} = _uxBuildModal({
      icon: opts.danger ? '⚠' : '?', iconType: opts.danger ? 'error' : 'confirm',
      title: opts.title,
      ...(isHtml ? {html: opts.message} : {body: opts.message}),
      buttons: [
        {label: opts.cancelLabel || 'Hủy', style: 'cancel'},
        {label: opts.confirmLabel || 'OK', style: opts.danger ? 'danger' : 'primary'}
      ]
    });
    const btns = modal.querySelectorAll('.ux-btn');
    btns[0].onclick = () => { _uxModalClose(); resolve(false); };
    btns[1].onclick = () => { _uxModalClose(); resolve(true); };
    bg.addEventListener('keydown', e => {
      if (e.key === 'Escape') { _uxModalClose(); resolve(false); }
      if (e.key === 'Enter')  { _uxModalClose(); resolve(true); }
    });
    setTimeout(() => bg.focus(), 10);
  });
}

function uxPrompt(opts) {
  // opts: {title, message, placeholder, value, type, validate: fn(val) => string|null}
  return new Promise(resolve => {
    const {bg, modal} = _uxBuildModal({
      icon: '✎', iconType: 'info',
      title: opts.title, body: opts.message,
      input: {type: opts.type||'text', placeholder: opts.placeholder, value: opts.value||''},
      buttons: [
        {label: 'Hủy', style: 'cancel'},
        {label: 'OK', style: 'primary'}
      ]
    });
    const inp = modal.querySelector('#_ux_input');
    const btns = modal.querySelectorAll('.ux-btn');
    const submit = () => {
      const v = inp.value;
      if (opts.validate) {
        const err = opts.validate(v);
        if (err) { uxNotify({title:'Không hợp lệ', message: err, type:'warn'}); return; }
      }
      _uxModalClose(); resolve(v);
    };
    btns[0].onclick = () => { _uxModalClose(); resolve(null); };
    btns[1].onclick = submit;
    inp.addEventListener('keydown', e => {
      if (e.key === 'Enter') submit();
      if (e.key === 'Escape') { _uxModalClose(); resolve(null); }
    });
    setTimeout(() => inp.focus(), 50);
  });
}

function uxShowResult(opts) {
  // opts: {title, message, value, type}
  return new Promise(resolve => {
    const t = opts.type || 'success';
    const icons = {info:'ⓘ', success:'✓', warn:'⚠', error:'✕'};
    const {bg, modal} = _uxBuildModal({
      icon: icons[t], iconType: t,
      title: opts.title, body: opts.message,
      result: opts.value,
      buttons: [{label: 'Đóng', style: 'primary'}]
    });
    modal.querySelector('.ux-btn').onclick = () => { _uxModalClose(); resolve(true); };
  });
}

// ============ CYCLE (Flo-like) MODULE — Advanced ============
// Targets ~95% Flo accuracy via:
//  - Flow intensity (spotting filtered out from period start)
//  - Bayesian estimation (faster convergence with less data)
//  - Median + anovulatory filter (robust to outliers)
//  - BBT thermal-shift detection (gold-standard ovulation confirmation)
//  - Adaptive luteal phase (calibrated from BBT, fallback to user setting)
//  - Weight/calorie integration (HealthLeo's unique advantage over Flo)

let _cycleData = {
  bleedDays: [],
  dayDetails: {},
  bbtData: {},
  settings: { lutealPhase: 14, lutealSource: 'default' }
};
let _cycleViewYear = new Date().getFullYear();
let _cycleViewMonth = new Date().getMonth();
let _cycleMode = 'month';
let _cycleChartCycle = null;
let _cycleChartPeriod = null;
let _cycleChartPhase = null;
let _cycleChartBBT = null;
let _cycleHealthIntegration = { warnings: [] };
let _cycleSymModalDate = null;

function _cycKey() {
  const uid = (_currentUser && (_currentUser.id || _currentUser.username)) || 'anon';
  return `_cycle_${uid}`;
}
let _cycLoaded = false;
let _cycSaveTimer = null;
async function _cycLoad(force) {
  if (_cycLoaded && !force) return;

  let serverData = null;
  let serverOk = false;
  try {
    const r = await fetch('/api/cycle', { credentials: 'same-origin' });
    if (r.ok) {
      const d = await r.json();
      if (d && typeof d === 'object' && Array.isArray(d.bleedDays)) {
        serverData = d;
        serverOk = true;
      }
    } else {
      console.warn('[cycle] server load failed: HTTP', r.status);
    }
  } catch(e) {
    console.warn('[cycle] server load error', e);
  }

  const emptySettings = { lutealPhase: 14, lutealSource: 'default' };

  if (serverOk) {
    _cycleData = {
      bleedDays:  serverData.bleedDays  || [],
      dayDetails: serverData.dayDetails || {},
      bbtData:    serverData.bbtData    || {},
      settings:   serverData.settings   || emptySettings
    };
    _cycLoaded = true;
    // Server is the single source of truth. Do NOT mirror to localStorage
    // (legacy mirror caused "zombie data": after logout/cookie clear, an empty
    // server response would be overwritten by stale localStorage on next login).
    try { localStorage.removeItem(_cycKey()); } catch(e){}
  } else {
    // Server unreachable → start with empty state, do NOT mark _cycLoaded so next action retries.
    _cycleData = { bleedDays: [], dayDetails: {}, bbtData: {}, settings: emptySettings };
  }
}
function _cycSave() {
  // Server is the single source of truth — no localStorage mirror.
  // Debounced server push; retry on failure
  if (_cycSaveTimer) clearTimeout(_cycSaveTimer);
  _cycSaveTimer = setTimeout(async () => {
    try {
      const r = await fetch('/api/cycle', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        credentials: 'same-origin',
        body: JSON.stringify(_cycleData)
      });
      if (!r.ok) console.warn('[cycle] save failed: HTTP', r.status);
    } catch(e) {
      console.warn('[cycle] save error', e);
    }
  }, 300);
}

// ----- Date helpers -----
function _cycAddDays(ymdStr, n) {
  const [y, m, d] = ymdStr.split('-').map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + n);
  return ymd(dt);
}
function _cycDaysBetween(a, b) {
  const [y1,m1,d1] = a.split('-').map(Number);
  const [y2,m2,d2] = b.split('-').map(Number);
  return Math.round((new Date(y2, m2-1, d2) - new Date(y1, m1-1, d1)) / 86400000);
}
function _cycFmtDate(ymdStr) {
  const [y, m, d] = ymdStr.split('-').map(Number);
  return `${String(d).padStart(2,'0')}/${String(m).padStart(2,'0')}/${y}`;
}

// ----- Flow / bleed helpers -----
function _cycGetFlow(date) {
  const d = _cycleData.dayDetails && _cycleData.dayDetails[date];
  if (d && d.flow) return d.flow;
  if (_cycleData.bleedDays.includes(date)) return 'medium';
  return null;
}
function _cycIsActualBleed(date) {
  const flow = _cycGetFlow(date);
  return flow && flow !== 'spotting';
}

// ----- Statistics helpers -----
function _cycMedian(arr) {
  if (!arr || !arr.length) return null;
  const sorted = [...arr].sort((a,b) => a-b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid-1] + sorted[mid]) / 2;
}
// Bayesian posterior mean assuming Normal-Normal model
function _cycBayesianMean(observations, priorMean, priorVar) {
  if (!observations.length) return priorMean;
  const sampleMean = observations.reduce((a,b) => a+b, 0) / observations.length;
  const sampleVar = observations.length > 1
    ? observations.map(v => (v - sampleMean) ** 2).reduce((a,b) => a+b, 0) / (observations.length - 1)
    : priorVar;
  const effSampleVar = sampleVar > 0 ? sampleVar : priorVar;
  const samplePrec = observations.length / effSampleVar;
  const priorPrec = 1 / priorVar;
  return (priorPrec * priorMean + samplePrec * sampleMean) / (priorPrec + samplePrec);
}

// ----- BBT thermal-shift ovulation detection -----
// Returns YYYY-MM-DD of detected ovulation, or null
function _cycDetectBBTOvulation(periodStart, periodEnd) {
  if (!_cycleData.bbtData) return null;
  const readings = [];
  let cur = periodStart;
  while (cur <= periodEnd) {
    if (_cycleData.bbtData[cur] != null) {
      readings.push({ date: cur, temp: _cycleData.bbtData[cur] });
    }
    cur = _cycAddDays(cur, 1);
  }
  if (readings.length < 9) return null; // need 6 baseline + 3 rise
  for (let i = 6; i <= readings.length - 3; i++) {
    const baseline = readings.slice(i-6, i).reduce((a, b) => a + b.temp, 0) / 6;
    const next3 = readings.slice(i, i+3);
    if (next3.every(r => r.temp >= baseline + 0.15)) {
      return readings[i-1].date; // Day before sustained rise
    }
  }
  return null;
}

function updateCycleNavVisibility() {
  const isFemale = _currentUser && _currentUser.gender === 'female';
  document.querySelectorAll('.nav-female-only').forEach(el => {
    el.style.display = isFemale ? '' : 'none';
  });
  if (!isFemale) {
    const cycView = document.getElementById('view-cycle');
    if (cycView && cycView.classList.contains('active')) {
      document.querySelector('.nav-item[data-view="dashboard"]')?.click();
    }
  }
}

// ----- Group consecutive bleed days into periods -----
// Period boundaries are defined by ACTUAL bleed days (flow >= light).
// Spotting days at the start of a sequence don't define the period start.
function _cycGroupPeriods() {
  const actualDays = [...new Set(_cycleData.bleedDays)].filter(d => _cycIsActualBleed(d)).sort();
  if (!actualDays.length) return [];
  const periods = [];
  let cur = { start: actualDays[0], end: actualDays[0], length: 1 };
  for (let i = 1; i < actualDays.length; i++) {
    const gap = _cycDaysBetween(cur.end, actualDays[i]);
    if (gap <= 2) {
      cur.end = actualDays[i];
      cur.length = _cycDaysBetween(cur.start, cur.end) + 1;
    } else {
      periods.push(cur);
      cur = { start: actualDays[i], end: actualDays[i], length: 1 };
    }
  }
  periods.push(cur);
  return periods;
}

// ----- Compute statistics with Bayesian + median + anovulatory filter -----
function _cycComputeStats() {
  const periods = _cycGroupPeriods();
  const allCycleLengths = [];
  for (let i = 1; i < periods.length; i++) {
    const len = _cycDaysBetween(periods[i-1].start, periods[i].start);
    if (len >= 15 && len <= 90) allCycleLengths.push(len);
  }
  // Filter outliers — true anovulatory (>45) and short (<21).
  // Keep 36-45 day cycles: slightly long but within physiological variation (WHO/ACOG allow 21-45).
  const normalCycles = allCycleLengths.filter(len => len >= 21 && len <= 45);
  const anovCycles  = allCycleLengths.filter(len => len > 45);
  const shortCycles = allCycleLengths.filter(len => len < 21);

  // Period lengths (exclude possibly-ongoing last period)
  const today = ymd(new Date());
  const periodLengths = periods
    .filter((p, idx) => idx < periods.length - 1 || _cycDaysBetween(p.end, today) > 3)
    .map(p => p.length)
    .filter(n => n >= 1 && n <= 14);

  // Use normal cycles if available; fallback to all
  const cycleSamples = normalCycles.length > 0 ? normalCycles : allCycleLengths;

  // Bayesian estimate (priors based on ACOG population norms)
  const avgCycle  = _cycBayesianMean(cycleSamples, 28, 16);  // prior N(28, sd=4)
  const avgPeriod = _cycBayesianMean(periodLengths, 5, 4);   // prior N(5, sd=2)

  const medianCycle = _cycMedian(cycleSamples);
  const medianPeriod = _cycMedian(periodLengths);

  const stddev = (arr, mean) => {
    if (arr.length < 2) return null;
    const sq = arr.map(v => (v - mean) ** 2).reduce((a,b) => a+b, 0);
    return Math.sqrt(sq / arr.length);
  };
  const cycleSd = cycleSamples.length >= 2 ? stddev(cycleSamples, avgCycle) : null;

  // Confidence — improved formula using Bayesian convergence
  let confidence = 'none';
  if (cycleSamples.length >= 1) confidence = 'low';
  if (cycleSamples.length >= 2 && (cycleSd == null || cycleSd <= 4)) confidence = 'medium';
  if (cycleSamples.length >= 3 && cycleSd != null && cycleSd <= 2.5) confidence = 'high';
  // Penalty: if many anovulatory present, downgrade
  if (anovCycles.length > 0 && anovCycles.length >= cycleSamples.length / 2) {
    if (confidence === 'high') confidence = 'medium';
    else if (confidence === 'medium') confidence = 'low';
  }

  return {
    periods,
    cycleLengths: allCycleLengths,
    normalCycles, anovCycles, shortCycles,
    periodLengths,
    avgCycle, avgPeriod,
    medianCycle, medianPeriod,
    cycleSd,
    confidence
  };
}

// ----- Predict next period with adaptive luteal phase -----
function _cycPredict(stats) {
  if (!stats.periods.length) return null;
  const last = stats.periods[stats.periods.length - 1];
  const cycleLen = stats.avgCycle ? Math.round(stats.avgCycle) : 28;
  const periodLen = stats.avgPeriod ? Math.round(stats.avgPeriod) : 5;

  // Adaptive luteal phase: try BBT detection from previous cycle, else use settings
  let lutealPhase = (_cycleData.settings && _cycleData.settings.lutealPhase) || 14;
  let lutealSource = (_cycleData.settings && _cycleData.settings.lutealSource) || 'default';

  if (stats.periods.length >= 2 && _cycleData.bbtData && Object.keys(_cycleData.bbtData).length >= 6) {
    const prev = stats.periods[stats.periods.length - 2];
    const detected = _cycDetectBBTOvulation(prev.start, _cycAddDays(last.start, -1));
    if (detected) {
      const detectedLuteal = _cycDaysBetween(detected, last.start);
      if (detectedLuteal >= 9 && detectedLuteal <= 17) {
        lutealPhase = detectedLuteal;
        lutealSource = 'bbt';
        // Persist for next time
        _cycleData.settings.lutealPhase = detectedLuteal;
        _cycleData.settings.lutealSource = 'bbt';
        _cycSave();
      }
    }
  }

  const nextStart = _cycAddDays(last.start, cycleLen);
  const nextEnd = _cycAddDays(nextStart, periodLen - 1);
  const ovulation = _cycAddDays(nextStart, -lutealPhase);
  const fertileStart = _cycAddDays(ovulation, -5);
  const fertileEnd = _cycAddDays(ovulation, 1);

  const today = ymd(new Date());
  const currentCycleDay = _cycDaysBetween(last.start, today) + 1;
  const daysToNext = _cycDaysBetween(today, nextStart);

  let phase = 'unknown', phaseLabel = '';
  if (today >= last.start && today <= last.end) {
    phase = 'menstrual'; phaseLabel = '🩸 Đang trong kỳ kinh';
  } else if (today >= fertileStart && today <= fertileEnd) {
    phase = 'ovulatory';
    phaseLabel = (today === ovulation) ? '⭐ Ngày rụng trứng' : '🌱 Cửa sổ thụ thai';
  } else if (currentCycleDay > 0 && currentCycleDay < (cycleLen - lutealPhase)) {
    phase = 'follicular'; phaseLabel = '🌸 Pha nang trứng';
  } else {
    phase = 'luteal'; phaseLabel = '🌙 Pha hoàng thể';
  }

  return {
    nextStart, nextEnd, ovulation, fertileStart, fertileEnd,
    currentCycleDay, daysToNext, cycleLen, periodLen,
    lutealPhase, lutealSource,
    phase, phaseLabel
  };
}

// ============ MAIN RENDER ============
async function renderCycleView() {
  await _cycLoad();
  const stats = _cycComputeStats();
  const pred = _cycPredict(stats);

  // ----- LATE BANNER -----
  const lateBanner = document.getElementById('cyc-late-banner');
  const lateTitle = document.getElementById('cyc-late-title');
  const lateMsg = document.getElementById('cyc-late-msg');
  let showLate = false;
  if (pred && pred.daysToNext < 0) {
    const lateBy = -pred.daysToNext;
    const lastPeriod = stats.periods[stats.periods.length - 1];
    const hasNewBleed = lastPeriod && _cycleData.bleedDays.some(d => d > lastPeriod.end && d >= pred.nextStart);
    if (!hasNewBleed && lateBy <= 30) {
      showLate = true;
      lateTitle.textContent = `⏰ Kỳ kinh dự kiến đã trễ ${lateBy} ngày`;
      if (lateBy <= 3) {
        lateMsg.textContent = `Trễ vài ngày là bình thường (sai số ±${(stats.cycleSd||2).toFixed(1)} ngày). Nếu đã có kinh, đừng quên đánh dấu để dự báo chính xác hơn.`;
      } else if (lateBy <= 7) {
        lateMsg.textContent = `Trễ trên 1 tuần. Có thể do căng thẳng, thay đổi cân nặng, hoặc lịch sinh hoạt. Hãy theo dõi thêm và ghi nhận khi có kinh.`;
      } else {
        lateMsg.textContent = `Trễ hơn 1 tuần. Nếu thường xuyên, nên tham khảo bác sĩ. Đừng quên đánh dấu khi có kinh trở lại.`;
      }
    }
  }
  lateBanner.style.display = showLate ? '' : 'none';

  // ----- HERO CARD 1: current cycle day + phase -----
  const hd = document.getElementById('cyc-current-day');
  const hp = document.getElementById('cyc-current-phase');
  if (pred && pred.currentCycleDay > 0 && pred.currentCycleDay <= 60) {
    hd.textContent = `Ngày ${pred.currentCycleDay}`;
    hp.innerHTML = `${pred.phaseLabel} <span class="cyc-phase-pill ${pred.phase}">${pred.phase}</span>`;
  } else {
    hd.textContent = '—';
    hp.textContent = 'Chưa ghi nhận chu kỳ nào';
  }

  // ----- HERO CARD 2: next period -----
  const nd = document.getElementById('cyc-next-days');
  const nx = document.getElementById('cyc-next-date');
  if (pred) {
    if (pred.daysToNext > 0) {
      nd.textContent = `Còn ${pred.daysToNext} ngày`;
      nx.textContent = `📅 ${_cycFmtDate(pred.nextStart)}`;
    } else if (pred.daysToNext === 0) {
      nd.textContent = `Hôm nay`;
      nx.textContent = `📅 Có thể bắt đầu hôm nay`;
    } else {
      nd.textContent = `Trễ ${-pred.daysToNext} ngày`;
      nx.textContent = `📅 Dự kiến: ${_cycFmtDate(pred.nextStart)}`;
    }
  } else {
    nd.textContent = '—'; nx.textContent = 'Cần ghi nhận ít nhất 1 kỳ';
  }

  // ----- HERO CARD 3: fertile window -----
  const fs = document.getElementById('cyc-fertile-status');
  const fr = document.getElementById('cyc-fertile-range');
  if (pred) {
    const today = ymd(new Date());
    if (today >= pred.fertileStart && today <= pred.fertileEnd) {
      fs.textContent = 'Đang mở';
      fr.textContent = `${_cycFmtDate(pred.fertileStart)} → ${_cycFmtDate(pred.fertileEnd)}`;
    } else {
      const daysToFertile = _cycDaysBetween(today, pred.fertileStart);
      fs.textContent = daysToFertile > 0 ? `Còn ${daysToFertile} ngày` : 'Đã qua';
      fr.textContent = `${_cycFmtDate(pred.fertileStart)} → ${_cycFmtDate(pred.fertileEnd)}`;
    }
  } else {
    fs.textContent = '—'; fr.textContent = '—';
  }

  // ----- CONFIDENCE -----
  const cb = document.getElementById('cyc-conf-badge');
  const cf = document.getElementById('cyc-conf-fill');
  const cd = document.getElementById('cyc-conf-detail');
  const confMap = {
    none:   { label: 'Chưa đủ dữ liệu', pct: 5,  detail: 'Cần ít nhất 1 kỳ' },
    low:    { label: 'Thấp',            pct: 33, detail: 'Bayesian + prior, dùng baseline 28 ngày' },
    medium: { label: 'Trung bình',      pct: 70, detail: '2+ chu kỳ — Bayesian convergence' },
    high:   { label: 'Cao',             pct: 95, detail: '3+ chu kỳ ổn định' }
  };
  const ci = confMap[stats.confidence];
  cb.className = `cyc-conf-badge ${stats.confidence}`;
  cb.textContent = ci.label;
  cf.className = `cyc-conf-fill ${stats.confidence}`;
  cf.style.width = ci.pct + '%';
  let detail = ci.detail;
  if (stats.cycleSd != null) detail += ` • Sai số ±${stats.cycleSd.toFixed(1)} ngày`;
  if (pred && pred.lutealSource === 'bbt') detail += ` • Pha hoàng thể ${pred.lutealPhase}d (BBT)`;
  if (stats.anovCycles.length > 0) detail += ` • ${stats.anovCycles.length} chu kỳ bất thường đã loại`;
  cd.textContent = detail;

  // ----- STATS CARD -----
  document.getElementById('cyc-stat-cycle').innerHTML  = stats.avgCycle  ? `${stats.avgCycle.toFixed(1)} <small>ngày</small>`  : '— <small>ngày</small>';
  document.getElementById('cyc-stat-period').innerHTML = stats.avgPeriod ? `${stats.avgPeriod.toFixed(1)} <small>ngày</small>` : '— <small>ngày</small>';
  document.getElementById('cyc-stat-count').textContent  = stats.periods.length;
  document.getElementById('cyc-stat-stddev').innerHTML   = stats.cycleSd != null ? `±${stats.cycleSd.toFixed(1)} <small>ngày</small>` : '— <small>ngày</small>';

  let regScore = null;
  if (stats.cycleSd != null) regScore = Math.max(0, Math.round(100 - stats.cycleSd * 15));
  else if (stats.cycleLengths.length === 1) regScore = 70;
  const regEl = document.getElementById('cyc-stat-regularity');
  if (regScore != null) {
    let regColor = '#10b981', regLabel = 'Rất đều';
    if (regScore < 50) { regColor = '#ef4444'; regLabel = 'Không đều'; }
    else if (regScore < 75) { regColor = '#f59e0b'; regLabel = 'Khá đều'; }
    regEl.innerHTML = `<span style="color:${regColor};">${regScore}/100</span> <small>${regLabel}</small>`;
  } else {
    regEl.textContent = '—';
  }

  const lastP = stats.periods[stats.periods.length - 1];
  document.getElementById('cyc-stat-last').textContent = lastP ? _cycFmtDate(lastP.start) : '—';
  document.getElementById('cyc-stat-ovu').textContent  = pred ? _cycFmtDate(pred.ovulation) : '—';

  // ----- CALENDAR -----
  if (_cycleMode === 'year') renderCycleYearView(stats, pred);
  else renderCycleCalendar(stats, pred);

  // ----- BBT STATUS -----
  _cycRenderBBTStatus(stats, pred);

  // ----- CHARTS -----
  setTimeout(() => {
    renderCycleCharts(stats, pred);
    _cycRenderBBTChart();
  }, 50);

  // ----- HEALTH INTEGRATION (async, fire-and-forget) -----
  cycleLoadHealthIntegration();
}

function _cycRenderBBTStatus(stats, pred) {
  const el = document.getElementById('cyc-bbt-status');
  if (!el) return;
  const bbt = _cycleData.bbtData || {};
  const count = Object.keys(bbt).length;
  if (count === 0) {
    el.className = 'cyc-bbt-status';
    el.textContent = 'Chưa có dữ liệu BBT. Hãy bắt đầu đo từ ngày đầu chu kỳ tiếp theo để app có thể xác nhận chính xác ngày rụng trứng.';
    return;
  }
  if (pred && pred.lutealSource === 'bbt') {
    el.className = 'cyc-bbt-status detected';
    el.innerHTML = `✓ Đã phát hiện rụng trứng từ BBT. Pha hoàng thể của bạn = <strong>${pred.lutealPhase} ngày</strong> (đã calibrate cá nhân hóa, không còn dùng mặc định 14 ngày).`;
  } else {
    el.className = 'cyc-bbt-status';
    el.innerHTML = `Đã ghi <strong>${count}</strong> điểm BBT. Cần ít nhất 9 điểm trong 1 chu kỳ (6 baseline + 3 sau rụng trứng) để phát hiện thermal shift.`;
  }
}

function renderCycleCalendar(stats, pred) {
  const grid = document.getElementById('cyc-cal-grid');
  if (!grid) return;
  const y = _cycleViewYear, m = _cycleViewMonth;
  const monthNames = ['Tháng 1','Tháng 2','Tháng 3','Tháng 4','Tháng 5','Tháng 6',
                      'Tháng 7','Tháng 8','Tháng 9','Tháng 10','Tháng 11','Tháng 12'];
  document.getElementById('cyc-cal-title').textContent = `${monthNames[m]} ${y}`;

  const today = ymd(new Date());
  const bleedSet = new Set(_cycleData.bleedDays);
  const overlay = _cycBuildOverlaySets(stats, pred, 12);

  const dayNames = ['CN','T2','T3','T4','T5','T6','T7'];
  let html = dayNames.map(n => `<div class="cyc-dn">${n}</div>`).join('');
  const firstDow = new Date(y, m, 1).getDay();
  const daysInMonth = new Date(y, m + 1, 0).getDate();
  const prevDays = new Date(y, m, 0).getDate();

  for (let i = firstDow - 1; i >= 0; i--) {
    html += `<div class="cyc-cell other">${prevDays - i}</div>`;
  }
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${y}-${String(m+1).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
    let cls = 'cyc-cell';
    if (dateStr === today) cls += ' today';
    if (bleedSet.has(dateStr)) {
      cls += ' bleed';
      const flow = _cycGetFlow(dateStr);
      if (flow === 'spotting') cls += ' bleed-spotting';
      else if (flow === 'light') cls += ' bleed-light';
      else if (flow === 'heavy') cls += ' bleed-heavy';
    } else if (dateStr === (pred && pred.ovulation)) cls += ' ovulation';
    else if (overlay.predictedSet.has(dateStr)) cls += ' predicted';
    else if (overlay.fertileSet.has(dateStr)) cls += ' fertile';
    html += `<div class="${cls}" onclick="cycleToggleDay('${dateStr}')">${d}</div>`;
  }
  const totalCells = firstDow + daysInMonth;
  const trailing = (7 - (totalCells % 7)) % 7;
  for (let i = 1; i <= trailing; i++) html += `<div class="cyc-cell other">${i}</div>`;
  grid.innerHTML = html;
}

function _cycBuildOverlaySets(stats, pred, monthsAhead) {
  const predictedSet = new Set();
  const fertileSet = new Set();
  const ovulationSet = new Set();
  if (!pred) return { predictedSet, fertileSet, ovulationSet };

  let cur = pred.nextStart;
  for (let i = 0; i < pred.periodLen; i++) {
    predictedSet.add(cur); cur = _cycAddDays(cur, 1);
  }
  cur = pred.fertileStart;
  while (cur <= pred.fertileEnd) { fertileSet.add(cur); cur = _cycAddDays(cur, 1); }
  ovulationSet.add(pred.ovulation);

  if (stats.avgCycle) {
    const cycleLen = Math.round(stats.avgCycle);
    let projStart = pred.nextStart;
    const maxProjections = Math.ceil((monthsAhead * 30) / cycleLen) + 2;
    for (let k = 0; k < maxProjections; k++) {
      projStart = _cycAddDays(projStart, cycleLen);
      let pp = projStart;
      for (let i = 0; i < pred.periodLen; i++) { predictedSet.add(pp); pp = _cycAddDays(pp, 1); }
      const ov = _cycAddDays(projStart, -pred.lutealPhase);
      ovulationSet.add(ov);
      let fs = _cycAddDays(ov, -5);
      const fe = _cycAddDays(ov, 1);
      while (fs <= fe) { fertileSet.add(fs); fs = _cycAddDays(fs, 1); }
    }
  }
  return { predictedSet, fertileSet, ovulationSet };
}

function renderCycleYearView(stats, pred) {
  const grid = document.getElementById('cyc-year-grid');
  if (!grid) return;
  document.getElementById('cyc-year-title').textContent = _cycleViewYear;

  const today = ymd(new Date());
  const bleedSet = new Set(_cycleData.bleedDays);
  const overlay = _cycBuildOverlaySets(stats, pred, 24);

  const monthNames = ['Tháng 1','Tháng 2','Tháng 3','Tháng 4','Tháng 5','Tháng 6',
                      'Tháng 7','Tháng 8','Tháng 9','Tháng 10','Tháng 11','Tháng 12'];
  const dayNames = ['CN','T2','T3','T4','T5','T6','T7'];

  let html = '';
  for (let m = 0; m < 12; m++) {
    let mhtml = `<div class="cyc-mini-month" onclick="cycleJumpToMonth(${_cycleViewYear},${m})">`;
    mhtml += `<div class="cyc-mini-month-title">${monthNames[m]}</div>`;
    mhtml += `<div class="cyc-mini-grid">`;
    mhtml += dayNames.map(n => `<div class="cyc-mini-dn">${n[0]}</div>`).join('');

    const firstDow = new Date(_cycleViewYear, m, 1).getDay();
    const daysInMonth = new Date(_cycleViewYear, m + 1, 0).getDate();
    for (let i = 0; i < firstDow; i++) mhtml += `<div class="cyc-mini-cell other"></div>`;
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${_cycleViewYear}-${String(m+1).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
      let cls = 'cyc-mini-cell';
      if (dateStr === today) cls += ' today';
      if (bleedSet.has(dateStr)) cls += ' bleed';
      else if (overlay.ovulationSet.has(dateStr)) cls += ' ovulation';
      else if (overlay.predictedSet.has(dateStr)) cls += ' predicted';
      else if (overlay.fertileSet.has(dateStr)) cls += ' fertile';
      mhtml += `<div class="${cls}">${d}</div>`;
    }
    mhtml += `</div></div>`;
    html += mhtml;
  }
  grid.innerHTML = html;
}

function cycleNavMonth(delta) {
  if (_cycleMode === 'year') {
    _cycleViewYear += delta > 0 ? 1 : -1;
  } else {
    _cycleViewMonth += delta;
    if (_cycleViewMonth < 0) { _cycleViewMonth = 11; _cycleViewYear--; }
    if (_cycleViewMonth > 11) { _cycleViewMonth = 0; _cycleViewYear++; }
  }
  const stats = _cycComputeStats();
  const pred = _cycPredict(stats);
  if (_cycleMode === 'year') renderCycleYearView(stats, pred);
  else renderCycleCalendar(stats, pred);
}
function cycleGoToday() {
  const t = new Date();
  _cycleViewYear = t.getFullYear();
  _cycleViewMonth = t.getMonth();
  const stats = _cycComputeStats();
  const pred = _cycPredict(stats);
  if (_cycleMode === 'year') renderCycleYearView(stats, pred);
  else renderCycleCalendar(stats, pred);
}
function cycleNavYear(delta) {
  _cycleViewYear += delta;
  const stats = _cycComputeStats();
  const pred = _cycPredict(stats);
  renderCycleYearView(stats, pred);
}
function cycleSwitchMode(mode) {
  _cycleMode = mode;
  document.getElementById('cyc-mode-month').classList.toggle('active', mode === 'month');
  document.getElementById('cyc-mode-year').classList.toggle('active', mode === 'year');
  document.getElementById('cyc-month-view').style.display = mode === 'month' ? '' : 'none';
  document.getElementById('cyc-year-view').style.display = mode === 'year' ? '' : 'none';
  document.getElementById('cyc-cal-title').style.display = mode === 'month' ? '' : 'none';
  const stats = _cycComputeStats();
  const pred = _cycPredict(stats);
  if (mode === 'year') renderCycleYearView(stats, pred);
  else renderCycleCalendar(stats, pred);
}
function cycleJumpToMonth(y, m) {
  _cycleViewYear = y;
  _cycleViewMonth = m;
  cycleSwitchMode('month');
}

// ============ DAY INTERACTION ============
function cycleToggleDay(dateStr) {
  // Open the rich symptom modal instead of just toggling
  cycleOpenSymptomModal(dateStr);
}
async function cycleQuickLogToday() {
  const date = ymd(new Date());
  await _cycLoad();
  if (!_cycleData.dayDetails) _cycleData.dayDetails = {};
  if (_cycleData.bleedDays.includes(date)) {
    cycleOpenSymptomModal(date);
    return;
  }
  _cycleData.bleedDays.push(date);
  _cycleData.dayDetails[date] = { flow: 'medium', pain: 'none', symptoms: [] };
  _cycSave();
  renderCycleView();
}
async function cycleClearLast() {
  await _cycLoad();
  const stats = _cycComputeStats();
  if (!stats.periods.length) {
    await uxNotify({title: 'Không có dữ liệu', message: 'Chưa có kỳ kinh nào để xóa.', type: 'warn'});
    return;
  }
  const last = stats.periods[stats.periods.length - 1];
  const ok = await uxConfirm({
    title: 'Xóa kỳ gần nhất',
    message: `Xóa kỳ kinh từ <strong>${_cycFmtDate(last.start)}</strong> đến <strong>${_cycFmtDate(last.end)}</strong> (${last.length} ngày)?`,
    confirmLabel: 'Xóa', cancelLabel: 'Hủy', danger: true
  });
  if (!ok) return;
  let cur = last.start;
  while (cur <= last.end) {
    const i = _cycleData.bleedDays.indexOf(cur);
    if (i >= 0) _cycleData.bleedDays.splice(i, 1);
    if (_cycleData.dayDetails) delete _cycleData.dayDetails[cur];
    cur = _cycAddDays(cur, 1);
  }
  _cycSave();
  renderCycleView();
}

// ============ SYMPTOM MODAL ============
async function cycleOpenSymptomModal(date) {
  await _cycLoad();
  _cycleSymModalDate = date;
  document.getElementById('cyc-sym-date').textContent = _cycFmtDate(date);

  document.querySelectorAll('#cyc-sym-modal .cyc-sym-flow-row button').forEach(b => b.classList.remove('active'));
  document.querySelectorAll('#cyc-sym-modal .cyc-sym-pain-row button').forEach(b => b.classList.remove('active'));
  document.querySelectorAll('#cyc-sym-modal .cyc-sym-chips button').forEach(b => b.classList.remove('active'));

  const details = (_cycleData.dayDetails && _cycleData.dayDetails[date]) || {};
  const isBleed = _cycleData.bleedDays.includes(date);
  const flow = details.flow || (isBleed ? 'medium' : null);
  if (flow) {
    document.querySelector(`#cyc-sym-modal .cyc-sym-flow-row button[data-flow="${flow}"]`)?.classList.add('active');
  }
  if (details.pain) {
    document.querySelector(`#cyc-sym-modal .cyc-sym-pain-row button[data-pain="${details.pain}"]`)?.classList.add('active');
  }
  (details.symptoms || []).forEach(s => {
    document.querySelector(`#cyc-sym-modal .cyc-sym-chips button[data-sym="${s}"]`)?.classList.add('active');
  });

  document.getElementById('cyc-sym-modal').style.display = '';
}
function cycleCloseSymptomModal() {
  document.getElementById('cyc-sym-modal').style.display = 'none';
  _cycleSymModalDate = null;
}
function cycleSelectFlow(flow) {
  document.querySelectorAll('#cyc-sym-modal .cyc-sym-flow-row button').forEach(b => b.classList.remove('active'));
  document.querySelector(`#cyc-sym-modal .cyc-sym-flow-row button[data-flow="${flow}"]`)?.classList.add('active');
}
function cycleSelectPain(pain) {
  document.querySelectorAll('#cyc-sym-modal .cyc-sym-pain-row button').forEach(b => b.classList.remove('active'));
  document.querySelector(`#cyc-sym-modal .cyc-sym-pain-row button[data-pain="${pain}"]`)?.classList.add('active');
}
function cycleToggleSymChip(sym) {
  document.querySelector(`#cyc-sym-modal .cyc-sym-chips button[data-sym="${sym}"]`)?.classList.toggle('active');
}
async function cycleSaveSymptom() {
  if (!_cycleSymModalDate) return;
  const date = _cycleSymModalDate;
  const flowBtn = document.querySelector('#cyc-sym-modal .cyc-sym-flow-row button.active');
  const painBtn = document.querySelector('#cyc-sym-modal .cyc-sym-pain-row button.active');
  const symBtns = document.querySelectorAll('#cyc-sym-modal .cyc-sym-chips button.active');

  const flow = flowBtn ? flowBtn.dataset.flow : null;
  const pain = painBtn ? painBtn.dataset.pain : null;
  const symptoms = [...symBtns].map(b => b.dataset.sym);

  await _cycLoad();
  if (!_cycleData.dayDetails) _cycleData.dayDetails = {};

  if (flow) {
    if (!_cycleData.bleedDays.includes(date)) _cycleData.bleedDays.push(date);
    _cycleData.dayDetails[date] = { flow, pain: pain || 'none', symptoms };
  } else {
    const i = _cycleData.bleedDays.indexOf(date);
    if (i >= 0) _cycleData.bleedDays.splice(i, 1);
    delete _cycleData.dayDetails[date];
  }
  _cycSave();
  cycleCloseSymptomModal();
  renderCycleView();
}
async function cycleClearDay() {
  if (!_cycleSymModalDate) return;
  const date = _cycleSymModalDate;
  await _cycLoad();
  const i = _cycleData.bleedDays.indexOf(date);
  if (i >= 0) _cycleData.bleedDays.splice(i, 1);
  if (_cycleData.dayDetails) delete _cycleData.dayDetails[date];
  _cycSave();
  cycleCloseSymptomModal();
  renderCycleView();
}

// ============ BBT LOGGING ============
async function cycleLogBBT() {
  const inp = document.getElementById('cyc-bbt-input');
  const val = parseFloat(inp.value);
  if (!val || val < 35 || val > 38) {
    await uxNotify({title: 'Giá trị không hợp lệ', message: 'BBT phải trong khoảng 35.00–38.00°C', type: 'warn'});
    return;
  }
  await _cycLoad();
  if (!_cycleData.bbtData) _cycleData.bbtData = {};
  _cycleData.bbtData[ymd(new Date())] = val;
  _cycSave();
  inp.value = '';
  renderCycleView();
}

// ============ HEALTH INTEGRATION (HealthLeo's unique advantage) ============
async function cycleLoadHealthIntegration() {
  if (typeof _currentUser === 'undefined' || !_currentUser) return;
  try {
    const end = ymd(new Date());
    const startD = new Date(); startD.setDate(startD.getDate() - 30);
    const range = await API.get(`/range?start=${ymd(startD)}&end=${end}`);

    const warnings = [];

    // Weight change
    const weightEntries = Object.entries(range.weights || {})
      .filter(([_, v]) => v != null && v > 0).sort();
    if (weightEntries.length >= 2) {
      const oldW = weightEntries[0][1];
      const newW = weightEntries[weightEntries.length - 1][1];
      const pctChange = ((newW - oldW) / oldW) * 100;
      if (pctChange < -3) {
        warnings.push(`📉 <strong>Sụt cân nhanh:</strong> ${oldW.toFixed(1)} → ${newW.toFixed(1)} kg (${pctChange.toFixed(1)}%) trong 30 ngày. Có thể làm chu kỳ trễ hoặc mất kinh tạm thời (functional hypothalamic amenorrhea).`);
      } else if (pctChange > 5) {
        warnings.push(`📈 <strong>Tăng cân nhanh:</strong> +${pctChange.toFixed(1)}% trong 30 ngày. Có thể ảnh hưởng đến độ đều của chu kỳ và cân bằng nội tiết.`);
      }
    }

    // Calorie deficit (last 14 days)
    const tdee = (typeof profile !== 'undefined' && profile.tdee) || 1800;
    let totalCal = 0, daysWithMeals = 0;
    for (let i = 0; i < 14; i++) {
      const d = new Date(); d.setDate(d.getDate() - i);
      const ds = ymd(d);
      const c = (range.meals && range.meals[ds] && range.meals[ds].cal) || 0;
      if (c > 0) { totalCal += c; daysWithMeals++; }
    }
    if (daysWithMeals >= 7) {
      const avgCal = totalCal / daysWithMeals;
      const deficit = tdee - avgCal;
      if (deficit > 700) {
        warnings.push(`🔥 <strong>Thâm hụt calo cao:</strong> trung bình ${Math.round(deficit)} kcal/ngày dưới TDEE (${tdee}) trong 14 ngày qua. Có thể gây chậm rụng trứng — sai số dự báo nên cộng thêm 2–4 ngày.`);
      } else if (deficit > 500) {
        warnings.push(`🔥 <strong>Thâm hụt calo trung bình:</strong> ${Math.round(deficit)} kcal/ngày dưới TDEE. Theo dõi nếu chu kỳ trễ.`);
      }
    }

    // Exercise volume
    let totalEx = 0, exDays = 0;
    for (let i = 0; i < 14; i++) {
      const d = new Date(); d.setDate(d.getDate() - i);
      const ds = ymd(d);
      const e = (range.exercises && range.exercises[ds]) || 0;
      if (e > 0) { totalEx += e; exDays++; }
    }
    if (exDays >= 10 && (totalEx / 14) > 600) {
      warnings.push(`🏋 <strong>Tập luyện cường độ cao:</strong> trung bình ${Math.round(totalEx/14)} kcal/ngày đốt qua tập trong 14 ngày. Overtraining + thiếu calo có thể gây vô kinh thứ phát.`);
    }

    _cycleHealthIntegration = { warnings };
    _cycRenderHealthWarnings();
  } catch(e) {
    // Silent — backend may not be available
  }
}

function _cycRenderHealthWarnings() {
  const banner = document.getElementById('cyc-health-warn');
  const list = document.getElementById('cyc-health-warn-list');
  if (!banner || !list) return;
  const warns = (_cycleHealthIntegration && _cycleHealthIntegration.warnings) || [];
  if (warns.length === 0) { banner.style.display = 'none'; return; }
  banner.style.display = '';
  list.innerHTML = warns.map(w => `<div>${w}</div>`).join('');
}

// ============ CHARTS ============
function renderCycleCharts(stats, pred) {
  if (typeof echarts === 'undefined') return;
  const isDark = document.documentElement.dataset.theme === 'dark';
  const textColor = isDark ? '#e2e8f0' : '#334155';
  const gridColor = isDark ? '#334155' : '#e2e8f0';

  // Cycle length chart
  const elC = document.getElementById('cyc-chart-cycle');
  if (elC) {
    if (_cycleChartCycle) _cycleChartCycle.dispose();
    _cycleChartCycle = echarts.init(elC);
    const data = stats.cycleLengths.slice(-12);
    const labels = data.map((_, i) => `#${stats.cycleLengths.length - data.length + i + 1}`);
    const avg = stats.avgCycle || 28;
    _cycleChartCycle.setOption({
      grid: { left: 36, right: 12, top: 18, bottom: 24 },
      xAxis: { type: 'category', data: labels, axisLine: {lineStyle:{color:gridColor}}, axisLabel:{color:textColor,fontSize:10} },
      yAxis: { type: 'value', min: 18, max: 50, splitLine:{lineStyle:{color:gridColor,type:'dashed'}}, axisLabel:{color:textColor,fontSize:10} },
      tooltip: { trigger: 'axis', formatter: (p) => `Chu kỳ ${p[0].name}<br/><b>${p[0].value} ngày</b>` },
      series: [{
        type: 'bar', data: data, barMaxWidth: 22,
        itemStyle: {
          color: (p) => {
            const v = p.value;
            if (v < 21 || v > 35) return '#f59e0b';
            return '#ec4899';
          },
          borderRadius: [6, 6, 0, 0]
        },
        markLine: avg ? {
          silent: true, symbol: 'none',
          lineStyle: { color: '#10b981', type: 'dashed', width: 2 },
          data: [{ yAxis: avg, label: { formatter: `TB ${avg.toFixed(1)}`, color: '#10b981', fontSize: 10 } }]
        } : undefined
      }]
    });
  }

  // Period length chart
  const elP = document.getElementById('cyc-chart-period');
  if (elP) {
    if (_cycleChartPeriod) _cycleChartPeriod.dispose();
    _cycleChartPeriod = echarts.init(elP);
    const data = stats.periodLengths.slice(-12);
    const labels = data.map((_, i) => `#${stats.periodLengths.length - data.length + i + 1}`);
    const avg = stats.avgPeriod || 5;
    _cycleChartPeriod.setOption({
      grid: { left: 32, right: 12, top: 18, bottom: 24 },
      xAxis: { type: 'category', data: labels, axisLine: {lineStyle:{color:gridColor}}, axisLabel:{color:textColor,fontSize:10} },
      yAxis: { type: 'value', min: 0, max: 10, splitLine:{lineStyle:{color:gridColor,type:'dashed'}}, axisLabel:{color:textColor,fontSize:10} },
      tooltip: { trigger: 'axis', formatter: (p) => `Kỳ ${p[0].name}<br/><b>${p[0].value} ngày</b>` },
      series: [{
        type: 'bar', data: data, barMaxWidth: 22,
        itemStyle: {
          color: (p) => (p.value < 3 || p.value > 7) ? '#f59e0b' : '#dc2626',
          borderRadius: [6, 6, 0, 0]
        },
        markLine: avg ? {
          silent: true, symbol: 'none',
          lineStyle: { color: '#10b981', type: 'dashed', width: 2 },
          data: [{ yAxis: avg, label: { formatter: `TB ${avg.toFixed(1)}`, color: '#10b981', fontSize: 10 } }]
        } : undefined
      }]
    });
  }

  // Phase distribution donut
  const elPh = document.getElementById('cyc-chart-phase');
  if (elPh) {
    if (_cycleChartPhase) _cycleChartPhase.dispose();
    _cycleChartPhase = echarts.init(elPh);
    const phaseCounts = _cycComputePhaseDistribution(stats, pred, 90);
    const total = phaseCounts.menstrual + phaseCounts.follicular + phaseCounts.ovulatory + phaseCounts.luteal + phaseCounts.unknown;
    if (total === 0) {
      _cycleChartPhase.setOption({
        title: { text: 'Chưa có dữ liệu', left: 'center', top: 'middle',
                 textStyle: { color: textColor, fontSize: 12, fontWeight: 'normal' } }
      });
    } else {
      _cycleChartPhase.setOption({
        tooltip: { trigger: 'item', formatter: '{b}: <b>{c} ngày</b> ({d}%)' },
        legend: { bottom: 0, textStyle: { color: textColor, fontSize: 10 }, itemWidth: 10, itemHeight: 10 },
        series: [{
          type: 'pie',
          radius: ['45%', '70%'],
          center: ['50%', '42%'],
          avoidLabelOverlap: true,
          label: { show: false }, labelLine: { show: false },
          data: [
            { value: phaseCounts.menstrual,  name: 'Kỳ kinh',         itemStyle: { color: '#ef4444' } },
            { value: phaseCounts.follicular, name: 'Pha nang trứng',  itemStyle: { color: '#fbbf24' } },
            { value: phaseCounts.ovulatory,  name: 'Pha rụng trứng',  itemStyle: { color: '#10b981' } },
            { value: phaseCounts.luteal,     name: 'Pha hoàng thể',   itemStyle: { color: '#a78bfa' } },
            ...(phaseCounts.unknown ? [{ value: phaseCounts.unknown, name: 'Chưa rõ', itemStyle: { color: '#cbd5e1' } }] : [])
          ].filter(d => d.value > 0)
        }]
      });
    }
  }

  // History timeline
  _cycRenderHistoryTimeline(stats, pred);
}

function _cycRenderBBTChart() {
  if (typeof echarts === 'undefined') return;
  const el = document.getElementById('cyc-chart-bbt');
  if (!el) return;
  if (_cycleChartBBT) _cycleChartBBT.dispose();

  const isDark = document.documentElement.dataset.theme === 'dark';
  const textColor = isDark ? '#e2e8f0' : '#334155';
  const gridColor = isDark ? '#334155' : '#e2e8f0';

  _cycleChartBBT = echarts.init(el);

  const data = _cycleData.bbtData || {};
  const entries = Object.entries(data).sort().slice(-30);

  if (entries.length === 0) {
    _cycleChartBBT.setOption({
      title: { text: 'Chưa có dữ liệu BBT — hãy bắt đầu đo mỗi sáng', left: 'center', top: 'middle',
               textStyle: { color: textColor, fontSize: 11, fontWeight: 'normal' } }
    });
    return;
  }

  const labels = entries.map(([d]) => d.slice(5));
  const values = entries.map(([_, v]) => v);
  const minV = Math.floor((Math.min(...values) - 0.1) * 10) / 10;
  const maxV = Math.ceil((Math.max(...values) + 0.1) * 10) / 10;

  _cycleChartBBT.setOption({
    grid: { left: 48, right: 16, top: 20, bottom: 30 },
    xAxis: { type: 'category', data: labels, axisLine: {lineStyle:{color:gridColor}}, axisLabel:{color:textColor,fontSize: 9} },
    yAxis: { type: 'value', min: minV, max: maxV, scale: true,
             splitLine:{lineStyle:{color:gridColor,type:'dashed'}},
             axisLabel:{color:textColor,fontSize:10, formatter: '{value}°C'} },
    tooltip: { trigger: 'axis', formatter: (p) => `${p[0].name}<br/><b>${p[0].value.toFixed(2)}°C</b>` },
    series: [{
      type: 'line', data: values,
      smooth: true, lineStyle: {color: '#ec4899', width: 2.5},
      itemStyle: {color: '#ec4899'},
      symbolSize: 6,
      areaStyle: { color: { type: 'linear', x:0, y:0, x2:0, y2:1, colorStops: [
        { offset: 0, color: 'rgba(236,72,153,0.2)' },
        { offset: 1, color: 'rgba(236,72,153,0)' }
      ]}}
    }]
  });
}

function _cycComputePhaseDistribution(stats, pred, days) {
  const counts = { menstrual: 0, follicular: 0, ovulatory: 0, luteal: 0, unknown: 0 };
  const bleedSet = new Set(_cycleData.bleedDays);
  const cycleLen = (stats.avgCycle ? Math.round(stats.avgCycle) : 28);
  const lutealPhase = (pred && pred.lutealPhase) || 14;
  const today = new Date();
  const periods = stats.periods;

  for (let i = 0; i < days; i++) {
    const d = new Date(today); d.setDate(d.getDate() - i);
    const dateStr = ymd(d);

    if (bleedSet.has(dateStr)) { counts.menstrual++; continue; }

    let anchor = null;
    for (let j = periods.length - 1; j >= 0; j--) {
      if (periods[j].start <= dateStr) { anchor = periods[j]; break; }
    }
    if (!anchor) { counts.unknown++; continue; }

    const dayInCycle = _cycDaysBetween(anchor.start, dateStr) + 1;
    if (dayInCycle > cycleLen + 5) { counts.unknown++; continue; }

    const ovuDay = cycleLen - lutealPhase;
    if (dayInCycle < ovuDay - 5) counts.follicular++;
    else if (dayInCycle <= ovuDay + 1) counts.ovulatory++;
    else counts.luteal++;
  }
  return counts;
}

function _cycRenderHistoryTimeline(stats, pred) {
  const list = document.getElementById('cyc-timeline-list');
  if (!list) return;
  if (!stats.periods.length) {
    list.innerHTML = `<div style="color:var(--muted);font-size:12px;text-align:center;padding:20px;">Chưa có dữ liệu</div>`;
    return;
  }

  const periods = stats.periods;
  const lutealPhase = (pred && pred.lutealPhase) || 14;
  const maxCycleLen = Math.max(35, ...stats.cycleLengths);
  const rows = [];

  for (let i = 0; i < periods.length; i++) {
    const p = periods[i];
    const next = periods[i + 1];
    let cycleLen = null;
    if (next) cycleLen = _cycDaysBetween(p.start, next.start);

    if (cycleLen != null && cycleLen >= 15 && cycleLen <= 90) {
      const isAnov = cycleLen > 35 || cycleLen < 21;
      const widthPct = Math.min(100, (cycleLen / maxCycleLen) * 100);
      const periodPct = Math.min(100, (p.length / cycleLen) * 100);
      const ovuDay = cycleLen - lutealPhase;
      const fertileStart = Math.max(0, ovuDay - 5);
      const fertileEnd = Math.min(cycleLen, ovuDay + 1);
      const fsPct = (fertileStart / cycleLen) * 100;
      const fePct = (fertileEnd / cycleLen) * 100;

      rows.push(`
        <div class="cyc-timeline-row ${isAnov ? 'anov' : ''}">
          <div class="cyc-timeline-date">${_cycFmtDate(p.start)}</div>
          <div class="cyc-timeline-bar-wrap" title="Chu kỳ ${cycleLen} ngày, kỳ kinh ${p.length} ngày${isAnov ? ' (bất thường)' : ''}">
            <div style="position:absolute;left:0;top:0;bottom:0;width:${widthPct}%;background:linear-gradient(90deg,
              #ef4444 0%, #ef4444 ${periodPct}%,
              #fbbf24 ${periodPct}%, #fbbf24 ${fsPct}%,
              #10b981 ${fsPct}%, #10b981 ${fePct}%,
              #a78bfa ${fePct}%, #a78bfa 100%);
              border-radius:5px;"></div>
          </div>
          <div class="cyc-timeline-len ${cycleLen < 21 || cycleLen > 35 ? 'warn' : ''}">${cycleLen}d</div>
        </div>
      `);
    } else {
      const widthPct = Math.min(100, (p.length / maxCycleLen) * 100);
      rows.push(`
        <div class="cyc-timeline-row">
          <div class="cyc-timeline-date">${_cycFmtDate(p.start)}</div>
          <div class="cyc-timeline-bar-wrap" title="Kỳ kinh ${p.length} ngày (đang diễn ra)">
            <div style="position:absolute;left:0;top:0;bottom:0;width:${widthPct}%;background:#ef4444;border-radius:5px;opacity:0.7;"></div>
          </div>
          <div class="cyc-timeline-len">${p.length}d*</div>
        </div>
      `);
    }
  }

  list.innerHTML = rows.reverse().join('') +
    `<div style="font-size:10px;color:var(--muted);text-align:center;margin-top:8px;">
      🔴 Kỳ kinh • 🟡 Pha nang trứng • 🟢 Pha thụ thai • 🟣 Pha hoàng thể<br>
      <span style="opacity:0.7;">⚠ = chu kỳ bất thường (đã loại khỏi tính trung bình) • * = chu kỳ chưa hoàn thành</span>
    </div>`;
}

window.addEventListener('resize', () => {
  if (_cycleChartCycle) _cycleChartCycle.resize();
  if (_cycleChartPeriod) _cycleChartPeriod.resize();
  if (_cycleChartPhase)  _cycleChartPhase.resize();
  if (_cycleChartBBT)    _cycleChartBBT.resize();
});

// ============ ADMIN ============
let _adminUsersCache = [];

async function loadAdmin() {
  await Promise.all([loadAdminStats(), loadAdminUsers(), loadAdminKeys()]);
}

async function loadAdminStats() {
  try {
    const s = await API.get('/admin/stats');
    if (s.error) throw new Error(s.error);
    document.getElementById('adm-stat-total').textContent = s.users_total ?? s.total_users ?? '—';
    document.getElementById('adm-stat-active').textContent = s.users_active ?? s.active_users ?? '—';
    document.getElementById('adm-stat-locked').textContent = s.users_locked ?? s.locked_users ?? '—';
    document.getElementById('adm-stat-admins').textContent = s.users_admins ?? s.admin_users ?? '—';
  } catch(e) { console.error('admin stats:', e); }
}

async function loadAdminUsers() {
  const tbody = document.getElementById('admin-users-tbody');
  try {
    const res = await API.get('/admin/users');
    if (res.error) throw new Error(res.error);
    _adminUsersCache = res.users || res || [];
    renderAdminUsers(_adminUsersCache);
  } catch(e) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;padding:24px;color:var(--red);">Lỗi: ${escapeHtml(e.message||e)}</td></tr>`;
  }
}

function renderAdminUsers(users) {
  const tbody = document.getElementById('admin-users-tbody');
  if (!users.length) {
    tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;padding:24px;color:var(--muted);">Không có user nào khớp</td></tr>';
    return;
  }
  const myId = _currentUser?.id;
  const genderIcon = {male: '♂ Nam', female: '♀ Nữ'};
  tbody.innerHTML = users.map(u => {
    const initial = (u.full_name || u.username || '?')[0].toUpperCase();
    const avColor = getAvatarColor(u.full_name || u.username || 'U');
    const isLocked = u.status === 'locked';
    const isMe = u.id === myId;
    const created = u.created_at ? new Date(u.created_at).toLocaleDateString() : '—';
    const gender = u.gender ? (genderIcon[u.gender] || u.gender) : '<span style="color:var(--muted);">—</span>';
    return `<tr>
      <td>${u.id}</td>
      <td>
        <div class="admin-user-cell">
          <div class="av" style="background:${avColor}">${escapeHtml(initial)}</div>
          <div>
            <div style="font-weight:600;color:var(--text);">${escapeHtml(u.full_name || u.username || '?')}</div>
            <div style="font-size:10px;color:var(--muted);">@${escapeHtml(u.username || '')}</div>
          </div>
        </div>
      </td>
      <td>${escapeHtml(u.email || '—')}</td>
      <td style="font-size:12px;">${gender}</td>
      <td>${isMe
        ? `<span class="admin-badge role-${u.role || 'user'}">${u.role || 'user'}</span>`
        : `<select class="admin-role-select role-${u.role || 'user'}"
                   onchange="adminChangeRole(${u.id}, '${escapeHtml(u.username||'')}', this.value, '${u.role||'user'}')"
                   title="Đổi role">
             <option value="user" ${u.role === 'user' ? 'selected' : ''}>user</option>
             <option value="admin" ${u.role === 'admin' ? 'selected' : ''}>admin</option>
           </select>`
      }</td>
      <td><span class="admin-badge status-${isLocked?'locked':'active'}">${isLocked?'locked':'active'}</span></td>
      <td style="font-size:11px;color:var(--muted);">${created}</td>
      <td>
        <div class="admin-actions">
          ${isMe ? '<span style="font-size:10px;color:var(--muted);">(chính bạn)</span>' : `
            <button onclick="adminAction(${u.id}, '${escapeHtml(u.username||'')}', '${isLocked?'unlock':'lock'}')">${isLocked?'🔓 Mở':'🔒 Khóa'}</button>
            <button onclick="adminAction(${u.id}, '${escapeHtml(u.username||'')}', 'reset_password')">↻ Reset PW</button>
            <button class="danger" onclick="adminAction(${u.id}, '${escapeHtml(u.username||'')}', 'delete')">🗑 Xóa</button>
          `}
        </div>
      </td>
    </tr>`;
  }).join('');
}

function filterAdminUsers() {
  const q = (document.getElementById('admin-search-input').value || '').toLowerCase().trim();
  const role = document.getElementById('admin-filter-role').value;
  const status = document.getElementById('admin-filter-status').value;
  const genderFilter = document.getElementById('admin-filter-gender').value;
  const filtered = _adminUsersCache.filter(u => {
    if (role && u.role !== role) return false;
    if (status && u.status !== status) return false;
    if (genderFilter === '__none__') { if (u.gender) return false; }
    else if (genderFilter && u.gender !== genderFilter) return false;
    if (q) {
      const hay = `${u.username||''} ${u.full_name||''} ${u.email||''}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  renderAdminUsers(filtered);
}

async function loadAdminKeys() {
  const box = document.getElementById('admin-keys-status');
  try {
    const res = await API.get('/keys/status');
    if (res.error) throw new Error(res.error);
    const keys = res.keys || [];
    if (!keys.length) { box.textContent = 'Không có key nào được cấu hình.'; return; }
    box.innerHTML = keys.map(k => {
      const dot = k.exhausted ? 'bad' : 'ok';
      const status = k.exhausted ? `Hết quota — cooldown ${Math.ceil(k.cooldown_seconds/60)} phút` : 'Hoạt động';
      return `<div class="key-status-row">
        <span class="key-status-dot ${dot}"></span>
        <strong style="color:var(--text);">${escapeHtml(k.name)}</strong>
        <span>${status}</span>
      </div>`;
    }).join('');
  } catch(e) {
    box.textContent = 'Lỗi: ' + (e.message||e);
  }
}

async function adminAction(uid, username, action) {
  // Confirm destructive actions
  if (action === 'delete') {
    const ok = await uxConfirm({
      title: 'Xóa user vĩnh viễn?',
      message: `Toàn bộ dữ liệu của "${username}" (calo, cân nặng, lịch tập, ảnh, session) sẽ bị xóa và KHÔNG THỂ khôi phục.`,
      confirmLabel: 'Xóa vĩnh viễn',
      danger: true
    });
    if (!ok) return;
  } else if (action === 'lock') {
    const ok = await uxConfirm({
      title: 'Khóa tài khoản?',
      message: `User "${username}" sẽ không thể đăng nhập cho đến khi bạn mở khóa. Tất cả session hiện tại sẽ bị hủy.`,
      confirmLabel: 'Khóa user'
    });
    if (!ok) return;
  } else if (action === 'reset_password') {
    const ok = await uxConfirm({
      title: 'Reset mật khẩu?',
      message: `Hệ thống sẽ tạo mật khẩu tạm cho "${username}". Mật khẩu cũ sẽ ngừng hoạt động ngay lập tức.`,
      confirmLabel: 'Tạo mật khẩu mới'
    });
    if (!ok) return;
  }

  try {
    const res = await API.post(`/admin/users/${uid}/action`, {action});
    if (res.error) throw new Error(res.error);

    if (action === 'reset_password' && res.temp_password) {
      await uxShowResult({
        title: 'Mật khẩu tạm đã tạo',
        message: `Đưa mật khẩu này cho ${username} và yêu cầu họ đổi ngay sau khi đăng nhập:`,
        value: res.temp_password,
        type: 'success'
      });
    } else {
      await uxNotify({
        title: 'Thành công',
        message: res.message || 'Đã thực hiện thao tác',
        type: 'success'
      });
    }
    await loadAdmin();
  } catch(e) {
    await uxNotify({
      title: 'Thao tác thất bại',
      message: e.message || String(e),
      type: 'error'
    });
  }
}

// Đổi role user ↔ admin qua dropdown
async function adminChangeRole(uid, username, newRole, oldRole) {
  if (newRole === oldRole) return;  // không đổi gì

  const promoting = (newRole === 'admin');
  const confirmMsg = promoting
    ? `Nâng "${username}" thành ADMIN? Họ sẽ có quyền quản lý tất cả user khác (bao gồm bạn).`
    : `Hạ "${username}" từ admin xuống user thường? Họ sẽ mất quyền truy cập trang Quản lý user.`;

  const ok = await uxConfirm({
    title: promoting ? 'Nâng cấp thành admin?' : 'Hạ cấp xuống user?',
    message: confirmMsg,
    confirmLabel: promoting ? '⬆ Nâng cấp' : '⬇ Hạ cấp',
    danger: !promoting
  });

  if (!ok) {
    // Revert dropdown UI nếu user hủy
    await loadAdmin();
    return;
  }

  try {
    const res = await fetch(`/api/admin/users/${uid}`, {
      method: 'PATCH',
      headers: {'Content-Type': 'application/json'},
      credentials: 'same-origin',
      body: JSON.stringify({role: newRole})
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || 'Đổi role thất bại');
    }
    await uxNotify({
      title: 'Đã đổi role',
      message: `"${username}" giờ là ${newRole.toUpperCase()}`,
      type: 'success'
    });
    await loadAdmin();
  } catch(e) {
    await uxNotify({
      title: 'Không đổi được role',
      message: e.message || String(e),
      type: 'error'
    });
    await loadAdmin();  // revert UI
  }
}

// ============ BOOT ============
document.addEventListener('DOMContentLoaded', function() {
  // Apply theme + language BEFORE init so UI renders correctly
  setTheme(localStorage.getItem('theme') || 'system');
  applyI18n(localStorage.getItem('lang') || 'vi');
  // Run main init
  if (typeof init === 'function') init();
});
