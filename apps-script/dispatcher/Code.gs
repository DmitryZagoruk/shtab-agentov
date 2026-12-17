/**
 * Штаб агентов ИЮР в Telegram (Mini App в @shtabagent_bot) · v2 (17.12.2026)
 * Проект Apps Script «Диспетчер ИЮР». Данные — «Доска агентов ИЮР»: листы «Задачи», «Агенты», «Журнал», «Настройки», «Диспетчер».
 *
 * Что умеет:
 *  - Главная: сводка, всё, что ждёт владельца (задачи «Ждёт меня», «Нужна помощь», «Приёмка» и карточки диспетчера);
 *  - Задачи: список доски, принять, вернуть, ответить, назначить, статус, срок;
 *  - Новая: форма задания на доску (с колонкой «Срок»);
 *  - Чат: диспетчер Claude отвечает сразу (Claude API); изменения доски предлагает кнопками, применяются только после «Да»;
 *  - Уведомления в бот: срок горит, агент молчит больше 4 часов, вечерний отчёт в 20:00.
 *
 * Установка/обновление (один раз):
 * 1) Вставить этот файл как Code.gs → сохранить.
 * 2) Свойства скрипта: BOT_TOKEN (уже есть), ANTHROPIC_API_KEY — ключ Claude (вводит владелец, в чат не присылать).
 *    Необязательно: ANTHROPIC_MODEL (по умолчанию claude-sonnet-5-5).
 * 3) Развернуть → Управление развёртываниями → карандаш → Версия: новая → Развернуть (адрес /exec не меняется).
 * 4) Выполнить функцию setup → разрешить доступы. В журнале «Готово».
 *
 * Страница берётся из GitHub (её обновляет Claude), переразворачивать при правках страницы не нужно.
 * Токены и ключи хранятся только в свойствах скрипта и в репозиторий не попадают.
 */
const SHEET_ID = '1SUT7kGJFyg3Ji3wkL2AsvQDKKtCsiIVkgSqgupVKU-s';
const SHEET = 'Диспетчер';
const HEAD = ['ID', 'Создано', 'От', 'Тип', 'Задача', 'Текст', 'Варианты', 'Ответ', 'Ответил', 'Статус', 'В ответ на', 'Пинг'];
const PAGE_RAW = 'https://raw.githubusercontent.com/DmitryZagoruk/shtab-agentov/main/dispatcher.html';
const TZ = 'Europe/Moscow';
// Рабочий адрес веб-приложения (/exec). Из редактора getUrl() отдаёт тестовый /dev, поэтому адрес задан явно.
const WEB_URL = 'https://script.google.com/macros/s/AKfycbzKgWeNibbX4tyFLAZwOQHpX4TdapAcA5lGCVN3MMXhLqafEKcLZNiPrSDnTI9Gyyd4/exec';
const OWNER = 'Я';
const MODEL = 'claude-sonnet-5-5';
const STATUSES = ['К работе', 'В работе', 'На проверке', 'Приёмка', 'Ждёт меня', 'Нужна помощь', 'Ждёт зависимость', 'Разбита', 'Готово', 'Отменена'];
const CLOSED = ['Готово', 'Отменена'];
const MINE = ['Ждёт меня', 'Нужна помощь', 'Приёмка'];
const SILENT_HOURS = 4;
const QUIET = { from: 23, to: 8 }; // ночью уведомления не шлём, кроме вечернего отчёта

/* ---------- страница ---------- */

function page_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('dpage');
  if (hit) return hit;
  let html = '';
  try {
    const r = UrlFetchApp.fetch(PAGE_RAW + '?t=' + Date.now(), { muteHttpExceptions: true });
    if (r.getResponseCode() === 200) html = r.getContentText('UTF-8');
  } catch (e) {}
  if (html && html.length < 95000) cache.put('dpage', html, 120);
  return html || '<p style="font-family:sans-serif;padding:24px">Страница не загрузилась. Обновите через минуту.</p>';
}

