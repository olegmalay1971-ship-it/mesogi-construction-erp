/**
 * MESOGI ↔ Google Sheets bridge.
 * Deploy this file as a Google Apps Script Web App.
 * Set Script Properties: CATALOG_SPREADSHEET_ID and SYNC_TOKEN.
 * Учёт (объекты, чеки, дни, выплаты) скрипт находит сам: таблицы «Учёт …» в папке «УЧЁТ (новая система)» на Google Диске.
 * Для проверки на копиях задайте LEDGERS_FOLDER_ID: ID папки с копиями таблиц.
 */
const MATERIALS_SHEET = 'Материалы';
const WORK_LOG_SHEET = 'Журнал работ';
const WORKS_SHEET = 'Работы';
const MATERIAL_USE_SHEET = 'Расход материалов';
const WORK_DONE_SHEET = 'Выполненные работы';
const ESTIMATES_SHEET = 'Сметы';
const ESTIMATE_LINES_SHEET = 'Строки смет';

// Записи идут по одной: два телефона, вышедшие в сеть вместе, не затрут строки друг друга.
function doGet(e) { return handle_(e, handleGet_); }
function doPost(e) { return handle_(e, handlePost_); }
function handle_(e, handler) {
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    const response = handler(e);
    SpreadsheetApp.flush();
    return response;
  } finally { lock.releaseLock(); }
}

function handleGet_(e) {
  const request = e && e.parameter ? e.parameter : {};
  authorize_(request.token);
  if (request.action === 'upsertMaterial') {
    const material = JSON.parse(request.material || '{}');
    return upsertMaterial_(material, request.callback);
  }
  if (request.action === 'upsertWork') {
    const work = JSON.parse(request.work || '{}');
    return upsertWork_(work, request.callback);
  }
  if (request.action === 'upsertEstimate') {
    const estimate = JSON.parse(request.estimate || '{}');
    return upsertEstimate_(estimate, request.estimateSheetId, request.callback);
  }
  if (request.action === 'works') return json_({ works: readWorks_() }, request.callback);
  if (request.action === 'workLog') {
    const sheet = workLogSheet_();
    const values = sheet.getDataRange().getValues();
    const entries = values.slice(1).filter(row => row[0]).map(row => ({
      id: String(row[0]), date: String(row[1] || ''), object: String(row[2] || ''),
      worker: String(row[3] || ''), work: String(row[4] || ''), hours: number_(row[5]),
      status: String(row[6] || ''), note: String(row[7] || '')
    }));
    return json_({ updatedAt: new Date().toISOString(), entries: entries }, request.callback);
  }
  if (request.action === 'materialUse') return json_({ entries: readQuantityLog_(MATERIAL_USE_SHEET, 'material') }, request.callback);
  if (request.action === 'workDone') return json_({ entries: readQuantityLog_(WORK_DONE_SHEET, 'work') }, request.callback);
  if (request.action !== 'materials') return json_({ error: 'Unknown action' }, request.callback);

  const sheet = materialsSheet_();
  const values = sheet.getDataRange().getValues();
  const headers = values[2];
  const materials = values.slice(3)
    .map((row, index) => {
      if (!row[1]) return null;
      if (!row[0]) {
        row[0] = nextId_(sheet);
        sheet.getRange(index + 4, 1).setValue(row[0]);
      }
      return ({
      id: String(row[0]), name: String(row[1]), category: String(row[2] || 'Прочие материалы'),
      packaging: String(row[3] || ''), packQuantity: number_(row[4]), unit: String(row[5] || 'шт'),
      priceExVat: round2_(row[6]), vat: number_(row[7]), priceIncVat: round2_(row[8]),
      unitPriceIncVat: round2_(row[9]), consumption: number_(row[10]), consumptionUnit: String(row[11] || ''),
      supplier: String(row[12] || ''), note: String(row[13] || '')
      });
    })
    .filter(Boolean);
  return json_({ updatedAt: new Date().toISOString(), headers: headers, materials: materials }, request.callback);
}

function handlePost_(e) {
  const request = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  authorize_(request.token);
  if (LEDGER_ACTIONS[request.action]) return ledgerRequest_(request);
if (request.action === 'upsertEstimate' && request.estimate) {
  const estimate = typeof request.estimate === 'string' ? JSON.parse(request.estimate) : request.estimate;
  return upsertEstimate_(estimate, request.estimateSheetId);
}
  if (request.action === 'upsertWorkLog' && request.entry) return upsertWorkLog_(request.entry);
  if (request.action === 'upsertMaterialUse' && request.entry) return upsertQuantityLog_(MATERIAL_USE_SHEET, 'material', request.entry);
  if (request.action === 'upsertWorkDone' && request.entry) return upsertQuantityLog_(WORK_DONE_SHEET, 'work', request.entry);
  if (request.action === 'upsertWork' && request.work) return upsertWork_(request.work);
  if (request.action !== 'upsertMaterial' || !request.material) return json_({ error: 'Unknown action' });
  return upsertMaterial_(request.material);
}

function estimatesSpreadsheet_(requestedId) {
  const id = sheetId_(requestedId || PropertiesService.getScriptProperties().getProperty('ESTIMATES_SPREADSHEET_ID'));
  if (!id) throw new Error('Set estimate spreadsheet ID in application Settings');
  return SpreadsheetApp.openById(id);
}

function sheetId_(value) {
  const text = String(value || '').trim();
  const match = text.match(/\/d\/([A-Za-z0-9_-]+)/);
  return match ? match[1] : text;
}

