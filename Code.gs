// 星拓會計（新版・獨立資料庫）API — Google Apps Script
// 資料庫：新建的 Google 試算表（與舊星拓網站、店家記帳完全獨立）
// 部署方式：在新試算表「擴充功能 → Apps Script」貼上本檔，
//   部署 → 新增部署作業 → 網頁應用程式
//   執行身分：我（部署者）／ 存取權：任何人
// 第一個註冊的帳號自動成為管理員並開通；之後註冊者為待核准，需管理員在 App 審核頁開通。
// 密碼以加鹽 SHA-256 雜湊存在「員工」分頁，不存明文。

var SPREADSHEET_ID = ''; // 綁定試算表建立時留空即可；獨立專案才填試算表 ID
var STAFF_SHEET = '員工';
var REPORT_SHEET = '申報';
var CFG_SHEET = '設定';
var PRODUCT_SHEET = 'POS商品';
var SALE_SHEET = 'POS銷售';
var PUNCH_SHEET = '打卡';
var SCHEDULE_SHEET = '排班';
var MEMBER_SHEET = '會員';
var PARK_SHEET = '掛單';
var PAYROLL_SHEET = '薪資設定';
var LEAVE_SHEET = '特休設定';
var LEAVE_RECORD_SHEET = '請假紀錄';
var NOTICE_SHEET = '公告';

var HEADERS = {
  '員工': ['id', 'account', 'name', 'title', 'role', 'status', 'pwHash', 'salt', 'createdAt'],
  '申報': ['id', 'staffId', 'staffName', 'date', 'type', 'item', 'category', 'amount',
           'note', 'status', 'returnReason', 'reviewer', 'createdAt', 'updatedAt', 'payMethod'],
  'POS商品': ['id', 'name', 'price', 'category', 'sort', 'active', 'createdAt',
              'isCombo', 'comboContents', 'swapOptions',
              'cost', 'stock', 'unit', 'barcode', 'description', 'imageUrl',
              'delivery', 'addons'],
  'POS銷售': ['id', 'date', 'mode', 'tableNo', 'items', 'subtotal', 'discount',
              'total', 'payMethod', 'cashReceived', 'change', 'note', 'status',
              'reportId', 'staffId', 'staffName', 'createdAt',
              'memberId', 'memberName', 'pointsUsed', 'pointsEarned',
              'orderNo', 'discountReason', 'payProvider', 'idemKey', 'voidReason'],
  '打卡': ['id', 'staffId', 'staffName', 'date', 'type', 'time', 'createdAt'],
  '排班': ['id', 'staffId', 'staffName', 'date', 'start', 'end', 'rest', 'note', 'createdAt'],
  '會員': ['id', 'name', 'phone', 'points', 'createdAt',
           'birthday', 'note', 'totalSpent', 'visits'],
  '掛單': ['id', 'date', 'mode', 'tableNo', 'items', 'discount', 'note',
           'staffId', 'staffName', 'createdAt',
           'parkName', 'memberId', 'discountReason', 'pointsUsed', 'noPoints'],
  '薪資設定': ['id', 'staffId', 'staffName', 'type', 'amount', 'fromMonth', 'createdAt'],
  '特休設定': ['id', 'staffId', 'staffName', 'days', 'hireDate', 'note', 'updatedAt',
               'extraDays', 'weeklyHours', 'deferredDays', 'deferredWageBase',
               'deferredExpiry'],
  '請假紀錄': ['id', 'staffId', 'staffName', 'date', 'days', 'type', 'note', 'createdAt'],
  '公告': ['id', 'title', 'content', 'staffId', 'staffName', 'createdAt']
};
var REPORT_TYPES = ['income', 'expense', 'lend', 'returned', 'borrow', 'repay'];

