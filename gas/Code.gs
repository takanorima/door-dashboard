/* =========================================================
 * さわの夕ごはん — Google Apps Script（スプレッドシートに紐づけて使う）
 *
 * ルール
 *   - 🍚みんなで食べる／🍱1人で家で食べる／🍔外食。何もしなければ「みんなで食べる」
 *   - ❓まだわからない はしめきりまでだけ選べる。しめきりで「みんなで食べる」として確定する
 *   - しめきりは2日前の16:00。過ぎてからの変更も受け付けるが、通知に ⚠️ を付けて数える
 *   - 当日の朝、玄関のタブレットで押してダメ押し確認。10時までに無ければ親に通知
 *   - 12時：あさっての分をさわが自分で選んでいなければ、さわのスマホに催促（SAWA_TOPIC。無ければ自動で作り、スマホ画面に出す）
 *   - 16時：親に毎日1回、明日から「予定が入っている最後の日」までの一覧（買い物の計画用）。未入力の日は「未入力」と出す
 *
 * データはシート「log」に追記だけする（その日の最後の行が今の状態）
 * 通知先の ntfy トピックはスクリプト プロパティ NTFY_TOPIC に入れる（リポジトリには書かない）
 * ========================================================= */

const TZ = 'Asia/Tokyo';
const DAYS_AHEAD = 14;     // スマホに出す日数
const LEAD_DAYS = 2;       // しめきり：2日前の
const DEADLINE_HOUR = 16;  //           16:00
const CONFIRM_BY_HOUR = 10; // 当日朝の確認がこの時刻までに無ければ親に通知
const REMIND_HOUR = 12;     // あさっての分が未入力なら、さわに催促する時刻
const DEFAULT_STATUS = 'together';
const STATUS = {
  together: { icon: '🍚', label: 'みんなで食べる' },
  alone: { icon: '🍱', label: '1人で家で食べる' },
  out: { icon: '🍔', label: '外食' },
  unknown: { icon: '❓', label: 'まだわからない', beforeDeadlineOnly: true },
};
// しめきりを過ぎた「まだわからない」は、何もしなかったときと同じ扱いにする
const effective = (status, late) => (late && STATUS[status]?.beforeDeadlineOnly ? DEFAULT_STATUS : status);
const DOW = ['日', '月', '火', '水', '木', '金', '土'];

// ---------- 日付の計算（日本時間。ここは node でも動く） ----------
const pad2 = (n) => String(n).padStart(2, '0');
function addDaysStr(ymd, n) {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const ymdJst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10);
const hourJst = (ms) => new Date(ms + 9 * 3600e3).getUTCHours();
const deadlineMs = (ymd) => Date.parse(`${addDaysStr(ymd, -LEAD_DAYS)}T${pad2(DEADLINE_HOUR)}:00:00+09:00`);
const isLate = (ymd, ms) => ms >= deadlineMs(ymd);
function dayLabel(ymd) {
  const [, m, d] = ymd.split('-').map(Number);
  return `${m}/${d}(${DOW[new Date(ymd + 'T00:00:00Z').getUTCDay()]})`;
}

// log: [{ date, status, at, late, kind: 'set'|'confirm', src }]（古い順）
function summarize(log, ms) {
  const cur = {};
  const confirmed = {};
  for (const e of log) {
    if (e.kind === 'confirm') confirmed[e.date] = e.at;
    else cur[e.date] = e.status; // set 行がある＝さわが自分で選んだ（みんなで食べる を選んだ場合も）
  }
  const today = ymdJst(ms);
  const days = [];
  for (let i = 0; i < DAYS_AHEAD; i++) {
    const date = addDaysStr(today, i);
    const late = isLate(date, ms);
    const raw = cur[date] || DEFAULT_STATUS;
    days.push({
      date,
      label: dayLabel(date),
      status: effective(raw, late),
      undecided: raw !== effective(raw, late), // 「まだわからない」のまましめきりを過ぎた
      entered: date in cur,
      late,
      deadline: deadlineMs(date),
      confirmedAt: confirmed[date] || null,
    });
  }
  const month = today.slice(0, 7);
  const lateCount = log.filter((e) => e.kind === 'set' && e.late && ymdJst(e.at).slice(0, 7) === month).length;
  return { now: ms, days, lateCount, statuses: STATUS };
}