function ensureEstimateSheet_(spreadsheet, name, headers) {
  let sheet = spreadsheet.getSheetByName(name);
  if (!sheet) {
    sheet = spreadsheet.insertSheet(name);
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function upsertEstimate_(estimate, requestedId, callback) {
  const spreadsheet = estimatesSpreadsheet_(requestedId);
  const summary = ensureEstimateSheet_(spreadsheet, ESTIMATES_SHEET, [
    'ID', 'Номер сметы', 'Объект', 'Клиент', 'Адрес', 'Статус', 'Маржа по умолчанию, %',
    'Работы клиенту', 'Материалы клиенту', 'Итого клиенту', 'НДС', 'Прибыль', 'Создано', 'Обновлено', 'Снимок JSON'
  ]);
  const lines = ensureEstimateSheet_(spreadsheet, ESTIMATE_LINES_SHEET, [
    'ID строки', 'ID сметы', 'Раздел', 'Работа', 'Ед.', 'Количество', 'Себестоимость / ед.', 'Маржа, %',
    'Цена клиенту / ед.', 'Материалы JSON', 'Комментарий', 'Обновлено'
  ]);
  const id = String(estimate.id || estimate.estimateNo || `EST-${Date.now()}`);
  const project = estimate.project || {};
  const totals = estimate.totals || {};
  const now = new Date().toISOString();
  const last = Math.max(summary.getLastRow(), 1);
  const ids = last > 1 ? summary.getRange(2, 1, last - 1, 1).getValues().flat() : [];
  const match = ids.findIndex(value => String(value) === id);
  const row = match >= 0 ? match + 2 : last + 1;
  const created = match >= 0 ? summary.getRange(row, 13).getValue() : now;
  summary.getRange(row, 1, 1, 15).setValues([[
    id, estimate.estimateNo || id, project.name || '', project.client || '', project.address || '', 'Черновик',
    number_(project.defaultMargin), round2_(totals.work), round2_(totals.materials), round2_(totals.total),
    round2_(totals.vat), round2_(totals.profit), created || now, now, JSON.stringify(estimate)
  ]]);

  const lineLast = lines.getLastRow();
  if (lineLast > 1) {
    const existing = lines.getRange(2, 1, lineLast - 1, 2).getValues();
    for (let i = existing.length - 1; i >= 0; i--) if (String(existing[i][1]) === id) lines.deleteRow(i + 2);
  }
  const rows = [];
  (estimate.sections || []).forEach(section => (section.works || []).forEach(work => rows.push([
    `${id}:${work.id || Utilities.getUuid()}`, id, section.name || '', work.name || '', work.unit || '', number_(work.qty),
    number_(work.workCost), number_(work.workMargin), number_(work.workSell), JSON.stringify(work.materials || []), work.comment || '', now
  ])));
  if (rows.length) lines.getRange(lines.getLastRow() + 1, 1, rows.length, 12).setValues(rows);
  return json_({ ok: true, id: id }, callback);
}

function upsertMaterial_(material, callback) {
  const sheet = materialsSheet_();
  const suppliedId = String(material.id || '');
  const id = /^MAT-\d+$/.test(suppliedId) ? suppliedId : assignedId_('MAT', suppliedId, () => nextId_(sheet));
  const last = Math.max(sheet.getLastRow(), 3);
  const ids = sheet.getRange(4, 1, Math.max(1, last - 3), 1).getValues().flat();
  const match = ids.findIndex(value => String(value) === String(id));
  const row = match >= 0 ? match + 4 : last + 1;

  sheet.getRange(row, 1, 1, 14).setValues([[
    id, material.name || '', material.category || 'Прочие материалы', material.packaging || '',
    number_(material.packQuantity), material.unit || 'шт', number_(material.priceExVat), number_(material.vat),
    '', '', number_(material.consumption), material.consumptionUnit || '', material.supplier || '', material.note || ''
  ]]);
  sheet.getRange(row, 9).setFormula(`=ROUND(G${row}*(1+H${row}),2)`);
  sheet.getRange(row, 10).setFormula(`=IFERROR(ROUND(I${row}/E${row},2),0)`);
  return json_({ ok: true, id: id, row: row }, callback);
}

function materialsSheet_() {
  const id = PropertiesService.getScriptProperties().getProperty('CATALOG_SPREADSHEET_ID');
  if (!id) throw new Error('Set CATALOG_SPREADSHEET_ID in Script Properties');
  const sheet = SpreadsheetApp.openById(id).getSheetByName(MATERIALS_SHEET);
  if (!sheet) throw new Error(`Sheet not found: ${MATERIALS_SHEET}`);
  return sheet;
}

function workLogSheet_() {
  const id = PropertiesService.getScriptProperties().getProperty('CATALOG_SPREADSHEET_ID');
  if (!id) throw new Error('Set CATALOG_SPREADSHEET_ID in Script Properties');
  const spreadsheet = SpreadsheetApp.openById(id);
  let sheet = spreadsheet.getSheetByName(WORK_LOG_SHEET);
  if (!sheet) {
    sheet = spreadsheet.insertSheet(WORK_LOG_SHEET);
    sheet.getRange(1, 1, 1, 8).setValues([['ID', 'Дата', 'Объект', 'Сотрудник', 'Работа', 'Часы', 'Статус', 'Комментарий']]);
    sheet.setFrozenRows(1);
  }
  return sheet;
}

function worksSheet_() {
  const id = PropertiesService.getScriptProperties().getProperty('WORKS_SPREADSHEET_ID');
  if (!id) throw new Error('Set WORKS_SPREADSHEET_ID in Script Properties');
  const sheet = SpreadsheetApp.openById(id).getSheetByName(WORKS_SHEET);
  if (!sheet) throw new Error(`Sheet not found: ${WORKS_SHEET}`);
  return sheet;
}

function readWorks_() {
  const sheet = worksSheet_();
  const values = sheet.getDataRange().getValues();
  return values.slice(4).filter(row => row[2]).map(row => ({
    id: String(row[0] || nextWorkId_(sheet)), category: String(row[1] || 'Дополнительные работы'),
    name: String(row[2] || ''), unit: String(row[3] || 'м²'), cost: number_(row[4]),
    sell: number_(row[5]), active: String(row[7] || 'Да').toLowerCase() !== 'нет', note: String(row[8] || '')
  }));
}

function upsertWork_(work, callback) {
  const sheet = worksSheet_();
  const suppliedId = String(work.id || '');
  const id = /^W-\d+$/.test(suppliedId) ? suppliedId : assignedId_('W', suppliedId, () => nextWorkId_(sheet));
  const last = Math.max(sheet.getLastRow(), 4);
  const ids = sheet.getRange(5, 1, Math.max(1, last - 4), 1).getValues().flat();
  const match = ids.findIndex(value => String(value) === id);
  const row = match >= 0 ? match + 5 : last + 1;
  const cost = number_(work.cost), sell = number_(work.sell);
  sheet.getRange(row, 1, 1, 9).setValues([[id, work.category || 'Дополнительные работы', work.name || '', work.unit || 'м²', cost, sell, '', work.active === false ? 'Нет' : 'Да', work.note || '']]);
  sheet.getRange(row, 7).setFormula(`=IFERROR(ROUND((F${row}-E${row})/F${row},4),0)`);
  return json_({ ok: true, id: id, row: row }, callback);
}

function nextWorkId_(sheet) {
  const ids = sheet.getRange(5, 1, Math.max(1, sheet.getLastRow() - 4), 1).getValues().flat();
  const max = ids.reduce((result, id) => Math.max(result, Number(String(id).replace('W-', '')) || 0), 0);
  return `W-${String(max + 1).padStart(4, '0')}`;
}

function upsertWorkLog_(entry) {
  const sheet = workLogSheet_();
  const id = String(entry.id || `LOG-${new Date().getTime()}`);
  const last = Math.max(sheet.getLastRow(), 1);
  const ids = sheet.getRange(2, 1, Math.max(1, last - 1), 1).getValues().flat();
  const match = ids.findIndex(value => String(value) === id);
  const row = match >= 0 ? match + 2 : last + 1;
  sheet.getRange(row, 1, 1, 8).setValues([[
    id, entry.date || '', entry.object || '', entry.worker || '', entry.work || '',
    number_(entry.hours), entry.status || 'Выполнено', entry.note || ''
  ]]);
  return json_({ ok: true, id: id, row: row });
}

// Расход материалов и выполненные работы: одинаковые листы, создаются сами при первой записи.
function quantityLogSheet_(name, field) {
  const id = PropertiesService.getScriptProperties().getProperty('CATALOG_SPREADSHEET_ID');
  if (!id) throw new Error('Set CATALOG_SPREADSHEET_ID in Script Properties');
  return ensureEstimateSheet_(SpreadsheetApp.openById(id), name,
    ['ID', 'Дата', 'Объект', field === 'material' ? 'Материал' : 'Работа', 'Количество', 'Ед.', 'Комментарий']);
}

function readQuantityLog_(name, field) {
  return quantityLogSheet_(name, field).getDataRange().getValues().slice(1).filter(row => row[0]).map(row => ({
    id: String(row[0]), date: String(row[1] || ''), object: String(row[2] || ''), [field]: String(row[3] || ''),
    qty: number_(row[4]), unit: String(row[5] || ''), note: String(row[6] || '')
  }));
}

function upsertQuantityLog_(name, field, entry) {
  if (!entry.id) return json_({ error: 'Entry id is required' });
  const sheet = quantityLogSheet_(name, field);
  const id = String(entry.id);
  const last = Math.max(sheet.getLastRow(), 1);
  const ids = last > 1 ? sheet.getRange(2, 1, last - 1, 1).getValues().flat() : [];
  const match = ids.findIndex(value => String(value) === id);
  const row = match >= 0 ? match + 2 : last + 1;
  sheet.getRange(row, 1, 1, 7).setValues([[
    id, entry.date || '', entry.object || '', entry[field] || '', number_(entry.qty), entry.unit || '', entry.note || ''
  ]]);
  return json_({ ok: true, id: id, row: row });
}

// Повторная отправка нового материала или работы попадает в ту же строку, а не создаёт вторую.
function assignedId_(kind, clientId, create) {
  if (!clientId) return create();
  const properties = PropertiesService.getScriptProperties();
  const key = `ASSIGNED_${kind}_${clientId}`;
  const known = properties.getProperty(key);
  if (known) return known;
  const id = create();
  properties.setProperty(key, id);
  return id;
}

function authorize_(token) {
  const expected = PropertiesService.getScriptProperties().getProperty('SYNC_TOKEN');
  if (!expected || token !== expected) throw new Error('Unauthorized');
}

function nextId_(sheet) {
  const ids = sheet.getRange(4, 1, Math.max(1, sheet.getLastRow() - 3), 1).getValues().flat();
  const max = ids.reduce((result, id) => Math.max(result, Number(String(id).replace('MAT-', '')) || 0), 0);
  return `MAT-${String(max + 1).padStart(4, '0')}`;
}

function number_(value) { return Number(value) || 0; }
function round2_(value) { return Math.round(number_(value) * 100) / 100; }
function json_(value, callback) {
  if (callback) {
    const safeCallback = String(callback).replace(/[^A-Za-z0-9_$]/g, '');
    return ContentService.createTextOutput(`${safeCallback}(${JSON.stringify(value)})`)
      .setMimeType(ContentService.MimeType.JAVASCRIPT);
  }
  return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);
}

/* ================= УЧЁТ: объекты, чеки, дни рабочих, выплаты, поступления =================
 * Таблицы «Учёт …» остаются единственной базой. ERP читает готовые итоги и дописывает строки снизу.
 * Столбцы ищутся по названию в шапке, поэтому новые столбцы в таблицах ничего не ломают.
 */
const LEDGERS_FOLDER_NAME = 'УЧЁТ (новая система)';
const RECEIPTS_FOLDER_NAME = 'Чеки из ERP';
const LEDGER_PREFIX = 'Учёт ';
const GENERAL_TITLE = 'Учёт Общий';
const STORE_TITLE = 'Учёт Склад и инструмент';
const ADVANCE_SUB = 'Аванс от КБ';
const LEDGER_ACTIONS = {
  ledgers: readLedgers_, ledger: readLedger_, people: readPeople_,
  addExpense: addExpense_, addDay: addDay_, addPayout: addPayout_, addIncome: addIncome_,
  addWork: addWork_, updateWork: updateWork_, setPaid: setPaid_
};
const LEDGER_READS = ['ledgers', 'ledger', 'people'];
const SUMMARY_FIELDS = {
  'Подобъект': 'name', 'Статус': 'status', 'Смета, €': 'estimate', 'Черновик сметы, €': 'draft', 'Получено, €': 'received',
  'Заказчик должен, €': 'due', 'Рабочие, €': 'labour', 'Подрядчики, €': 'contractors', 'Материалы и прочее, €': 'materials',
  'Весь расход, €': 'cost', 'Прибыль, €': 'profit', 'Доля Олега': 'share', 'Вам, €': 'mine', 'КБ, €': 'kb',
  'С КБ рассчитались': 'kbSettled', 'Вложено ваших, €': 'invested', 'По смете: что есть и чего не хватает': 'note'
};
const WORK_FIELDS = { '№': 'no', 'Подобъект': 'sub', 'Работа': 'name', 'Ед.': 'unit', 'Кол-во': 'qty', 'Цена, €': 'price', 'Сумма, €': 'sum', 'Статус': 'status', 'Готово, %': 'done', 'Выполнено на, €': 'doneSum' };
const EXPENSE_FIELDS = { '№ чека': 'no', 'Дата': 'date', 'Подобъект': 'sub', 'Тип': 'type', 'Поставщик': 'supplier', 'За что': 'what', 'Сумма с НДС, €': 'sum', 'Кто платил': 'payer', 'Оплачено': 'paid', 'Откуда': 'source' };
const DAY_FIELDS = { '№': 'no', 'Дата': 'date', 'Рабочий': 'worker', 'Подобъект': 'sub', 'Что делал': 'what', 'Дней': 'days', 'Ставка, €': 'rate', 'Сумма, €': 'sum' };
const INCOME_FIELDS = { '№': 'no', 'Дата': 'date', 'Подобъект': 'sub', 'От кого': 'from', 'За что': 'what', 'Сумма, €': 'sum', 'Откуда': 'source' };
const CLIENT_BUY_FIELDS = { '№': 'no', 'Дата': 'date', 'Кому заплатили': 'supplier', 'За что': 'what', 'Заплачено вами, €': 'sum', 'Вернул заказчик, €': 'returned', 'Откуда': 'source' };
const TOOL_FIELDS = { 'Дата': 'date', 'Магазин': 'supplier', 'Что купили': 'what', 'Сумма с НДС, €': 'sum', 'Откуда': 'source' };
const TIMESHEET_FIELDS = { 'Дата': 'date', 'Рабочий': 'worker', 'Объект': 'object', 'Подобъект': 'sub', 'Часов': 'hours', 'Дней': 'days', 'Ставка, €': 'rate', 'Начислено, €': 'sum', 'Что делал': 'what' };
const PAYOUT_FIELDS = { 'Дата': 'date', 'Рабочий': 'worker', 'Сумма, €': 'sum', 'За какой период': 'period', 'Подпись есть': 'signed' };

// Ошибка в данных возвращается текстом для экрана, а не падением скрипта.
function ledgerRequest_(request) {
  try {
    const write = LEDGER_READS.indexOf(request.action) < 0;
    if (write && !(request.entry && request.entry.id)) fail_('Запись без номера, обновите приложение');
    const known = write ? knownEntry_(request.entry.id) : null;
    if (known && known.ok) return json_(known);
    return json_(LEDGER_ACTIONS[request.action](write ? request.entry : request));
  } catch (e) {
    if (e && e.ledger) return json_({ error: e.message, invalid: true });
    throw e;
  }
}
function fail_(message) { const e = new Error(message); e.ledger = true; throw e; }

// Номер записи с телефона: повторная отправка возвращает прежний ответ, вторая строка не появляется.
function knownEntry_(id) {
  const saved = PropertiesService.getScriptProperties().getProperty('LEDGER_' + id);
  return saved ? JSON.parse(saved) : null;
}
function rememberEntry_(id, result) {
  SpreadsheetApp.flush();
  PropertiesService.getScriptProperties().setProperty('LEDGER_' + id, JSON.stringify(result));
  return result;
}

function ledgersFolder_() {
  const id = PropertiesService.getScriptProperties().getProperty('LEDGERS_FOLDER_ID');
  if (id) return DriveApp.getFolderById(sheetId_(id));
  const found = DriveApp.getFoldersByName(LEDGERS_FOLDER_NAME);
  if (!found.hasNext()) fail_('На Google Диске нет папки «' + LEDGERS_FOLDER_NAME + '»');
  const folder = found.next();
  if (found.hasNext()) fail_('Папок «' + LEDGERS_FOLDER_NAME + '» несколько, задайте LEDGERS_FOLDER_ID');
  return folder;
}
function ledgerFiles_() {
  const files = [], list = ledgersFolder_().getFilesByType(MimeType.GOOGLE_SHEETS);
  while (list.hasNext()) {
    const file = list.next(), title = file.getName();
    if (title.indexOf(LEDGER_PREFIX) === 0) files.push({ id: file.getId(), title: title });
  }
  return files.sort((a, b) => a.title.localeCompare(b.title));
}
function objectFiles_() { return ledgerFiles_().filter(f => f.title !== GENERAL_TITLE && f.title !== STORE_TITLE); }
function openTitled_(title) {
  const file = ledgerFiles_().find(f => f.title === title);
  if (!file) fail_('В папке учёта нет таблицы «' + title + '»');
  return SpreadsheetApp.openById(file.id);
}
// Открываем только таблицы из папки учёта, чужой ID не примем.
function openObject_(id) {
  const file = objectFiles_().find(f => f.id === String(id));
  if (!file) fail_('Объект не найден в папке учёта');
  return SpreadsheetApp.openById(file.id);
}

function isoDate_(value, zone) {
  if (value instanceof Date) return Utilities.formatDate(value, zone, 'yyyy-MM-dd');
  return String(value || '');
}
// В таблицы дата пишется числом, иначе ложится текстом и выпадает из формул.
function dateSerial_(iso) {
  const m = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const serial = m ? Math.round((Date.UTC(+m[1], m[2] - 1, +m[3]) - Date.UTC(1899, 11, 30)) / 86400000) : 0;
  if (serial < 45000 || serial > 60000) fail_('Проверьте дату');
  return serial;
}
function dayDistance_(a, b) { return Math.abs(Date.parse(a) - Date.parse(b)) / 86400000; }
function euro_(value) { return round2_(typeof value === 'number' ? value : 0); }

// Таблица с шапкой: строки в виде объектов, номер строки и расположение столбцов.
function table_(spreadsheet, name, fields, optional) {
  const sheet = spreadsheet.getSheetByName(name);
  if (!sheet) { if (optional) return null; fail_('Нет вкладки «' + name + '»'); }
  const values = sheet.getDataRange().getValues(), zone = spreadsheet.getSpreadsheetTimeZone(), titles = Object.keys(fields);
  const head = values.slice(0, 15).findIndex(row => titles.filter(t => row.indexOf(t) >= 0).length >= Math.min(3, titles.length));
  if (head < 0) fail_('На вкладке «' + name + '» не нашёл шапку');
  const columns = {};
  titles.forEach(t => { const i = values[head].indexOf(t); if (i >= 0) columns[fields[t]] = i; });
  const rows = [];
  let last = head;
  for (let i = head + 1; i < values.length; i++) {
    const row = {}, keys = Object.keys(columns);
    keys.forEach(k => { const v = values[i][columns[k]]; row[k] = v instanceof Date ? isoDate_(v, zone) : v; });
    if (!keys.some(k => row[k] !== '' && ['sum', 'doneSum', 'days'].indexOf(k) < 0)) continue;
    row.row = i + 1;
    last = i;
    rows.push(row);
  }
  return { sheet: sheet, columns: columns, rows: rows, headRow: head + 1, lastRow: last + 1 };
}
// Дописать строку снизу. Оформление берём у предыдущей строки. Значение вида r => '=…' становится формулой.
function appendRow_(table, entry) {
  const sheet = table.sheet, row = table.lastRow + 1, width = sheet.getLastColumn();
  if (row > sheet.getMaxRows()) sheet.insertRowsAfter(sheet.getMaxRows(), 50);
  if (table.lastRow > table.headRow) sheet.getRange(table.lastRow, 1, 1, width).copyTo(sheet.getRange(row, 1, 1, width), { formatOnly: true });
  setCells_(table, row, entry);
  table.lastRow = row;
  return row;
}
function letter_(table, key) { return String.fromCharCode(65 + table.columns[key]); }
function setCells_(table, row, entry) {
  Object.keys(entry).forEach(key => {
    if (table.columns[key] === undefined || entry[key] === undefined) return;
    const cell = table.sheet.getRange(row, table.columns[key] + 1), value = entry[key];
    if (typeof value === 'function') cell.setFormula(value(row));
    else cell.setValue(plain_(value));
    if (key === 'date') cell.setNumberFormat('dd.MM.yyyy');
  });
}
// Текст с телефона, начинающийся с «=», «+» или «@», не должен стать формулой.
function plain_(value) { return typeof value === 'string' && /^[=+@-]/.test(value) ? "'" + value : value; }
function nextNumber_(rows) { return rows.reduce((max, r) => Math.max(max, Number(r.no) || 0), 0) + 1; }
function sourceNote_(entry, photo) {
  const today = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'dd.MM.yyyy');
  return [entry.receipt ? 'чек ' + entry.receipt : '', entry.note || '', 'внесено в ERP ' + today, photo ? 'фото ' + photo : ''].filter(Boolean).join('; ');
}

