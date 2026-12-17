// 星拓會計（新版・獨立資料庫）API — Google Apps Script
// 正本：~/workspace/staro-pos/Code.gs（clasp 自動部署此檔）；
// ~/workspace/xingtuo-new/Code.gs 為同步副本，勿單獨修改。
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
  '員工': ['id', 'account', 'name', 'title', 'role', 'status', 'pwHash', 'salt', 'createdAt', 'empNo'],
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
  '公告': ['id', 'title', 'content', 'staffId', 'staffName', 'createdAt', 'readBy']
};
var REPORT_TYPES = ['income', 'expense', 'lend', 'returned', 'borrow', 'repay'];
var MAX_AMOUNT = 100000000; // 單筆金額上限（新台幣 1 億），擋小數/超大/誤填
var MAX_PAYROLL_AMOUNT = 10000000; // 薪資設定上限（月薪/時薪）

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
      case 'myReports': {
        var mine = filterReports_(readRows_(REPORT_SHEET)
          .filter(function (r) { return r.staffId === me.id; }), body);
        return json_({ ok: true, reports: mine.reverse(), total: mine.length });
      }
      case 'deleteReport':
        deleteOwnReport_(me, body.id);
        return json_({ ok: true });
      case 'pendingReports':
        requireAdmin_(me);
        return json_({ ok: true, reports: readRows_(REPORT_SHEET)
          .filter(function (r) { return r.status === 'pending'; }) });
      case 'allReports': {
        requireAdmin_(me);
        // 帶 month/from/to/staffId 查詢：回傳該範圍全部（月報彙總不被 300 筆截斷）；
        // 無篩選維持舊行為（最新 300 筆），另支援 limit/offset 分頁與 total。
        var filtered = filterReports_(readRows_(REPORT_SHEET), body).reverse();
        var hasFilter = !!(body.month || body.from || body.to || body.staffId);
        var offset = 0, limit = hasFilter ? filtered.length : 300;
        if (body.offset !== undefined || body.limit !== undefined) {
          offset = Number(body.offset) || 0;
          limit = body.limit === undefined ? 300 : Number(body.limit);
          if (!Number.isInteger(offset) || offset < 0
              || !Number.isInteger(limit) || limit < 1 || limit > 5000)
            throw new Error('分頁參數錯誤');
        }
        return json_({ ok: true, reports: filtered.slice(offset, offset + limit),
                       total: filtered.length, offset: offset, limit: limit });
      }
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
      case 'setTitle': {
        requireAdmin_(me);
        var targetStaff = staffById_(body.id);
        if (!targetStaff) throw new Error('找不到這位員工');
        // 沒帶 role＝只改職稱，保留原 role（不可默默降級管理員）
        var newRole = (body.role === undefined || body.role === null || body.role === '')
          ? targetStaff.role : body.role;
        if (newRole !== 'admin' && newRole !== 'staff') throw new Error('權限類型錯誤');
        if (newRole !== 'admin') guardLastAdmin_(body.id);
        return json_({ ok: true, staff: setStaff_(body.id,
          { title: body.title === undefined ? targetStaff.title
                   : String(body.title || '').slice(0, 20),
            role: newRole }) });
      }
      case 'dailyReport':
        return json_({ ok: true, daily: dailyReport_(body.date) });
      case 'setLedger':
        requireAdmin_(me);
        if (body.ledgerName) setCfg_('ledgerName', String(body.ledgerName).slice(0, 30));
        if (body.openingCash !== undefined && body.openingCash !== '') {
          var openingCash = Number(body.openingCash);
          if (!Number.isInteger(openingCash) || Math.abs(openingCash) > MAX_AMOUNT)
            throw new Error('期初現金須為整數且不超過 ' + MAX_AMOUNT);
          setCfg_('openingCash', String(openingCash));
        }
        return json_({ ok: true, ledgerName: getCfg_('ledgerName') || '星拓會計系統',
                       openingCash: Number(getCfg_('openingCash')) || 0 });
      case 'posProducts':
        return json_({ ok: true, products: readRows_(PRODUCT_SHEET)
          .filter(function (x) { return (body.all && me.role === 'admin')
            || bool_(x.active) || x.active === '' || x.active == null; })
          .sort(function (a, b) { return (Number(a.sort) || 0) - (Number(b.sort) || 0); })
          .map(function (x) { if (me.role !== 'admin') x.cost = ''; return x; }) });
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
        if ((body.from && !validDate_(body.from)) || (body.to && !validDate_(body.to))
            || (body.date && !validDate_(body.date)))
          throw new Error('日期格式錯誤');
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
      case 'punchByCode':
        return json_({ ok: true, punch: punchByCode_(me, body) });
      case 'setEmpNo':
        requireAdmin_(me);
        return json_({ ok: true, staff: setEmpNo_(body) });
      case 'attendanceList':
        return json_({ ok: true, records: readRows_(PUNCH_SHEET)
          .filter(function (x) { return (me.role === 'admin' || String(x.staffId) === String(me.id))
            && (!body.month || String(x.date).indexOf(body.month) === 0); })
          .reverse().slice(0, 1000) });
      case 'scheduleList':
        return json_({ ok: true, schedules: readRows_(SCHEDULE_SHEET)
          .filter(function (x) { return (me.role === 'admin' || String(x.staffId) === String(me.id))
            && (!body.from || x.date >= body.from) && (!body.to || x.date <= body.to); }) });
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
        return json_({ ok: true, payroll: payrollCalc_(body.month)
          .filter(function (x) { return me.role === 'admin'
            || String(x.staffId) === String(me.id); }) });
      case 'leaveData':
        return json_({ ok: true,
          settings: readRows_(LEAVE_SHEET).filter(function (x) {
            return me.role === 'admin' || String(x.staffId) === String(me.id); }),
          records: readRows_(LEAVE_RECORD_SHEET).filter(function (x) {
            return me.role === 'admin' || String(x.staffId) === String(me.id); }).reverse(),
          calc: leaveCalc_(body.asOf).filter(function (x) {
            return me.role === 'admin' || String(x.staffId) === String(me.id); }) });
      case 'leaveCalc':
        return json_({ ok: true, calc: leaveCalc_(body.asOf)
          .filter(function (x) { return me.role === 'admin'
            || String(x.staffId) === String(me.id); }) });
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
        return json_({ ok: true, notices: notices_(me) });
      case 'markNoticeRead':
        return json_({ ok: true, notice: markNoticeRead_(me, body.id) });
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
      case 'backupStatus':
        requireAdmin_(me);
        return json_({ ok: true, backup: backupStatus_() });
      case 'backupNow':
        requireAdmin_(me);
        return json_({ ok: true, backup: backupNow_() });
      case 'enableBackupSchedule':
        requireAdmin_(me);
        return json_({ ok: true, backup: setupBackupTrigger_() });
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
  validPassword_(password);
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
  validPassword_(np);
  var salt = Utilities.getUuid();
  setStaff_(me.id, { salt: salt, pwHash: hash_(salt + ':' + np) });
}