function doGet() {
  ensureSheets_();
  return json_({ ok: true, service: 'xingtuo-new', ledgerName: getCfg_('ledgerName') || '星拓會計系統' });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    ensureSheets_();
    var body = JSON.parse((e.postData && e.postData.contents) || '{}');
    var action = body.action || '';

    if (action === 'register') return json_(register_(body));
    if (action === 'login') return json_(login_(body));

    var me = auth_(body.token);
    if (!me) return json_({ ok: false, error: '登入已失效，請重新登入' });

    switch (action) {
      case 'me':
        return json_({ ok: true, user: publicStaff_(me), ledgerName: getCfg_('ledgerName') || '星拓會計系統' });
      case 'submitReport':
        return json_({ ok: true, report: submitReport_(me, body.data) });
      case 'myReports':
        return json_({ ok: true, reports: readRows_(REPORT_SHEET)
          .filter(function (r) { return r.staffId === me.id; }).reverse() });
      case 'deleteReport':
        deleteOwnReport_(me, body.id);
        return json_({ ok: true });
      case 'pendingReports':
        requireAdmin_(me);
        return json_({ ok: true, reports: readRows_(REPORT_SHEET)
          .filter(function (r) { return r.status === 'pending'; }) });
      case 'allReports':
        requireAdmin_(me);
        return json_({ ok: true, reports: readRows_(REPORT_SHEET).reverse().slice(0, 300) });
      case 'reviewReport':
        requireAdmin_(me);
        return json_({ ok: true, report: reviewReport_(me, body) });
      case 'staffList':
        requireAdmin_(me);
        return json_({ ok: true, staff: readRows_(STAFF_SHEET).map(publicStaff_) });
      case 'approveStaff':
        requireAdmin_(me);
        return json_({ ok: true, staff: setStaff_(body.id, { status: 'approved' }) });
      case 'revokeStaff':
        requireAdmin_(me);
        if (body.id === me.id) throw new Error('不能停用自己');
        guardLastAdmin_(body.id);
        return json_({ ok: true, staff: setStaff_(body.id, { status: 'revoked' }) });
      case 'setTitle':
        requireAdmin_(me);
        if (body.role !== 'admin') guardLastAdmin_(body.id);
        return json_({ ok: true, staff: setStaff_(body.id,
          { title: String(body.title || '').slice(0, 20),
            role: body.role === 'admin' ? 'admin' : 'staff' }) });
      case 'dailyReport':
        return json_({ ok: true, daily: dailyReport_(body.date) });
      case 'setLedger':
        requireAdmin_(me);
        if (body.ledgerName) setCfg_('ledgerName', String(body.ledgerName).slice(0, 30));
        if (body.openingCash !== undefined && body.openingCash !== '')
          setCfg_('openingCash', String(Number(body.openingCash) || 0));
        return json_({ ok: true, ledgerName: getCfg_('ledgerName') || '星拓會計系統',
                       openingCash: Number(getCfg_('openingCash')) || 0 });
      case 'posProducts':
        return json_({ ok: true, products: readRows_(PRODUCT_SHEET)
          .filter(function (x) { return body.all || bool_(x.active) || x.active === '' || x.active == null; })
          .sort(function (a, b) { return (Number(a.sort) || 0) - (Number(b.sort) || 0); }) });
      case 'saveProduct':
        requireAdmin_(me);
        return json_({ ok: true, product: saveProduct_(body.data || {}) });
      case 'deleteProduct':
        requireAdmin_(me);
        deleteRow_(PRODUCT_SHEET, body.id);
        return json_({ ok: true });
      case 'posCheckout':
        return json_({ ok: true, sale: posCheckout_(me, body.data || {}) });
      case 'posOrders':
        return json_({ ok: true, orders: readRows_(SALE_SHEET)
          .filter(function (x) {
            if (body.from || body.to)
              return (!body.from || x.date >= body.from) && (!body.to || x.date <= body.to);
            return !body.date || x.date === body.date;
          }).reverse().slice(0, 500) });
      case 'voidOrder':
        requireAdmin_(me);
        return json_({ ok: true, sale: voidOrder_(me, body.id, body.reason) });
      case 'punch':
        return json_({ ok: true, punch: punch_(me, body) });
      case 'attendanceList':
        return json_({ ok: true, records: readRows_(PUNCH_SHEET)
          .filter(function (x) { return !body.month || String(x.date).indexOf(body.month) === 0; })
          .reverse().slice(0, 1000) });
      case 'scheduleList':
        return json_({ ok: true, schedules: readRows_(SCHEDULE_SHEET)
          .filter(function (x) { return (!body.from || x.date >= body.from) && (!body.to || x.date <= body.to); }) });
      case 'saveSchedule':
        requireAdmin_(me);
        return json_({ ok: true, schedule: saveSchedule_(body.data || {}) });
      case 'deleteSchedule':
        requireAdmin_(me);
        deleteRow_(SCHEDULE_SHEET, body.id);
        return json_({ ok: true });
      case 'members':
        return json_({ ok: true, members: readRows_(MEMBER_SHEET) });
      case 'saveMember':
        return json_({ ok: true, member: saveMember_(me, body.data || {}) });
      case 'deleteMember':
        requireAdmin_(me);
        deleteRow_(MEMBER_SHEET, body.id);
        return json_({ ok: true });
      case 'parkOrder':
        return json_({ ok: true, parked: parkOrder_(me, body.data || {}) });
      case 'parkedOrders':
        return json_({ ok: true, parked: readRows_(PARK_SHEET).reverse() });
      case 'deleteParked':
        deleteParked_(me, body.id);
        return json_({ ok: true });
      case 'payrollSettings':
        requireAdmin_(me);
        return json_({ ok: true, settings: readRows_(PAYROLL_SHEET) });
      case 'savePayrollSetting':
        requireAdmin_(me);
        return json_({ ok: true, setting: savePayrollSetting_(body.data || {}) });
      case 'payrollCalc':
        requireAdmin_(me);
        return json_({ ok: true, payroll: payrollCalc_(body.month) });
      case 'leaveData':
        return json_({ ok: true, settings: readRows_(LEAVE_SHEET),
                       records: readRows_(LEAVE_RECORD_SHEET).reverse(),
                       calc: leaveCalc_(body.asOf) });
      case 'leaveCalc':
        return json_({ ok: true, calc: leaveCalc_(body.asOf) });
      case 'saveLeaveSetting':
        requireAdmin_(me);
        return json_({ ok: true, setting: saveLeaveSetting_(body.data || {}) });
      case 'saveLeave':
        requireAdmin_(me);
        return json_({ ok: true, record: saveLeave_(body.data || {}) });
      case 'deleteLeave':
        requireAdmin_(me);
        deleteRow_(LEAVE_RECORD_SHEET, body.id);
        return json_({ ok: true });
      case 'notices':
        return json_({ ok: true, notices: readRows_(NOTICE_SHEET).reverse() });
      case 'saveNotice':
        requireAdmin_(me);
        return json_({ ok: true, notice: saveNotice_(me, body.data || {}) });
      case 'deleteNotice':
        requireAdmin_(me);
        deleteRow_(NOTICE_SHEET, body.id);
        return json_({ ok: true });
      case 'changePassword':
        changePassword_(me, body);
        return json_({ ok: true });
      default:
        return json_({ ok: false, error: '未知操作：' + action });
    }
  } catch (err) {
    return json_({ ok: false, error: String((err && err.message) || err) });
  } finally {
    lock.releaseLock();
  }
}

// ---------- 帳號 ----------
function register_(body) {
  var account = String(body.account || '').trim().toLowerCase();
  var name = String(body.name || '').trim();
  var password = String(body.password || '');
  if (!/^[a-z0-9_.-]{3,30}$/.test(account)) throw new Error('帳號需 3-30 字（英文、數字、_ . -）');
  if (!name) throw new Error('請填姓名');
  if (password.length < 4) throw new Error('密碼至少 4 碼');
  var staff = readRows_(STAFF_SHEET);
  if (staff.some(function (s) { return s.account === account; })) throw new Error('這個帳號已被註冊');
  var first = staff.length === 0;
  var salt = Utilities.getUuid();
  var row = {
    id: Utilities.getUuid(), account: account, name: name.slice(0, 30),
    title: first ? '管理員' : '員工', role: first ? 'admin' : 'staff',
    status: first ? 'approved' : 'pending',
    pwHash: hash_(salt + ':' + password), salt: salt, createdAt: now_()
  };
  addRow_(STAFF_SHEET, row);
  return { ok: true, user: publicStaff_(row),
           token: first ? tokenFor_(row) : '',
           message: first ? '已建立管理員帳號' : '註冊完成，請等管理員核准開通' };
}

function login_(body) {
  var account = String(body.account || '').trim().toLowerCase();
  var password = String(body.password || '');
  var s = readRows_(STAFF_SHEET).filter(function (x) { return x.account === account; })[0];
  if (!s || s.pwHash !== hash_(s.salt + ':' + password)) throw new Error('帳號或密碼錯誤');
  if (s.status === 'pending') throw new Error('帳號待管理員核准開通');
  if (s.status === 'revoked') throw new Error('帳號已停用，請聯絡管理員');
  return { ok: true, user: publicStaff_(s), token: tokenFor_(s),
           ledgerName: getCfg_('ledgerName') || '星拓會計系統' };
}

function auth_(token) {
  if (!token) return null;
  var staff = readRows_(STAFF_SHEET);
  for (var i = 0; i < staff.length; i++) {
    if (staff[i].status === 'approved' && tokenFor_(staff[i]) === token) return staff[i];
  }
  return null;
}

function tokenFor_(s) {
  var secret = getCfg_('serverSecret');
  if (!secret) { secret = Utilities.getUuid() + Utilities.getUuid(); setCfg_('serverSecret', secret); }
  return hash_(s.id + ':' + s.pwHash + ':' + secret);
}

function changePassword_(me, body) {
  if (me.pwHash !== hash_(me.salt + ':' + String(body.oldPassword || ''))) throw new Error('舊密碼錯誤');
  var np = String(body.newPassword || '');
  if (np.length < 4) throw new Error('新密碼至少 4 碼');
  var salt = Utilities.getUuid();
  setStaff_(me.id, { salt: salt, pwHash: hash_(salt + ':' + np) });
}

