// 店家記帳 API（Google Apps Script）
// 資料庫：Google 試算表「店家記帳-資料庫」（存放在使用者 Google 雲端硬碟）
// 部署方式：部署 → 新增部署作業 → 網頁應用程式
//   執行身分：我（部署者）／ 存取權：任何人
// 所有讀寫都必須帶正確密碼；密碼以加鹽 SHA-256 雜湊存在「設定」分頁，不存明文。

var SPREADSHEET_ID = '14LXnlg9qRfLzrySdAAORbu8dHIUzB40cUCb8poyDREk';
var TX_SHEET = '收支紀錄';
var BILL_SHEET = '應收應付';
var CFG_SHEET = '設定';
var PRODUCT_SHEET = '商品';
var SALE_SHEET = '銷售紀錄';
var MOVE_SHEET = '庫存異動';

function doGet() {
  return json_({ ok: true, service: 'shop-accounting', initialized: !!getCfg_('pwHash') });
}

function doPost(e) {
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var body = JSON.parse(e.postData.contents || '{}');
    var action = body.action || '';

    if (action === 'initPassword') {
      if (getCfg_('pwHash')) return json_({ ok: false, error: '密碼已設定' });
      if (!body.password || String(body.password).length < 4) return json_({ ok: false, error: '密碼至少 4 碼' });
      setPassword_(String(body.password));
      return json_({ ok: true });
    }

    if (!checkPassword_(body.password)) return json_({ ok: false, error: '密碼錯誤' });

    switch (action) {
      case 'login':
      case 'list':
        return json_({ ok: true, shopName: getCfg_('店名') || '我的店',
                       tx: readRows_(TX_SHEET), bills: readRows_(BILL_SHEET),
                       products: readRows_(PRODUCT_SHEET), sales: readRows_(SALE_SHEET),
                       movements: readRows_(MOVE_SHEET).slice(-200) });
      case 'addTx':    return json_({ ok: true, row: addRow_(TX_SHEET, txValues_(body.data, true)) });
      case 'updateTx': updateRow_(TX_SHEET, body.data.id, txValues_(body.data, false)); return json_({ ok: true });
      case 'deleteTx': deleteRow_(TX_SHEET, body.id); return json_({ ok: true });
      case 'addBill':    return json_({ ok: true, row: addRow_(BILL_SHEET, billValues_(body.data, true)) });
      case 'updateBill': updateRow_(BILL_SHEET, body.data.id, billValues_(body.data, false)); return json_({ ok: true });
      case 'deleteBill': deleteRow_(BILL_SHEET, body.id); return json_({ ok: true });
      case 'addProduct':    return json_({ ok: true, row: addRow_(PRODUCT_SHEET, productValues_(body.data, true)) });
      case 'updateProduct': updateRow_(PRODUCT_SHEET, body.data.id, productValues_(body.data, false)); return json_({ ok: true });
      case 'deleteProduct': deleteRow_(PRODUCT_SHEET, body.id); return json_({ ok: true });
      case 'adjustStock':   return json_({ ok: true, product: adjustStock_(body.data) });
      case 'checkout':      return json_({ ok: true, sale: checkout_(body.data) });
      case 'voidSale':      return json_({ ok: true, sale: voidSale_(body.id) });
      case 'setShopName': setCfg_('店名', String(body.shopName || '我的店').slice(0, 50)); return json_({ ok: true });
      case 'changePassword':
        if (!body.newPassword || String(body.newPassword).length < 4) return json_({ ok: false, error: '新密碼至少 4 碼' });
        setPassword_(String(body.newPassword));
        return json_({ ok: true });
      default:
        return json_({ ok: false, error: '未知操作：' + action });
    }
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  } finally {
    lock.releaseLock();
  }
}

// ---------- 資料列 ----------
function txValues_(d, isNew) {
  d = d || {};
  var type = d.type === 'income' ? 'income' : 'expense';
  var amount = Math.abs(Number(d.amount) || 0);
  if (!amount) throw new Error('金額必須大於 0');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d.date || '')) throw new Error('日期格式錯誤');
  var now = now_();
  return {
    id: isNew ? Utilities.getUuid() : String(d.id),
    date: d.date, type: type,
    category: String(d.category || '其他').slice(0, 30),
    amount: amount,
    method: String(d.method || '現金').slice(0, 20),
    party: String(d.party || '').slice(0, 50),
    invoice: String(d.invoice || '').slice(0, 30),
    note: String(d.note || '').slice(0, 200),
    createdAt: isNew ? now : (d.createdAt || now),
    updatedAt: now
  };
}