// 1回の操作で何を記録・通知するか。prev と同じ status は、当日の確認（confirm=true）なら確認として、それ以外は何もしない
function decide(log, date, status, ms, confirm) {
  if (!STATUS[status]) throw new Error('status が不正: ' + status);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('date が不正: ' + date);
  if (date < ymdJst(ms)) throw new Error('過ぎた日は変えられません');
  const late = isLate(date, ms);
  if (late && STATUS[status].beforeDeadlineOnly) throw new Error('しめきりを過ぎたので「まだわからない」は選べません');
  const prev = effective([...log].reverse().find((e) => e.date === date && e.kind === 'set')?.status ?? DEFAULT_STATUS, late);
  const s = STATUS[status];
  const entered = log.some((e) => e.date === date && e.kind === 'set');
  if (prev === status) {
    // まだ自分で選んでいない日に いまと同じもの（ふつうは みんなで食べる）を押した＝入力した。通知はしない
    if (!confirm) return entered ? null : { rows: [{ date, status, at: ms, late: false, kind: 'set' }], text: null, high: false };
    return { rows: [{ date, status, at: ms, late: false, kind: 'confirm' }], text: `✅ さわ 今日の夕ごはん：${s.icon}${s.label}（朝の確認）`, high: false };
  }
  const when = date === ymdJst(ms) ? '今日' : dayLabel(date);
  const rows = [{ date, status, at: ms, late, kind: 'set' }];
  if (confirm) rows.push({ date, status, at: ms, late: false, kind: 'confirm' }); // 朝にタブレットで変えた＝確認もした
  return {
    rows,
    text: `${late ? '⚠️ しめきり後 ' : ''}${s.icon} さわ ${when}の夕ごはん：${STATUS[prev].label} → ${s.label}`,
    high: late,
  };
}

// ---------- スプレッドシート ----------
const HEADER = ['date', 'status', 'at', 'late', 'kind', 'src', '時刻'];
function sheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName('log');
  if (!sh) {
    sh = ss.insertSheet('log');
    sh.getRange(1, 1, 1, HEADER.length).setValues([HEADER]);
    sh.getRange('A:A').setNumberFormat('@'); // 日付文字列が Date に化けないように
    sh.setFrozenRows(1);
  }
  return sh;
}

function readLog_() {
  const sh = sheet_();
  const n = sh.getLastRow();
  if (n < 2) return [];
  return sh.getRange(2, 1, n - 1, 5).getValues().map(([date, status, at, late, kind]) => ({
    date: date instanceof Date ? Utilities.formatDate(date, TZ, 'yyyy-MM-dd') : String(date),
    status: String(status),
    at: Number(at),
    late: late === true,
    kind: String(kind || 'set'),
  }));
}

// topic：送り先（省略時は親＝NTFY_TOPIC）。click：通知を押したら開く URL
function notify_(text, high, topic = PropertiesService.getScriptProperties().getProperty('NTFY_TOPIC'), click = null) {
  if (!topic) return;
  const url = /^https?:\/\//.test(topic) ? topic : 'https://ntfy.sh/' + encodeURIComponent(topic);
  const headers = {};
  if (high) headers.Priority = 'high';
  if (click) headers.Click = click;
  UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'text/plain; charset=utf-8',
    payload: text,
    headers,
    muteHttpExceptions: true,
  });
}

function apply_(date, status, confirm, src) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const log = readLog_();
    const ms = Date.now();
    const d = decide(log, date, status, ms, confirm);
    if (d) {
      for (const r of d.rows) {
        sheet_().appendRow([r.date, r.status, r.at, r.late, r.kind, src, Utilities.formatDate(new Date(ms), TZ, 'yyyy/MM/dd HH:mm')]);
        log.push(r);
      }
      if (d.text) notify_(d.text, d.high);
    }
    return summarize(log, ms);
  } finally {
    lock.releaseLock();
  }
}

