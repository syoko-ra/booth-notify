/**
 * 個室ブースの予約メールを探して、Slackへ通知する。
 *
 * 予約用のGoogleアカウントには、Googleカレンダーの予約スケジュールから
 * 確定とキャンセルのメールが届く。これを5分おきに探す。設置の手順は README.md にある。
 *
 * スクリプトプロパティ:
 *   SLACK_BOT_TOKEN        BotのBot User OAuth Token（xoxb-…）
 *   SLACK_CHANNEL_ID       投稿先のチャンネルID（C0123456789 の形）
 *   SLACK_MENTION_USER_ID  メンションする人のID（U0XXXXXXXXX の形、任意）
 */

// Slackへの投稿が成功したスレッドにだけ付ける。失敗したものは次の回でもう一度送る
var LABEL_NAME = 'Slack通知済み';
// 予約メールの件名には、予約スケジュールの名前「電話ブース予約」が必ず入る。
// 送信元はカレンダーの持ち主のアカウントになるので、送信元だけで探すと見つからない
var SEARCH_QUERY = 'newer_than:2d -label:"' + LABEL_NAME +
  '" (subject:"電話ブース予約" OR from:calendar-notification@google.com)';

/**
 * 設定の確認。実際の予約が無くても、プロパティ・Gmail検索・Slack投稿をまとめて確かめられる。
 * Slackにテスト通知が1件届く。メールのラベルは変えない。
 */
function test() {
  var props = PropertiesService.getScriptProperties();
  var results = [];
  results.push((props.getProperty('SLACK_BOT_TOKEN') ? '設定済み' : '未設定') + ': SLACK_BOT_TOKEN');
  results.push((props.getProperty('SLACK_CHANNEL_ID') ? '設定済み' : '未設定') + ': SLACK_CHANNEL_ID');
  var mention = props.getProperty('SLACK_MENTION_USER_ID');
  results.push((mention ? 'メンション先: <@' + mention + '>' : 'メンション先: なし（SLACK_MENTION_USER_ID が未設定）'));

  var me = Session.getActiveUser().getEmail();
  results.push('実行アカウント: ' + me + '（予約用アカウントで実行すること）');

  try {
    var recent = GmailApp.search('from:(calendar-notification@google.com) newer_than:7d', 0, 10).length;
    results.push('Gmail検索: 成功（直近7日のカレンダー通知メール ' + recent + '件）');
  } catch (e) {
    results.push('Gmail検索: 失敗 ' + e);
  }

  var text = '*電話ブースSlack通知のテスト*\n' + results.join('\n') +
    '\nこのメッセージが届いていれば、Slackの設定は正常です。';
  var ok = postToSlack(text);
  results.push(ok ? 'Slack投稿: 成功' : 'Slack投稿: 失敗（実行ログのエラーを確認。not_in_channel はBotが未招待、channel_not_found はIDの間違い、invalid_auth はトークンの間違い）');
  console.log(results.join('\n'));
}

/**
 * 通知が来ないときの調査。トリガーの有無、検索に当たった件数、直近2日の受信メールをSlackとログに出す。
 * 受信メールは送信元と件名だけを出し、本文は出さない。
 */
function diagnose() {
  var out = ['*電話ブース通知の診断*'];

  var trigs = ScriptApp.getProjectTriggers().map(function (t) {
    return t.getHandlerFunction() + '(' + t.getEventType() + ')';
  });
  out.push(trigs.length ? 'トリガー: ' + trigs.join(', ') : 'トリガー: なし（setup を実行してください）');

  try {
    out.push('検索に当たったメール: ' + GmailApp.search(SEARCH_QUERY, 0, 20).length + '件');
    out.push('（検索条件: `' + SEARCH_QUERY + '`）');
  } catch (e) {
    out.push('検索エラー: ' + e);
  }

  var label = GmailApp.getUserLabelByName(LABEL_NAME);
  out.push(label ? 'ラベル「' + LABEL_NAME + '」: あり（付与済み ' + label.getThreads(0, 50).length + '件）'
                 : 'ラベル: 未作成');

  out.push('直近2日の受信メール（送信元 / 件名）');
  var recent = GmailApp.search('newer_than:2d', 0, 15);
  if (!recent.length) {
    out.push('（受信メールが1件もありません）');
  } else {
    recent.forEach(function (th) {
      var m = th.getMessages()[th.getMessageCount() - 1];
      var labeled = th.getLabels().some(function (l) { return l.getName() === LABEL_NAME; });
      out.push((labeled ? '[済] ' : '[未] ') + m.getFrom() + ' / ' + m.getSubject());
    });
  }
  out.push('予約メールの件名や送信元が検索条件と違う場合は、SEARCH_QUERY を直してください');

  var text = out.join('\n');
  console.log(text);
  postToSlack(text);
}

