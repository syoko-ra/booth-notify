/**
 * 休業日の予約枠を塞ぐ。通年で予約を受け付けるようになったので、今は使っていない。
 *
 * 営業日カレンダー（公開ICS）に「営業日」の予定が無い平日を休業日とみなし、
 * 予約カレンダーに 10:00〜18:00 の予定を入れる。予約スケジュールは予定と重なる枠を
 * 出さないので、これで休業日の枠が消える。
 *
 * - 営業日に戻った日は、ここで入れた予定だけを消す
 * - 営業日が1日も読めないときは何もしない。読み取りの失敗で平日をすべて塞がないため
 * - 1時間おきに動くので、急な休業の反映は最大1時間後になる
 */

// 営業日カレンダーの公開ICSのURL
var EIGYOBI_ICS_URL = PropertiesService.getScriptProperties().getProperty('OPEN_DAYS_ICS_URL');
var BLOCK_TITLE = '休業（自動ブロック）';
var BLOCK_RANGE_DAYS = 16;   // 予約を受け付ける14日先までに、余裕を2日足した
var BLOCK_START_HOUR = 10;   // 予約スケジュールの受付時間に合わせる
var BLOCK_END_HOUR = 18;
var HOLIDAY_ALERTED_KEY = 'holiday_alerted_ids';   // 警告した予約のID。同じ予約を何度も知らせない
var HOLIDAY_ERROR_KEY = 'holiday_last_error_day';  // 最後にエラーを知らせた日

/** 最初に1回だけ実行する。カレンダーの権限を承認し、1時間おきのトリガーを作る。 */
function setupHoliday() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncHolidayBlocks') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('syncHolidayBlocks').timeBased().everyHours(1).create();
  syncHolidayBlocks();
}

/** 休業日にブロックを作り、営業日に戻った日のブロックを消す。1時間おきに動く。 */
function syncHolidayBlocks() {
  var open;
  try {
    open = fetchOpenDays();
  } catch (e) {
    reportHolidayError('営業日カレンダーを読めませんでした: ' + e);
    return;
  }
  if (!open.count) {
    reportHolidayError('営業日が1日も見つからないので、ブロックは作りませんでした。カレンダーが非公開になっていないか確認してください');
    return;
  }

  var cal = CalendarApp.getDefaultCalendar();
  var today = startOfToday();
  var created = [], removed = [], warnings = [];

  for (var i = 0; i < BLOCK_RANGE_DAYS; i++) {
    var day = new Date(today.getTime() + i * 86400000);
    if (day.getDay() === 0 || day.getDay() === 6) continue; // 土日は予約スケジュールの側で受け付けない前提
    var s = new Date(day); s.setHours(BLOCK_START_HOUR, 0, 0, 0);
    var e = new Date(day); e.setHours(BLOCK_END_HOUR, 0, 0, 0);
    var label = dayLabel(day);
    var events = cal.getEvents(s, e);
    var blocks = events.filter(function (ev) { return ev.getTitle() === BLOCK_TITLE; });
    var others = events.filter(function (ev) { return ev.getTitle() !== BLOCK_TITLE; });

    if (open.days[dayKey(day)]) {
      // 営業日。予約や手で入れた予定は残し、自動のブロックだけを消す
      blocks.forEach(function (ev) { ev.deleteEvent(); });
      if (blocks.length) removed.push(label);
    } else {
      // 休業日
      if (!blocks.length) {
        cal.createEvent(BLOCK_TITLE, s, e);
        created.push(label);
      }
      // すでに入っている予約は消さず、Slackで1回だけ知らせる
      others.forEach(function (ev) {
        if (markAlerted(ev.getId())) {
          warnings.push(label + ' ' +
            Utilities.formatDate(ev.getStartTime(), 'Asia/Tokyo', 'HH:mm') + '〜' +
            Utilities.formatDate(ev.getEndTime(), 'Asia/Tokyo', 'HH:mm'));
        }
      });
    }
  }

  var lines = [];
  if (created.length) lines.push('休業日の予約枠をブロックしました: ' + created.join('・'));
  if (removed.length) lines.push('営業日に戻ったので、ブロックを解除しました: ' + removed.join('・'));
  if (warnings.length) {
    lines.push('*休業日に予約が入っています（要連絡）*: ' + warnings.join(' / '));
    lines.push('（詳細は「電話ブース」カレンダー / 予約用アカウントのメール）');
  }
  if (lines.length) {
    console.log(lines.join('\n'));
    postToSlack('*休業日ブロック*\n' + lines.join('\n'));
  } else {
    console.log('変更なし（営業日 ' + open.count + '日 / 対象 ' + BLOCK_RANGE_DAYS + '日）');
  }
}

/**
 * 公開ICSから、今日から BLOCK_RANGE_DAYS 日分の営業日を集める。
 * タイトルに「営業日」を含む予定だけを見て、毎週の繰り返しは1日ずつに分ける。
 * 返り値: { days: {'yyyy-MM-dd': true}, count: 期間内の営業日の数 }
 */