// ---------- 入口 ----------
// スマホ：URL をそのまま開くと選ぶ画面。?api=list は玄関のタブレットが読む JSON
function doGet(e) {
  if (e && e.parameter && e.parameter.api === 'gate') {
    // iPhone のショートカットが読む。"show" ならやることリストを開く、"ok" なら何もしない
    // 確かめる用：&at=2026-12-04T16:10 で時刻を指定（読むだけ。共有の状態は今日の分を見る）
    const ms = e.parameter.at ? Date.parse(e.parameter.at + '+09:00') : Date.now();
    let r = 'ok';
    try { r = gate_(String(e.parameter.kid || ''), ms); } catch (err) { console.warn(err); r = e.parameter.at ? 'error: ' + err : 'ok'; }
    return ContentService.createTextOutput(r);
  }
  if (e && e.parameter && e.parameter.api === 'checks') {
    try { return json_({ checks: readChecks_(parseDates_(e.parameter.dates)) }); }
    catch (err) { return json_({ error: String(err.message || err) }); }
  }
  if (e && e.parameter && e.parameter.api === 'digest') {
    // 親の iPhone のショートカット（「さわの夕ごはん」と Siri に言う／ホーム画面のアイコン）が読む文字だけの一覧
    const ms = Date.now();
    return ContentService.createTextOutput(digestText(summarize(readLog_(), ms).days, ms, true));
  }
  if (e && e.parameter && e.parameter.api === 'list') {
    ensureTriggers_(); // タブレットが数分おきに読むので、ここで足りない自動実行を足す（setup を手で回さなくて済む）
    return json_(summarize(readLog_(), Date.now()));
  }
  return HtmlService.createHtmlOutputFromFile('page')
    .setTitle('さわの夕ごはん')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

// 玄関のタブレットから：本文は JSON {date, status, confirm}（text/plain で送る＝プリフライトなし）
function doPost(e) {
  try {
    const b = JSON.parse(e.postData.contents);
    if (b.api === 'checks') return json_({ checks: applyChecks_(b.ops, b.dates, b.src) });
    return json_(apply_(b.date, b.status, !!b.confirm, 'tablet'));
  } catch (err) {
    return json_({ error: String(err.message || err) });
  }
}

const json_ = (o) => ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);

// スマホの画面（page.html）から google.script.run で呼ぶ
function getState() { return { ...summarize(readLog_(), Date.now()), sawaTopic: sawaTopic_() }; }
function setDinner(date, status) { return { ...apply_(date, status, false, 'phone'), sawaTopic: sawaTopic_() }; }

// ---------- 毎日の自動実行 ----------
// 16時台：親に毎日1回、明日から先の予定の一覧を送る（買い物の計画用。見に行かなくて済むように）
// 今日しめきりの日（あさって）が未入力・まだわからない のままなら優先度を上げる
function onDeadline() {
  const ms = Date.now();
  const days = summarize(readLog_(), ms).days;
  notify_(digestText(days, ms), days.some((d) => d.date === addDaysStr(ymdJst(ms), LEAD_DAYS) && (!d.entered || d.undecided)));
}

// 1日分の見せ方。しめきり前で未入力の日は「未入力」（あてにならないので みんなで食べる とは書かない）
function dayLine(d) {
  const s = STATUS[d.status];
  if (!d.entered && !d.late) return `${d.label} ❔未入力`;
  if (!d.entered) return `${d.label} ${s.icon}${s.label}（入力なし）`;
  if (d.undecided) return `${d.label} ${s.icon}${s.label}（まだわからない のまま）`;
  return `${d.label} ${s.icon}${s.label}`;
}

// 明日から（fromToday なら今日から）、さわが入力した最後の日まで（少なくとも今日しめきりの日まで）
function digestText(days, ms, fromToday = false) {
  const today = ymdJst(ms);
  const due = addDaysStr(today, LEAD_DAYS);
  const ahead = days.filter((d) => (fromToday ? d.date >= today : d.date > today));
  const lastEntered = ahead.reduce((x, d) => (d.entered && d.date > x ? d.date : x), due);
  const lines = ahead.filter((d) => d.date <= lastEntered).map((d) => dayLine(d) + (d.date === due ? '　← 今日しめきり' : ''));
  return `📋 さわの夕ごはん\n${lines.join('\n')}`;
}

// 12時台：あさっての分をさわが自分で選んでいなければ、さわのスマホに催促（押すと選ぶ画面が開く）
function onRemind() {
  const ms = Date.now();
  const day = summarize(readLog_(), ms).days.find((d) => d.date === addDaysStr(ymdJst(ms), LEAD_DAYS));
  if (!day || day.entered) return;
  notify_(`📝 あさって ${day.label}の夕ごはん、まだ選んでないよ。今日16時しめきり（このままだと みんなで食べる）`, true, sawaTopic_(), ScriptApp.getService().getUrl());
}