function publicStaff_(s) {
  return { id: s.id, account: s.account, name: s.name, title: s.title,
           role: s.role, status: s.status, createdAt: s.createdAt };
}

function requireAdmin_(me) {
  if (me.role !== 'admin') throw new Error('需要管理員權限');
}

function bool_(v) { return v === true || v === 1 || String(v) === '1' || String(v) === 'true'; }
function validDate_(d) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d || '')) return false;
  var p = d.split('-'), dt = new Date(+p[0], +p[1] - 1, +p[2]);
  return dt.getFullYear() === +p[0] && dt.getMonth() === +p[1] - 1 && dt.getDate() === +p[2];
}
function staffById_(id) {
  return readRows_(STAFF_SHEET).filter(function (x) { return String(x.id) === String(id); })[0];
}
function guardLastAdmin_(id) {
  var rows = readRows_(STAFF_SHEET);
  var target = rows.filter(function (x) { return x.id === id; })[0];
  if (target && target.role === 'admin' && target.status === 'approved'
      && rows.filter(function (x) { return x.role === 'admin' && x.status === 'approved'; }).length <= 1)
    throw new Error('不能停用或降級最後一位管理員');
}
function setStaff_(id, patch) {
  var rows = readRows_(STAFF_SHEET);
  var s = rows.filter(function (x) { return x.id === id; })[0];
  if (!s) throw new Error('找不到這位員工');
  Object.keys(patch).forEach(function (k) { s[k] = patch[k]; });
  updateRow_(STAFF_SHEET, id, s);
  return publicStaff_(s);
}

// ---------- 申報 ----------
function submitReport_(me, d) {
  d = d || {};
  if (REPORT_TYPES.indexOf(d.type) < 0) throw new Error('申報類型錯誤');
  var amount = Number(d.amount) || 0;
  if (amount <= 0) throw new Error('金額必須大於 0');
  if (!validDate_(d.date)) throw new Error('日期格式錯誤');
  var row = {
    id: Utilities.getUuid(), staffId: me.id, staffName: me.name,
    date: d.date, type: d.type,
    item: String(d.item || '').trim().slice(0, 60),
    category: String(d.category || '其他').slice(0, 30),
    amount: amount, note: String(d.note || '').slice(0, 200),
    status: 'pending', returnReason: '', reviewer: '',
    createdAt: now_(), updatedAt: now_(), payMethod: String(d.payMethod || '')
  };
  if (!row.item) throw new Error('請填品項');
  addRow_(REPORT_SHEET, row);
  return row;
}

function deleteOwnReport_(me, id) {
  var r = readRows_(REPORT_SHEET).filter(function (x) { return x.id === id; })[0];
  if (!r) throw new Error('找不到這筆申報');
  if (r.staffId !== me.id && me.role !== 'admin') throw new Error('只能刪除自己的申報');
  if (r.status === 'booked') throw new Error('已入帳的申報不能刪除');
  if (r.category === 'POS銷售') throw new Error('POS 銷售收入請作廢訂單處理');
  deleteRow_(REPORT_SHEET, id);
}

function reviewReport_(me, body) {
  var r = readRows_(REPORT_SHEET).filter(function (x) { return x.id === body.id; })[0];
  if (!r) throw new Error('找不到這筆申報');
  if (r.category === 'POS銷售') throw new Error('POS 銷售收入請作廢訂單處理');
  if (r.status === 'booked') throw new Error('已入帳的申報不能再審核');
  if (body.decision === 'booked') {
    r.status = 'booked'; r.returnReason = '';
  } else if (body.decision === 'returned') {
    r.status = 'returned';
    r.returnReason = String(body.reason || '').slice(0, 200);
    if (!r.returnReason) throw new Error('退回請填原因');
  } else {
    throw new Error('審核決定錯誤');
  }
  r.reviewer = me.name;
  r.updatedAt = now_();
  updateRow_(REPORT_SHEET, r.id, r);
  return r;
}

// ---------- 日報表 ----------
function cashEffect_(r) {
  var a = Number(r.amount) || 0;
  if (r.type === 'income' && r.payMethod && r.payMethod !== '現金') return 0;
  switch (r.type) {
    case 'income': case 'borrow': case 'returned': return a;
    case 'expense': case 'lend': case 'repay': return -a;
    default: return 0;
  }
}

function dailyReport_(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || ''))
    date = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd');
  var booked = readRows_(REPORT_SHEET).filter(function (r) { return r.status === 'booked'; });
  var today = booked.filter(function (r) { return r.date === date; });
  function sum(list, types) {
    return list.filter(function (r) { return types.indexOf(r.type) >= 0; })
      .reduce(function (s, r) { return s + (Number(r.amount) || 0); }, 0);
  }
  var opening = Number(getCfg_('openingCash')) || 0;
  var remaining = opening + booked
    .filter(function (r) { return r.date <= date; })
    .reduce(function (s, r) { return s + cashEffect_(r); }, 0);
  return {
    date: date,
    ledgerName: getCfg_('ledgerName') || '星拓會計系統',
    count: today.length,
    income: sum(today, ['income']),
    expense: sum(today, ['expense']),
    borrowNet: sum(today, ['borrow', 'returned']) - sum(today, ['lend', 'repay']),
    remainingCash: remaining,
    items: today
  };
}

// ---------- 試算表基礎 ----------
function ss_() {
  return SPREADSHEET_ID ? SpreadsheetApp.openById(SPREADSHEET_ID)
                        : SpreadsheetApp.getActiveSpreadsheet();
}

function ensureSheets_() {
  var ss = ss_();
  [STAFF_SHEET, REPORT_SHEET, CFG_SHEET, PRODUCT_SHEET, SALE_SHEET, PUNCH_SHEET, SCHEDULE_SHEET,
   MEMBER_SHEET, PARK_SHEET, PAYROLL_SHEET, LEAVE_SHEET, LEAVE_RECORD_SHEET, NOTICE_SHEET].forEach(function (name) {
    var sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    if (HEADERS[name] && sh.getLastRow() === 0) {
      sh.appendRow(HEADERS[name]);
      sh.setFrozenRows(1);
    } else if (HEADERS[name]) {
      // 欄位往後追加時補表頭（舊資料列不動）
      var head = sh.getRange(1, 1, 1, HEADERS[name].length).getValues()[0];
      var missing = HEADERS[name].some(function (k, i) { return head[i] !== k; });
      if (missing) sh.getRange(1, 1, 1, HEADERS[name].length)
        .setValues([HEADERS[name]]);
    }
  });
  // 日期/時間欄設文字格式，避免試算表自動轉日期造成時區偏移
  var rep = ss.getSheetByName(REPORT_SHEET);
  rep.getRange('D:D').setNumberFormat('@');
  rep.getRange('M:N').setNumberFormat('@');
  ss.getSheetByName(STAFF_SHEET).getRange('I:I').setNumberFormat('@');
}

function sheet_(name) { return ss_().getSheetByName(name); }