function billValues_(d, isNew) {
  d = d || {};
  var amount = Math.abs(Number(d.amount) || 0);
  if (!amount) throw new Error('金額必須大於 0');
  var now = now_();
  var status = d.status === 'paid' ? 'paid' : 'unpaid';
  return {
    id: isNew ? Utilities.getUuid() : String(d.id),
    type: d.type === 'payable' ? 'payable' : 'receivable',
    party: String(d.party || '').slice(0, 50),
    amount: amount,
    dueDate: /^\d{4}-\d{2}-\d{2}$/.test(d.dueDate || '') ? d.dueDate : '',
    status: status,
    note: String(d.note || '').slice(0, 200),
    createdAt: isNew ? now : (d.createdAt || now),
    updatedAt: now,
    paidDate: status === 'paid' ? (d.paidDate || Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd')) : ''
  };
}

var HEADERS = {
  '收支紀錄': ['id','date','type','category','amount','method','party','invoice','note','createdAt','updatedAt'],
  '應收應付': ['id','type','party','amount','dueDate','status','note','createdAt','updatedAt','paidDate'],
  '商品': ['id','name','sku','category','price','cost','stock','lowStock','createdAt','updatedAt'],
  '銷售紀錄': ['id','createdAt','items','subtotal','discount','total','method','received','change','status','txId','note'],
  '庫存異動': ['id','createdAt','productId','productName','delta','stockAfter','reason','note']
};

function sheet_(name) {
  var ss = SpreadsheetApp.openById(SPREADSHEET_ID);
  var sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  return sh;
}

function readRows_(name) {
  var sh = sheet_(name);
  var values = sh.getDataRange().getValues();
  var keys = HEADERS[name];
  var out = [];
  for (var r = 1; r < values.length; r++) {
    if (!values[r][0]) continue;
    var obj = {};
    for (var c = 0; c < keys.length; c++) {
      var v = values[r][c];
      if (v && typeof v.getTime === 'function') v = Utilities.formatDate(v, 'Asia/Taipei', keys[c] === 'date' || keys[c] === 'dueDate' || keys[c] === 'paidDate' ? 'yyyy-MM-dd' : 'yyyy-MM-dd HH:mm:ss');
      obj[keys[c]] = v;
    }
    ['amount','price','cost','stock','lowStock','subtotal','discount','total','received','change','delta','stockAfter']
      .forEach(function (k) { if (k in obj) obj[k] = Number(obj[k]) || 0; });
    out.push(obj);
  }
  return out;
}

function ensureTextFormats_(name) {
  // 日期欄位設為文字格式，避免試算表自動轉成日期值造成時區偏移
  var sh = sheet_(name);
  var cols = name === TX_SHEET ? ['B:B', 'J:K']
    : name === BILL_SHEET ? ['E:E', 'H:J']
    : name === PRODUCT_SHEET ? ['I:J']
    : ['B:B'];
  cols.forEach(function (range) { sh.getRange(range).setNumberFormat('@'); });
}

function addRow_(name, obj) {
  var keys = HEADERS[name];
  ensureTextFormats_(name);
  sheet_(name).appendRow(keys.map(function (k) { return obj[k]; }));
  return obj;
}

function findRow_(name, id) {
  var sh = sheet_(name);
  var ids = sh.getRange(1, 1, Math.max(sh.getLastRow(), 1), 1).getValues();
  for (var r = 1; r < ids.length; r++) if (String(ids[r][0]) === String(id)) return r + 1;
  throw new Error('找不到這筆資料，可能已被刪除');
}

function updateRow_(name, id, obj) {
  var keys = HEADERS[name];
  ensureTextFormats_(name);
  var row = findRow_(name, id);
  // 保留原本建立時間
  var oldCreated = sheet_(name).getRange(row, keys.indexOf('createdAt') + 1).getValue();
  if (oldCreated) obj.createdAt = oldCreated instanceof Date
    ? Utilities.formatDate(oldCreated, 'Asia/Taipei', 'yyyy-MM-dd HH:mm:ss') : oldCreated;
  sheet_(name).getRange(row, 1, 1, keys.length).setValues([keys.map(function (k) { return obj[k]; })]);
}

function deleteRow_(name, id) {
  sheet_(name).deleteRow(findRow_(name, id));
}


// ---------- POS 與庫存 ----------
function productValues_(d, isNew) {
  d = d || {};
  if (!String(d.name || '').trim()) throw new Error('請填品名');
  var now = now_();
  return {
    id: isNew ? Utilities.getUuid() : String(d.id),
    name: String(d.name).trim().slice(0, 60),
    sku: String(d.sku || '').slice(0, 40),
    category: String(d.category || '一般').slice(0, 30),
    price: Math.max(0, Number(d.price) || 0),
    cost: Math.max(0, Number(d.cost) || 0),
    stock: Number(d.stock) || 0,
    lowStock: Math.max(0, Number(d.lowStock) || 0),
    createdAt: isNew ? now : (d.createdAt || now),
    updatedAt: now
  };
}

function getProduct_(id) {
  var products = readRows_(PRODUCT_SHEET);
  for (var i = 0; i < products.length; i++) if (String(products[i].id) === String(id)) return products[i];
  return null;
}

function setProductStock_(product, newStock) {
  product.stock = newStock;
  product.updatedAt = now_();
  updateRow_(PRODUCT_SHEET, product.id, productValues_(product, false));
}

function logMovement_(product, delta, reason, note) {
  addRow_(MOVE_SHEET, {
    id: Utilities.getUuid(), createdAt: now_(),
    productId: product.id, productName: product.name,
    delta: delta, stockAfter: product.stock,
    reason: String(reason || '').slice(0, 30), note: String(note || '').slice(0, 200)
  });
}

function adjustStock_(d) {
  d = d || {};
  var product = getProduct_(d.productId);
  if (!product) throw new Error('找不到商品');
  var delta = Number(d.delta) || 0;
  if (!delta) throw new Error('異動數量不可為 0');
  setProductStock_(product, (Number(product.stock) || 0) + delta);
  logMovement_(product, delta, d.reason || '庫存調整', d.note);
  return product;
}

function checkout_(d) {
  d = d || {};
  var items = d.items || [];
  if (!items.length) throw new Error('購物車是空的');
  // 先全部驗證庫存與金額，再扣庫存，避免扣一半失敗
  var lines = [], subtotal = 0;
  items.forEach(function (it) {
    var product = getProduct_(it.productId);
    if (!product) throw new Error('找不到商品，可能已被刪除');
    var qty = Math.floor(Number(it.qty) || 0);
    if (qty <= 0) throw new Error('數量必須大於 0');
    if ((Number(product.stock) || 0) < qty) throw new Error('「' + product.name + '」庫存不足（剩 ' + product.stock + '）');
    var lineTotal = (Number(product.price) || 0) * qty;
    subtotal += lineTotal;
    lines.push({ product: product, qty: qty, price: Number(product.price) || 0, lineTotal: lineTotal });
  });
  var discount = Math.min(Math.max(0, Number(d.discount) || 0), subtotal);
  var total = subtotal - discount;
  var method = String(d.method || '現金').slice(0, 20);
  var received = method === '現金' ? (Number(d.received) || 0) : total;
  if (method === '現金' && received < total) throw new Error('實收金額不足');
  var change = received - total;

  lines.forEach(function (line) {
    setProductStock_(line.product, (Number(line.product.stock) || 0) - line.qty);
    logMovement_(line.product, -line.qty, '銷售出庫', '');
  });

  var tx = null;
  if (total > 0) {
    tx = addRow_(TX_SHEET, txValues_({
      date: Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd'),
      type: 'income', category: '銷售收入', amount: total, method: method,
      party: '', invoice: '', note: 'POS 銷售 ' + lines.map(function (l) { return l.product.name + '×' + l.qty; }).join('、')
    }, true));
  }

  var sale = {
    id: Utilities.getUuid(), createdAt: now_(),
    items: JSON.stringify(lines.map(function (l) {
      return { productId: l.product.id, name: l.product.name, price: l.price, qty: l.qty, lineTotal: l.lineTotal };
    })),
    subtotal: subtotal, discount: discount, total: total, method: method,
    received: received, change: change, status: 'completed',
    txId: tx ? tx.id : '', note: String(d.note || '').slice(0, 200)
  };
  addRow_(SALE_SHEET, sale);
  sale.tx = tx;
  sale.products = lines.map(function (l) { return l.product; });
  return sale;
}

function voidSale_(id) {
  var sales = readRows_(SALE_SHEET);
  var sale = null;
  for (var i = 0; i < sales.length; i++) if (String(sales[i].id) === String(id)) sale = sales[i];
  if (!sale) throw new Error('找不到這筆銷售');
  if (sale.status === 'voided') throw new Error('這筆銷售已作廢');
  var items = [];
  try { items = JSON.parse(sale.items || '[]'); } catch (e) { items = []; }
  var restored = [];
  items.forEach(function (it) {
    var product = getProduct_(it.productId);
    if (product) {
      setProductStock_(product, (Number(product.stock) || 0) + (Number(it.qty) || 0));
      logMovement_(product, Number(it.qty) || 0, '銷售作廢退回', '');
      restored.push(product);
    }
  });
  if (sale.txId) { try { deleteRow_(TX_SHEET, sale.txId); } catch (e) {} }
  sale.status = 'voided';
  updateRow_(SALE_SHEET, sale.id, sale);
  sale.products = restored;
  return sale;
}

// ---------- 設定與密碼 ----------
function getCfg_(key) {
  var sh = sheet_(CFG_SHEET);
  var values = sh.getDataRange().getValues();
  for (var r = 1; r < values.length; r++) if (values[r][0] === key) return String(values[r][1] || '');
  return '';
}

function setCfg_(key, value) {
  var sh = sheet_(CFG_SHEET);
  var values = sh.getDataRange().getValues();
  for (var r = 1; r < values.length; r++) {
    if (values[r][0] === key) { sh.getRange(r + 1, 2).setValue(value); return; }
  }
  sh.appendRow([key, value]);
}

function hash_(salt, password) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, salt + ':' + password, Utilities.Charset.UTF_8);
  return bytes.map(function (b) { return ('0' + (b & 0xff).toString(16)).slice(-2); }).join('');
}

function setPassword_(password) {
  var salt = Utilities.getUuid();
  setCfg_('pwSalt', salt);
  setCfg_('pwHash', hash_(salt, password));
}

function checkPassword_(password) {
  var salt = getCfg_('pwSalt'), expected = getCfg_('pwHash');
  if (!expected || !password) return false;
  return hash_(salt, String(password)) === expected;
}

function now_() {
  return Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd HH:mm:ss');
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