// さわのスマホ用の ntfy トピック。無ければ推測されにくい名前を作って保存する（スマホ画面の下に出す）
function sawaTopic_() {
  const props = PropertiesService.getScriptProperties();
  let t = props.getProperty('SAWA_TOPIC');
  if (!t) {
    t = 'sawa-' + Utilities.getUuid().replace(/-/g, '').slice(0, 16);
    props.setProperty('SAWA_TOPIC', t);
  }
  return t;
}

// 10時台：今日の朝の確認が無ければ親に知らせる（状態は変えない）
function onMorningCheck() {
  const ms = Date.now();
  const day = summarize(readLog_(), ms).days[0];
  if (day.confirmedAt) return;
  const s = STATUS[day.status];
  notify_(`❔ さわ 今日の夕ごはん：朝の確認なし（${s.icon}${s.label} のまま）`, false);
}

// 最初に1回だけ手で実行する：シートを作り、毎日の自動実行を登録し直す
const TRIGGERS = [['onDeadline', DEADLINE_HOUR], ['onMorningCheck', CONFIRM_BY_HOUR], ['onRemind', REMIND_HOUR]];
function setup() {
  sheet_();
  for (const t of ScriptApp.getProjectTriggers()) ScriptApp.deleteTrigger(t);
  ensureTriggers_();
  if (!PropertiesService.getScriptProperties().getProperty('NTFY_TOPIC')) {
    Logger.log('スクリプト プロパティに NTFY_TOPIC を入れてください');
  }
}

// 足りない自動実行だけ足す（すでにあるものは触らない）
function ensureTriggers_() {
  const have = new Set(ScriptApp.getProjectTriggers().map((t) => t.getHandlerFunction()));
  if (TRIGGERS.every(([fn]) => have.has(fn))) return;
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    const now = new Set(ScriptApp.getProjectTriggers().map((t) => t.getHandlerFunction()));
    for (const [fn, hour] of TRIGGERS) {
      if (!now.has(fn)) ScriptApp.newTrigger(fn).timeBased().atHour(hour).nearMinute(5).everyDays(1).inTimezone(TZ).create();
    }
  } finally {
    lock.releaseLock();
  }
}

// ---------- チェックの共有（玄関のタブレット・各自のスマホ） ----------
// シート checks に追記だけする。日付・キーごとに最後の行が今の状態（届いた順に上書き）
// 返す形：{ 'YYYY-MM-DD': { 'kid1:home_shoes': at, … } }。at が負なら「外した」（-時刻）
const CHECK_HEADER = ['date', 'key', 'done', 'at', 'src', '時刻'];
const CHECK_READ_ROWS = 1500; // 後ろから読む行数（1日100回押しても2週間分）
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const KEY_RE = /^[\w.:-]{1,80}$/;

function parseDates_(s) {
  const dates = String(s || '').split(',').filter(Boolean);
  if (!dates.length || dates.length > 3 || !dates.every((d) => DATE_RE.test(d))) throw new Error('dates が不正: ' + s);
  return dates;
}

// rows: [[date, key, done, at], …]（古い順）
function foldChecks(rows, dates) {
  const out = {};
  for (const d of dates) out[d] = {};
  for (const [date, key, done, at] of rows) {
    if (!out[date]) continue;
    out[date][key] = done === true || done === 'TRUE' ? Number(at) : -Number(at);
  }
  return out;
}

function checkSheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sh = ss.getSheetByName('checks');
  if (!sh) {
    sh = ss.insertSheet('checks');
    sh.getRange(1, 1, 1, CHECK_HEADER.length).setValues([CHECK_HEADER]);
    sh.getRange('A:A').setNumberFormat('@');
    sh.setFrozenRows(1);
  }
  return sh;
}

function readChecks_(dates) {
  const sh = checkSheet_();
  const n = sh.getLastRow();
  if (n < 2) return foldChecks([], dates);
  const from = Math.max(2, n - CHECK_READ_ROWS + 1);
  const rows = sh.getRange(from, 1, n - from + 1, 4).getValues().map(([date, key, done, at]) => [
    date instanceof Date ? Utilities.formatDate(date, TZ, 'yyyy-MM-dd') : String(date), String(key), done, at,
  ]);
  return foldChecks(rows, dates);
}