function readSummary_(spreadsheet) {
  const sheet = spreadsheet.getSheetByName('Сводка');
  if (!sheet) fail_('Нет вкладки «Сводка»');
  const values = sheet.getDataRange().getValues();
  const head = values.findIndex(row => row[0] === 'Подобъект');
  if (head < 0) fail_('На «Сводке» не нашёл таблицу подобъектов');
  const pairs = rows => rows.filter(r => r[0] && typeof r[1] === 'number').map(r => ({ label: String(r[0]), value: round2_(r[1]) }));
  const read = row => {
    const item = {};
    values[head].forEach((title, i) => {
      const key = SUMMARY_FIELDS[title];
      if (!key) return;
      const v = row[i];
      item[key] = typeof v === 'number' ? (key === 'share' ? v : round2_(v)) : String(v || '');
    });
    return item;
  };
  const end = values.findIndex((row, i) => i > head && row[0] === 'Итого');
  const stop = end < 0 ? values.length : end;
  return {
    title: String(values[0][0] || ''),
    tiles: pairs(values.slice(0, head)),
    subs: values.slice(head + 1, stop).filter(r => r[0]).map(read),
    total: end < 0 ? null : read(values[end]),
    split: end < 0 ? [] : pairs(values.slice(end + 1))
  };
}

