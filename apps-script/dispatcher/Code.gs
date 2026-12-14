/**
 * Диспетчер ИЮР — Telegram Mini App для связи руководителя маркетинга с диспетчером (Claude).
 * Отдельный проект Apps Script «Диспетчер ИЮР». Данные — лист «Диспетчер» в «Доске агентов ИЮР».
 *
 * Установка (один раз):
 * 1) script.new → вставить этот файл как Code.gs → сохранить.
 * 2) Настройки проекта → Свойства скрипта → BOT_TOKEN = токен @shtabagent_bot из BotFather (вводит владелец).
 * 3) Развернуть → Новое развёртывание → Веб-приложение; Выполнять от имени: Я; Доступ: Все.
 * 4) Выбрать функцию setup → Выполнить → разрешить доступы. В журнале должно быть «Готово».
 * 5) В Telegram открыть @shtabagent_bot → Start → кнопка «Диспетчер». Первый, кто откроет, становится владельцем.
 *
 * Страница берётся из GitHub (её обновляет Claude), переразворачивать при правках страницы не нужно.
 */
const SHEET_ID = '1SUT7kGJFyg3Ji3wkL2AsvQDKKtCsiIVkgSqgupVKU-s';
const SHEET = 'Диспетчер';
const HEAD = ['ID', 'Создано', 'От', 'Тип', 'Задача', 'Текст', 'Варианты', 'Ответ', 'Ответил', 'Статус', 'В ответ на', 'Пинг'];
const PAGE_RAW = 'https://raw.githubusercontent.com/DmitryZagoruk/shtab-agentov/main/dispatcher.html';
const TZ = 'Europe/Moscow';
// Рабочий адрес веб-приложения (/exec). Из редактора getUrl() отдаёт тестовый /dev, поэтому адрес задан явно.
const WEB_URL = 'https://script.google.com/macros/s/AKfycbzKgWeNibbX4tyFLAZwOQHpX4TdapAcA5lGCVN3MMXhLqafEKcLZNiPrSDnTI9Gyyd4/exec';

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
    .setTitle('Диспетчер ИЮР')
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
  if (!initData) throw new Error('Откройте приложение из Telegram, кнопкой «Диспетчер» в @shtabagent_bot');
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

/* ---------- таблица ---------- */

function sheet_() {
  const book = SpreadsheetApp.openById(SHEET_ID);
  let sh = book.getSheetByName(SHEET);
  if (!sh) {
    sh = book.insertSheet(SHEET);
    sh.getRange(1, 1, 1, HEAD.length).setValues([HEAD]).setFontWeight('bold');
    sh.setFrozenRows(1);
  }
  return sh;
}

function now_() { return Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm'); }

function rows_() {
  const sh = sheet_();
  const v = sh.getDataRange().getDisplayValues();
  const head = v[0];
  return { sh: sh, head: head, rows: v.slice(1), col: n => head.indexOf(n) };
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

/* ---------- API для страницы ---------- */

/** Единая точка входа: google.script.run.api(initData, action, payloadJson). */
function api(initData, action, payload) {
  const user = verify_(initData);
  owner_(user);
  payload = payload ? JSON.parse(payload) : {};
  const lock = LockService.getScriptLock();
  if (action !== 'load') lock.waitLock(20000);
  try {
    if (action === 'load') return load_(user);
    if (action === 'answer') { answer_(payload); return load_(user); }
    if (action === 'send') { send_(payload); return load_(user); }
    throw new Error('Неизвестное действие: ' + action);
  } finally {
    if (action !== 'load') lock.releaseLock();
  }
}

function load_(user) {
  const t = rows_();
  const items = t.rows.filter(r => r[0]).map(r => item_(t, r));
  return JSON.stringify({ items: items, at: now_(), name: user.first_name || '' });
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

function send_(p) {
  const text = String(p.text || '').trim();
  if (!text) throw new Error('Пустое сообщение');
  if (text.length > 4000) throw new Error('Слишком длинное сообщение: до 4000 знаков');
  const t = rows_();
  const row = HEAD.map(() => '');
  row[HEAD.indexOf('ID')] = nextId_(t);
  row[HEAD.indexOf('Создано')] = now_();
  row[HEAD.indexOf('От')] = 'Я';
  row[HEAD.indexOf('Тип')] = 'сообщение';
  row[HEAD.indexOf('Текст')] = text;
  row[HEAD.indexOf('Статус')] = 'новое';
  row[HEAD.indexOf('В ответ на')] = p.replyTo || '';
  t.sh.appendRow(row);
}

/* ---------- Telegram: кнопка и пинги ---------- */

function tg_(method, body) {
  const token = props_().getProperty('BOT_TOKEN');
  const r = UrlFetchApp.fetch('https://api.telegram.org/bot' + token + '/' + method, {
    method: 'post', contentType: 'application/json', payload: JSON.stringify(body), muteHttpExceptions: true
  });
  return JSON.parse(r.getContentText());
}

/** Пинг владельцу о новых карточках от CLAUDE. Запускается триггером каждые 5 минут. */
function ping() {
  const own = props_().getProperty('OWNER_ID');
  if (!own) return;
  const t = rows_();
  const fresh = [];
  t.rows.forEach((r, i) => {
    if (r[t.col('От')] === 'CLAUDE' && r[t.col('Статус')] === 'новое' && !r[t.col('Пинг')]) fresh.push(i);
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
  const res = tg_('sendMessage', {
    chat_id: own,
    text: 'Диспетчер: ' + fresh.length + ' нов. для вас\n\n' + lines.join('\n') + more,
    reply_markup: { inline_keyboard: [[{ text: 'Открыть Диспетчер', web_app: { url: WEB_URL } }]] }
  });
  if (!res.ok) { console.log('Пинг не ушёл: ' + JSON.stringify(res)); return; }
  const stamp = now_();
  fresh.forEach(i => t.sh.getRange(i + 2, t.col('Пинг') + 1).setValue(stamp));
}

/** Один раз после развёртывания: лист, кнопка меню бота, описание и триггер пингов. */
function setup() {
  sheet_();
  const url = WEB_URL;
  const out = [];
  out.push('Адрес приложения: ' + url);
  out.push('Кнопка меню: ' + JSON.stringify(tg_('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Диспетчер', web_app: { url: url } } })));
  out.push('Описание: ' + JSON.stringify(tg_('setMyDescription', { description: 'Связь руководителя маркетинга ИЮР с диспетчером агентов. Нажмите «Диспетчер» внизу.' })));
  out.push('Команды: ' + JSON.stringify(tg_('setMyCommands', { commands: [] })));
  ScriptApp.getProjectTriggers().filter(tr => tr.getHandlerFunction() === 'ping').forEach(tr => ScriptApp.deleteTrigger(tr));
  ScriptApp.newTrigger('ping').timeBased().everyMinutes(5).create();
  out.push('Триггер пингов: каждые 5 минут');
  out.push('Готово. Откройте @shtabagent_bot → Start → «Диспетчер».');
  console.log(out.join('\n'));
}

/** Сбросить владельца (если первым открыл не тот аккаунт). */
function resetOwner() {
  props_().deleteProperty('OWNER_ID');
  console.log('Владелец сброшен. Следующий, кто откроет приложение, станет владельцем.');
}