function doGet() {
  return HtmlService.createHtmlOutput(page_())
    .setTitle('Штаб агентов ИЮР')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, maximum-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

/* ---------- проверка Telegram ---------- */

function props_() { return PropertiesService.getScriptProperties(); }

function hex_(bytes) {
  return bytes.map(b => ('0' + (b & 0xff).toString(16)).slice(-2)).join('');
}

/** Проверяет подпись initData по токену бота. Возвращает пользователя Telegram или бросает ошибку. */
function verify_(initData) {
  const token = props_().getProperty('BOT_TOKEN');
  if (!token) throw new Error('В свойствах скрипта нет BOT_TOKEN');
  if (!initData) throw new Error('Откройте приложение из Telegram, кнопкой «Штаб» в @shtabagent_bot');
  const pairs = {};
  initData.split('&').forEach(p => {
    const i = p.indexOf('=');
    if (i > 0) pairs[decodeURIComponent(p.slice(0, i))] = decodeURIComponent(p.slice(i + 1).replace(/\+/g, ' '));
  });
  const hash = pairs.hash;
  delete pairs.hash;
  const dcs = Object.keys(pairs).sort().map(k => k + '=' + pairs[k]).join('\n');
  const secret = Utilities.computeHmacSha256Signature(Utilities.newBlob(token).getBytes(), Utilities.newBlob('WebAppData').getBytes());
  const sign = hex_(Utilities.computeHmacSha256Signature(Utilities.newBlob(dcs).getBytes(), secret));
  if (!hash || sign !== hash) throw new Error('Подпись Telegram не сошлась. Откройте приложение заново из бота');
  const age = Date.now() / 1000 - Number(pairs.auth_date || 0);
  if (age > 7 * 24 * 3600) throw new Error('Сессия устарела. Закройте и откройте приложение заново');
  return JSON.parse(pairs.user || '{}');
}

/** Пускает только владельца. Первый проверенный пользователь становится владельцем. */
function owner_(user) {
  const p = props_();
  const own = p.getProperty('OWNER_ID');
  if (!own) {
    p.setProperty('OWNER_ID', String(user.id));
    return true;
  }
  if (own !== String(user.id)) throw new Error('Это приложение руководителя маркетинга ИЮР. Доступа нет');
  return true;
}

/** Служебные функции запускаются только из редактора владельцем, не со страницы. */
function editorOnly_() {
  if (!Session.getActiveUser().getEmail()) throw new Error('Только из редактора Apps Script');
}

/* ---------- таблицы ---------- */

function book_() { return SpreadsheetApp.openById(SHEET_ID); }
function now_() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm'); }
function today_() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd'); }
function hourMsk_() { return Number(Utilities.formatDate(new Date(), TZ, 'H')); }

function sheet_() {
  const book = book_();
  let sh = book.getSheetByName(SHEET);
  if (!sh) {
    sh = book.insertSheet(SHEET);
    sh.getRange(1, 1, 1, HEAD.length).setValues([HEAD]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function rows_() {
  const sh = sheet_();
  const v = sh.getDataRange().getDisplayValues();
  const head = v[0];
  return { sh: sh, head: head, rows: v.slice(1), col: n => head.indexOf(n) };
}

function table_(name) {
  const sh = book_().getSheetByName(name);
  if (!sh) throw new Error('На доске нет листа «' + name + '»');
  const v = sh.getDataRange().getDisplayValues();
  const head = v[0];
  return { sh: sh, head: head, rows: v.slice(1), col: n => head.indexOf(n) };
}

/** Колонка «Срок» на листе «Задачи»: добавляется в конец, если её нет. */
function ensureDeadline_() {
  const sh = book_().getSheetByName('Задачи');
  const last = sh.getLastColumn();
  const head = sh.getRange(1, 1, 1, last).getDisplayValues()[0];
  if (head.indexOf('Срок') >= 0) return;
  if (sh.getMaxColumns() <= last) sh.insertColumnAfter(last);
  sh.getRange(1, last + 1).setValue('Срок').setFontWeight('bold');
}

function nextId_(t) {
  let max = 0;
  t.rows.forEach(r => { const m = /^D-(\d+)$/.exec(r[0]); if (m) max = Math.max(max, Number(m[1])); });
  return 'D-' + ('00' + (max + 1)).slice(-3);
}

function item_(t, r) {
  const o = {};
  t.head.forEach((k, i) => o[k] = r[i]);
  return o;
}

function pd_(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/.exec(String(s || ''));
  if (!m) return 0;
  // время на доске московское
  return Date.UTC(+m[1], +m[2] - 1, +m[3], (+m[4] || 0) - 3, +m[5] || 0);
}

function cut_(s, n) { s = String(s || ''); return s.length > n ? s.slice(0, n) + '…' : s; }

function log_(who, id, act, text) {
  try { book_().getSheetByName('Журнал').appendRow([now_(), who, id, act, cut_(text, 500)]); } catch (e) {}
}

/* ---------- данные доски ---------- */

const KEEP = ['ID', 'Родитель', 'Проект', 'Задача', 'Критерии готовности', 'Входные данные и ссылки', 'Профиль', 'Приоритет',
  'Зависит от', 'Статус', 'Исполнитель', 'Взял в работу', 'Обновлено', 'Результат', 'Проверяющий', 'Замечания проверки',
  'Что нужно от помощника', 'Поставил', 'Срок'];
const LONG = { 'Критерии готовности': 900, 'Входные данные и ссылки': 700, 'Результат': 1200, 'Замечания проверки': 500, 'Что нужно от помощника': 600 };

function board_() {
  const t = table_('Задачи');
  const old = Date.now() - 7 * 864e5;
  const tasks = [];
  t.rows.forEach(r => {
    if (!r[0]) return;
    const o = {};
    KEEP.forEach(k => { const i = t.col(k); o[k] = i < 0 ? '' : (LONG[k] ? cut_(r[i], LONG[k]) : r[i]); });
    if (CLOSED.indexOf(o['Статус']) >= 0 && pd_(o['Обновлено']) < old) return; // закрытые старше недели не грузим
    tasks.push(o);
  });
  let agents = [];
  try {
    const a = table_('Агенты');
    agents = a.rows.filter(r => r[0]).map(r => { const o = {}; a.head.forEach((k, i) => o[k] = r[i]); return o; });
  } catch (e) {}
  const projects = {};
  t.rows.forEach(r => { const p = r[t.col('Проект')]; if (p) projects[p] = 1; });
  return { tasks: tasks, agents: agents, projects: Object.keys(projects).sort(), statuses: STATUSES };
}

/* ---------- API для страницы ---------- */

/** Единая точка входа: google.script.run.api(initData, action, payloadJson). */
function api(initData, action, payload) {
  const user = verify_(initData);
  owner_(user);
  payload = payload ? JSON.parse(payload) : {};
  if (action === 'load') return load_(user);
  if (action === 'chat') { chat_(payload); return load_(user); }
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    if (action === 'answer') answer_(payload);
    else if (action === 'send') send_(payload);
    else if (action === 'chatActs') chatActs_(payload);
    else act_(action, payload, 'приложение');
  } finally { lock.releaseLock(); }
  return load_(user);
}

function load_(user) {
  const t = rows_();
  const items = t.rows.filter(r => r[0]).map(r => item_(t, r));
  const b = board_();
  return JSON.stringify({ items: items, tasks: b.tasks, agents: b.agents, projects: b.projects, statuses: b.statuses,
    at: now_(), name: user.first_name || '', ai: !!props_().getProperty('ANTHROPIC_API_KEY') });
}

function answer_(p) {
  if (!p.id || p.answer === undefined || p.answer === '') throw new Error('Пустой ответ');
  const t = rows_();
  const i = t.rows.findIndex(r => r[0] === p.id);
  if (i < 0) throw new Error('Карточка ' + p.id + ' не найдена');
  const row = i + 2;
  if (t.rows[i][t.col('Статус')] !== 'новое') throw new Error('На карточку ' + p.id + ' уже ответили');
  const ans = typeof p.answer === 'string' ? p.answer : JSON.stringify(p.answer);
  t.sh.getRange(row, t.col('Ответ') + 1).setValue(ans);
  t.sh.getRange(row, t.col('Ответил') + 1).setValue(now_());
  t.sh.getRange(row, t.col('Статус') + 1).setValue('отвечено');
}

function addRow_(o) {
  const t = rows_();
  const row = HEAD.map(h => o[h] === undefined ? '' : o[h]);
  row[HEAD.indexOf('ID')] = nextId_(t);
  row[HEAD.indexOf('Создано')] = now_();
  t.sh.appendRow(row);
  return row[0];
}

/** Сообщение диспетчеру «в смену» (как раньше). */
function send_(p) {
  const text = String(p.text || '').trim();
  if (!text) throw new Error('Пустое сообщение');
  if (text.length > 4000) throw new Error('Слишком длинное сообщение: до 4000 знаков');
  addRow_({ 'От': 'Я', 'Тип': 'сообщение', 'Текст': text, 'Статус': 'новое', 'В ответ на': p.replyTo || '' });
}

/* ---------- действия с доской ---------- */

function rowOf_(t, id) {
  const i = t.rows.findIndex(r => r[0] === id);
  if (i < 0) throw new Error('Задача ' + id + ' не найдена на доске');
  return i + 2;
}

function set_(t, row, name, value) {
  const c = t.col(name);
  if (c >= 0) t.sh.getRange(row, c + 1).setValue(value);
}

function append_(t, row, name, text) {
  const c = t.col(name);
  if (c < 0) return;
  const old = t.sh.getRange(row, c + 1).getDisplayValue();
  t.sh.getRange(row, c + 1).setValue((old ? old + ' | ' : '') + today_() + ' владелец: ' + text);
}

function dateOk_(s) {
  if (!s) return '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error('Срок в формате ГГГГ-ММ-ДД');
  return s;
}

/** Все изменения доски идут через эту функцию: из приложения и после «Да» в чате. */
function act_(action, p, via) {
  if (action === 'addTask') return addTask_(p, via);
  const id = String(p.id || '');
  if (!id) throw new Error('Не указана задача');
  ensureDeadline_();
  const t = table_('Задачи'), row = rowOf_(t, id);
  const stamp = () => set_(t, row, 'Обновлено', now_());
  if (action === 'accept') {
    set_(t, row, 'Статус', 'Готово'); stamp(); log_(OWNER, id, 'принял', 'Готово · ' + via);
  } else if (action === 'return') {
    if (!p.text) throw new Error('Напишите, что исправить');
    append_(t, row, 'Замечания проверки', p.text);
    set_(t, row, 'Статус', 'К работе'); stamp(); log_(OWNER, id, 'вернул', p.text);
  } else if (action === 'reply') {
    if (!p.text) throw new Error('Пустой ответ');
    append_(t, row, 'Входные данные и ссылки', p.text);
    set_(t, row, 'Статус', 'К работе'); stamp(); log_(OWNER, id, 'ответил', p.text);
  } else if (action === 'assign') {
    const a = String(p.agent || '');
    set_(t, row, 'Исполнитель', !a || a === 'любой' ? '' : a); stamp(); log_(OWNER, id, 'назначил', a || 'любой · ' + via);
  } else if (action === 'status') {
    if (STATUSES.indexOf(p.status) < 0) throw new Error('Неизвестный статус: ' + p.status);
    set_(t, row, 'Статус', p.status); stamp(); log_(OWNER, id, 'статус', p.status + ' · ' + via);
  } else if (action === 'deadline') {
    set_(t, row, 'Срок', dateOk_(p.date || '')); stamp(); log_(OWNER, id, 'срок', (p.date || 'снят') + ' · ' + via);
  } else {
    throw new Error('Неизвестное действие: ' + action);
  }
  return id;
}

function addTask_(p, via) {
  if (!p.task || !p.criteria) throw new Error('Нужны задача и критерии готовности');
  ensureDeadline_();
  const s = table_('Настройки');
  const r = s.rows.findIndex(x => x[0] === 'Следующий номер задачи');
  let id;
  if (r >= 0 && s.rows[r][1]) {
    id = s.rows[r][1];
    const n = parseInt(String(id).replace(/\D/g, ''), 10) + 1;
    s.sh.getRange(r + 2, 2).setValue('T-' + String(n).padStart(3, '0'));
  } else {
    id = 'T-' + Date.now().toString().slice(-6);
  }
  const t = table_('Задачи');
  const agent = p.agent && p.agent !== 'любой' ? p.agent : '';
  const row = t.head.map(h => ({
    'ID': id, 'Родитель': p.parent || '', 'Проект': p.project || '', 'Задача': p.task, 'Критерии готовности': p.criteria,
    'Входные данные и ссылки': p.inputs || '', 'Профиль': p.profile || 'любой', 'Приоритет': String(p.priority || 2),
    'Статус': 'К работе', 'Исполнитель': agent, 'Обновлено': now_(), 'Попыток': '0', 'Поставил': OWNER,
    'Срок': dateOk_(p.deadline || '')
  }[h] ?? ''));
  t.sh.appendRow(row);
  log_(OWNER, id, 'поставил', p.task + (agent ? ' → ' + agent : ' → любой свободный') + ' · ' + via);
  return id;
}

/* ---------- чат с диспетчером (Claude API) ---------- */

const CHAT_SYSTEM = [
  'Ты — диспетчер «Штаба агентов ИЮР». ИЮР — юрфирма по строительным спорам (urreshenie.ru), Штаб — ИИ-агенты, которые готовят материалы для маркетинга по общей доске задач.',
  'С тобой в Telegram говорит владелец доски, руководитель маркетинга Дмитрий. Обращайся на «ты», отвечай по-русски, коротко: 1–5 строк, без вступлений.',
  'Отвечай только по данным доски ниже. Если данных нет — так и скажи, не выдумывай статусы, сроки, исполнителей и результаты.',
  'Ты не отправляешь письма, не публикуешь и не заходишь в сервисы. Ты можешь только предложить изменения доски, и они применятся после того, как Дмитрий нажмёт «Да».',
  'Если нужно изменить доску, в конце ответа добавь блок <actions>[...]</actions> с JSON-массивом. Допустимые действия:',
  '{"action":"addTask","task":"…","criteria":"…","inputs":"…","project":"…","priority":1-3,"agent":"любой|имя агента","deadline":"ГГГГ-ММ-ДД","parent":"T-…"}',
  '{"action":"status","id":"T-…","status":"' + STATUSES.join('|') + '"}',
  '{"action":"assign","id":"T-…","agent":"любой|имя агента"}',
  '{"action":"accept","id":"T-…"} · {"action":"return","id":"T-…","text":"что исправить"} · {"action":"reply","id":"T-…","text":"ответ владельца"} · {"action":"deadline","id":"T-…","date":"ГГГГ-ММ-ДД"}',
  'Каждое действие — то, о чём Дмитрий попросил или явно согласился. Не больше 5 действий за раз. Критерии готовности пиши проверяемыми.',
  'Агенты не входят в Unisender (кроме GPT-4 и GPT-5), Битрикс24 и соцсети, не публикуют и не вводят пароли — не ставь им таких задач.'
].join('\n');

function boardBrief_() {
  const b = board_();
  const open = b.tasks.filter(x => CLOSED.indexOf(x['Статус']) < 0);
  const lines = open.map(x => [x.ID, x['Статус'], x['Исполнитель'] || '—', x['Срок'] ? 'срок ' + x['Срок'] : '', 'обн. ' + x['Обновлено'],
    cut_(x['Задача'], 140), x['Что нужно от помощника'] ? 'нужно: ' + cut_(x['Что нужно от помощника'], 160) : ''].filter(Boolean).join(' · '));
  const done = b.tasks.filter(x => x['Статус'] === 'Готово').slice(-15).map(x => x.ID + ' · ' + cut_(x['Задача'], 100) + ' · ' + x['Обновлено']);
  const ag = b.agents.filter(a => a['Агент']).map(a => [a['Агент'], a['Роль'] && cut_(a['Роль'], 90), 'смена ' + (a['Последняя смена'] || '—'), cut_(a['Чем занят сейчас'], 160), a['Активен'] === 'да' ? '' : 'неактивен'].filter(Boolean).join(' · '));
  return 'Сейчас ' + now_() + ' (МСК).\nОТКРЫТЫЕ ЗАДАЧИ (' + open.length + '):\n' + lines.join('\n') +
    '\nГОТОВО ЗА НЕДЕЛЮ (последние):\n' + done.join('\n') + '\nАГЕНТЫ:\n' + ag.join('\n') +
    '\nПРОЕКТЫ: ' + b.projects.join(', ');
}

function claude_(system, messages) {
  const key = props_().getProperty('ANTHROPIC_API_KEY');
  if (!key) throw new Error('Нет ключа Claude: добавьте ANTHROPIC_API_KEY в свойства скрипта');
  const resp = UrlFetchApp.fetch('https://api.anthropic.com/v1/messages', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' },
    payload: JSON.stringify({ model: props_().getProperty('ANTHROPIC_MODEL') || MODEL, max_tokens: 1500, system: system, messages: messages })
  });
  const code = resp.getResponseCode();
  const data = JSON.parse(resp.getContentText() || '{}');
  if (code !== 200) throw new Error('Claude API ' + code + ': ' + ((data.error && data.error.message) || 'ошибка'));
  return (data.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n').trim();
}

function chat_(p) {
  const text = String(p.text || '').trim();
  if (!text) throw new Error('Пустое сообщение');
  if (text.length > 4000) throw new Error('Слишком длинное сообщение: до 4000 знаков');
  const t = rows_();
  const hist = t.rows.filter(r => r[t.col('Тип')] === 'чат').slice(-12).map(r => ({
    role: r[t.col('От')] === 'CLAUDE' ? 'assistant' : 'user', content: r[t.col('Текст')] || '…' }));
  // история должна начинаться с user и чередоваться
  const msgs = [];
  hist.concat([{ role: 'user', content: text }]).forEach(m => {
    if (msgs.length && msgs[msgs.length - 1].role === m.role) msgs[msgs.length - 1].content += '\n' + m.content;
    else if (msgs.length || m.role === 'user') msgs.push(m);
  });
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try { addRow_({ 'От': 'Я', 'Тип': 'чат', 'Текст': text, 'Статус': 'отвечено' }); } finally { lock.releaseLock(); }
  let reply, actions = [];
  try {
    reply = claude_(CHAT_SYSTEM + '\n\nДАННЫЕ ДОСКИ\n' + boardBrief_(), msgs);
  } catch (e) {
    reply = 'Не получилось ответить: ' + e.message;
  }
  const m = /<actions>([\s\S]*?)<\/actions>/.exec(reply);
  if (m) {
    try { actions = JSON.parse(m[1]); } catch (e) { actions = []; }
    reply = reply.replace(m[0], '').trim();
  }
  actions = (Array.isArray(actions) ? actions : []).filter(a => a && ['addTask', 'status', 'assign', 'accept', 'return', 'reply', 'deadline'].indexOf(a.action) >= 0).slice(0, 5);
  lock.waitLock(20000);
  try {
    addRow_({ 'От': 'CLAUDE', 'Тип': 'чат', 'Текст': reply || 'Готово.', 'Варианты': actions.length ? JSON.stringify(actions) : '',
      'Статус': actions.length ? 'новое' : 'отвечено' });
  } finally { lock.releaseLock(); }
}

/** Применить или отклонить предложения диспетчера из чата: p.id — карточка D-…, p.ok — да/нет. */
function chatActs_(p) {
  const t = rows_();
  const i = t.rows.findIndex(r => r[0] === p.id);
  if (i < 0) throw new Error('Карточка ' + p.id + ' не найдена');
  if (t.rows[i][t.col('Статус')] !== 'новое') throw new Error('По этим предложениям уже решено');
  const acts = JSON.parse(t.rows[i][t.col('Варианты')] || '[]');
  const out = [];
  if (p.ok) {
    acts.forEach(a => {
      try { out.push('✓ ' + a.action + ' ' + (act_(a.action, a, 'чат') || '')); }
      catch (e) { out.push('✗ ' + a.action + ' ' + (a.id || '') + ': ' + e.message); }
    });
  }
  const row = i + 2;
  t.sh.getRange(row, t.col('Ответ') + 1).setValue(p.ok ? out.join('\n') : 'Отклонено');
  t.sh.getRange(row, t.col('Ответил') + 1).setValue(now_());
  t.sh.getRange(row, t.col('Статус') + 1).setValue(p.ok ? 'применено' : 'отклонено');
}

/* ---------- Telegram: кнопка, пинги, сторож, вечерний отчёт ---------- */

function tg_(method, body) {
  const token = props_().getProperty('BOT_TOKEN');
  const r = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/' + method, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify(body), muteHttpExceptions: true
  });
  return JSON.parse(r.getContentText());
}

function notify_(text) {
  const own = props_().getProperty('OWNER_ID');
  if (!own) return false;
  const res = tg_('sendMessage', { chat_id: own, text: text, disable_web_page_preview: true,
    reply_markup: { inline_keyboard: [[{ text: 'Открыть Штаб', web_app: { url: WEB_URL } }]] } });
  if (!res.ok) console.log('Не ушло: ' + JSON.stringify(res));
  return !!res.ok;
}

/** Пинг владельцу о новых карточках от диспетчера (CLAUDE, Codex и др.) (решения, входы, вопросы, ответы в смену). Каждые 5 минут. */
function ping() {
  const own = props_().getProperty('OWNER_ID');
  if (!own) return;
  const t = rows_();
  const fresh = [];
  t.rows.forEach((r, i) => {
    if (r[t.col('От')] !== 'Я' && r[t.col('Тип')] !== 'чат' && r[t.col('Статус')] === 'новое' && !r[t.col('Пинг')]) fresh.push(i);
  });
  if (!fresh.length) return;
  const kinds = { 'вход': 'нужен вход', 'решение': 'решение', 'интервью': 'вопросы', 'сообщение': 'сообщение' };
  const lines = fresh.slice(0, 8).map(i => {
    const r = t.rows[i];
    const k = kinds[r[t.col('Тип')]] || r[t.col('Тип')];
    const task = r[t.col('Задача')] ? ' · ' + r[t.col('Задача')] : '';
    return '• ' + k + task + ': ' + String(r[t.col('Текст')]).slice(0, 120);
  });
  const more = fresh.length > 8 ? '\n…и ещё ' + (fresh.length - 8) : '';
  if (!notify_('Диспетчер: ' + fresh.length + ' нов. для вас\n\n' + lines.join('\n') + more)) return;
  const stamp = now_();
  fresh.forEach(i => t.sh.getRange(i + 2, t.col('Пинг') + 1).setValue(stamp));
}

/** Сторож: срок горит и агент молчит. Каждые 30 минут, ночью молчит. Одно уведомление на событие. */
function watch() {
  const h = hourMsk_();
  if (h >= QUIET.from || h < QUIET.to) return;
  const p = props_();
  const seen = JSON.parse(p.getProperty('WATCH_SEEN') || '{}');
  const b = board_();
  const today = today_();
  const tomorrow = Utilities.formatDate(new Date(Date.now() + 864e5), TZ, 'yyyy-MM-dd');
  const out = [];
  b.tasks.forEach(x => {
    if (CLOSED.indexOf(x['Статус']) >= 0) return;
    const d = x['Срок'];
    if (d) {
      const stage = d < today ? 'просрочен' : d === today ? 'сегодня' : d === tomorrow ? 'завтра' : '';
      const key = 'd:' + x.ID + ':' + d + ':' + stage;
      if (stage && !seen[key]) { out.push('⏰ ' + x.ID + ' — срок ' + stage + ' (' + d + '), ' + x['Статус'] + (x['Исполнитель'] ? ' · ' + x['Исполнитель'] : '') + '\n' + cut_(x['Задача'], 110)); seen[key] = today; }
    }
    const working = x['Исполнитель'] && x['Исполнитель'] !== OWNER && ['В работе', 'На проверке'].indexOf(x['Статус']) >= 0;
    const upd = pd_(x['Обновлено']);
    if (working && upd && Date.now() - upd > SILENT_HOURS * 36e5) {
      const key = 's:' + x.ID + ':' + x['Обновлено'];
      if (!seen[key]) { out.push('🔇 ' + x['Исполнитель'] + ' молчит больше ' + SILENT_HOURS + ' ч по ' + x.ID + ' (' + x['Статус'] + ', обн. ' + x['Обновлено'] + ')\n' + cut_(x['Задача'], 110)); seen[key] = today; }
    }
  });
  // чистим старые отметки
  const weekAgo = Utilities.formatDate(new Date(Date.now() - 7 * 864e5), TZ, 'yyyy-MM-dd');
  Object.keys(seen).forEach(k => { if (seen[k] < weekAgo) delete seen[k]; });
  if (out.length) notify_('Штаб: ' + out.length + ' сигн.\n\n' + out.slice(0, 10).join('\n\n') + (out.length > 10 ? '\n\n…и ещё ' + (out.length - 10) : ''));
  p.setProperty('WATCH_SEEN', JSON.stringify(seen));
}

/** Вечерний отчёт смены. Триггер раз в день в 20:00 МСК. */
function evening() {
  const b = board_();
  const today = today_();
  const done = b.tasks.filter(x => x['Статус'] === 'Готово' && String(x['Обновлено']).slice(0, 10) === today);
  const open = b.tasks.filter(x => CLOSED.indexOf(x['Статус']) < 0);
  const mine = open.filter(x => MINE.indexOf(x['Статус']) >= 0);
  const work = open.filter(x => x['Статус'] === 'В работе');
  const late = open.filter(x => x['Срок'] && x['Срок'] <= today);
  const silent = work.filter(x => x['Исполнитель'] && Date.now() - pd_(x['Обновлено']) > SILENT_HOURS * 36e5);
  const list = (arr, n) => arr.slice(0, n).map(x => '• ' + x.ID + ' ' + cut_(x['Задача'], 80) + (x['Исполнитель'] ? ' · ' + x['Исполнитель'] : '')).join('\n');
  const parts = ['Вечерний отчёт Штаба · ' + Utilities.formatDate(new Date(), TZ, 'dd.MM')];
  parts.push('Готово сегодня: ' + done.length + (done.length ? '\n' + list(done, 8) : ''));
  parts.push('Ждёт тебя: ' + mine.length + (mine.length ? '\n' + list(mine, 8) : ''));
  parts.push('В работе: ' + work.length + ' · открыто всего: ' + open.length);
  if (late.length) parts.push('Срок сегодня или просрочен: ' + late.length + '\n' + list(late, 6));
  if (silent.length) parts.push('Молчат больше ' + SILENT_HOURS + ' ч: ' + silent.length + '\n' + list(silent, 6));
  notify_(parts.join('\n\n'));
}

/** Один раз после развёртывания: лист, колонка «Срок», кнопка меню бота, описание и триггеры. */
function setup() {
  editorOnly_();
  sheet_();
  ensureDeadline_();
  const url = WEB_URL;
  const out = [];
  out.push('Адрес приложения: ' + url);
  out.push('Кнопка меню: ' + JSON.stringify(tg_('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Штаб', web_app: { url: url } } })));
  out.push('Описание: ' + JSON.stringify(tg_('setMyDescription', { description: 'Штаб агентов ИЮР: задачи, решения, приёмка и чат с диспетчером. Нажмите «Штаб» внизу.' })));
  out.push('Команды: ' + JSON.stringify(tg_('setMyCommands', { commands: [] })));
  const want = { ping: () => ScriptApp.newTrigger('ping').timeBased().everyMinutes(5).create(),
    watch: () => ScriptApp.newTrigger('watch').timeBased().everyMinutes(30).create(),
    evening: () => ScriptApp.newTrigger('evening').timeBased().atHour(20).nearMinute(0).everyDays(1).inTimezone(TZ).create() };
  Object.keys(want).forEach(fn => {
    ScriptApp.getProjectTriggers().filter(tr => tr.getHandlerFunction() === fn).forEach(tr => ScriptApp.deleteTrigger(tr));
    want[fn]();
  });
  out.push('Триггеры: пинги каждые 5 минут, сторож каждые 30 минут, вечерний отчёт в 20:00');
  out.push('Ключ Claude: ' + (props_().getProperty('ANTHROPIC_API_KEY') ? 'есть' : 'НЕТ — добавьте ANTHROPIC_API_KEY в свойства скрипта, иначе чат не ответит'));
  out.push('Готово. Откройте @shtabagent_bot → кнопка «Штаб».');
  console.log(out.join('\n'));
}

/** Проверка без Telegram: что увидит приложение (запуск из редактора). */
function testLoad() {
  editorOnly_();
  const d = JSON.parse(load_({ first_name: 'тест' }));
  console.log('Задач: ' + d.tasks.length + ', агентов: ' + d.agents.length + ', карточек диспетчера: ' + d.items.length + ', ключ Claude: ' + d.ai);
}

/** Сбросить владельца (если первым открыл не тот аккаунт). */
function resetOwner() {
  editorOnly_();
  props_().deleteProperty('OWNER_ID');
  console.log('Владелец сброшен. Следующий, кто откроет приложение, станет владельцем.');
}