function publicStaff_(s) {
  return { id: s.id, account: s.account, name: s.name, title: s.title,
           role: s.role, status: s.status, createdAt: s.createdAt,
           empNo: s.empNo === undefined || s.empNo === null ? '' : String(s.empNo) };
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
// 註冊/改密碼與 UI 一致：12-128 碼。登入不驗長度，既有短密碼帳號不受影響。
function validPassword_(pw) {
  if (pw.length < 12 || pw.length > 128) throw new Error('密碼需 12-128 碼');
}
function validMonth_(m) { return /^\d{4}-(0[1-9]|1[0-2])$/.test(m || ''); }
// 申報期間/員工篩選（allReports、myReports 共用）；參數錯誤直接擋下不靜默忽略
function filterReports_(rows, body) {
  body = body || {};
  if (body.month && !validMonth_(body.month)) throw new Error('月份格式錯誤');
  if ((body.from && !validDate_(body.from)) || (body.to && !validDate_(body.to)))
    throw new Error('日期格式錯誤');
  if (body.from && body.to && body.from > body.to) throw new Error('開始日期不可晚於結束日期');
  return rows.filter(function (r) {
    return (!body.month || String(r.date).indexOf(body.month) === 0)
      && (!body.from || r.date >= body.from)
      && (!body.to || r.date <= body.to)
      && (!body.staffId || String(r.staffId) === String(body.staffId));
  });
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
  var amount = Number(d.amount);
  if (typeof d.amount === 'boolean' || !Number.isInteger(amount)
      || amount <= 0 || amount > MAX_AMOUNT)
    throw new Error('金額須為大於 0 且不超過 ' + MAX_AMOUNT + ' 的整數');
  if (String(d.category || '').trim() === 'POS銷售')
    throw new Error('費用分類不能填「POS銷售」（POS 銷售由收銀自動入帳）');
  if (!validDate_(d.date)) throw new Error('日期格式錯誤');
  var row = {
    id: Utilities.getUuid(), staffId: me.id, staffName: me.name,
    date: d.date, type: d.type,
    item: String(d.item || '').trim().slice(0, 60),
    category: String(d.category || '其他').trim().slice(0, 30) || '其他',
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
  if (!validDate_(date))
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
  ss.getSheetByName(STAFF_SHEET).getRange('I:J').setNumberFormat('@'); // empNo 保留前導 0
}

function sheet_(name) { return ss_().getSheetByName(name); }

// 試算表公式注入防護：字串以 = + - @（或空白/單引號後接這些）開頭時，
/* 寫入前加單引號強制當文字；讀回時還原，顯示與原值一致。
   涵蓋所有分頁寫入（申報品項/備註、商品、會員、公告、設定等）。 */
function escapeCell_(v) {
  if (typeof v !== 'string') return v;
  return /^'?\s*[=+\-@\t\r]/.test(v) ? "'" + v : v;
}
function unescapeCell_(v) {
  if (typeof v !== 'string') return v;
  return /^'\s*[=+\-@\t\r]/.test(v) ? v.slice(1) : v;
}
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
      obj[keys[c]] = unescapeCell_(v);
    }
    if ('amount' in obj) obj.amount = Number(obj.amount) || 0;
    out.push(obj);
  }
  return out;
}

