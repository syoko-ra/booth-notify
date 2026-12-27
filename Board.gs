/**
 * 予約済みの時間帯を、館内モニターのページ（booth.html）へJSONで渡すWebアプリ。
 *
 * カレンダーの公開ICSにはCORSヘッダが無く、ブラウザから直接読めないので間に挟む。
 *
 * - 予約はCalendarAppで読む。失敗したら公開ICSに切り替える（予約者名は取れない）
 * - URLを知っていれば誰でも読めるので、予約者名は ?staff= の値が
 *   スクリプトプロパティ BOARD_STAFF_KEY と一致したときだけ返す
 * - 読み取りに失敗しても ok:false と空の busy を返し、モニターの表示を止めない
 */

// 予約カレンダーの公開ICSのURL。CalendarAppで読めないときに使う
var ICS_URL = PropertiesService.getScriptProperties().getProperty('BOOTH_ICS_URL');
// 応答の rev に載せる版の印。Webアプリはデプロイし直すまで古い版で動くので、反映されたかをこれで確かめる
var BOARD_CODE_REV = '2026-08-07a';
// 名前ありと名前なしでキャッシュを分ける。混ざると、キーの無い相手にも予約者名が返ってしまう
var BOARD_CACHE_KEY = 'booth_busy_v2';          // 名前なし
var BOARD_CACHE_KEY_STAFF = 'booth_busy_v2s';   // 名前あり
var BOARD_STAFF_KEY_PROP = 'BOARD_STAFF_KEY';   // スクリプトプロパティの名前
var BOARD_CACHE_SEC = 30; // モニターは60秒おきに読むので、予約が画面に出るまで最大90秒
var BOARD_RANGE_DAYS = 21; // 今日から何日分を返すか。モニターに出す期間より長めに取る

/** {ok, rev, staff, updated, busy:[{s, e, n}]} を返す。s は開始、e は終了、n は予約者名（キーが一致したときだけ）。 */
function doGet(e) {
  var staffKey = PropertiesService.getScriptProperties().getProperty(BOARD_STAFF_KEY_PROP);
  var isStaff = !!(staffKey && e && e.parameter && e.parameter.staff === staffKey);
  var cacheKey = isStaff ? BOARD_CACHE_KEY_STAFF : BOARD_CACHE_KEY;

  var cache = CacheService.getScriptCache();
  var hit = cache.get(cacheKey);
  if (hit) return asJson(hit);

  var body;
  try {
    body = JSON.stringify({ ok: true, rev: BOARD_CODE_REV, staff: isStaff, updated: jstStamp(new Date()), busy: fetchBusy(isStaff) });
    cache.put(cacheKey, body, BOARD_CACHE_SEC);
  } catch (err) {
    body = JSON.stringify({ ok: false, error: String(err), updated: jstStamp(new Date()), busy: [] });
  }
  return asJson(body);
}

function asJson(text) {
  return ContentService.createTextOutput(text).setMimeType(ContentService.MimeType.JSON);
}

/**
 * 今日から BOARD_RANGE_DAYS 日分の、予約済みの時間帯を返す。
 * カレンダーの権限が切れてもモニターに空き状況を出せるように、失敗したら公開ICSで読む。
 */
function fetchBusy(withNames) {
  var now = new Date();
  var from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  var to = new Date(from.getTime() + BOARD_RANGE_DAYS * 86400000);
  try {
    return fetchBusyFromCalendar(from, to, withNames);
  } catch (err) {
    return fetchBusyFromIcs(from, to);
  }
}

/** 予約用アカウントの既定のカレンダーから、予約済みの時間帯を読む。 */
function fetchBusyFromCalendar(from, to, withNames) {
  var events = CalendarApp.getDefaultCalendar().getEvents(from, to);
  var out = [];
  events.forEach(function (ev) {
    var item = { s: jstStamp(ev.getStartTime()), e: jstStamp(ev.getEndTime()) };
    if (withNames) {
      var n = pickBookerName(ev.getTitle());
      if (n) item.n = n;
    }
    out.push(item);
  });
  out.sort(function (a, b) { return a.s < b.s ? -1 : 1; });
  return out;
}