function readLedgers_() {
  return {
    ok: true, updatedAt: new Date().toISOString(),
    objects: objectFiles_().map(file => {
      try { return Object.assign({ id: file.id }, readSummary_(SpreadsheetApp.openById(file.id))); }
      catch (e) { return { id: file.id, title: file.title.slice(LEDGER_PREFIX.length), problem: String(e.message || e), tiles: [], subs: [], split: [] }; }
    })
  };
}
function readLedger_(request) {
  const spreadsheet = openObject_(request.objectId);
  const rows = (name, fields, optional) => { const t = table_(spreadsheet, name, fields, optional); return t ? t.rows : []; };
  return Object.assign({
    ok: true, id: String(request.objectId), updatedAt: new Date().toISOString(),
    works: rows('Работы', WORK_FIELDS), expenses: rows('Расходы', EXPENSE_FIELDS), days: rows('Рабочие', DAY_FIELDS),
    income: rows('Поступления', INCOME_FIELDS), clientBuys: rows('За заказчика', CLIENT_BUY_FIELDS, true),
    hasClientBuys: !!spreadsheet.getSheetByName('За заказчика')
  }, readSummary_(spreadsheet));
}
function rates_(general) {
  const rates = {};
  table_(general, 'Рабочие и ставки', { 'Рабочий': 'worker', 'Кто': 'role', 'Ставка за день, €': 'rate', 'Действует с': 'from' }).rows.forEach(r => {
    if (!r.worker) return;
    (rates[r.worker] = rates[r.worker] || []).push({ from: String(r.from || ''), rate: number_(r.rate) });
  });
  return rates;
}
function rateOn_(rates, worker, date) {
  const list = (rates[worker] || []).filter(r => r.from <= date).sort((a, b) => a.from.localeCompare(b.from));
  return list.length ? list[list.length - 1].rate : 0;
}
function readPeople_() {
  const general = openTitled_(GENERAL_TITLE), zone = general.getSpreadsheetTimeZone();
  const since = general.getSheetByName('К выплате').getRange('E3').getValue();
  const owed = table_(general, 'К выплате', { 'Рабочий': 'worker', 'Дней': 'daysCount', 'Начислено, €': 'earned', 'Выплачено, €': 'paidOut', 'К выплате, €': 'owed' }).rows;
  return {
    ok: true, updatedAt: new Date().toISOString(), since: isoDate_(since, zone), rates: rates_(general),
    owed: owed.filter(r => r.worker !== 'Итого'),
    timesheet: table_(general, 'Табель', TIMESHEET_FIELDS).rows.sort((a, b) => String(b.date).localeCompare(String(a.date))).slice(0, 200),
    payouts: table_(general, 'Выплаты', PAYOUT_FIELDS).rows
  };
}