function addRow_(name, obj) {
  sheet_(name).appendRow(HEADERS[name].map(function (k) {
    return escapeCell_(obj[k] === undefined ? '' : obj[k]); }));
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
    .setValues([keys.map(function (k) {
      return escapeCell_(obj[k] === undefined ? '' : obj[k]); })]);
}

function deleteRow_(name, id) { sheet_(name).deleteRow(findRow_(name, id)); }

function getCfg_(key) {
  var values = sheet_(CFG_SHEET).getDataRange().getValues();
  for (var r = 0; r < values.length; r++)
    if (String(values[r][0]) === key) return unescapeCell_(String(values[r][1] || ''));
  return '';
}

function setCfg_(key, value) {
  var sh = sheet_(CFG_SHEET);
  var values = sh.getDataRange().getValues();
  for (var r = 0; r < values.length; r++) {
    if (String(values[r][0]) === key) { sh.getRange(r + 1, 2).setValue(escapeCell_(value)); return; }
  }
  sh.appendRow([escapeCell_(key), escapeCell_(value)]);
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
  if (!isFinite(price) || price <= 0 || Math.floor(price) !== price
      || price > MAX_AMOUNT)
    throw new Error('售價須為大於 0 且不超過 ' + MAX_AMOUNT + ' 的整數');
  if (!Number.isInteger(Number(d.cost) || 0) || (Number(d.cost) || 0) < 0
      || (Number(d.cost) || 0) > MAX_AMOUNT
      || !Number.isInteger(Number(d.stock) || 0) || (Number(d.stock) || 0) < 0
      || (Number(d.stock) || 0) > 1000000)
    throw new Error('成本須為大於等於 0 的整數，庫存須為大於等於 0 的整數');
  ['swapOptions', 'addons'].forEach(function (k) {
    if (d[k] !== undefined && !Array.isArray(d[k])) throw new Error('選項格式錯誤');
    if ((d[k] || []).length > 20) throw new Error('選項最多 20 項');
    (d[k] || []).forEach(function (o) {
      if (o && o.name && (!Number.isInteger(Number(o.price) || 0) || Number(o.price) < 0))
        throw new Error('選項加價須為大於等於 0 的整數');
    });
  });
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

// 價格防竄改：售價 = 商品價 +（套餐換菜至多一項）+ 加料（每項至多 3 份）
function parseOptions_(v) {
  try { var a = typeof v === 'string' ? JSON.parse(v || '[]') : v;
    return Array.isArray(a) ? a : []; } catch (e) { return []; }
}
function validItemPrice_(prod, price) {
  var extra = price - (Number(prod.price) || 0);
  if (extra < 0) return false;
  if (extra === 0) return true;
  var swaps = [0];
  if (bool_(prod.isCombo)) parseOptions_(prod.swapOptions).forEach(function (o) {
    swaps.push(Math.max(0, Number(o.price) || 0)); });
  var addonPrices = parseOptions_(prod.addons)
    .map(function (o) { return Math.max(0, Number(o.price) || 0); })
    .filter(function (p) { return p > 0; });
  return swaps.some(function (swap) {
    var rest = extra - swap;
    if (rest < 0) return false;
    if (rest === 0) return true;
    var reachable = { 0: true };
    addonPrices.forEach(function (p) {
      for (var rep = 0; rep < 3; rep++) {
        Object.keys(reachable).slice().forEach(function (sum) {
          var next = Number(sum) + p;
          if (next <= rest) reachable[next] = true;
        });
      }
    });
    return !!reachable[rest];
  });
}
function validateItems_(items, products, requireProduct) {
  if (!Array.isArray(items) || !items.length) throw new Error('尚未選餐點');
  if (items.length > 100) throw new Error('品項過多');
  var stockNeed = {};
  var clean = items.map(function (i) {
    if (!i || typeof i !== 'object') throw new Error('品項格式錯誤');
    var qty = Number(i.qty), price = Number(i.price);
    var name = String(i.name || '').trim();
    if (!name) throw new Error('品項名稱錯誤');
    if (!Number.isInteger(qty) || qty < 1 || qty > 999) throw new Error('數量錯誤');
    if (!isFinite(price) || price < 0 || Math.floor(price) !== price)
      throw new Error('商品價格錯誤');
    var prod = i.id ? products.filter(function (x) {
      return String(x.id) === String(i.id); })[0] : null;
    if (requireProduct && !prod)
      throw new Error('找不到商品，請重新讀取商品：' + name.slice(0, 40));
    if (prod) {
      if (!bool_(prod.active) && prod.active !== '' && prod.active != null)
        throw new Error('商品已下架：' + prod.name);
      if (!validItemPrice_(prod, price))
        throw new Error('商品價格已變更，請重新讀取商品：' + prod.name);
      if (Number(prod.stock) > 0) stockNeed[prod.id] = (stockNeed[prod.id] || 0) + qty;
    }
    return { id: prod ? prod.id : String(i.id || ''), name: name.slice(0, 120),
      price: price, qty: qty, note: String(i.note || '').slice(0, 200),
      addons: Array.isArray(i.addons) ? i.addons.slice(0, 20) : [],
      stockTracked: prod && Number(prod.stock) > 0 ? 1 : 0 };
  });
  return { items: clean, stockNeed: stockNeed };
}

function posCheckout_(me, d) {
  var products = readRows_(PRODUCT_SHEET);
  if (d.idemKey && Array.isArray(d.items)) {
    var dupSales = readRows_(SALE_SHEET).filter(function (x) {
      return x.idemKey && String(x.idemKey) === String(d.idemKey)
        && x.status !== 'voided'; });
    for (var di = 0; di < dupSales.length; di++) {
      var dupSale = dupSales[di];
      // 同鍵同內容＝重送，回原單；同鍵不同內容＝新單，不可回舊單冒充
      var oldItems = [];
      try { oldItems = JSON.parse(dupSale.items || '[]'); } catch (e) {}
      var sameItems = oldItems.length === d.items.length && oldItems.every(function (o, ix) {
        var raw = d.items[ix] || {};
        return String(o.id) === String(raw.id || '')
          && Number(o.price) === Number(raw.price) && Number(o.qty) === Number(raw.qty); });
      if (sameItems && String(dupSale.memberId || '') === String(d.memberId || '')
          && dupSale.payMethod === (d.payMethod || '現金')
          && dupSale.mode === (d.mode || 'takeout')) return dupSale;
    }
  }
  var checked = validateItems_(d.items, products, true);
  var items = checked.items, stockNeed = checked.stockNeed;
  if (['dine', 'takeout', 'delivery'].indexOf(d.mode || 'takeout') < 0)
    throw new Error('用餐方式錯誤');
  if (['現金', '電子支付', '其他', '信用卡', '行動支付'].indexOf(d.payMethod || '現金') < 0)
    throw new Error('收款方式錯誤');
  if (d.date && !validDate_(d.date)) throw new Error('日期格式錯誤');
  Object.keys(stockNeed).forEach(function (pid) {
    var prod = products.filter(function (x) { return String(x.id) === pid; })[0];
    if (stockNeed[pid] > Number(prod.stock)) throw new Error('庫存不足：' + prod.name);
  });
  var subtotal = items.reduce(function (s, i) { return s + i.price * i.qty; }, 0);
  var rawDiscount = Number(d.discount) || 0;
  if (rawDiscount < 0 || rawDiscount > subtotal || Math.floor(rawDiscount) !== rawDiscount)
    throw new Error('優惠金額錯誤');
  if (rawDiscount > 0 && !String(d.discountReason || '').trim())
    throw new Error('請填寫優惠原因');
  var discount = rawDiscount;
  // 會員點數：每 5 點折 1 元（照原站）；每消費 10 元累 1 點
  var member = null, pointsUsed = 0, pointsCredit = 0;
  var wantedPoints = Number(d.pointsUsed) || 0;
  if (!Number.isInteger(wantedPoints) || wantedPoints < 0 || wantedPoints % 5 !== 0)
    throw new Error('請以 5 點為單位折抵');
  if (d.memberId) {
    member = readRows_(MEMBER_SHEET).filter(function (x) { return x.id === d.memberId; })[0];
    if (!member) throw new Error('找不到會員');
    if (wantedPoints > (Number(member.points) || 0)) throw new Error('點數不足');
    pointsCredit = Math.min(wantedPoints / 5, subtotal - discount);
    pointsUsed = pointsCredit * 5;
  } else if (wantedPoints > 0) {
    throw new Error('請先選擇會員才能折抵點數');
  }
  discount += pointsCredit;
  var total = subtotal - discount;
  var pointsEarned = member && !bool_(d.noPoints) ? Math.floor(total / 10) : 0;
  var date = validDate_(d.date) ? d.date
    : Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd');
  var cash = 0;
  if ((d.payMethod || '現金') === '現金') {
    cash = Number(d.cashReceived) || 0;
    if (!Number.isInteger(cash) || cash < 0) throw new Error('實收金額須為整數');
    if (cash < total) throw new Error('實收現金不足，請確認收到的金額。');
  }
  var modeLabel = d.mode === 'dine' ? '內用' : d.mode === 'delivery' ? '外送' : '外帶';
  // 結帳收入直接進會計系統：已入帳收入申報
  var report = {
    id: Utilities.getUuid(), staffId: me.id, staffName: me.name, date: date,
    type: 'income',
    item: ('POS銷售 ' + items.map(function (i) { return i.name + 'x' + i.qty; }).join('、')).slice(0, 500),
    category: 'POS銷售', amount: total,
    note: (modeLabel + (d.mode === 'dine' && d.tableNo ? ' ' + String(d.tableNo).slice(0, 20) : '')
      + '｜' + (d.payMethod || '現金')
      + (d.note ? '｜' + String(d.note).slice(0, 200) : '')).slice(0, 500),
    status: 'booked', returnReason: '', reviewer: me.name,
    createdAt: now_(), updatedAt: now_(), payMethod: d.payMethod || '現金'
  };
  addRow_(REPORT_SHEET, report);
  var sale = {
    id: Utilities.getUuid(), date: date, mode: d.mode || 'takeout',
    tableNo: d.mode === 'dine' ? String(d.tableNo || '').slice(0, 20) : '',
    items: JSON.stringify(items),
    subtotal: subtotal, discount: discount, total: total,
    payMethod: d.payMethod || '現金', cashReceived: cash,
    change: (d.payMethod || '現金') === '現金' ? Math.max(0, cash - total) : 0,
    note: String(d.note || '').slice(0, 200),
    status: 'booked', reportId: report.id, staffId: me.id,
    staffName: me.name, createdAt: now_(),
    memberId: member ? member.id : '', memberName: member ? member.name : '',
    pointsUsed: pointsUsed, pointsEarned: pointsEarned,
    orderNo: Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyyMMddHHmmss')
      + '-' + Utilities.getUuid().replace(/-/g, '').slice(0, 8).toUpperCase(),
    discountReason: String(d.discountReason || '').slice(0, 100),
    payProvider: String(d.payProvider || '').slice(0, 30),
    idemKey: String(d.idemKey || '').slice(0, 64), voidReason: ''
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
  // 退回庫存：只退結帳時真的扣過的（stockTracked）；庫存 0＝未追蹤，
  // 不可因作廢把未追蹤商品變成有庫存。舊單無旗標時，現有庫存 >0 才退。
  try {
    var voidItems = typeof sale.items === 'string' ? JSON.parse(sale.items || '[]') : sale.items || [];
    var voidNeed = {};
    voidItems.forEach(function (i) {
      if (!i.id) return;
      if (i.stockTracked === 1 || i.stockTracked === '1' || i.stockTracked === undefined)
        voidNeed[i.id] = (voidNeed[i.id] || 0) + (Number(i.qty) || 0);
    });
    Object.keys(voidNeed).forEach(function (pid) {
      var prod = readRows_(PRODUCT_SHEET).filter(function (x) {
        return String(x.id) === String(pid); })[0];
      if (!prod) return;
      var tracked = voidItems.some(function (i) {
        return String(i.id) === String(pid)
          && (i.stockTracked === 1 || i.stockTracked === '1'); });
      if (tracked || Number(prod.stock) > 0) {
        prod.stock = (Number(prod.stock) || 0) + voidNeed[pid];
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
  return doPunch_(target, body.type);
}

// 員工編號打卡（櫃檯共用鍵盤）：以 empNo 找人；未設定 empNo 且帳號為純數字時可用帳號當編號。
// 防代打卡沿用既有規則：非管理員只能打自己的（編號須為本人）；櫃檯以管理員/店家帳號登入時可代全員打卡。
function setEmpNo_(body) {
  var target = staffById_(body.id);
  if (!target) throw new Error('找不到員工');
  var code = String(body.empNo === undefined || body.empNo === null ? '' : body.empNo).trim();
  if (code && !/^\d{1,10}$/.test(code)) throw new Error('員工編號須為 1-10 位數字');
  if (code && readRows_(STAFF_SHEET).some(function (x) {
      return String(x.id) !== String(target.id)
        && String(x.empNo || '') === code; }))
    throw new Error('這個員工編號已被使用');
  return setStaff_(target.id, { empNo: code });
}
function punchByCode_(me, body) {
  var code = String(body.code === undefined || body.code === null ? '' : body.code).trim();
  if (!/^\d{1,10}$/.test(code)) throw new Error('請輸入員工編號（數字）');
  var target = readRows_(STAFF_SHEET).filter(function (x) {
    return String(x.empNo || '') === code
      || (!x.empNo && /^\d+$/.test(String(x.account || ''))
          && String(x.account) === code);
  })[0];
  if (!target) throw new Error('找不到這個員工編號，請確認編號或請管理員設定');
  if (target.id !== me.id && me.role !== 'admin')
    throw new Error('只能替自己打卡，請輸入自己的員工編號');
  return doPunch_(target, body.type);
}
function doPunch_(target, type) {
  if (target.status !== 'approved') throw new Error('員工入口未開通');
  if (type !== 'in' && type !== 'out') throw new Error('打卡類型錯誤');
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
  function validTime(t) {
    var m = /^(\d{1,2}):(\d{2})$/.exec(t || '');
    return m && Number(m[1]) <= 23 && Number(m[2]) <= 59;
  }
  if (!validTime(d.start) || !validTime(d.end))
    throw new Error('請填正確上下班時間');
  var row = {
    id: d.id || Utilities.getUuid(), staffId: d.staffId,
    staffName: staff.name, date: d.date,
    start: String(d.start), end: String(d.end),
    rest: String(d.rest || '').slice(0, 30), note: String(d.note || '').slice(0, 200),
    createdAt: now_()
  };
  if (d.id) updateRow_(SCHEDULE_SHEET, d.id, row); else addRow_(SCHEDULE_SHEET, row);
  return row;
}


// ---------- 會員點數 / 掛單 / 薪資 / 特休 / 公告 ----------
function phoneKey_(phone) {
  return String(phone || '').replace(/[\s\-()]/g, '').replace(/^\+886/, '0');
}
function saveMember_(me, d) {
  var name = String(d.name || '').trim();
  var phone = String(d.phone || '').trim();
  if (!name && !phone) throw new Error('請填會員姓名或電話');
  if (d.birthday && !validDate_(d.birthday)) throw new Error('生日格式錯誤');
  if (d.points !== undefined && d.points !== ''
      && (!Number.isInteger(Number(d.points)) || Number(d.points) < 0
          || Number(d.points) > MAX_AMOUNT))
    throw new Error('點數須為大於等於 0 的整數');
  var dup = phone ? readRows_(MEMBER_SHEET).filter(function (x) {
    return String(x.id) !== String(d.id || '')
      && phoneKey_(x.phone) === phoneKey_(phone); })[0] : null;
  if (dup) throw new Error('這個電話已有會員：' + dup.name);
  if (d.id) {
    if (me.role !== 'admin') throw new Error('需要管理員權限');
    var old = readRows_(MEMBER_SHEET).filter(function (x) { return x.id === d.id; })[0];
    if (!old) throw new Error('找不到會員');
    old.name = (name || old.name).slice(0, 40);
    old.phone = (phone || old.phone).slice(0, 20);
    if (d.birthday !== undefined) old.birthday = String(d.birthday || '');
    if (d.note !== undefined) old.note = String(d.note || '').slice(0, 200);
    if (d.points !== undefined && d.points !== '') old.points = Number(d.points);
    updateRow_(MEMBER_SHEET, d.id, old);
    return old;
  }
  var row = { id: Utilities.getUuid(), name: name.slice(0, 40), phone: phone.slice(0, 20),
              points: me.role === 'admin' ? (Number(d.points) || 0) : 0, createdAt: now_(),
              birthday: String(d.birthday || ''),
              note: String(d.note || '').slice(0, 200),
              totalSpent: 0, visits: 0 };
  addRow_(MEMBER_SHEET, row);
  return row;
}

function parkOrder_(me, d) {
  if (['dine', 'takeout', 'delivery'].indexOf(d.mode || 'takeout') < 0)
    throw new Error('用餐方式錯誤');
  if (d.date && !validDate_(d.date)) throw new Error('日期格式錯誤');
  // 掛單只驗結構；價格/上下架/庫存於結帳時再驗（掛單期間價格可能變動）
  var checked = validateItems_(d.items, [], false);
  var items = checked.items;
  var subtotal = items.reduce(function (sum, i) { return sum + i.price * i.qty; }, 0);
  var discount = Number(d.discount) || 0;
  if (!Number.isInteger(discount) || discount < 0 || discount > subtotal)
    throw new Error('優惠金額錯誤');
  if (discount > 0 && !String(d.discountReason || '').trim())
    throw new Error('請填寫優惠原因');
  var pointsUsed = Number(d.pointsUsed) || 0;
  if (!Number.isInteger(pointsUsed) || pointsUsed < 0 || pointsUsed % 5 !== 0)
    throw new Error('請以 5 點為單位折抵');
  if (d.memberId && !readRows_(MEMBER_SHEET).some(function (x) {
      return String(x.id) === String(d.memberId); }))
    throw new Error('找不到會員');
  var row = { id: Utilities.getUuid(),
    date: validDate_(d.date) ? d.date
      : Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd'),
    mode: d.mode || 'takeout',
    tableNo: d.mode === 'dine' ? String(d.tableNo || '').slice(0, 20) : '',
    items: JSON.stringify(items), discount: discount,
    note: String(d.note || '').slice(0, 200), staffId: me.id, staffName: me.name,
    createdAt: now_(), parkName: String(d.parkName || '').slice(0, 40),
    memberId: String(d.memberId || ''),
    discountReason: String(d.discountReason || '').slice(0, 100),
    pointsUsed: pointsUsed,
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
  var amount = Number(d.amount);
  if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_PAYROLL_AMOUNT)
    throw new Error('薪資金額須為大於 0 且不超過 ' + MAX_PAYROLL_AMOUNT + ' 的整數');
  if (d.type && d.type !== 'hourly' && d.type !== 'monthly')
    throw new Error('計薪方式錯誤');
  var type = d.type === 'hourly' ? 'hourly' : 'monthly';
  if (d.fromMonth && !/^\d{4}-(0[1-9]|1[0-2])$/.test(d.fromMonth))
    throw new Error('生效月份格式錯誤');
  var fromMonth = d.fromMonth || '';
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
  return Math.min(24 * 60, Math.max(0, found ? total : (Number(s) || 0)));
}

// 薪資試算：依排班工時，每日 8 小時、每週 40 小時（週一至週日）
// 平日加班前 2 小時 1.34 倍、第 3 小時起 1.67 倍（照原站倍率）
// 月薪制：月薪內含正常工時，加班另加（時薪基礎＝月薪÷240）；時薪制：正常 1 倍＋加班倍率
function payrollCalc_(month) {
  if (!/^\d{4}-\d{2}$/.test(month || ''))
    month = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM');
  var settings = readRows_(PAYROLL_SHEET).filter(function (x) {
    return !x.fromMonth || String(x.fromMonth) <= month; });
  // 週工時跨月：往前多讀 6 天排班，讓月初那週的每週 40 小時累計正確
  // （前月工時只影響加班判定，不計入本月總工時與薪資）
  var monthStart = parseDate_(month + '-01');
  var rangeStart = monthStart
    ? fmtDate_(new Date(monthStart.getTime() - 6 * 86400000)) : month + '-01';
  var schedules = readRows_(SCHEDULE_SHEET).filter(function (x) {
    return String(x.date) >= rangeStart && String(x.date) <= month + '-31'; });
  var punches = readRows_(PUNCH_SHEET).filter(function (x) {
    return String(x.date) >= rangeStart && String(x.date) <= month + '-31'; });
  var staffIds = {};
  schedules.filter(function (x) { return String(x.date).indexOf(month) === 0; })
    .forEach(function (x) { staffIds[x.staffId] = x.staffName; });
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
      var inMonth = date.indexOf(month) === 0;
      if (inMonth) totalHours += h;
      var dailyNormal = Math.min(h, 8), dailyOt = Math.max(0, h - 8);
      var d = parseDate_(date);
      var dow = (d.getDay() + 6) % 7; // 週一=0
      var monday = new Date(d.getTime() - dow * 86400000);
      var wk = fmtDate_(monday);
      var room = Math.max(0, 40 - (weekNormal[wk] || 0));
      var countedNormal = Math.min(dailyNormal, room);
      var weeklyOt = dailyNormal - countedNormal;
      weekNormal[wk] = (weekNormal[wk] || 0) + countedNormal;
      if (!inMonth) return; // 前月工時只佔每週額度，不計入本月
      normal += countedNormal;
      var ot = dailyOt + weeklyOt;
      ot1 += Math.min(ot, 2); ot2 += Math.max(0, ot - 2);
    });
    // 打卡工時（依序配對上下班，跨午夜下班也算；以開始日期歸屬月份）
    var punchHours = 0, openAt = null;
    punches.filter(function (x) { return String(x.staffId) === String(staffId); })
      .sort(function (a, b) { return (a.date + a.time) < (b.date + b.time) ? -1 : 1; })
      .forEach(function (x) {
        var at = parseDate_(x.date);
        if (!at) return;
        var stamp = at.getTime() + minutesOf_(x.time) * 60000;
        if (x.type === 'in') { if (openAt === null) openAt = { stamp: stamp, date: x.date }; }
        else if (x.type === 'out' && openAt !== null) {
          if (String(openAt.date).indexOf(month) === 0)
            punchHours += Math.max(0, stamp - openAt.stamp) / 3600000;
          openAt = null;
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
    periodStart: hireDate,
    periodEnd: fmtDate_(new Date(addMonths_(hire, 6).getTime() - 86400000)),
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
  if (!isFinite(extra) || extra < 0 || extra > 366) throw new Error('額外給假天數錯誤');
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
  if (!isFinite(deferred) || deferred < 0 || deferred > 366) throw new Error('遞延日數錯誤');
  if (!isFinite(defWage) || defWage < 0 || defWage > MAX_PAYROLL_AMOUNT)
    throw new Error('遞延工資基準錯誤');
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
  if (!isFinite(Number(d.days)) || !(Number(d.days) > 0) || Number(d.days) > 366)
    throw new Error('請假天數須大於 0 且不超過 366 天');
  var rStaff = staffById_(d.staffId); if (!rStaff) throw new Error('找不到員工');
  var type = String(d.type || '特休');
  if (['特休', '事假', '病假', '其他'].indexOf(type) < 0) throw new Error('假別錯誤');
  if (type === '特休') {
    // 已休超過本期應給（法定＋額外＋遞延）擋下，不可出現負剩餘
    var st = readRows_(LEAVE_SHEET).filter(function (x) {
      return x.staffId === d.staffId; })[0];
    if (!st) throw new Error('請先設定該員工到職日與特休');
    if (st.hireDate && d.date < st.hireDate)
      throw new Error('特休日期不可早於到職日');
    var calc = leaveCalc_(d.date).filter(function (x) {
      return x.staffId === d.staffId; })[0];
    if (calc && Number(d.days) > calc.remainingDays)
      throw new Error('特休剩餘 ' + calc.remainingDays + ' 天，不足請假 '
        + Number(d.days) + ' 天');
  }
  var row = { id: Utilities.getUuid(), staffId: d.staffId,
    staffName: rStaff.name, date: d.date,
    days: Number(d.days), type: type,
    note: String(d.note || '').slice(0, 200), createdAt: now_() };
  addRow_(LEAVE_RECORD_SHEET, row);
  return row;
}

function saveNotice_(me, d) {
  var title = String(d.title || '').trim();
  var content = String(d.content || '').trim();
  if (!title || !content) throw new Error('請填公告主旨與內容');
  var row = { id: Utilities.getUuid(), title: title.slice(0, 100),
    content: content.slice(0, 2000), staffId: me.id, staffName: me.name,
    createdAt: now_(), readBy: '[]' };
  addRow_(NOTICE_SHEET, row);
  return row;
}

// ---------- 公告已讀 ----------
function parseReadBy_(v) {
  try { var a = JSON.parse(v || '[]'); return Array.isArray(a) ? a : []; }
  catch (e) { return []; }
}
function noticeView_(me, n, approved) {
  var readers = parseReadBy_(n.readBy);
  var readIds = {};
  readers.forEach(function (r) { readIds[String(r.id)] = true; });
  var unread = approved.filter(function (x) {
    return String(x.id) !== String(n.staffId) && !readIds[String(x.id)]; });
  var mine = readers.filter(function (r) {
    return String(r.id) === String(me.id); })[0];
  return { id: n.id, title: n.title, content: n.content,
    staffId: n.staffId, staffName: n.staffName, createdAt: n.createdAt,
    readBy: readers, readCount: readers.length,
    readNames: readers.map(function (r) { return r.name; }),
    unreadCount: unread.length,
    unreadNames: unread.map(function (x) { return x.name; }),
    myRead: !!mine, myReadAt: mine ? mine.at : '' };
}
function notices_(me) {
  var approved = readRows_(STAFF_SHEET).filter(function (x) {
    return x.status === 'approved'; });
  return readRows_(NOTICE_SHEET).reverse().map(function (n) {
    return noticeView_(me, n, approved); });
}
function markNoticeRead_(me, id) {
  var n = readRows_(NOTICE_SHEET).filter(function (x) {
    return String(x.id) === String(id); })[0];
  if (!n) throw new Error('找不到這則公告');
  var readers = parseReadBy_(n.readBy);
  if (!readers.some(function (r) { return String(r.id) === String(me.id); })) {
    readers.push({ id: me.id, name: me.name, at: now_() });
    n.readBy = JSON.stringify(readers);
    updateRow_(NOTICE_SHEET, n.id, n);
  }
  var approved = readRows_(STAFF_SHEET).filter(function (x) {
    return x.status === 'approved'; });
  return noticeView_(me, n, approved);
}

// ---------- 資料自動備份 ----------
// 備份＝整份試算表複製成新檔（命名含日期時間），存在同一雲端硬碟；
// 上次備份資訊寫在「設定」分頁。排程觸發器由管理員在前端按「啟用每日自動備份」
// 或部署後由 Muse 呼叫 enableBackupSchedule 啟用（每日凌晨 3 點）。
function backupStatus_() {
  return { lastBackupAt: getCfg_('lastBackupAt') || '',
           lastBackupName: getCfg_('lastBackupName') || '',
           lastBackupId: getCfg_('lastBackupId') || '' };
}
function backupNow_() {
  var ss = ss_();
  var stamp = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyyMMdd-HHmm');
  var name = '星拓會計-備份-' + stamp;
  var copy = DriveApp.getFileById(ss.getId()).makeCopy(name);
  var at = now_();
  setCfg_('lastBackupAt', at);
  setCfg_('lastBackupName', name);
  setCfg_('lastBackupId', copy.getId());
  return { lastBackupAt: at, lastBackupName: name, lastBackupId: copy.getId() };
}
function dailyBackup_() { // 排程觸發器入口（勿改名，觸發器以函式名綁定）
  try { backupNow_(); } catch (e) {}
}
function setupBackupTrigger_() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'dailyBackup_') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('dailyBackup_').timeBased()
    .atHour(3).nearMinute(0).everyDays(1)
    .inTimezone('Asia/Taipei').create();
  var st = backupStatus_();
  st.scheduleEnabled = true;
  return st;
}