function fetchOpenDays() {
  var res = UrlFetchApp.fetch(EIGYOBI_ICS_URL, { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('HTTP ' + res.getResponseCode());
  var text = res.getContentText().replace(/\r?\n[ \t]/g, ''); // 折り返された行をつなげる

  var today = startOfToday();
  var days = {};
  var blocks = text.split('BEGIN:VEVENT');
  for (var i = 1; i < blocks.length; i++) {
    var b = blocks[i].split('END:VEVENT')[0];
    if (!/^SUMMARY:.*営業日/m.test(b)) continue;
    if (/^STATUS:CANCELLED/m.test(b)) continue;
    var start = pickIcsDate(b, 'DTSTART'); // Board.gs の関数
    if (!start) continue;

    var rrule = (b.match(/^RRULE:(.+)$/m) || [])[1];
    if (!rrule) {
      days[dayKey(start)] = true;
      continue;
    }

    var rule = {};
    rrule.split(';').forEach(function (kv) {
      var p = kv.split('=');
      rule[p[0]] = p[1];
    });
    if (rule.FREQ !== 'WEEKLY') continue; // 毎週以外の繰り返しは使っていないので、営業日に数えない

    var dowMap = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
    var byday = {};
    (rule.BYDAY || '').split(',').forEach(function (d) {
      if (dowMap[d] !== undefined) byday[dowMap[d]] = true;
    });
    var interval = +(rule.INTERVAL || 1);
    // UNTILはUTCで書かれることがあるが、受付時間は日をまたがないので日付だけで比べる
    var untilKey = rule.UNTIL ? icsDigitsToKey(rule.UNTIL) : null;

    var exdates = {};
    var exMatches = b.match(/^EXDATE[^:]*:(.+)$/mg) || [];
    exMatches.forEach(function (line) {
      line.replace(/^EXDATE[^:]*:/, '').split(',').forEach(function (v) {
        exdates[icsDigitsToKey(v)] = true;
      });
    });

    var startMid = new Date(start.getFullYear(), start.getMonth(), start.getDate());
    for (var j = 0; j < BLOCK_RANGE_DAYS; j++) {
      var day = new Date(today.getTime() + j * 86400000);
      if (!byday[day.getDay()]) continue;
      if (day < startMid) continue;
      var key = dayKey(day);
      if (untilKey && key > untilKey) continue;
      if (exdates[key]) continue;
      if (interval > 1 && weeksBetween(startMid, day) % interval !== 0) continue;
      days[key] = true;
    }
  }

  var count = 0;
  for (var j2 = 0; j2 < BLOCK_RANGE_DAYS; j2++) {
    if (days[dayKey(new Date(today.getTime() + j2 * 86400000))]) count++;
  }
  return { days: days, count: count };
}

/** 予約のIDを警告済みとして記録する。初めてのIDなら true を返す。 */
function markAlerted(id) {
  var props = PropertiesService.getScriptProperties();
  var ids = JSON.parse(props.getProperty(HOLIDAY_ALERTED_KEY) || '[]');
  if (ids.indexOf(id) !== -1) return false;
  ids.push(id);
  if (ids.length > 200) ids = ids.slice(-200);
  props.setProperty(HOLIDAY_ALERTED_KEY, JSON.stringify(ids));
  return true;
}

/** エラーをログに残す。1時間おきに動くので、Slackへ知らせるのは1日1回にする。 */
function reportHolidayError(msg) {
  console.error(msg);
  var props = PropertiesService.getScriptProperties();
  var todayKey = dayKey(new Date());
  if (props.getProperty(HOLIDAY_ERROR_KEY) === todayKey) return;
  if (postToSlack('*休業日ブロックのエラー*\n' + msg)) {
    props.setProperty(HOLIDAY_ERROR_KEY, todayKey);
  }
}

function startOfToday() {
  var now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

function dayKey(date) {
  return Utilities.formatDate(date, 'Asia/Tokyo', 'yyyy-MM-dd');
}

function dayLabel(date) {
  return Utilities.formatDate(date, 'Asia/Tokyo', 'M/d(E)');
}

/** ICSの日時（20260805T100000 など）の日付の部分を 'yyyy-MM-dd' にする。 */
function icsDigitsToKey(v) {
  var m = String(v).match(/^(\d{4})(\d{2})(\d{2})/);
  return m ? m[1] + '-' + m[2] + '-' + m[3] : '';
}

/** 日曜始まりで数えた週の差。隔週などの繰り返し（INTERVAL）の判定に使う。 */
function weeksBetween(a, b) {
  var aw = a.getTime() - a.getDay() * 86400000;
  var bw = b.getTime() - b.getDay() * 86400000;
  return Math.round((bw - aw) / (7 * 86400000));
}

/** 動作確認用。カレンダーには書き込まず、営業日と休業日の判定をログに出す。 */
function testHolidayParse() {
  var open = fetchOpenDays();
  var today = startOfToday();
  var out = ['営業日 ' + open.count + '日 / 対象 ' + BLOCK_RANGE_DAYS + '日'];
  for (var i = 0; i < BLOCK_RANGE_DAYS; i++) {
    var day = new Date(today.getTime() + i * 86400000);
    var kind = (day.getDay() === 0 || day.getDay() === 6) ? '土日（対象外）'
      : open.days[dayKey(day)] ? '営業日' : '休業日（ブロック対象）';
    out.push(dayLabel(day) + ' ' + kind);
  }
  console.log(out.join('\n'));
}
