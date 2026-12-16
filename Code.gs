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

var HEADERS = {
  '員工': ['id', 'account', 'name', 'title', 'role', 'status', 'pwHash', 'salt', 'createdAt'],
  '申報': ['id', 'staffId', 'staffName', 'date', 'type', 'item', 'category', 'amount',
           'note', 'status', 'returnReason', 'reviewer', 'createdAt', 'updatedAt']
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
        return json_({ ok: true, staff: setStaff_(body.id, { status: 'revoked' }) });
      case 'setTitle':
        requireAdmin_(me);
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
  var amount = Math.abs(Number(d.amount) || 0);
  if (!amount) throw new Error('金額必須大於 0');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date || '')) throw new Error('日期格式錯誤');
  var row = {
    id: Utilities.getUuid(), staffId: me.id, staffName: me.name,
    date: d.date, type: d.type,
    item: String(d.item || '').trim().slice(0, 60),
    category: String(d.category || '其他').slice(0, 30),
    amount: amount, note: String(d.note || '').slice(0, 200),
    status: 'pending', returnReason: '', reviewer: '',
    createdAt: now_(), updatedAt: now_()
  };
  if (!row.item) throw new Error('請填品項');
  addRow_(REPORT_SHEET, row);
  return row;
}

function deleteOwnReport_(me, id) {
  var r = readRows_(REPORT_SHEET).filter(function (x) { return x.id === id; })[0];
  if (!r) throw new Error('找不到這筆申報');
  if (r.staffId !== me.id && me.role !== 'admin') throw new Error('只能刪除自己的申報');
  if (r.status === 'booked' && me.role !== 'admin') throw new Error('已入帳的申報不能刪除');
  deleteRow_(REPORT_SHEET, id);
}

function reviewReport_(me, body) {
  var r = readRows_(REPORT_SHEET).filter(function (x) { return x.id === body.id; })[0];
  if (!r) throw new Error('找不到這筆申報');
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
  [STAFF_SHEET, REPORT_SHEET, CFG_SHEET].forEach(function (name) {
    var sh = ss.getSheetByName(name);
    if (!sh) sh = ss.insertSheet(name);
    if (HEADERS[name] && sh.getLastRow() === 0) {
      sh.appendRow(HEADERS[name]);
      sh.setFrozenRows(1);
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
  sheet_(name).appendRow(HEADERS[name].map(function (k) { return obj[k]; }));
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
    .setValues([keys.map(function (k) { return obj[k]; })]);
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