// ops: [{date, key, done, at}]。書いたあと dates（＋ops の日付）の今の状態を返す
function applyChecks_(ops, dates, src) {
  ops = Array.isArray(ops) ? ops.slice(0, 100) : [];
  for (const o of ops) {
    if (!DATE_RE.test(o.date) || !KEY_RE.test(o.key) || !(Number(o.at) > 0)) throw new Error('op が不正: ' + JSON.stringify(o));
  }
  const want = [...new Set([...(Array.isArray(dates) ? dates : []), ...ops.map((o) => o.date)])].slice(0, 5);
  if (!want.every((d) => DATE_RE.test(d))) throw new Error('dates が不正');
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    if (ops.length) {
      const stamp = Utilities.formatDate(new Date(), TZ, 'yyyy/MM/dd HH:mm:ss');
      const s = String(src || '').slice(0, 20);
      const sh = checkSheet_();
      sh.getRange(sh.getLastRow() + 1, 1, ops.length, CHECK_HEADER.length)
        .setValues(ops.map((o) => [o.date, o.key, !!o.done, Number(o.at), s, stamp]));
    }
    return readChecks_(want);
  } finally {
    lock.releaseLock();
  }
}

// ---------- ゲート（かの・かんの iPhone：帰ってからアプリを開くと、先にやることリストを出す） ----------
// 「かえったら」の時間（積み残しの carry_until まで）に、その子の未チェックが残っていれば "show"。
// 「あとでやる」（checks のキー <kid>:__snooze）を押してから GATE_SNOOZE_MIN 分は "ok"
const TASKS_URL = 'https://takanorima.github.io/door-dashboard/data/tasks.json';
const GATE_CATEGORY = 'evening';
const GATE_SNOOZE_MIN = 30;

function tasks_() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get('tasks');
  if (hit) return JSON.parse(hit);
  const body = UrlFetchApp.fetch(TASKS_URL + '?t=' + Date.now()).getContentText();
  cache.put('tasks', body, 600);
  return JSON.parse(body);
}

// その子が いま 済ませるべき「かえったら」の項目 id（日本時間 ms 時点）。tasks.json と app.js の判定に合わせる
function gateTaskIds(data, kid, ms) {
  const all = (data.members || []).map((m) => m.id);
  const mine = (r) => (!r.members || r.members.includes('all') ? all : r.members).includes(kid);
  const h = hourJst(ms);
  const dow = new Date(ms + 9 * 3600e3).getUTCDay();
  const today = ymdJst(ms);
  const until = data.categories?.[GATE_CATEGORY]?.carry_until;
  const ids = [];
  for (const r of data.routines || []) {
    if (r.category !== GATE_CATEGORY || !mine(r) || r.start_hour >= r.end_hour) continue;
    if (!(r.days || [0, 1, 2, 3, 4, 5, 6]).includes(dow)) continue;
    if (h >= r.start_hour && (h < r.end_hour || (until != null && h < until))) ids.push(r.id);
  }
  for (const t of data.todos || []) {
    if (t.date !== today || !mine(t)) continue;
    if (h >= (t.start_hour ?? 5) && h < (t.end_hour ?? 23) && h >= 15) ids.push(t.id); // 帰宅後の単発だけ
  }
  return ids;
}

// checksToday：{ 'kid2:home_shoes': at, … }（外したら負）
function gateDecide(data, kid, ms, checksToday) {
  if (!(data.members || []).some((m) => m.id === kid)) return 'ok';
  const snooze = checksToday[kid + ':__snooze'] || 0;
  if (snooze > 0 && ms - snooze < GATE_SNOOZE_MIN * 60e3) return 'ok';
  const left = gateTaskIds(data, kid, ms).filter((id) => !((checksToday[kid + ':' + id] || 0) > 0));
  return left.length ? 'show' : 'ok';
}

function gate_(kid, ms) {
  const today = ymdJst(ms);
  return gateDecide(tasks_(), kid, ms, readChecks_([today])[today] || {});
}

if (typeof module !== 'undefined') module.exports = { gateTaskIds, gateDecide, summarize, decide, digestText, dayLine, deadlineMs, ymdJst, addDaysStr, hourJst, foldChecks };