function readRows_(name) {
  var values = sheet_(name).getDataRange().getValues();
  var keys = HEADERS[name];
  var out = [];
  for (var r = 1; r < values.length; r++) {
    if (!values[r][0]) continue;
    var obj = {};
    for (var c = 0; c < keys.length; c++) {
      var v = values[r][c];
      if (v && typeof v.getTime === 'function')
        v = Utilities.formatDate(v, 'Asia/Taipei',
          keys[c] === 'date' ? 'yyyy-MM-dd' : 'yyyy-MM-dd HH:mm:ss');
      obj[keys[c]] = v;
    }
    if ('amount' in obj) obj.amount = Number(obj.amount) || 0;
    out.push(obj);
  }
  return out;
}

function addRow_(name, obj) {
  sheet_(name).appendRow(HEADERS[name].map(function (k) { return obj[k] === undefined ? '' : obj[k]; }));
  return obj;
}

function findRow_(name, id) {
  var sh = sheet_(name);
  var ids = sh.getRange(1, 1, Math.max(sh.getLastRow(), 1), 1).getValues();
  for (var r = 1; r < ids.length; r++)
    if (String(ids[r][0]) === String(id)) return r + 1;
  throw new Error('找不到這筆資料，可能已被刪除');
}

function updateRow_(name, id, obj) {
  var keys = HEADERS[name];
  sheet_(name).getRange(findRow_(name, id), 1, 1, keys.length)
    .setValues([keys.map(function (k) { return obj[k] === undefined ? '' : obj[k]; })]);
}

function deleteRow_(name, id) { sheet_(name).deleteRow(findRow_(name, id)); }

function getCfg_(key) {
  var values = sheet_(CFG_SHEET).getDataRange().getValues();
  for (var r = 0; r < values.length; r++)
    if (String(values[r][0]) === key) return String(values[r][1] || '');
  return '';
}

function setCfg_(key, value) {
  var sh = sheet_(CFG_SHEET);
  var values = sh.getDataRange().getValues();
  for (var r = 0; r < values.length; r++) {
    if (String(values[r][0]) === key) { sh.getRange(r + 1, 2).setValue(value); return; }
  }
  sh.appendRow([key, value]);
}

function hash_(text) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, text, Utilities.Charset.UTF_8);
  return bytes.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}

function now_() {
  return Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd HH:mm:ss');
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}


// ---------- POS / 打卡 / 排班（星拓 POS 擴充，舊 API 相容） ----------
function saveProduct_(d) {
  var name = String(d.name || '').trim();
  var price = Number(d.price);
  if (!name) throw new Error('請填商品名稱');
  if (!isFinite(price) || price <= 0 || Math.floor(price) !== price)
    throw new Error('售價須為大於 0 的整數');
  if ((Number(d.cost) || 0) < 0 || (Number(d.stock) || 0) < 0)
    throw new Error('成本與庫存不可為負數');
  var oldProduct = d.id ? readRows_(PRODUCT_SHEET).filter(function (x) {
    return String(x.id) === String(d.id); })[0] : null;
  if (d.id && !oldProduct) throw new Error('找不到商品');
  var row = {
    id: d.id || Utilities.getUuid(), name: name.slice(0, 60), price: price,
    category: String(d.category || '一般').slice(0, 30),
    sort: Number(d.sort) || 0, active: bool_(d.active) || d.active === undefined ? 1 : 0,
    createdAt: oldProduct ? oldProduct.createdAt : now_(),
    isCombo: bool_(d.isCombo) ? 1 : 0,
    comboContents: String(d.comboContents || '').slice(0, 500),
    swapOptions: JSON.stringify((d.swapOptions || []).filter(function (o) {
      return o && o.name; }).map(function (o) {
      return { name: String(o.name).slice(0, 40), price: Math.max(0, Math.round(Number(o.price) || 0)) }; })),
    cost: Number(d.cost) || 0, stock: Number(d.stock) || 0,
    unit: String(d.unit || '').slice(0, 20),
    barcode: String(d.barcode || '').slice(0, 60),
    description: String(d.description || '').slice(0, 300),
    imageUrl: String(d.imageUrl || '').slice(0, 500),
    delivery: bool_(d.delivery) ? 1 : 0,
    addons: JSON.stringify((d.addons || []).filter(function (o) {
      return o && o.name; }).map(function (o) {
      return { name: String(o.name).slice(0, 40), price: Math.max(0, Math.round(Number(o.price) || 0)) }; }))
  };
  if (d.id) updateRow_(PRODUCT_SHEET, d.id, row); else addRow_(PRODUCT_SHEET, row);
  return row;
}

