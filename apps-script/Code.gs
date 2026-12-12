/**
 * Штаб агентов ИЮР — веб-приложение поверх «Доски агентов ИЮР».
 * Отдельный проект Apps Script: script.new → вставить этот файл и Index.html → Развернуть.
 */
const SHEET_ID = '1SUT7kGJFyg3Ji3wkL2AsvQDKKtCsiIVkgSqgupVKU-s';
const OWNER = 'Я';

// Страница штаба берётся из GitHub (её обновляет Claude), запасной вариант — файл на Диске, потом встроенный Index.
// Новое развёртывание при правках страницы не нужно.
const GITHUB_RAW = 'https://raw.githubusercontent.com/DmitryZagoruk/shtab-agentov/main/index.html';
const HTML_FILE_ID = '15UwvpleyydI63pz1GQk1Fkb-Fp_rmj43';

function page_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('page');
  if (hit) return hit;
  let html = '';
  try {
    const r = UrlFetchApp.fetch(GITHUB_RAW + '?t=' + Date.now(), { muteHttpExceptions: true });
    if (r.getResponseCode() === 200) html = r.getContentText('UTF-8');
  } catch (e) {}
  if (!html) {
    try { html = DriveApp.getFileById(HTML_FILE_ID).getBlob().getDataAsString('UTF-8'); } catch (e) {}
  }
  if (html && html.length < 95000) cache.put('page', html, 120);
  return html;
}

function doGet() {
  const html = page_();
  const out = html ? HtmlService.createHtmlOutput(html) : HtmlService.createHtmlOutputFromFile('Index');
  return out
    .setTitle('Штаб агентов ИЮР')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function book_() { return SpreadsheetApp.openById(SHEET_ID); }
function now_() { return Utilities.formatDate(new Date(), 'Europe/Moscow', 'yyyy-MM-dd HH:mm'); }

function table_(name) {
  const sh = book_().getSheetByName(name);
  const v = sh.getDataRange().getDisplayValues();
  const head = v[0];
  return { sh: sh, head: head, rows: v.slice(1), col: n => head.indexOf(n) };
}

/** Всё, что нужно приложению, одним вызовом. */
function getData() {
  const t = table_('Задачи'), a = table_('Агенты'), j = table_('Журнал');
  const keep = ['ID','Родитель','Проект','Задача','Критерии готовности','Входные данные и ссылки','Профиль','Приоритет',
    'Зависит от','Статус','Исполнитель','Обновлено','Результат','Проверяющий','Замечания проверки','Что нужно от помощника','Поставил'];
  const tasks = t.rows.filter(r => r[0]).map(r => { const o = {}; keep.forEach(k => { const i = t.col(k); o[k] = i < 0 ? '' : r[i]; }); return o; });
  const agents = a.rows.filter(r => r[0]).map(r => { const o = {}; a.head.forEach((k, i) => o[k] = r[i]); return o; });
  const journal = j.rows.filter(r => r[0] || r[1]).slice(-400).map(r => r.slice(0, 5));
  return JSON.stringify({ tasks: tasks, agents: agents, journal: journal, at: now_() });
}

function log_(who, id, act, text) {
  book_().getSheetByName('Журнал').appendRow([now_(), who, id, act, text]);
}

function rowOf_(t, id) {
  const i = t.rows.findIndex(r => r[0] === id);
  if (i < 0) throw new Error('Задача ' + id + ' не найдена на доске');
  return i + 2;
}

function set_(t, row, name, value) {
  const c = t.col(name);
  if (c >= 0) t.sh.getRange(row, c + 1).setValue(value);
}

/** Новое задание из формы. */
function addTask(p) {
  p = JSON.parse(p);
  if (!p.task || !p.criteria) throw new Error('Нужны задача и критерии готовности');
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const s = table_('Настройки');
    const r = s.rows.findIndex(x => x[0] === 'Следующий номер задачи');
    let id;
    if (r >= 0) {
      id = s.rows[r][1];
      const n = parseInt(String(id).replace(/\D/g, ''), 10) + 1;
      s.sh.getRange(r + 2, 2).setValue('T-' + String(n).padStart(3, '0'));
    } else {
      id = 'T-' + Date.now().toString().slice(-6);
    }
    const t = table_('Задачи');
    const row = t.head.map(h => ({
      'ID': id, 'Проект': p.project || '', 'Задача': p.task, 'Критерии готовности': p.criteria,
      'Входные данные и ссылки': p.inputs || '', 'Профиль': p.profile || 'любой', 'Приоритет': String(p.priority || 2),
      'Статус': 'К работе', 'Исполнитель': p.agent && p.agent !== 'любой' ? p.agent : '', 'Обновлено': now_(),
      'Попыток': '0', 'Поставил': OWNER
    }[h] ?? ''));
    t.sh.appendRow(row);
    log_(OWNER, id, 'поставил', p.task + (p.agent && p.agent !== 'любой' ? ' → ' + p.agent : ' → любой свободный'));
    return id;
  } finally { lock.releaseLock(); }
}

/** Ответ владельца на «Ждёт меня» / «Нужна помощь»: дописать во входные и вернуть в работу. */
function answerTask(id, text) {
  if (!text) throw new Error('Пустой ответ');
  const t = table_('Задачи'), row = rowOf_(t, id);
  const old = t.rows[row - 2][t.col('Входные данные и ссылки')] || '';
  set_(t, row, 'Входные данные и ссылки', (old ? old + ' | ' : '') + now_().slice(0, 10) + ' владелец: ' + text);
  set_(t, row, 'Статус', 'К работе');
  set_(t, row, 'Обновлено', now_());
  log_(OWNER, id, 'ответил', text);
  return 'ok';
}

/** Приёмка результата владельцем. */
function acceptTask(id) {
  const t = table_('Задачи'), row = rowOf_(t, id);
  set_(t, row, 'Статус', 'Готово');
  set_(t, row, 'Обновлено', now_());
  log_(OWNER, id, 'принял', 'Готово');
  return 'ok';
}

/** Возврат на доработку с замечанием. */
function returnTask(id, text) {
  if (!text) throw new Error('Напишите, что исправить');
  const t = table_('Задачи'), row = rowOf_(t, id);
  const old = t.rows[row - 2][t.col('Замечания проверки')] || '';
  set_(t, row, 'Замечания проверки', (old ? old + ' | ' : '') + now_().slice(0, 10) + ' владелец: ' + text);
  set_(t, row, 'Статус', 'К работе');
  set_(t, row, 'Обновлено', now_());
  log_(OWNER, id, 'вернул', text);
  return 'ok';
}

/** Переназначить исполнителя (или отдать «любому»). */
function assignTask(id, agent) {
  const t = table_('Задачи'), row = rowOf_(t, id);
  set_(t, row, 'Исполнитель', agent === 'любой' ? '' : agent);
  set_(t, row, 'Обновлено', now_());
  log_(OWNER, id, 'назначил', agent);
  return 'ok';
}