/**
 * 予定のタイトルから、モニターに出す名前を取り出す。
 * サイトからの予約は「電話ブース予約 (山田太郎)」の形なので、末尾の括弧の中を使う。
 * スタッフが手で入れた予定は、書いてある用途がそのまま案内になるのでタイトルを出す。
 */
function pickBookerName(title) {
  title = String(title || '').trim();
  if (!title) return null;
  if (title === '休業（自動ブロック）') return '休業'; // Holiday.gs の BLOCK_TITLE と同じ文字にする
  var m = title.match(/\(([^()]+)\)\s*$/);
  if (m) return m[1].trim();
  return title.length > 20 ? title.slice(0, 20) + '…' : title;
}

/** 公開ICSから予約済みの時間帯を読む。予約者名は含まれない。 */
function fetchBusyFromIcs(from, to) {
  var res = UrlFetchApp.fetch(ICS_URL, { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) {
    throw new Error('ICS取得に失敗: HTTP ' + res.getResponseCode());
  }
  // ICSの長い行は折り返され、続きの行は空白かタブで始まる。つなげてから読む
  var text = res.getContentText().replace(/\r?\n[ \t]/g, '');

  var out = [];
  var blocks = text.split('BEGIN:VEVENT');
  for (var i = 1; i < blocks.length; i++) {
    var b = blocks[i].split('END:VEVENT')[0];
    var s = pickIcsDate(b, 'DTSTART');
    var e = pickIcsDate(b, 'DTEND');
    if (!s || !e) continue;
    if (e <= from || s >= to) continue;
    out.push({ s: jstStamp(s), e: jstStamp(e) });
  }
  out.sort(function (a, b2) { return a.s < b2.s ? -1 : 1; });
  return out;
}

/**
 * DTSTART / DTEND の行から Date を作る。
 * 日付だけ（終日の予定）、末尾が Z（UTC）、TZID付き（地域の時刻）の3つの形がある。
 */
function pickIcsDate(block, key) {
  var m = block.match(new RegExp('^' + key + '[^:\\r\\n]*:([0-9TZ]+)', 'm'));
  if (!m) return null;
  var v = m[1];
  if (/^\d{8}$/.test(v)) { // 20260806（終日）
    return new Date(+v.substr(0, 4), +v.substr(4, 2) - 1, +v.substr(6, 2));
  }
  var y = +v.substr(0, 4), mo = +v.substr(4, 2) - 1, d = +v.substr(6, 2);
  var h = +v.substr(9, 2), mi = +v.substr(11, 2), se = +v.substr(13, 2);
  if (/Z$/.test(v)) return new Date(Date.UTC(y, mo, d, h, mi, se));
  return new Date(y, mo, d, h, mi, se); // TZID付きは、スクリプトのタイムゾーン（Asia/Tokyo）の時刻として読む
}

/** 日本時間の 'yyyy-MM-ddTHH:mm' にする。 */
function jstStamp(date) {
  return Utilities.formatDate(date, 'Asia/Tokyo', "yyyy-MM-dd'T'HH:mm");
}

/** 動作確認用。モニターに返すJSONを、名前なしと名前ありの両方でログに出す。 */
function testBoardFeed() {
  var cache = CacheService.getScriptCache();
  cache.remove(BOARD_CACHE_KEY);
  cache.remove(BOARD_CACHE_KEY_STAFF);
  console.log('名前なし: ' + doGet().getContent());
  var key = PropertiesService.getScriptProperties().getProperty(BOARD_STAFF_KEY_PROP);
  if (key) {
    console.log('名前あり: ' + doGet({ parameter: { staff: key } }).getContent());
  } else {
    console.log('名前あり: 未確認（スクリプトプロパティ ' + BOARD_STAFF_KEY_PROP + ' が未設定）');
  }
}