function requireSub_(spreadsheet, sub, extra) {
  const summary = readSummary_(spreadsheet), found = summary.subs.find(s => s.name === sub);
  if (!found && (extra || []).indexOf(sub) < 0) fail_('Подобъекта «' + sub + '» нет на «Сводке»');
  if (found && found.status === 'закрыто') fail_('«' + sub + '» закрыт. Откройте его на «Сводке», если нужно дописать');
  return summary;
}
function requireSum_(value) {
  const sum = round2_(value);
  if (!(sum > 0) || sum > 1000000) fail_('Проверьте сумму');
  return sum;
}

// Чек ищем во всех объектах, в покупках за заказчика и в мелком инструменте. Разделённый чек (T-165, T-165-2) сверяем и целиком.
function findReceiptTwins_(date, sum) {
  const twins = [];
  const check = (where, rows) => {
    const whole = {};
    rows.forEach(r => { if (typeof r.sum === 'number' && r.no) { const base = String(r.no).split('-').slice(0, 2).join('-'); (whole[base] = whole[base] || []).push(r); } });
    const candidates = rows.slice();
    Object.keys(whole).forEach(base => { if (whole[base].length > 1) candidates.push(Object.assign({}, whole[base][0], { no: base + ' целиком', sum: euro_(whole[base].reduce((s, r) => s + r.sum, 0)) })); });
    candidates.forEach(r => {
      if (typeof r.sum !== 'number') return;
      const diff = Math.abs(r.sum - sum), same = r.date ? diff < 0.015 && dayDistance_(r.date, date) <= 10 : diff <= Math.min(1, sum * 0.02);
      if (same) twins.push({ where: where, no: String(r.no || 'строка ' + r.row), date: String(r.date || ''), supplier: String(r.supplier || ''), what: String(r.what || ''), sum: euro_(r.sum) });
    });
  };
  ledgerFiles_().forEach(file => {
    if (file.title === GENERAL_TITLE) return;
    const spreadsheet = SpreadsheetApp.openById(file.id), title = file.title.slice(LEDGER_PREFIX.length);
    if (file.title === STORE_TITLE) {
      const tools = table_(spreadsheet, 'Мелкий инструмент', TOOL_FIELDS, true);
      if (tools) check('Мелкий инструмент', tools.rows);
      return;
    }
    const expenses = table_(spreadsheet, 'Расходы', EXPENSE_FIELDS, true), buys = table_(spreadsheet, 'За заказчика', CLIENT_BUY_FIELDS, true);
    if (expenses) check(title, expenses.rows);
    if (buys) check(title + ', за заказчика', buys.rows);
  });
  return twins.sort((a, b) => (b.date === date) - (a.date === date) || !!b.date - !!a.date).slice(0, 6);
}
function savePhoto_(entry, name) {
  if (!entry.photo) return '';
  const folder = ledgersFolder_(), found = folder.getFoldersByName(RECEIPTS_FOLDER_NAME);
  const target = found.hasNext() ? found.next() : folder.createFolder(RECEIPTS_FOLDER_NAME);
  const data = Utilities.base64Decode(String(entry.photo).replace(/^data:[^,]*,/, ''));
  return target.createFile(Utilities.newBlob(data, 'image/jpeg', name.replace(/[\\/:*?"<>|]/g, ' ') + '.jpg')).getUrl();
}

function addExpense_(entry) {
  const sum = requireSum_(entry.sum), date = dateSerial_(entry.date);
  if (!String(entry.supplier || '').trim()) fail_('Укажите магазин или подрядчика');
  const place = entry.place || 'expense';
  const spreadsheet = place === 'tool' ? openTitled_(STORE_TITLE) : openObject_(entry.objectId);
  if (place === 'expense') requireSub_(spreadsheet, entry.sub);
  const table = place === 'tool' ? table_(spreadsheet, 'Мелкий инструмент', TOOL_FIELDS)
    : place === 'clientBuy' ? table_(spreadsheet, 'За заказчика', CLIENT_BUY_FIELDS) : table_(spreadsheet, 'Расходы', EXPENSE_FIELDS);
  if (!entry.force) {
    const twins = findReceiptTwins_(entry.date, sum);
    if (twins.length) return { duplicates: twins };
  }
  let no = '';
  if (place === 'expense') {
    // Номер на единицу больше самого большого: удалённые номера второй раз не выдаются, пока они не последние.
    const prefix = (String((table.rows.find(r => /^[A-ZА-Я]+-\d+/.test(String(r.no))) || {}).no || '').match(/^[A-ZА-Я]+-/) || ['E-'])[0];
    const max = table.rows.reduce((m, r) => { const n = String(r.no).match(/^[A-ZА-Я]+-(\d+)/); return n ? Math.max(m, +n[1]) : m; }, 0);
    no = prefix + ('00' + (max + 1)).slice(-Math.max(3, String(max + 1).length));
  } else if (place === 'clientBuy') no = nextNumber_(table.rows);
  const photo = savePhoto_(entry, [no, entry.date, entry.supplier].filter(Boolean).join(' '));
  const row = appendRow_(table, {
    no: no || undefined, date: date, sub: entry.sub, type: entry.type || 'Материалы', supplier: String(entry.supplier).trim(), what: entry.what || '',
    sum: sum, payer: entry.payer || 'Олег', paid: entry.paid === false ? 'нет' : 'да', source: sourceNote_(entry, photo)
  });
  const result = rememberEntry_(entry.id, { ok: true, no: String(no), row: row });
  if (place === 'clientBuy') addUnpaidClientBuy_(spreadsheet, table, row);
  return result;
}
// Правило Олега: покупка за заказчика сразу видна и во вкладке «Доп. расходы неоплаченные», ссылками на «За заказчика».
function addUnpaidClientBuy_(spreadsheet, buys, buyRow) {
  const sheet = spreadsheet.getSheetByName('Доп. расходы неоплаченные');
  if (!sheet) return;
  const values = sheet.getDataRange().getValues(), total = values.findIndex(r => r.indexOf('Итого') >= 0) + 1;
  if (total < 6) return;
  sheet.insertRowBefore(total);
  sheet.getRange(total - 1, 1, 1, 6).copyTo(sheet.getRange(total, 1, 1, 6), { formatOnly: true });
  sheet.getRange(total, 1).setValue(total - 4);
  ['date', 'supplier', 'what', 'sum', 'source'].forEach((key, i) => sheet.getRange(total, i + 2).setFormula("='За заказчика'!" + letter_(buys, key) + buyRow));
  sheet.getRange(total + 1, 5).setFormula('=SUM(E5:E' + total + ')');
}

function addDay_(entry) {
  const date = dateSerial_(entry.date), hours = number_(entry.hours);
  if (!(hours > 0) || hours > 24) fail_('Проверьте часы');
  const general = openTitled_(GENERAL_TITLE), rate = rateOn_(rates_(general), entry.worker, entry.date);
  if (!rate) fail_('У рабочего «' + entry.worker + '» нет ставки на эту дату');
  const spreadsheet = openObject_(entry.objectId), summary = requireSub_(spreadsheet, entry.sub);
  const timesheet = table_(general, 'Табель', TIMESHEET_FIELDS), days = table_(spreadsheet, 'Рабочие', DAY_FIELDS);
  const half = knownEntry_(entry.id);
  if (!entry.force && !half) {
    const same = timesheet.rows.filter(r => r.worker === entry.worker && r.date === entry.date);
    const total = same.reduce((s, r) => s + number_(r.hours), 0) + hours;
    if (same.length && (total > 8 || same.some(r => r.sub === entry.sub)))
      return { duplicates: same.map(r => ({ where: 'Табель', no: 'строка ' + r.row, date: r.date, supplier: r.worker, what: r.sub + ', ' + number_(r.hours) + ' ч', sum: euro_(r.sum) })) };
  }
  // День идёт в две таблицы. Если вторая не записалась, повтор допишет только её.
  if (!half) {
    appendRow_(timesheet, {
      date: date, worker: entry.worker, object: summary.title, sub: entry.sub, hours: hours, rate: rate, what: entry.what || '',
      days: r => '=' + letter_(timesheet, 'hours') + r + '/8', sum: r => '=' + letter_(timesheet, 'days') + r + '*' + letter_(timesheet, 'rate') + r
    });
    rememberEntry_(entry.id, { ok: false, half: true });
  }
  const no = nextNumber_(days.rows);
  const row = appendRow_(days, {
    no: no, date: date, worker: entry.worker, sub: entry.sub, what: entry.what || '', days: hours / 8, rate: rate,
    sum: r => '=' + letter_(days, 'days') + r + '*' + letter_(days, 'rate') + r
  });
  return rememberEntry_(entry.id, { ok: true, no: String(no), row: row, sum: round2_(hours / 8 * rate) });
}
function addPayout_(entry) {
  const sum = requireSum_(entry.sum), date = dateSerial_(entry.date), general = openTitled_(GENERAL_TITLE);
  if (!rates_(general)[entry.worker]) fail_('Рабочего «' + entry.worker + '» нет в списке');
  const table = table_(general, 'Выплаты', PAYOUT_FIELDS);
  if (!entry.force) {
    const same = table.rows.filter(r => r.worker === entry.worker && r.date && dayDistance_(r.date, entry.date) <= 3 && Math.abs(number_(r.sum) - sum) < 0.015);
    if (same.length) return { duplicates: same.map(r => ({ where: 'Выплаты', no: 'строка ' + r.row, date: r.date, supplier: r.worker, what: String(r.period || ''), sum: euro_(r.sum) })) };
  }
  const row = appendRow_(table, { date: date, worker: entry.worker, sum: sum, period: entry.period || '', signed: entry.signed ? 'да' : 'нет' });
  return rememberEntry_(entry.id, { ok: true, no: '', row: row });
}
function addIncome_(entry) {
  const sum = requireSum_(entry.sum), date = dateSerial_(entry.date), spreadsheet = openObject_(entry.objectId);
  const advance = readSummary_(spreadsheet).tiles.some(t => t.label === ADVANCE_SUB);
  requireSub_(spreadsheet, entry.sub, advance ? [ADVANCE_SUB] : []);
  const table = table_(spreadsheet, 'Поступления', INCOME_FIELDS);
  if (!entry.force) {
    const same = table.rows.filter(r => Math.abs(number_(r.sum) - sum) < 0.015 && (!r.date || dayDistance_(r.date, entry.date) <= 10));
    if (same.length) return { duplicates: same.map(r => ({ where: 'Поступления', no: '№ ' + r.no, date: r.date, supplier: String(r.from), what: r.sub + ', ' + r.what, sum: euro_(r.sum) })) };
  }
  const no = nextNumber_(table.rows);
  const row = appendRow_(table, { no: no, date: date, sub: entry.sub, from: entry.from || 'Заказчик', what: entry.what || 'платёж', sum: sum, source: sourceNote_(entry) });
  return rememberEntry_(entry.id, { ok: true, no: String(no), row: row });
}

const WORK_STATUSES = ['Не начато', 'В работе', 'Выполнено', 'Отменено', 'Проверить'];
function workCells_(table, entry) {
  const cells = {};
  if (entry.status !== undefined) { if (WORK_STATUSES.indexOf(entry.status) < 0) fail_('Неизвестный статус'); cells.status = entry.status; }
  if (entry.done !== undefined) { const done = number_(entry.done); if (done < 0 || done > 1) fail_('Готовность от 0 до 100%'); cells.done = done; }
  if (entry.name !== undefined) cells.name = String(entry.name).trim();
  if (entry.unit !== undefined) cells.unit = entry.unit;
  if (entry.qty !== undefined) cells.qty = number_(entry.qty);
  if (entry.price !== undefined) cells.price = number_(entry.price);
  if (cells.qty !== undefined || cells.price !== undefined) cells.sum = r => '=' + letter_(table, 'qty') + r + '*' + letter_(table, 'price') + r;
  return cells;
}
function addWork_(entry) {
  const spreadsheet = openObject_(entry.objectId);
  requireSub_(spreadsheet, entry.sub);
  if (!String(entry.name || '').trim()) fail_('Напишите, какая работа');
  const table = table_(spreadsheet, 'Работы', WORK_FIELDS), no = nextNumber_(table.rows);
  const same = table.rows.filter(r => r.sub === entry.sub && String(r.name).trim().toLowerCase() === String(entry.name).trim().toLowerCase());
  if (same.length && !entry.force) return { duplicates: same.map(r => ({ where: 'Работы', no: '№ ' + r.no, date: '', supplier: r.sub, what: String(r.name), sum: euro_(r.sum) })) };
  const sum = letter_(table, 'sum'), done = letter_(table, 'done');
  const row = appendRow_(table, Object.assign({ no: no, sub: entry.sub, doneSum: r => '=IF(' + sum + r + '="",0,' + sum + r + '*' + done + r + ')' }, workCells_(table, entry)));
  return rememberEntry_(entry.id, { ok: true, no: String(no), row: row });
}
// Меняем только присланные ячейки. Строку находим по номеру и названию: пока телефон был без связи, таблицу могли отсортировать.
function updateWork_(entry) {
  const spreadsheet = openObject_(entry.objectId), table = table_(spreadsheet, 'Работы', WORK_FIELDS);
  const found = table.rows.filter(r => String(r.no) === String(entry.no) && String(r.name) === String(entry.was));
  if (found.length !== 1) fail_('Работа № ' + entry.no + ' изменилась в таблице. Обновите объект и повторите');
  requireSub_(spreadsheet, found[0].sub);
  setCells_(table, found[0].row, workCells_(table, entry));
  return rememberEntry_(entry.id, { ok: true, no: String(entry.no), row: found[0].row });
}
function setPaid_(entry) {
  const table = table_(openObject_(entry.objectId), 'Расходы', EXPENSE_FIELDS);
  const found = table.rows.filter(r => String(r.no) === String(entry.no) && Math.abs(number_(r.sum) - number_(entry.sum)) < 0.015);
  if (found.length !== 1) fail_('Чек ' + entry.no + ' изменился в таблице. Обновите объект и повторите');
  setCells_(table, found[0].row, { paid: 'да' });
  return rememberEntry_(entry.id, { ok: true, no: String(entry.no), row: found[0].row });
}

// Запустите один раз из редактора после обновления: Google спросит доступ к Диску, в журнале появится список найденных таблиц.
function checkLedgers() {
  // Google выбирает права по тексту кода. Эта строка нужна, чтобы он дал право сохранять фото чеков: DriveApp.createFile(blob)
  const files = ledgerFiles_();
  console.log('Папка: ' + ledgersFolder_().getName() + '. Таблицы: ' + files.map(f => f.title).join(', '));
  return files.length;
}
