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
// Чтение учёта идёт без очереди: иначе экраны ждут друг друга и чужую запись.
function doPost(e) {
  const request = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  return LEDGER_READS.indexOf(request.action) >= 0 ? handlePost_(e) : handle_(e, handlePost_);
}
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
  if (!authorized_(request.token)) return json_({ error: 'Unauthorized' }, request.callback);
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
  if (!authorized_(request.token)) return json_({ error: 'Unauthorized' });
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

// Отказ возвращается ответом, а не падением: иначе приложение не отличит неверный код от плохой связи.
function authorized_(token) {
  const expected = PropertiesService.getScriptProperties().getProperty('SYNC_TOKEN');
  return !!expected && token === expected;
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
  check: () => ({ ok: true }), ledgers: readLedgers_, ledger: readLedger_, people: readPeople_,
  addExpense: addExpense_, addDay: addDay_, addPayout: addPayout_, addIncome: addIncome_,
  addWork: addWork_, updateWork: updateWork_, setPaid: setPaid_,
  saveEstimate: saveEstimate_, approveEstimate: approveEstimate_, reopenEstimate: reopenEstimate_, addObject: addObject_,
  addPlan: addPlan_, cancelPlan: cancelPlan_, markWork: markWork_, addBuy: addBuy_, markBuy: markBuy_,
  saveStages: saveStages_, markStage: markStage_, addIdea: addIdea_, updateIdea: updateIdea_
};
const LEDGER_READS = ['check', 'ledgers', 'ledger', 'people'];
const SUMMARY_FIELDS = {
  'Подобъект': 'name', 'Статус': 'status', 'Смета, €': 'estimate', 'Черновик сметы, €': 'draft', 'Получено, €': 'received',
  'Заказчик должен, €': 'due', 'Рабочие, €': 'labour', 'Подрядчики, €': 'contractors', 'Материалы и прочее, €': 'materials',
  'Весь расход, €': 'cost', 'Прибыль, €': 'profit', 'Доля Олега': 'share', 'Вам, €': 'mine', 'КБ, €': 'kb',
  'С КБ рассчитались': 'kbSettled', 'Вложено ваших, €': 'invested', 'По смете: что есть и чего не хватает': 'note'
};
const WORK_FIELDS = { '№': 'no', 'Подобъект': 'sub', 'Работа': 'name', 'Ед.': 'unit', 'Кол-во': 'qty', 'Цена, €': 'price', 'Сумма, €': 'sum', 'Статус': 'status', 'Готово, %': 'done', 'Выполнено на, €': 'doneSum' };
// Строки этого раздела видит только владелец: в сумму заказчику и в «Работы» они не идут.
// «Далее требуется» заказчик видит под итогом, но в сумму и в «Работы» эти строки тоже не идут.
const COST_SECTION = 'Наши расходы', LATER_SECTION = 'Далее требуется', FEE_NAME = 'Накладные и плановые расходы';
const ESTIMATES_TAB = 'Сметы', ESTIMATE_LINES_TAB = 'Сметы, строки';
const ESTIMATE_FIELDS = { 'ID': 'id', 'Подобъект': 'sub', 'Смета': 'title', 'Состояние': 'state', 'Цены в строках': 'basis', 'Наценка': 'markup', 'Заказчику, €': 'total', 'Условия для заказчика': 'terms', 'Примечание': 'note', 'Обновлено': 'updated', 'Расходы внесены полностью': 'costsFull' };
const ESTIMATE_LINE_FIELDS = { 'ID сметы': 'id', 'Раздел': 'section', 'Работа': 'name', 'Ед.': 'unit', 'Кол-во': 'qty', 'Цена, €': 'price', 'Сумма, €': 'sum', 'Примечание': 'note', 'Наша себестоимость, €': 'cost' };
const EXPENSE_FIELDS = { '№ чека': 'no', 'Дата': 'date', 'Подобъект': 'sub', 'Тип': 'type', 'Поставщик': 'supplier', 'За что': 'what', 'Сумма с НДС, €': 'sum', 'Кто платил': 'payer', 'Оплачено': 'paid', 'Откуда': 'source' };
const DAY_FIELDS = { '№': 'no', 'Дата': 'date', 'Рабочий': 'worker', 'Подобъект': 'sub', 'Что делал': 'what', 'Дней': 'days', 'Ставка, €': 'rate', 'Сумма, €': 'sum', 'Этап': 'stage' };
const INCOME_FIELDS = { '№': 'no', 'Дата': 'date', 'Подобъект': 'sub', 'От кого': 'from', 'За что': 'what', 'Сумма, €': 'sum', 'Откуда': 'source' };
const CLIENT_BUY_FIELDS = { '№': 'no', 'Дата': 'date', 'Кому заплатили': 'supplier', 'За что': 'what', 'Заплачено вами, €': 'sum', 'Вернул заказчик, €': 'returned', 'Откуда': 'source' };
const TOOL_FIELDS = { 'Дата': 'date', 'Магазин': 'supplier', 'Что купили': 'what', 'Сумма с НДС, €': 'sum', 'Откуда': 'source' };
const TIMESHEET_FIELDS = { 'Дата': 'date', 'Рабочий': 'worker', 'Объект': 'object', 'Подобъект': 'sub', 'Часов': 'hours', 'Дней': 'days', 'Ставка, €': 'rate', 'Начислено, €': 'sum', 'Что делал': 'what' };
// План дней лежит отдельно от «Табеля» и в расходы не идёт, пока день не отработан.
const PLAN_TAB = 'План', PLAN_OPEN = 'план';
const PLAN_FIELDS = { 'Дата': 'date', 'Рабочий': 'worker', 'Объект': 'object', 'Подобъект': 'sub', 'Часов': 'hours', 'Что делать': 'what', 'Состояние': 'state', 'ID': 'id', 'Этап': 'stage' };
// Этапы одной работы по порядку. Вкладка «График» в таблицах уже занята планом от руки, её не трогаем. Время этапа считается из дней рабочих, у которых он указан.
const STAGE_TAB = 'Этапы работ', STAGE_STATES = ['не начат', 'идёт', 'готово'], STAGE_DROPPED = 'убран';
const STAGE_FIELDS = { 'Подобъект': 'sub', 'Порядок': 'order', 'Этап': 'name', 'Состояние': 'state', 'Начало': 'start', 'Конец': 'end', 'ID': 'id' };
// «В планах»: о работе знают, но срок, исполнитель и способ не решены. В «Работы» и отчёт заказчику она не попадает.
const IDEA_TAB = 'В планах', IDEA_OPEN = 'в планах', IDEA_PLACED = 'поставлена в работу', IDEA_DROPPED = 'убрана';
const IDEA_FIELDS = { 'Записано': 'date', 'Что сделать': 'what', 'Подобъект': 'sub', 'Обсуждено до конца': 'agreed', 'Кто знает, с кем обсудить': 'who', 'Заметка': 'note', 'Состояние': 'state', 'ID': 'id' };
// Срочная работа это та же строка «Работ», у которой заполнен срок. Столбцы появятся, когда срок поставят первый раз.
const URGENT_FIELDS = { 'Конец': 'end', 'Срочно до': 'due', 'Кто делает': 'who', 'Перенесено, раз': 'moves', 'Почему перенесли': 'why' };
// Срочные закупки и личные дела владельца. В работы объекта и в отчёт заказчику они не попадают, в расходы идёт только чек.
const BUY_TAB = 'Срочное', BUY_KINDS = ['закупка', 'дело'], BUY_OPEN = 'открыто', BUY_DONE = 'сделано', BUY_DROPPED = 'отменено';
const BUY_FIELDS = { 'Срок': 'due', 'Вид': 'type', 'Что': 'what', 'Кол-во': 'qty', 'Объект': 'object', 'Подобъект': 'sub', 'Примерно, €': 'approx', 'Заметка': 'note', 'Состояние': 'state', 'Сделано': 'end', 'Чек': 'receipt', 'Перенесено, раз': 'moves', 'Почему перенесли': 'why', 'ID': 'id' };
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
  const store = PropertiesService.getScriptProperties();
  forgetOldEntries_(store);
  store.setProperty('LEDGER_' + id, JSON.stringify(Object.assign({ at: Date.now() }, result)));
  return result;
}
// Место под свойства скрипта ограничено. Помним последние записи, самые старые убираем понемногу, чтобы запись не затягивалась.
const ENTRIES_KEPT = 1500, ENTRIES_DROPPED_AT_ONCE = 10;
function forgetOldEntries_(store) {
  const all = store.getProperties(), keys = Object.keys(all).filter(k => k.indexOf('LEDGER_') === 0);
  if (keys.length < ENTRIES_KEPT) return;
  const age = k => { try { return Number(JSON.parse(all[k]).at) || 0; } catch (e) { return 0; } };
  keys.map(k => ({ key: k, at: age(k) })).sort((a, b) => a.at - b.at)
    .slice(0, Math.min(ENTRIES_DROPPED_AT_ONCE, keys.length - ENTRIES_KEPT + 1)).forEach(old => store.deleteProperty(old.key));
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
// Список таблиц папки помним 10 минут: Диск перечисляет её дольше, чем открывается сама таблица.
const FILES_CACHE_SECONDS = 600;
function filesCacheKey_() { return 'ledger-files:' + (PropertiesService.getScriptProperties().getProperty('LEDGERS_FOLDER_ID') || LEDGERS_FOLDER_NAME); }
function ledgerFiles_(fresh) {
  const cache = CacheService.getScriptCache(), key = filesCacheKey_(), saved = fresh ? null : cache.get(key);
  if (saved) return JSON.parse(saved);
  const files = listLedgerFiles_();
  cache.put(key, JSON.stringify(files), FILES_CACHE_SECONDS);
  return files;
}
function listLedgerFiles_() {
  const files = [], list = ledgersFolder_().getFilesByType(MimeType.GOOGLE_SHEETS);
  while (list.hasNext()) {
    const file = list.next(), title = file.getName();
    if (title.indexOf(LEDGER_PREFIX) === 0) files.push({ id: file.getId(), title: title });
  }
  return files.sort((a, b) => a.title.localeCompare(b.title));
}
function objectFiles_(fresh) { return ledgerFiles_(fresh).filter(f => f.title !== GENERAL_TITLE && f.title !== STORE_TITLE); }
function openTitled_(title) {
  const same = f => f.title === title, file = ledgerFiles_().find(same) || ledgerFiles_(true).find(same);
  if (!file) fail_('В папке учёта нет таблицы «' + title + '»');
  return SpreadsheetApp.openById(file.id);
}
// Открываем только таблицы из папки учёта, чужой ID не примем.
function openObject_(id) {
  const same = f => f.id === String(id), file = objectFiles_().find(same) || objectFiles_(true).find(same);
  if (!file) fail_('Объект не найден в папке учёта');
  return SpreadsheetApp.openById(file.id);
}

// Одни и те же дни повторяются сотнями, а каждый вызов Utilities идёт к Google отдельно.
const isoDays_ = {};
function isoDate_(value, zone) {
  if (value instanceof Date) {
    const key = value.getTime() + zone;
    return isoDays_[key] || (isoDays_[key] = Utilities.formatDate(value, zone, 'yyyy-MM-dd'));
  }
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
// Много строк одной записью: по ячейке Google пишет слишком долго.
function appendRows_(table, entries) {
  if (!entries.length) return;
  const sheet = table.sheet, first = table.lastRow + 1, width = Math.max.apply(null, Object.keys(table.columns).map(k => table.columns[k])) + 1;
  const missing = first + entries.length - 1 - sheet.getMaxRows();
  if (missing > 0) sheet.insertRowsAfter(sheet.getMaxRows(), missing + 50);
  if (table.lastRow > table.headRow) sheet.getRange(table.lastRow, 1, 1, width).copyTo(sheet.getRange(first, 1, entries.length, width), { formatOnly: true });
  sheet.getRange(first, 1, entries.length, width).setValues(entries.map((entry, i) => {
    const cells = Array(width).fill('');
    Object.keys(entry).forEach(key => {
      if (table.columns[key] === undefined || entry[key] === undefined) return;
      cells[table.columns[key]] = typeof entry[key] === 'function' ? entry[key](first + i) : plain_(entry[key]);
    });
    return cells;
  }));
  table.lastRow += entries.length;
}
function letter_(table, key) { return String.fromCharCode(65 + table.columns[key]); }
function setCells_(table, row, entry) {
  Object.keys(entry).forEach(key => {
    if (table.columns[key] === undefined || entry[key] === undefined) return;
    const cell = table.sheet.getRange(row, table.columns[key] + 1), value = entry[key];
    if (typeof value === 'function') cell.setFormula(value(row));
    else cell.setValue(plain_(value));
    if (['date', 'due', 'start', 'end'].indexOf(key) >= 0) cell.setNumberFormat('dd.MM.yyyy');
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
      try {
        const spreadsheet = SpreadsheetApp.openById(file.id), summary = readSummary_(spreadsheet);
        return Object.assign({ id: file.id, urgent: urgentWorks_(spreadsheet, summary) }, summary);
      }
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
    estimates: readEstimates_(spreadsheet),
    stages: rows(STAGE_TAB, STAGE_FIELDS, true).filter(r => r.state !== STAGE_DROPPED).sort((a, b) => number_(a.order) - number_(b.order)),
    ideas: rows(IDEA_TAB, IDEA_FIELDS, true).filter(r => r.state === IDEA_OPEN),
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
    payouts: table_(general, 'Выплаты', PAYOUT_FIELDS).rows,
    plans: openPlans_(table_(general, PLAN_TAB, PLAN_FIELDS, true)),
    buys: openBuys_(table_(general, BUY_TAB, BUY_FIELDS, true))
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
  if (entry.buyId) receiptForBuy_(entry.buyId, no || 'внесён');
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
  const timesheet = table_(general, 'Табель', TIMESHEET_FIELDS), days = entry.stage ? widerTable_(spreadsheet, 'Рабочие', DAY_FIELDS, ['Этап']) : table_(spreadsheet, 'Рабочие', DAY_FIELDS);
  const half = knownEntry_(entry.id);
  if (!entry.force && !half) {
    const same = timesheet.rows.filter(r => r.worker === entry.worker && r.date === entry.date);
    const total = same.reduce((s, r) => s + number_(r.hours), 0) + hours;
    if (same.length && (total > 8 || same.some(r => r.sub === entry.sub)))
      return { duplicates: same.map(r => ({ where: 'Табель', no: 'строка ' + r.row, date: r.date, supplier: r.worker, what: r.sub + ', ' + number_(r.hours) + ' ч', sum: euro_(r.sum) })) };
  }
  // День идёт в две таблицы. Если вторая не записалась, повтор допишет только её.
  if (!half) {
    if (entry.planId) closePlan_(general, entry.planId, 'отработан');
    appendRow_(timesheet, {
      date: date, worker: entry.worker, object: summary.title, sub: entry.sub, hours: hours, rate: rate, what: entry.what || '',
      days: r => '=' + letter_(timesheet, 'hours') + r + '/8', sum: r => '=' + letter_(timesheet, 'days') + r + '*' + letter_(timesheet, 'rate') + r
    });
    rememberEntry_(entry.id, { ok: false, half: true });
  }
  const no = nextNumber_(days.rows);
  const row = appendRow_(days, {
    no: no, date: date, worker: entry.worker, sub: entry.sub, what: entry.what || '', days: hours / 8, rate: rate, stage: entry.stage || '',
    sum: r => '=' + letter_(days, 'days') + r + '*' + letter_(days, 'rate') + r
  });
  return rememberEntry_(entry.id, { ok: true, no: String(no), row: row, sum: round2_(hours / 8 * rate) });
}
// Вкладка, которую ERP заводит сама при первой записи.
function ownTab_(spreadsheet, name, fields) {
  if (!spreadsheet.getSheetByName(name)) {
    const sheet = spreadsheet.insertSheet(name), headers = Object.keys(fields);
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  return table_(spreadsheet, name, fields);
}
function openPlans_(table) { return table ? table.rows.filter(r => r.state === PLAN_OPEN) : []; }
function closePlan_(general, id, state) {
  const table = table_(general, PLAN_TAB, PLAN_FIELDS, true), plan = openPlans_(table).find(r => r.id === id);
  if (plan) setCells_(table, plan.row, { state: state });
  return plan;
}
function addPlan_(entry) {
  const date = dateSerial_(entry.date), hours = number_(entry.hours);
  if (!(hours > 0) || hours > 24) fail_('Проверьте часы');
  const general = openTitled_(GENERAL_TITLE);
  if (!rateOn_(rates_(general), entry.worker, entry.date)) fail_('У рабочего «' + entry.worker + '» нет ставки на эту дату');
  const summary = requireSub_(openObject_(entry.objectId), entry.sub);
  let table = ownTab_(general, PLAN_TAB, PLAN_FIELDS);
  if (entry.stage) table = widerTable_(general, PLAN_TAB, PLAN_FIELDS, ['Этап']);
  if (!entry.force) {
    const same = openPlans_(table).filter(r => r.worker === entry.worker && r.date === entry.date);
    const total = same.reduce((s, r) => s + number_(r.hours), 0) + hours;
    if (same.length && (total > 8 || same.some(r => r.sub === entry.sub)))
      return { duplicates: same.map(r => ({ where: PLAN_TAB, no: 'строка ' + r.row, date: r.date, supplier: r.worker, what: r.sub + ', ' + number_(r.hours) + ' ч', sum: 0 })) };
  }
  const row = appendRow_(table, { date: date, worker: entry.worker, object: summary.title, sub: entry.sub, hours: hours, what: entry.what || '', state: PLAN_OPEN, id: entry.id, stage: entry.stage || '' });
  return rememberEntry_(entry.id, { ok: true, no: '', row: row });
}
function cancelPlan_(entry) {
  closePlan_(openTitled_(GENERAL_TITLE), entry.planId, 'отменён');
  return rememberEntry_(entry.id, { ok: true, no: '' });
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
  if (entry.due) cells.due = dateSerial_(entry.due);
  if (entry.who !== undefined) cells.who = String(entry.who).trim();
  if (cells.qty !== undefined || cells.price !== undefined) cells.sum = r => '=' + letter_(table, 'qty') + r + '*' + letter_(table, 'price') + r;
  return cells;
}
function addWork_(entry) {
  const spreadsheet = openObject_(entry.objectId);
  requireSub_(spreadsheet, entry.sub);
  if (!String(entry.name || '').trim()) fail_('Напишите, какая работа');
  const table = entry.due || entry.who ? urgentTable_(spreadsheet) : table_(spreadsheet, 'Работы', WORK_FIELDS), no = nextNumber_(table.rows);
  const same = table.rows.filter(r => r.sub === entry.sub && String(r.name).trim().toLowerCase() === String(entry.name).trim().toLowerCase());
  if (same.length && !entry.force) return { duplicates: same.map(r => ({ where: 'Работы', no: '№ ' + r.no, date: '', supplier: r.sub, what: String(r.name), sum: euro_(r.sum) })) };
  const sum = letter_(table, 'sum'), done = letter_(table, 'done');
  const row = appendRow_(table, Object.assign({ no: no, sub: entry.sub, doneSum: r => '=IF(' + sum + r + '="",0,' + sum + r + '*' + done + r + ')' }, workCells_(table, entry)));
  if (entry.ideaId) placeIdea_(spreadsheet, entry.ideaId);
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

/* ---------- срочные работы и закупки ---------- */
function urgentTable_(spreadsheet) { return widerTable_(spreadsheet, 'Работы', Object.assign({}, WORK_FIELDS, URGENT_FIELDS), Object.keys(URGENT_FIELDS)); }
// Недостающие столбцы дописываем справа: прежние столбцы и формулы остаются на местах.
function widerTable_(spreadsheet, name, fields, titles) {
  const table = table_(spreadsheet, name, fields), missing = titles.filter(t => table.columns[fields[t]] === undefined);
  if (!missing.length) return table;
  const sheet = table.sheet, first = sheet.getLastColumn() + 1, extra = first + missing.length - 1 - sheet.getMaxColumns();
  if (extra > 0) sheet.insertColumnsAfter(sheet.getMaxColumns(), extra);
  sheet.getRange(table.headRow, 1).copyTo(sheet.getRange(table.headRow, first, 1, missing.length), { formatOnly: true });
  sheet.getRange(table.headRow, first, 1, missing.length).setValues([missing]);
  return table_(spreadsheet, name, fields);
}
// Сделанное отдаём ещё сутки: до конца дня отметку можно вернуть.
function lately_() { return Utilities.formatDate(new Date(Date.now() - 86400000), Session.getScriptTimeZone(), 'yyyy-MM-dd'); }
function urgentWorks_(spreadsheet, summary) {
  const table = table_(spreadsheet, 'Работы', Object.assign({}, WORK_FIELDS, URGENT_FIELDS), true), since = lately_();
  if (!table || table.columns.due === undefined) return [];
  const closed = summary.subs.filter(s => s.status === 'закрыто').map(s => s.name);
  return table.rows.filter(r => r.due && r.status !== 'Отменено' && closed.indexOf(r.sub) < 0 && (r.status !== 'Выполнено' || String(r.end) >= since))
    .map(r => ({ no: r.no, sub: r.sub, name: r.name, status: r.status, done: r.done, end: r.end, due: r.due, who: r.who, moves: r.moves, why: r.why }));
}
function moveCells_(row, entry) {
  const cells = { due: dateSerial_(entry.due), moves: number_(row.moves) + 1 };
  if (String(entry.why || '').trim()) cells.why = String(entry.why).trim();
  return cells;
}
// Денег и дней рабочих отметка не касается. Работу находим по номеру и названию, как в updateWork_.
function markWork_(entry) {
  const spreadsheet = openObject_(entry.objectId), table = urgentTable_(spreadsheet);
  const found = table.rows.filter(r => String(r.no) === String(entry.no) && String(r.name) === String(entry.was));
  if (found.length !== 1) fail_('Работа № ' + entry.no + ' изменилась в таблице. Обновите главную и повторите');
  const row = found[0], sub = readSummary_(spreadsheet).subs.find(s => s.name === row.sub);
  if (sub && sub.status === 'закрыто') fail_('«' + row.sub + '» закрыт. Откройте его на «Сводке», если нужно дописать');
  const cells = {
    set: () => workCells_(table, { due: entry.due, who: entry.who }),
    done: () => ({ status: 'Выполнено', done: 1, end: dateSerial_(entry.today) }),
    undo: () => Object.assign(workCells_(table, { status: entry.status }), { done: typeof entry.done === 'number' ? entry.done : '', end: '' }),
    move: () => moveCells_(row, entry),
    drop: () => ({ due: '' })
  }[entry.act];
  if (!cells) fail_('Неизвестная отметка, обновите приложение');
  setCells_(table, row.row, cells());
  return rememberEntry_(entry.id, { ok: true, no: String(entry.no), row: row.row });
}
function openBuys_(table) {
  const since = lately_();
  return table ? table.rows.filter(r => r.state === BUY_OPEN || r.state === BUY_DONE && String(r.end) >= since) : [];
}
function addBuy_(entry) {
  const type = entry.type || BUY_KINDS[0];
  if (BUY_KINDS.indexOf(type) < 0) fail_('Неизвестный вид, обновите приложение');
  if (!String(entry.what || '').trim()) fail_('Напишите, что нужно сделать или купить');
  const due = dateSerial_(entry.due), spreadsheet = openObject_(entry.objectId), summary = entry.sub ? requireSub_(spreadsheet, entry.sub) : readSummary_(spreadsheet), table = ownTab_(openTitled_(GENERAL_TITLE), BUY_TAB, BUY_FIELDS);
  const what = String(entry.what).trim(), same = table.rows.filter(r => r.state === BUY_OPEN && r.type === type && r.object === summary.title && String(r.what).trim().toLowerCase() === what.toLowerCase());
  if (same.length && !entry.force) return { duplicates: same.map(r => ({ where: BUY_TAB, no: 'строка ' + r.row, date: r.due, supplier: r.sub, what: r.what + (r.qty ? ', ' + r.qty : ''), sum: number_(r.approx) })) };
  const row = appendRow_(table, {
    due: due, type: type, what: what, qty: String(entry.qty || '').trim(), object: summary.title, sub: entry.sub || '', approx: number_(entry.approx) || '',
    note: String(entry.note || '').trim(), state: BUY_OPEN, id: entry.id
  });
  return rememberEntry_(entry.id, { ok: true, no: '', row: row });
}
function buyRow_(id) {
  const table = table_(openTitled_(GENERAL_TITLE), BUY_TAB, BUY_FIELDS), row = table.rows.find(r => r.id === id);
  if (!row) fail_('Этой записи нет в таблице. Обновите главную');
  return { table: table, row: row };
}
function markBuy_(entry) {
  const found = buyRow_(entry.buyId);
  const cells = {
    done: () => ({ state: BUY_DONE, end: dateSerial_(entry.today) }),
    undo: () => ({ state: BUY_OPEN, end: '' }),
    move: () => moveCells_(found.row, entry),
    drop: () => ({ state: BUY_DROPPED })
  }[entry.act];
  if (!cells) fail_('Неизвестная отметка, обновите приложение');
  setCells_(found.table, found.row.row, cells());
  return rememberEntry_(entry.id, { ok: true, no: '', row: found.row.row });
}
// Чек уже внесён, поэтому пропавшая строка закупки его не отменяет.
function receiptForBuy_(id, no) {
  const table = table_(openTitled_(GENERAL_TITLE), BUY_TAB, BUY_FIELDS, true), row = table && table.rows.find(r => r.id === id);
  if (row) setCells_(table, row.row, { receipt: String(no) });
}
/* ---------- график работы и планы ---------- */
// Присылают весь список этапов работы по порядку. Старые строки узнаём по ID, лишние помечаем убранными.
function saveStages_(entry) {
  const spreadsheet = openObject_(entry.objectId), names = (entry.stages || []).map(s => String(s.name || '').trim());
  requireSub_(spreadsheet, entry.sub);
  if (names.some(n => !n)) fail_('У этапа нет названия');
  if (new Set(names.map(n => n.toLowerCase())).size < names.length) fail_('Два этапа называются одинаково');
  const table = ownTab_(spreadsheet, STAGE_TAB, STAGE_FIELDS), mine = table.rows.filter(r => r.sub === entry.sub && r.state !== STAGE_DROPPED), renamed = {}, kept = {}, fresh = [];
  entry.stages.forEach((s, i) => {
    const row = s.id && mine.find(r => r.id === s.id), order = i + 1;
    if (!row) return fresh.push({ sub: entry.sub, order: order, name: names[i], state: STAGE_STATES[0], id: entry.id + '-' + order });
    kept[row.id] = true;
    if (row.name !== names[i]) renamed[row.name] = names[i];
    if (row.name !== names[i] || number_(row.order) !== order) setCells_(table, row.row, { name: names[i], order: order });
  });
  mine.filter(r => !kept[r.id]).forEach(r => setCells_(table, r.row, { state: STAGE_DROPPED }));
  fresh.forEach(row => appendRow_(table, row));
  if (Object.keys(renamed).length) {
    const days = table_(spreadsheet, 'Рабочие', DAY_FIELDS);
    if (days.columns.stage !== undefined) days.rows.filter(r => r.sub === entry.sub && renamed[r.stage]).forEach(r => setCells_(days, r.row, { stage: renamed[r.stage] }));
  }
  if (entry.ideaId) placeIdea_(spreadsheet, entry.ideaId);
  return rememberEntry_(entry.id, { ok: true, no: '' });
}
function markStage_(entry) {
  const table = table_(openObject_(entry.objectId), STAGE_TAB, STAGE_FIELDS), row = table.rows.find(r => r.id === entry.stageId && r.state !== STAGE_DROPPED);
  if (!row) fail_('Этого этапа уже нет. Обновите работу');
  if (STAGE_STATES.indexOf(entry.state) < 0) fail_('Неизвестное состояние этапа, обновите приложение');
  if (entry.start && entry.end && entry.end < entry.start) fail_('Конец этапа раньше начала');
  setCells_(table, row.row, { state: entry.state, start: entry.start ? dateSerial_(entry.start) : '', end: entry.end ? dateSerial_(entry.end) : '' });
  return rememberEntry_(entry.id, { ok: true, no: '', row: row.row });
}
function ideaCells_(entry) {
  if (!String(entry.what || '').trim()) fail_('Напишите, что нужно сделать');
  return { what: String(entry.what).trim(), sub: entry.sub || '', agreed: entry.agreed ? 'да' : 'нет', who: String(entry.who || '').trim(), note: String(entry.note || '').trim() };
}
function addIdea_(entry) {
  const spreadsheet = openObject_(entry.objectId), cells = ideaCells_(entry);
  if (entry.sub) requireSub_(spreadsheet, entry.sub);
  const table = ownTab_(spreadsheet, IDEA_TAB, IDEA_FIELDS), same = table.rows.filter(r => r.state === IDEA_OPEN && String(r.what).trim().toLowerCase() === cells.what.toLowerCase());
  if (same.length && !entry.force) return { duplicates: same.map(r => ({ where: IDEA_TAB, no: 'строка ' + r.row, date: r.date, supplier: r.sub, what: r.what, sum: 0 })) };
  const row = appendRow_(table, Object.assign({ date: dateSerial_(entry.today), state: IDEA_OPEN, id: entry.id }, cells));
  return rememberEntry_(entry.id, { ok: true, no: '', row: row });
}
function updateIdea_(entry) {
  const spreadsheet = openObject_(entry.objectId), table = table_(spreadsheet, IDEA_TAB, IDEA_FIELDS), row = table.rows.find(r => r.id === entry.ideaId && r.state === IDEA_OPEN);
  if (!row) fail_('Этой записи уже нет «В планах». Обновите страницу');
  if (!entry.drop && entry.sub && entry.sub !== row.sub) requireSub_(spreadsheet, entry.sub);
  setCells_(table, row.row, entry.drop ? { state: IDEA_DROPPED } : ideaCells_(entry));
  return rememberEntry_(entry.id, { ok: true, no: '', row: row.row });
}
// Работа уже записана, поэтому пропавшая строка плана её не отменяет.
function placeIdea_(spreadsheet, id) {
  const table = table_(spreadsheet, IDEA_TAB, IDEA_FIELDS, true), row = table && table.rows.find(r => r.id === id);
  if (row) setCells_(table, row.row, { state: IDEA_PLACED });
}
function setPaid_(entry) {
  const table = table_(openObject_(entry.objectId), 'Расходы', EXPENSE_FIELDS);
  const found = table.rows.filter(r => String(r.no) === String(entry.no) && Math.abs(number_(r.sum) - number_(entry.sum)) < 0.015);
  if (found.length !== 1) fail_('Чек ' + entry.no + ' изменился в таблице. Обновите объект и повторите');
  setCells_(table, found[0].row, { paid: 'да' });
  return rememberEntry_(entry.id, { ok: true, no: String(entry.no), row: found[0].row });
}

/* ---------- сметы ----------
 * Черновики живут на вкладках «Сметы» и «Сметы, строки» таблицы объекта и в деньги объекта не входят.
 * После утверждения строки переходят в «Работы», оттуда сумма сама попадает в «Смету» на «Сводке».
 */
const ESTIMATE_STATES = ['черновик', 'отправлена', 'отменена'], BASIS_CLIENT = 'цена заказчику', BASIS_COST = 'себестоимость';
function readEstimates_(spreadsheet) {
  const heads = table_(spreadsheet, ESTIMATES_TAB, ESTIMATE_FIELDS, true), lines = table_(spreadsheet, ESTIMATE_LINES_TAB, ESTIMATE_LINE_FIELDS, true);
  return heads ? heads.rows.map(h => Object.assign({}, h, { lines: lines ? lines.rows.filter(l => l.id === h.id) : [] })) : [];
}
function estimateTable_(spreadsheet, name, fields) {
  ensureEstimateSheet_(spreadsheet, name, Object.keys(fields));
  return widerTable_(spreadsheet, name, fields, Object.keys(fields));
}
function summaryPlace_(spreadsheet) {
  const sheet = spreadsheet.getSheetByName('Сводка'), values = sheet.getDataRange().getValues();
  const head = values.findIndex(row => row[0] === 'Подобъект'), total = values.findIndex((row, i) => i > head && row[0] === 'Итого');
  if (head < 0 || total < head + 2) fail_('На «Сводке» не нашёл таблицу подобъектов');
  return { sheet: sheet, titles: values[head], total: total + 1, rowOf: sub => values.findIndex((row, i) => i > head && i < total && row[0] === sub) + 1 };
}
function summaryCell_(place, sub, title) {
  const row = place.rowOf(sub), column = place.titles.indexOf(title) + 1;
  return row && column ? place.sheet.getRange(row, column) : null;
}
// Новая работа на «Сводке». Строку вставляем внутрь таблицы, перед последней: так итоги сами захватывают её.
function addSub_(spreadsheet, name) {
  const place = summaryPlace_(spreadsheet), sheet = place.sheet, row = place.total - 1, width = place.titles.length;
  sheet.insertRowBefore(row);
  sheet.getRange(row + 1, 1, 1, width).copyTo(sheet.getRange(row, 1, 1, width));
  const formulas = sheet.getRange(row, 1, 1, width).getFormulas()[0], fixed = { 'Подобъект': plain_(name), 'Статус': 'предложение', 'С КБ рассчитались': 'нет' };
  place.titles.forEach((title, i) => {
    if (formulas[i] || title === 'Доля Олега') return;
    sheet.getRange(row, i + 1).setValue(fixed[title] || '');
  });
  SpreadsheetApp.flush();
}
// На «Сводке» черновая сумма первой неутверждённой сметы работы.
function showDraft_(spreadsheet, sub) {
  SpreadsheetApp.flush();
  const draft = readEstimates_(spreadsheet).find(e => e.sub === sub && (e.state === 'черновик' || e.state === 'отправлена'));
  const cell = summaryCell_(summaryPlace_(spreadsheet), sub, 'Черновик сметы, €');
  if (cell) cell.setValue(draft && number_(draft.total) ? round2_(draft.total) : '');
}
function saveEstimate_(entry) {
  const e = entry.estimate || {}, lines = e.lines || [], sub = String(e.sub || '').trim(), spreadsheet = openObject_(entry.objectId);
  if (!e.id || !sub) fail_('У сметы нет номера или работы');
  if (ESTIMATE_STATES.indexOf(e.state) < 0) fail_('Неизвестное состояние сметы');
  if ([BASIS_CLIENT, BASIS_COST].indexOf(e.basis) < 0) fail_('Не указано, какие цены в смете');
  if (lines.length > 500 || lines.some(l => !String(l.name || '').trim())) fail_('В смете есть строка без названия');
  const markup = number_(e.markup);
  if (markup < 0 || markup > 5) fail_('Проверьте наценку');
  let heads = table_(spreadsheet, ESTIMATES_TAB, ESTIMATE_FIELDS, true);
  const known = heads && heads.rows.find(r => r.id === e.id);
  if (known && known.state === 'утверждена') fail_('Смета уже утверждена. Меняйте цены в самой работе');
  if (entry.newSub && !readSummary_(spreadsheet).subs.some(s => s.name.toLowerCase() === sub.toLowerCase())) addSub_(spreadsheet, sub);
  requireSub_(spreadsheet, sub);
  heads = estimateTable_(spreadsheet, ESTIMATES_TAB, ESTIMATE_FIELDS);
  const table = estimateTable_(spreadsheet, ESTIMATE_LINES_TAB, ESTIMATE_LINE_FIELDS), old = table.rows.filter(r => r.id === e.id).map(r => r.row);
  const has = v => v !== '' && v !== null && v !== undefined, qty = letter_(table, 'qty'), price = letter_(table, 'price');
  // Сначала новые строки, потом удаляем прежние: при обрыве связи повтор уберёт лишнее, а смета не пропадёт.
  appendRows_(table, lines.map(l => ({
    id: e.id, section: l.section || '', name: String(l.name).trim(), unit: l.unit || '', qty: has(l.qty) ? number_(l.qty) : '', price: has(l.price) ? number_(l.price) : '',
    sum: r => '=IF(OR(' + qty + r + '="",' + price + r + '=""),"",' + qty + r + '*' + price + r + ')', note: l.note || '', cost: has(l.cost) ? number_(l.cost) : ''
  })));
  dropRows_(table, old);
  const columnOf = key => letter_(table, key), range = key => "'" + ESTIMATE_LINES_TAB + "'!$" + columnOf(key) + ':$' + columnOf(key);
  const cells = {
    id: e.id, sub: sub, title: e.title || sub, state: e.state, basis: e.basis, markup: markup, terms: e.terms || '', note: e.note || '', updated: new Date().toISOString(),
    costsFull: e.costsFull === undefined ? undefined : e.costsFull === 'да' ? 'да' : '',
    total: r => '=SUMIFS(' + range('sum') + ',' + range('id') + ',' + letter_(heads, 'id') + r + ',' + range('section') + ',"<>' + COST_SECTION + '",' + range('section') + ',"<>' + LATER_SECTION + '")*(1+' + letter_(heads, 'markup') + r + ')'
  };
  if (known) setCells_(heads, known.row, cells); else appendRow_(heads, cells);
  showDraft_(spreadsheet, sub);
  SpreadsheetApp.flush();
  return { ok: true, no: e.id };
}
// Номера строк по возрастанию; удаляем снизу, соседние вместе.
function dropRows_(table, rows) {
  for (let end = rows.length - 1; end >= 0;) {
    let start = end;
    while (start > 0 && rows[start - 1] === rows[start] - 1) start--;
    table.sheet.deleteRows(rows[start], end - start + 1);
    end = start - 1;
  }
}
// Утверждённую смету можно вернуть в черновики: её строки уходят из «Работ», остальные работы не трогаем.
function reopenEstimate_(entry) {
  const spreadsheet = openObject_(entry.objectId), found = readEstimates_(spreadsheet).find(e => e.id === entry.estimateId);
  if (!found) fail_('Смета не найдена, обновите объект');
  if (found.state !== 'утверждена') return rememberEntry_(entry.id, { ok: true, no: found.id });
  const table = table_(spreadsheet, 'Работы', Object.assign({ 'Откуда': 'source' }, WORK_FIELDS));
  dropRows_(table, table.rows.filter(r => r.source === 'смета ' + found.id).map(r => r.row));
  setCells_(table_(spreadsheet, ESTIMATES_TAB, ESTIMATE_FIELDS), found.row, { state: 'черновик', updated: new Date().toISOString() });
  showDraft_(spreadsheet, found.sub);
  return rememberEntry_(entry.id, { ok: true, no: found.id });
}
function approveEstimate_(entry) {
  const spreadsheet = openObject_(entry.objectId), found = readEstimates_(spreadsheet).find(e => e.id === entry.estimateId);
  if (!found) fail_('Смета не найдена, обновите объект');
  if (found.state === 'утверждена') return rememberEntry_(entry.id, { ok: true, no: found.id });
  const lines = found.lines.filter(l => l.section !== COST_SECTION && l.section !== LATER_SECTION), priced = lines.filter(l => typeof l.sum === 'number');
  if (!priced.length) fail_('В смете нет ни одной строки с ценой');
  requireSub_(spreadsheet, found.sub);
  const table = table_(spreadsheet, 'Работы', Object.assign({ 'Откуда': 'source' }, WORK_FIELDS)), mark = 'смета ' + found.id;
  // Повтор после обрыва: строки этой сметы уже перенесены, второй раз не добавляем.
  if (!table.rows.some(r => r.source === mark)) {
    const many = new Set(lines.map(l => l.section)).size > 1, names = lines.map(l => (many && l.section ? l.section + ': ' : '') + l.name);
    const mine = table.rows.filter(r => r.sub === found.sub && r.status !== 'Отменено');
    const twins = mine.filter(r => typeof r.sum === 'number' && names.some(n => n.toLowerCase() === String(r.name).trim().toLowerCase()));
    if (twins.length && !entry.force) return { duplicates: twins.map(r => ({ where: 'Работы', no: '№ ' + r.no, date: '', supplier: r.sub, what: String(r.name), sum: euro_(r.sum) })) };
    // Строки без цены были заглушками: их заменяет смета.
    const blank = mine.filter(r => typeof r.sum !== 'number'), single = blank.length === 1 ? blank[0] : {}, first = nextNumber_(table.rows);
    const sum = letter_(table, 'sum'), done = letter_(table, 'done'), qty = letter_(table, 'qty'), price = letter_(table, 'price');
    const works = lines.map((l, i) => {
      const ok = typeof l.sum === 'number';
      return {
        no: first + i, sub: found.sub, name: names[i], unit: l.unit, qty: l.qty, price: ok ? l.price : '',
        sum: ok ? r => '=' + qty + r + '*' + price + r : '', status: single.status || 'Не начато', done: typeof single.done === 'number' ? single.done : '',
        doneSum: r => '=IF(' + sum + r + '="",0,' + sum + r + '*' + done + r + ')', source: mark
      };
    });
    // Накладные расходы идут отдельной работой: считаются от строк этой сметы над ними, готовность берут от них же.
    const share = number_(found.markup), state = letter_(table, 'status'), doneSum = letter_(table, 'doneSum');
    const above = (column, r) => 'SUMIFS(' + column + (r - lines.length) + ':' + column + (r - 1) + ',' + state + (r - lines.length) + ':' + state + (r - 1) + ',"<>Отменено")';
    if (share) works.push({
      no: first + lines.length, sub: found.sub, name: FEE_NAME + ', ' + String(Math.round(share * 1000) / 10).replace('.', ',') + '%, согласовано с заказчиком', unit: 'компл.', qty: 1,
      price: r => '=ROUND(' + above(sum, r) + '*' + share + ',2)', sum: r => '=' + qty + r + '*' + price + r, status: single.status || 'Не начато',
      done: r => '=IFERROR(' + above(doneSum, r) + '/' + above(sum, r) + ',0)', doneSum: r => '=' + sum + r + '*' + done + r, source: mark
    });
    appendRows_(table, works);
    blank.forEach(r => setCells_(table, r.row, { status: 'Отменено' }));
  }
  const heads = table_(spreadsheet, ESTIMATES_TAB, ESTIMATE_FIELDS);
  setCells_(heads, found.row, { state: 'утверждена', updated: new Date().toISOString() });
  const status = summaryCell_(summaryPlace_(spreadsheet), found.sub, 'Статус');
  if (status && status.getValue() === 'предложение') status.setValue('в работе');
  showDraft_(spreadsheet, found.sub);
  return rememberEntry_(entry.id, { ok: true, no: found.id });
}

// Новый объект: своя таблица «Учёт …» с теми же вкладками, что у остальных.
function addObject_(entry) {
  const title = String(entry.title || '').trim(), sub = String(entry.sub || '').trim() || title;
  if (title.length < 2 || title.length > 60 || /^[=+@'-]/.test(title)) fail_('Проверьте название объекта');
  if (ledgerFiles_(true).some(f => f.title.toLowerCase() === (LEDGER_PREFIX + title).toLowerCase())) fail_('Объект «' + title + '» уже есть');
  const spreadsheet = SpreadsheetApp.create(LEDGER_PREFIX + title), first = spreadsheet.getSheets()[0];
  // Как у остальных таблиц: в русской раскладке Google не понимает запятые в формулах.
  spreadsheet.setSpreadsheetLocale('en_GB');
  first.setName('Сводка');
  const tab = (name, about, hint, headers) => {
    const sheet = spreadsheet.insertSheet(name);
    sheet.getRange(1, 1).setValue(title + ': ' + about);
    sheet.getRange(2, 1).setValue(hint);
    sheet.getRange(4, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sheet.setFrozenRows(4);
  };
  tab('Работы', 'работы и смета', 'Цена заказчику без НДС.', Object.keys(WORK_FIELDS).concat(['Начало', 'Конец', 'Откуда']));
  tab('Расходы', 'расходы', 'Один чек, одна строка. Номер пишется на бумажном чеке.', Object.keys(EXPENSE_FIELDS));
  tab('Рабочие', 'дни рабочих', '8 часов = 1 день, полдня = 0,5.', Object.keys(DAY_FIELDS));
  tab('Поступления', 'полученные деньги', 'Каждый платёж отдельной строкой.', Object.keys(INCOME_FIELDS));
  tab('За заказчика', 'покупки за заказчика', 'Заказчик возвращает один к одному.', Object.keys(CLIENT_BUY_FIELDS));
  const head = ['Подобъект', 'Статус', 'Смета, €', 'Черновик сметы, €', 'Получено, €', 'Заказчик должен, €', 'Рабочие, €', 'Подрядчики, €', 'Материалы и прочее, €', 'Весь расход, €', 'Прибыль, €', 'К себе-стоимости', 'Доля Олега', 'Вам, €', 'КБ, €', 'С КБ рассчитались', 'Вложено ваших, €', 'По смете: что есть и чего не хватает'];
  const sumIf = (name, sum, column, more) => 'SUMIFS(\'' + name + '\'!$' + sum + '$5:$' + sum + '$3000,\'' + name + '\'!$' + column + '$5:$' + column + '$3000,$A11' + (more || '') + ')';
  const type = ',\'Расходы\'!$D$5:$D$3000,"Подрядчик"', unpaid = ',\'Расходы\'!$I$5:$I$3000,"нет"', half = entry.shared ? 0.5 : 1;
  const row = [plain_(sub), 'предложение', '=' + sumIf('Работы', 'G', 'B'), '', '=' + sumIf('Поступления', 'F', 'C'), '=IF(OR(C11=0,B11="предложение"),0,C11-E11)',
    '=' + sumIf('Рабочие', 'H', 'D'), '=' + sumIf('Расходы', 'G', 'C', type), '=' + sumIf('Расходы', 'G', 'C') + '-H11', '=G11+H11+I11',
    '=IF(OR(C11=0,B11="предложение"),0,C11-J11)', '=IF(OR(J11=0,C11=0),0,K11/J11)', half, '=K11*M11', '=K11-N11', half === 1 ? 'не делится' : 'нет',
    '=IF(B11="в работе",MAX(IF(C11=0,-1000000,0),J11-E11-' + sumIf('Расходы', 'G', 'C', unpaid) + '),0)', ''];
  // Диапазоны начинаются с шапки: тогда строка, вставленная первой, тоже попадает в итог.
  const total = head.map((t, i) => { const c = String.fromCharCode(65 + i); return i === 0 ? 'Итого' : i === 11 ? '=IF(J12=0,0,K12/J12)' : [1, 12, 15, 17].indexOf(i) >= 0 ? '' : '=SUM(' + c + '10:' + c + '11)'; });
  first.getRange(1, 1).setValue(title);
  first.getRange(2, 1).setValue('Считается сама из остальных вкладок. Руками меняют только статус и долю.');
  first.getRange(4, 1, 5, 2).setValues([
    ['Заработано вами, €', '=SUMIFS(N10:N11,B10:B11,"закрыто")'], ['Должен заказчик, €', '=F12'], ['Вложено ваших денег, €', '=Q12'],
    ['Не оплачено поставщикам, €', '=SUMIFS(\'Расходы\'!$G$5:$G$3000,\'Расходы\'!$I$5:$I$3000,"нет")'], ['Заказчик вернёт за покупки, €', '=SUM(\'За заказчика\'!$E$5:$E$3000)-SUM(\'За заказчика\'!$F$5:$F$3000)']
  ]);
  first.getRange(10, 1, 3, head.length).setValues([head, row, total]);
  first.getRange(10, 1, 1, head.length).setFontWeight('bold');
  first.setFrozenRows(10);
  ['B4:B8', 'C11:K12', 'N11:O12', 'Q11:Q12'].forEach(a => first.getRange(a).setNumberFormat('#,##0.00'));
  ['L11:L12', 'M11:M12'].forEach(a => first.getRange(a).setNumberFormat('0%'));
  SpreadsheetApp.flush();
  // В папку учёта только готовая таблица: недоделанную ERP не увидит.
  DriveApp.getFileById(spreadsheet.getId()).moveTo(ledgersFolder_());
  CacheService.getScriptCache().remove(filesCacheKey_());
  return rememberEntry_(entry.id, { ok: true, no: '', objectId: spreadsheet.getId() });
}

// Запустите один раз из редактора после обновления: Google спросит доступ к Диску, в журнале появится список найденных таблиц.
function checkLedgers() {
  // Google выбирает права по тексту кода. Эта строка нужна, чтобы он дал право сохранять фото чеков: DriveApp.createFile(blob)
  const files = ledgerFiles_(true);
  console.log('Папка: ' + ledgersFolder_().getName() + '. Таблицы: ' + files.map(f => f.title).join(', '));
  return files.length;
}