function posCheckout_(me, d) {
  var items = d.items || [];
  if (!items.length) throw new Error('尚未選餐點');
  if (d.idemKey) {
    var dupSale = readRows_(SALE_SHEET).filter(function (x) {
      return x.idemKey && String(x.idemKey) === String(d.idemKey); })[0];
    if (dupSale) return dupSale;
  }
  if (['dine', 'takeout', 'delivery'].indexOf(d.mode || 'takeout') < 0)
    throw new Error('用餐方式錯誤');
  if (['現金', '電子支付', '其他', '信用卡', '行動支付'].indexOf(d.payMethod || '現金') < 0)
    throw new Error('收款方式錯誤');
  if (d.date && !validDate_(d.date)) throw new Error('日期格式錯誤');
  var products = readRows_(PRODUCT_SHEET);
  var stockNeed = {};
  items.forEach(function (i) {
    var qty = Number(i.qty), price = Number(i.price);
    if (!Number.isInteger(qty) || qty < 1 || qty > 999) throw new Error('數量錯誤');
    if (!isFinite(price) || price < 0 || Math.floor(price) !== price)
      throw new Error('商品價格錯誤');
    if (i.id) {
      var prod = products.filter(function (x) { return String(x.id) === String(i.id); })[0];
      if (prod) {
        if (!bool_(prod.active) && prod.active !== '' && prod.active != null)
          throw new Error('商品已下架：' + prod.name);
        var optMax = 0;
        ['swapOptions', 'addons'].forEach(function (k) {
          try { (typeof prod[k] === 'string' ? JSON.parse(prod[k] || '[]') : prod[k] || [])
            .forEach(function (o) { optMax += Math.max(0, Number(o.price) || 0); }); } catch (e) {}
        });
        if (price < Number(prod.price) || price > Number(prod.price) + optMax)
          throw new Error('商品價格已變更，請重新讀取商品：' + prod.name);
        if (Number(prod.stock) > 0) stockNeed[prod.id] = (stockNeed[prod.id] || 0) + qty;
      }
    }
  });
  Object.keys(stockNeed).forEach(function (pid) {
    var prod = products.filter(function (x) { return String(x.id) === pid; })[0];
    if (stockNeed[pid] > Number(prod.stock)) throw new Error('庫存不足：' + prod.name);
  });
  var subtotal = items.reduce(function (s, i) {
    return s + (Number(i.price) || 0) * (Number(i.qty) || 0); }, 0);
  var rawDiscount = Number(d.discount) || 0;
  if (rawDiscount < 0 || rawDiscount > subtotal || Math.floor(rawDiscount) !== rawDiscount)
    throw new Error('優惠金額錯誤');
  if (rawDiscount > 0 && !String(d.discountReason || '').trim())
    throw new Error('請填寫優惠原因');
  var discount = rawDiscount;
  // 會員點數：每 5 點折 1 元（照原站）；每消費 10 元累 1 點
  var member = null, pointsUsed = 0, pointsCredit = 0;
  if (d.memberId) {
    member = readRows_(MEMBER_SHEET).filter(function (x) { return x.id === d.memberId; })[0];
    if (!member) throw new Error('找不到會員');
    pointsUsed = Math.max(0, Math.min(Number(d.pointsUsed) || 0,
      Number(member.points) || 0));
    pointsCredit = Math.min(Math.floor(pointsUsed / 5), subtotal - discount);
    pointsUsed = pointsCredit * 5;
  }
  discount += pointsCredit;
  var total = subtotal - discount;
  var pointsEarned = member && !d.noPoints ? Math.floor(total / 10) : 0;
  var date = /^\d{4}-\d{2}-\d{2}$/.test(d.date || '') ? d.date
    : Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd');
  var cash = (d.payMethod || '現金') === '現金' ? (Number(d.cashReceived) || 0) : 0;
  if ((d.payMethod || '現金') === '現金' && cash < total)
    throw new Error('實收現金不足，請確認收到的金額。');
  // 結帳收入直接進會計系統：已入帳收入申報
  var report = {
    id: Utilities.getUuid(), staffId: me.id, staffName: me.name, date: date,
    type: 'income',
    item: 'POS銷售 ' + items.map(function (i) { return i.name + 'x' + i.qty; }).join('、'),
    category: 'POS銷售', amount: total,
    note: (d.mode === 'dine' ? '內用' : '外帶') + (d.tableNo ? ' ' + d.tableNo : '')
      + '｜' + (d.payMethod || '現金') + (d.note ? '｜' + d.note : ''),
    status: 'booked', returnReason: '', reviewer: me.name,
    createdAt: now_(), updatedAt: now_(), payMethod: d.payMethod || '現金'
  };
  addRow_(REPORT_SHEET, report);
  var sale = {
    id: Utilities.getUuid(), date: date, mode: d.mode || 'takeout',
    tableNo: d.mode === 'dine' ? String(d.tableNo || '') : '', items: JSON.stringify(items),
    subtotal: subtotal, discount: discount, total: total,
    payMethod: d.payMethod || '現金', cashReceived: cash,
    change: Math.max(0, cash - total), note: String(d.note || ''),
    status: 'booked', reportId: report.id, staffId: me.id,
    staffName: me.name, createdAt: now_(),
    memberId: member ? member.id : '', memberName: member ? member.name : '',
    pointsUsed: pointsUsed, pointsEarned: pointsEarned,
    orderNo: Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyyMMddHHmmss')
      + '-' + Utilities.getUuid().slice(0, 4).toUpperCase(),
    discountReason: String(d.discountReason || '').slice(0, 100),
    payProvider: String(d.payProvider || '').slice(0, 30),
    idemKey: String(d.idemKey || ''), voidReason: ''
  };
  addRow_(SALE_SHEET, sale);
  Object.keys(stockNeed).forEach(function (pid) {
    var prod = products.filter(function (x) { return String(x.id) === pid; })[0];
    prod.stock = Number(prod.stock) - stockNeed[pid];
    updateRow_(PRODUCT_SHEET, prod.id, prod);
  });
  if (member) {
    member.points = (Number(member.points) || 0) - pointsUsed + pointsEarned;
    member.totalSpent = (Number(member.totalSpent) || 0) + total;
    member.visits = (Number(member.visits) || 0) + 1;
    updateRow_(MEMBER_SHEET, member.id, member);
    sale.memberPoints = member.points;
  }
  return sale;
}

function voidOrder_(me, id, reason) {
  var sale = readRows_(SALE_SHEET).filter(function (x) { return x.id === id; })[0];
  if (!sale) throw new Error('找不到訂單');
  if (sale.status === 'voided') throw new Error('訂單已作廢');
  if (!String(reason || '').trim()) throw new Error('請填寫作廢原因');
  sale.status = 'voided';
  sale.voidReason = String(reason).slice(0, 200);
  updateRow_(SALE_SHEET, id, sale);
  // 退回庫存
  try {
    var voidItems = typeof sale.items === 'string' ? JSON.parse(sale.items || '[]') : sale.items || [];
    voidItems.forEach(function (i) {
      if (!i.id) return;
      var prod = readRows_(PRODUCT_SHEET).filter(function (x) {
        return String(x.id) === String(i.id); })[0];
      if (prod && Number(prod.stock) >= 0 && String(prod.stock) !== '') {
        prod.stock = (Number(prod.stock) || 0) + (Number(i.qty) || 0);
        updateRow_(PRODUCT_SHEET, prod.id, prod);
      }
    });
  } catch (e) {}
  // 同步刪除會計收入
  try { deleteRow_(REPORT_SHEET, sale.reportId); } catch (e) {}
  // 退回會員點數（折抵退回、累點扣回）
  if (sale.memberId) {
    var member = readRows_(MEMBER_SHEET).filter(function (x) { return x.id === sale.memberId; })[0];
    if (member) {
      member.points = Math.max(0, (Number(member.points) || 0)
        + (Number(sale.pointsUsed) || 0) - (Number(sale.pointsEarned) || 0));
      member.totalSpent = Math.max(0, (Number(member.totalSpent) || 0)
        - (Number(sale.total) || 0));
      member.visits = Math.max(0, (Number(member.visits) || 0) - 1);
      updateRow_(MEMBER_SHEET, member.id, member);
    }
  }
  return sale;
}

function punch_(me, body) {
  var staff = readRows_(STAFF_SHEET);
  var target = body.staffId
    ? staff.filter(function (x) { return x.id === body.staffId; })[0] : me;
  if (!target) throw new Error('找不到員工');
  if (target.id !== me.id && me.role !== 'admin') throw new Error('只能替自己打卡');
  if (target.status !== 'approved') throw new Error('員工入口未開通');
  var type = body.type === 'out' ? 'out' : 'in';
  var last = readRows_(PUNCH_SHEET).filter(function (x) {
    return String(x.staffId) === String(target.id); }).pop();
  if (last && last.type === type)
    throw new Error(type === 'in' ? '已上班打卡，請勿重複' : '尚未上班打卡');
  if (!last && type === 'out') throw new Error('尚未上班打卡');
  var now = new Date();
  var row = {
    id: Utilities.getUuid(), staffId: target.id, staffName: target.name,
    date: Utilities.formatDate(now, 'Asia/Taipei', 'yyyy-MM-dd'),
    type: type,
    time: Utilities.formatDate(now, 'Asia/Taipei', 'HH:mm:ss'),
    createdAt: now_()
  };
  addRow_(PUNCH_SHEET, row);
  return row;
}