/** 最初に1回だけ実行する。権限を承認し、ラベルと5分おきのトリガーを作る。 */
function setup() {
  GmailApp.getUserLabelByName(LABEL_NAME) || GmailApp.createLabel(LABEL_NAME);
  // Holiday.gs のトリガーを消さないように、自分の分だけ作り直す
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'checkBookings') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('checkBookings').timeBased().everyMinutes(5).create();
  checkBookings(); // その場で1回動かして確かめる
}

/** まだ通知していない予約メールを探し、Slackへ投稿する。5分おきに動く。 */
function checkBookings() {
  var label = GmailApp.getUserLabelByName(LABEL_NAME) || GmailApp.createLabel(LABEL_NAME);
  var threads = GmailApp.search(SEARCH_QUERY, 0, 20);
  threads.forEach(function (thread) {
    var msg = thread.getMessages()[thread.getMessageCount() - 1];
    var text = buildSlackText(msg.getSubject(), msg.getPlainBody());
    if (postToSlack(text)) {
      thread.addLabel(label);
    }
  });
}

/** 予約メールの件名と本文から、Slackに投稿する文を作る。 */
function buildSlackText(subject, body) {
  var kind = '予約関連の通知';
  if (/キャンセル|Cancell?ed/.test(subject)) kind = '*予約キャンセル*';
  else if (/更新|変更|Rescheduled|Updated/.test(subject)) kind = '*予約変更*';
  else if (/予約が完了|新しい予約|Booked|予約が確定/.test(subject)) kind = '*新しい予約*';

  var lines = [kind];
  // 件名の例: 予約が完了しました: 電話ブース予約 (山田太郎) - 2026年 8月 3日 (月) 午後5:30 ～ 午後6時 (JST) (…)
  var m = subject.match(/[:：]\s*.+?\s*\((.+?)\)\s*-\s*(.+?)\s*\(JST\)/);
  if (m) {
    lines.push('名前: ' + m[1]);
    lines.push('日時: ' + m[2]);
  } else {
    // 件名の形が変わって読み取れないときも、通知を落とさず件名をそのまま送る
    lines.push('件名: ' + subject);
  }

  // 本文の形は決まっていないので、日時や連絡先らしい行だけを拾う
  var picked = [];
  var interesting = /(\d{1,2}月\s?\d{1,2}日|\d{1,2}:\d{2}|電話|メール|@|様|さん)/;
  var noise = /(https?:\/\/|カレンダー|Google|返信|通知|配信停止|unsubscribe|=+|-{4,})/i;
  body.split('\n').forEach(function (ln) {
    ln = ln.trim();
    if (ln && picked.length < 8 && interesting.test(ln) && !noise.test(ln)) picked.push(ln);
  });
  if (picked.length) {
    lines.push('---');
    lines = lines.concat(picked);
  }
  lines.push('（詳細は「電話ブース」カレンダー / 予約用アカウントのメール）');
  return lines.join('\n');
}

/**
 * Slackへ投稿し、成功したら true を返す。
 * SLACK_MENTION_USER_ID があれば、先頭にその人へのメンションを付ける。
 */
function postToSlack(text) {
  var props = PropertiesService.getScriptProperties();
  var token = props.getProperty('SLACK_BOT_TOKEN');
  var channel = props.getProperty('SLACK_CHANNEL_ID');
  var mention = props.getProperty('SLACK_MENTION_USER_ID');
  if (mention) text = '<@' + mention + '>\n' + text;
  if (!token || !channel) {
    console.error('SLACK_BOT_TOKEN / SLACK_CHANNEL_ID が未設定');
    return false;
  }
  try {
    var res = UrlFetchApp.fetch('https://slack.com/api/chat.postMessage', {
      method: 'post',
      contentType: 'application/json; charset=utf-8',
      headers: { Authorization: 'Bearer ' + token },
      payload: JSON.stringify({ channel: channel, text: text }),
      muteHttpExceptions: true,
    });
    var json = JSON.parse(res.getContentText());
    if (!json.ok) console.error('Slack API error: ' + json.error);
    return json.ok === true;
  } catch (e) {
    console.error('Slack送信失敗: ' + e);
    return false;
  }
}