function saveSchedule_(d) {
  if (!d.staffId || !validDate_(d.date)) throw new Error('請選員工與日期');
  var staff = staffById_(d.staffId);
  if (!staff) throw new Error('找不到員工');
  if (!/^\d{1,2}:\d{2}$/.test(d.start || '') || !/^\d{1,2}:\d{2}$/.test(d.end || ''))
    throw new Error('請填正確上下班時間');
  var row = {
    id: d.id || Utilities.getUuid(), staffId: d.staffId,
    staffName: staff.name, date: d.date,
    start: String(d.start || '09:00'), end: String(d.end || '17:00'),
    rest: String(d.rest || ''), note: String(d.note || ''), createdAt: now_()
  };
  if (d.id) updateRow_(SCHEDULE_SHEET, d.id, row); else addRow_(SCHEDULE_SHEET, row);
  return row;
}


// ---------- 會員點數 / 掛單 / 薪資 / 特休 / 公告 ----------
function saveMember_(me, d) {
  var name = String(d.name || '').trim();
  var phone = String(d.phone || '').trim();
  if (!name && !phone) throw new Error('請填會員姓名或電話');
  var phoneKey = phone.replace(/[\s\-()]/g, '').replace(/^\+886/, '0');
  if (d.id) {
    if (me.role !== 'admin') throw new Error('需要管理員權限');
    var old = readRows_(MEMBER_SHEET).filter(function (x) { return x.id === d.id; })[0];
    if (!old) throw new Error('找不到會員');
    old.name = name || old.name; old.phone = phone || old.phone;
    if (d.birthday !== undefined) old.birthday = String(d.birthday || '');
    if (d.note !== undefined) old.note = String(d.note || '').slice(0, 200);
    if (d.points !== undefined && me.role === 'admin') old.points = Math.max(0, Number(d.points) || 0);
    updateRow_(MEMBER_SHEET, d.id, old);
    return old;
  }
  var dup = readRows_(MEMBER_SHEET).filter(function (x) {
    return phone && String(x.phone).replace(/[\s\-()]/g, '').replace(/^\+886/, '0') === phoneKey; })[0];
  if (dup) throw new Error('這個電話已有會員：' + dup.name);
  var row = { id: Utilities.getUuid(), name: name.slice(0, 40), phone: phone.slice(0, 20),
              points: me.role === 'admin' ? Math.max(0, Number(d.points) || 0) : 0, createdAt: now_(),
              birthday: String(d.birthday || ''),
              note: String(d.note || '').slice(0, 200),
              totalSpent: 0, visits: 0 };
  addRow_(MEMBER_SHEET, row);
  return row;
}

function parkOrder_(me, d) {
  var items = d.items || [];
  if (!items.length) throw new Error('尚未選餐點，不能掛單');
  var row = { id: Utilities.getUuid(),
    date: /^\d{4}-\d{2}-\d{2}$/.test(d.date || '') ? d.date
      : Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd'),
    mode: d.mode || 'takeout', tableNo: String(d.tableNo || ''),
    items: JSON.stringify(items), discount: Number(d.discount) || 0,
    note: String(d.note || ''), staffId: me.id, staffName: me.name,
    createdAt: now_(), parkName: String(d.parkName || '').slice(0, 40),
    memberId: String(d.memberId || ''),
    discountReason: String(d.discountReason || '').slice(0, 100),
    pointsUsed: Math.max(0, Number(d.pointsUsed) || 0),
    noPoints: bool_(d.noPoints) ? 1 : 0 };
  addRow_(PARK_SHEET, row);
  return row;
}

function deleteParked_(me, id) {
  var row = readRows_(PARK_SHEET).filter(function (x) {
    return String(x.id) === String(id); })[0];
  if (!row) throw new Error('找不到掛單');
  if (String(row.staffId) !== String(me.id) && me.role !== 'admin')
    throw new Error('只能刪除自己的掛單');
  deleteRow_(PARK_SHEET, id);
}
function savePayrollSetting_(d) {
  if (!d.staffId) throw new Error('請選員工');
  var amount = Number(d.amount) || 0;
  if (amount <= 0) throw new Error('請填薪資金額');
  var type = d.type === 'hourly' ? 'hourly' : 'monthly';
  var fromMonth = /^\d{4}-\d{2}$/.test(d.fromMonth || '') ? d.fromMonth : '';
  var old = readRows_(PAYROLL_SHEET).filter(function (x) {
    return x.staffId === d.staffId && String(x.fromMonth) === fromMonth; })[0];
  var pStaff = staffById_(d.staffId); if (!pStaff) throw new Error('找不到員工');
  var row = { id: old ? old.id : Utilities.getUuid(), staffId: d.staffId,
    staffName: pStaff.name, type: type, amount: amount,
    fromMonth: fromMonth, createdAt: now_() };
  if (old) updateRow_(PAYROLL_SHEET, old.id, row); else addRow_(PAYROLL_SHEET, row);
  return row;
}

function minutesOf_(t) {
  var m = /^(\d{1,2}):(\d{2})/.exec(String(t || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : 0;
}
function restMinutes_(rest) {
  var s = String(rest || ''), total = 0, found = false;
  var m = /(\d+(?:\.\d+)?)\s*(小時|時|h)/i.exec(s);
  if (m) { total += Number(m[1]) * 60; found = true; }
  m = /(\d+)\s*(分鐘|分)/.exec(s);
  if (m) { total += Number(m[1]); found = true; }
  return found ? total : (Number(s) || 0);
}

// 薪資試算：依排班工時，每日 8 小時、每週 40 小時（週一至週日）
// 平日加班前 2 小時 1.34 倍、第 3 小時起 1.67 倍（照原站倍率）
// 月薪制：月薪內含正常工時，加班另加（時薪基礎＝月薪÷240）；時薪制：正常 1 倍＋加班倍率
function payrollCalc_(month) {
  if (!/^\d{4}-\d{2}$/.test(month || ''))
    month = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM');
  var settings = readRows_(PAYROLL_SHEET).filter(function (x) {
    return !x.fromMonth || String(x.fromMonth) <= month; });
  var schedules = readRows_(SCHEDULE_SHEET).filter(function (x) {
    return String(x.date).indexOf(month) === 0; });
  var punches = readRows_(PUNCH_SHEET).filter(function (x) {
    return String(x.date).indexOf(month) === 0; });
  var staffIds = {};
  schedules.forEach(function (x) { staffIds[x.staffId] = x.staffName; });
  settings.forEach(function (x) { staffIds[x.staffId] = x.staffName; });
  return Object.keys(staffIds).map(function (staffId) {
    var setting = settings.filter(function (x) { return x.staffId === staffId; })
      .sort(function (a, b) { return String(a.fromMonth) < String(b.fromMonth) ? -1 : 1; }).pop();
    var byDate = {};
    schedules.filter(function (x) { return x.staffId === staffId; }).forEach(function (x) {
      var mins = minutesOf_(x.end) - minutesOf_(x.start);
      if (mins < 0) mins += 24 * 60;
      mins = Math.max(0, mins - restMinutes_(x.rest));
      byDate[x.date] = (byDate[x.date] || 0) + mins / 60;
    });
    var normal = 0, ot1 = 0, ot2 = 0, totalHours = 0;
    var weekNormal = {};
    Object.keys(byDate).sort().forEach(function (date) {
      var h = byDate[date];
      totalHours += h;
      var dailyNormal = Math.min(h, 8), dailyOt = Math.max(0, h - 8);
      var d = new Date(date + 'T00:00:00');
      var dow = (d.getDay() + 6) % 7; // 週一=0
      var monday = new Date(d.getTime() - dow * 86400000);
      var wk = monday.toISOString().slice(0, 10);
      var room = Math.max(0, 40 - (weekNormal[wk] || 0));
      var countedNormal = Math.min(dailyNormal, room);
      var weeklyOt = dailyNormal - countedNormal;
      weekNormal[wk] = (weekNormal[wk] || 0) + countedNormal;
      normal += countedNormal;
      var ot = dailyOt + weeklyOt;
      ot1 += Math.min(ot, 2); ot2 += Math.max(0, ot - 2);
    });
    // 打卡工時（配對上下班）
    var punchHours = 0, open = {};
    punches.filter(function (x) { return x.staffId === staffId; })
      .sort(function (a, b) { return (a.date + a.time) < (b.date + b.time) ? -1 : 1; })
      .forEach(function (x) {
        if (x.type === 'in') open[x.date] = minutesOf_(x.time);
        else if (open[x.date] !== undefined) {
          punchHours += Math.max(0, minutesOf_(x.time) - open[x.date]) / 60;
          delete open[x.date];
        }
      });
    var pay = null, hourlyBase = 0;
    if (setting) {
      if (setting.type === 'hourly') {
        hourlyBase = Number(setting.amount) || 0;
        pay = Math.round(normal * hourlyBase + ot1 * hourlyBase * 1.34
          + ot2 * hourlyBase * 1.67);
      } else {
        hourlyBase = (Number(setting.amount) || 0) / 240;
        pay = Math.round((Number(setting.amount) || 0)
          + ot1 * hourlyBase * 1.34 + ot2 * hourlyBase * 1.67);
      }
    }
    return { staffId: staffId, staffName: staffIds[staffId], month: month,
      type: setting ? setting.type : '', amount: setting ? Number(setting.amount) : 0,
      totalHours: Math.round(totalHours * 100) / 100,
      normalHours: Math.round(normal * 100) / 100,
      ot1Hours: Math.round(ot1 * 100) / 100,
      ot2Hours: Math.round(ot2 * 100) / 100,
      punchHours: Math.round(punchHours * 100) / 100,
      hourlyBase: Math.round(hourlyBase * 100) / 100, pay: pay };
  });
}

// ---------- 特休法定試算（週年制，勞基法第 38 條） ----------
// 舊欄位 days 為手動天數，改制後視為「額外給假（公司福利假）」加項，
// 法定天數依到職日自動計算、不可被改小。extraDays 為新欄位，days 同步寫入相容舊版。
function parseDate_(d) {
  if (!validDate_(d)) return null;
  var p = String(d).split('-');
  return new Date(+p[0], +p[1] - 1, +p[2]);
}
function fmtDate_(dt) {
  function z(n) { return (n < 10 ? '0' : '') + n; }
  return dt.getFullYear() + '-' + z(dt.getMonth() + 1) + '-' + z(dt.getDate());
}
function todayStr_() {
  return Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd');
}
// 到職日加 n 個月；月底/閏年 2/29 夾到該月最後一天（如 2/29 滿一年為隔年 2/28）
function addMonths_(dt, n) {
  var y = dt.getFullYear(), m = dt.getMonth() + n;
  y += Math.floor(m / 12); m = ((m % 12) + 12) % 12;
  var last = new Date(y, m + 1, 0).getDate();
  return new Date(y, m, Math.min(dt.getDate(), last));
}
function statutoryTierDays_(years) { // 滿 years 年（>=1）該年度法定天數
  if (years < 1) return 0;
  if (years < 2) return 7;
  if (years < 3) return 10;
  if (years < 5) return 14;
  if (years < 10) return 15;
  return Math.min(30, 15 + (years - 9)); // 滿10年16日，滿24年起30日封頂
}
// 週年制：回傳 asOf 當下本期法定天數、期間、下一級距
function statutoryLeave_(hireDate, asOf) {
  var hire = parseDate_(hireDate), at = parseDate_(asOf) || parseDate_(todayStr_());
  if (!hire) return null;
  if (at < hire) return { days: 0, years: 0, tier: '未到職',
    periodStart: hireDate, periodEnd: fmtDate_(addMonths_(hire, 6)),
    nextDate: fmtDate_(addMonths_(hire, 6)), nextDays: 3 };
  var years = 0;
  while (addMonths_(hire, (years + 1) * 12) <= at) years++;
  if (years >= 1) {
    return { days: statutoryTierDays_(years), years: years,
      tier: '滿 ' + years + ' 年',
      periodStart: fmtDate_(addMonths_(hire, years * 12)),
      periodEnd: fmtDate_(new Date(addMonths_(hire, (years + 1) * 12).getTime() - 86400000)),
      nextDate: fmtDate_(addMonths_(hire, (years + 1) * 12)),
      nextDays: statutoryTierDays_(years + 1) };
  }
  if (addMonths_(hire, 6) <= at) {
    return { days: 3, years: 0, tier: '滿 6 個月',
      periodStart: fmtDate_(addMonths_(hire, 6)),
      periodEnd: fmtDate_(new Date(addMonths_(hire, 12).getTime() - 86400000)),
      nextDate: fmtDate_(addMonths_(hire, 12)), nextDays: 7 };
  }
  return { days: 0, years: 0, tier: '未滿 6 個月',
    periodStart: hireDate,
    periodEnd: fmtDate_(new Date(addMonths_(hire, 6).getTime() - 86400000)),
    nextDate: fmtDate_(addMonths_(hire, 6)), nextDays: 3 };
}
function extraDaysOf_(st) {
  var v = (st.extraDays === '' || st.extraDays == null) ? st.days : st.extraDays;
  return Math.max(0, Number(v) || 0);
}
// 部分工時比例：每週工時/40，不足 0.5 日進位（不得低於法定標準）
function prorateDays_(days, weeklyHours) {
  var wh = Number(weeklyHours) || 0;
  if (!wh || wh >= 40) return days;
  return Math.ceil(days * wh / 40 * 2) / 2;
}
function dailyWageOf_(staffId, asOf, weeklyHours) {
  var month = String(asOf || todayStr_()).slice(0, 7);
  var setting = readRows_(PAYROLL_SHEET).filter(function (x) {
    return x.staffId === staffId && (!x.fromMonth || String(x.fromMonth) <= month);
  }).sort(function (a, b) {
    return String(a.fromMonth) < String(b.fromMonth) ? -1 : 1; }).pop();
  if (!setting) return 0;
  var amount = Number(setting.amount) || 0;
  if (setting.type === 'hourly') {
    var wh = Number(weeklyHours) || 0;
    var perDay = wh ? Math.min(8, wh / 5) : 8; // 前一日正常工時估算
    return Math.round(amount * perDay * 100) / 100;
  }
  return Math.round(amount / 30 * 100) / 100; // 月薪 ÷ 30
}
function leaveCalc_(asOf) {
  var at = validDate_(asOf) ? asOf : todayStr_();
  var records = readRows_(LEAVE_RECORD_SHEET);
  return readRows_(LEAVE_SHEET).map(function (st) {
    var stat = st.hireDate ? statutoryLeave_(st.hireDate, at) : null;
    var statutory = stat ? prorateDays_(stat.days, st.weeklyHours) : 0;
    var extra = extraDaysOf_(st);
    var deferred = Math.max(0, Number(st.deferredDays) || 0);
    var deferredActive = deferred && (!st.deferredExpiry || st.deferredExpiry >= at)
      ? deferred : 0;
    var deferredExpired = deferred - deferredActive;
    var used = records.filter(function (x) {
      return x.staffId === st.staffId && x.type === '特休' && stat
        && x.date >= stat.periodStart && x.date <= stat.periodEnd;
    }).reduce(function (sum, x) { return sum + (Number(x.days) || 0); }, 0);
    if (!stat) used = records.filter(function (x) {
      return x.staffId === st.staffId && x.type === '特休';
    }).reduce(function (sum, x) { return sum + (Number(x.days) || 0); }, 0);
    var total = statutory + extra + deferredActive;
    var remaining = Math.max(0, Math.round((total - used) * 100) / 100);
    var dailyWage = dailyWageOf_(st.staffId, at, st.weeklyHours);
    return { staffId: st.staffId, staffName: st.staffName,
      hireDate: st.hireDate || '', asOf: at,
      tier: stat ? stat.tier : '未設定到職日',
      years: stat ? stat.years : 0,
      statutoryDays: statutory, extraDays: extra,
      deferredDays: deferredActive, deferredExpiredDays: deferredExpired,
      deferredWageBase: Number(st.deferredWageBase) || 0,
      deferredExpiry: st.deferredExpiry || '',
      totalDays: total, usedDays: used, remainingDays: remaining,
      periodStart: stat ? stat.periodStart : '',
      periodEnd: stat ? stat.periodEnd : '',
      nextDate: stat ? stat.nextDate : '', nextDays: stat ? stat.nextDays : 0,
      weeklyHours: Number(st.weeklyHours) || 0,
      dailyWage: dailyWage,
      unusedPay: Math.round(remaining * dailyWage),
      deferredExpiredPay: Math.round(deferredExpired
        * (Number(st.deferredWageBase) || 0)) };
  });
}

function saveLeaveSetting_(d) {
  if (!d.staffId) throw new Error('請選員工');
  var old = readRows_(LEAVE_SHEET).filter(function (x) {
    return x.staffId === d.staffId; })[0];
  var extra = (d.extraDays !== undefined && d.extraDays !== '')
    ? Number(d.extraDays) : Number(d.days);
  if (!isFinite(extra) || extra < 0) throw new Error('額外給假天數錯誤');
  var hireDate = String(d.hireDate || (old ? old.hireDate : '') || '');
  if (hireDate && !validDate_(hireDate)) throw new Error('到職日錯誤');
  if (hireDate && hireDate > todayStr_()) throw new Error('到職日不可為未來日期');
  var weekly = (d.weeklyHours !== undefined && d.weeklyHours !== '')
    ? Number(d.weeklyHours) : (old ? Number(old.weeklyHours) || 0 : 0);
  if (!isFinite(weekly) || weekly < 0 || weekly > 60)
    throw new Error('每週工時錯誤（0-60，0 表示全職）');
  var deferred = (d.deferredDays !== undefined && d.deferredDays !== '')
    ? Number(d.deferredDays) : (old ? Number(old.deferredDays) || 0 : 0);
  var defWage = (d.deferredWageBase !== undefined && d.deferredWageBase !== '')
    ? Number(d.deferredWageBase) : (old ? Number(old.deferredWageBase) || 0 : 0);
  var defExpiry = String(d.deferredExpiry !== undefined
    ? d.deferredExpiry : (old ? old.deferredExpiry || '' : ''));
  if (!isFinite(deferred) || deferred < 0) throw new Error('遞延日數錯誤');
  if (!isFinite(defWage) || defWage < 0) throw new Error('遞延工資基準錯誤');
  if (defExpiry && !validDate_(defExpiry)) throw new Error('遞延到期日錯誤');
  var lStaff = staffById_(d.staffId); if (!lStaff) throw new Error('找不到員工');
  var row = { id: old ? old.id : Utilities.getUuid(), staffId: d.staffId,
    staffName: lStaff.name, days: extra, extraDays: extra,
    hireDate: hireDate, weeklyHours: weekly,
    deferredDays: deferred, deferredWageBase: defWage,
    deferredExpiry: defExpiry,
    note: d.note !== undefined ? String(d.note || '') : (old ? old.note : ''),
    updatedAt: now_() };
  if (old) updateRow_(LEAVE_SHEET, old.id, row); else addRow_(LEAVE_SHEET, row);
  return row;
}

function saveLeave_(d) {
  if (!d.staffId || !validDate_(d.date)) throw new Error('請選員工與請假日期');
  if (!(Number(d.days) > 0)) throw new Error('請假天數須大於 0');
  var rStaff = staffById_(d.staffId); if (!rStaff) throw new Error('找不到員工');
  var type = String(d.type || '特休');
  if (type === '特休') {
    // 已休超過本期應給（法定＋額外＋遞延）擋下，不可出現負剩餘
    var st = readRows_(LEAVE_SHEET).filter(function (x) {
      return x.staffId === d.staffId; })[0];
    if (!st) throw new Error('請先設定該員工到職日與特休');
    var calc = leaveCalc_(d.date).filter(function (x) {
      return x.staffId === d.staffId; })[0];
    if (calc && Number(d.days) > calc.remainingDays)
      throw new Error('特休剩餘 ' + calc.remainingDays + ' 天，不足請假 '
        + Number(d.days) + ' 天');
  }
  var row = { id: Utilities.getUuid(), staffId: d.staffId,
    staffName: rStaff.name, date: d.date,
    days: Number(d.days), type: type,
    note: String(d.note || ''), createdAt: now_() };
  addRow_(LEAVE_RECORD_SHEET, row);
  return row;
}

function saveNotice_(me, d) {
  var title = String(d.title || '').trim();
  var content = String(d.content || '').trim();
  if (!title || !content) throw new Error('請填公告主旨與內容');
  var row = { id: Utilities.getUuid(), title: title.slice(0, 100),
    content: content.slice(0, 2000), staffId: me.id, staffName: me.name,
    createdAt: now_() };
  addRow_(NOTICE_SHEET, row);
  return row;
}
