/* eslint-disable */
/* MessengerBot R legacy. Delivery uses only the notification session explicitly paired by an operator. */
function createOperationalAlertWorker(io) {
  var session = null;
  var consecutiveFailures = 0;
  var stateKey = "KLOL_OPERATIONAL_ALERT_STATE_V1";
  var labels = {
    server: "서버 상태 조회",
    dailyClose: "카카오 06시 마감",
    statistics: "경기 통계 반영",
    riot: "Riot 연동",
    siteNotices: "카카오 충원 알림"
  };
  var keys = ["server", "dailyClose", "statistics", "riot", "siteNotices"];
  function store(state) {
    var text = JSON.stringify(state);
    io.write(stateKey, text);
    if (io.read(stateKey) !== text) throw new Error("STATE_WRITE_FAILED");
  }
  function register(room, message, replier, packageName) {
    if (packageName !== "com.kakao.talk" || room !== io.read("KLOL_OPERATIONAL_ALERT_ROOM") ||
        !replier || !io.enter()) return false;
    try {
      var code = io.read("KLOL_OPERATIONAL_ALERT_PAIRING_CODE");
      if (session || !/^[a-f0-9]{32}$/.test(code) || message !== "운영알림연결 " + code) return false;
      if (!io.request()) return false;
      io.write("KLOL_OPERATIONAL_ALERT_PAIRING_CODE", "");
      if (io.read("KLOL_OPERATIONAL_ALERT_PAIRING_CODE") !== "") return false;
      session = replier;
      return true;
    } finally { io.leave(); }
  }
  function poll() {
    if (!session || !io.enter()) return;
    try {
      var observation = io.request();
      var statuses = {};
      if (observation && observation.contract === "KLOL_OPERATIONAL_ALERTS_V1" && observation.statuses) {
        consecutiveFailures = 0;
        statuses = observation.statuses;
        statuses.server = "CLEAR";
      } else {
        consecutiveFailures += 1;
        if (consecutiveFailures < 2) return;
        statuses.server = "ATTENTION";
      }
      var previous = JSON.parse(io.read(stateKey) || "{}");
      var next = {};
      var changes = [];
      for (var i = 0; i < keys.length; i += 1) {
        var key = keys[i];
        var before = previous[key] === "ATTENTION" ? "ATTENTION" : "CLEAR";
        var current = statuses[key];
        next[key] = current === "ATTENTION" || current === "CLEAR" ? current : before;
        if (next[key] !== before) changes.push((next[key] === "ATTENTION" ? "이상 · " : "복구 · ") + labels[key]);
      }
      if (!changes.length) return;
      store(next);
      // Store the transition before sending. When send is uncertain, avoid sending it twice.
      if (session.reply("[K-LOL.GG 운영 알림]\n" + changes.join("\n") + "\n관리자 홈에서 확인해 주세요.") === false) store(previous);
    } catch (ignoredFailure) {
      // Never print credentials, room identities, response text, or exceptions.
    } finally { io.leave(); }
  }
  return { register: register, poll: poll, stop: function () { session = null; } };
}

var KLOL_OPERATIONAL_ALERT = (function () {
  if (typeof java === "undefined" || typeof DataBase === "undefined") return null;
  var lock = new java.util.concurrent.locks.ReentrantLock();
  function read(key) { return String(DataBase.getDataBase(key) || ""); }
  function write(key, value) { DataBase.setDataBase(key, String(value)); }
  function request() {
    var url = read("KLOL_OPERATIONAL_ALERT_ORIGIN");
    var secret = read("KLOL_OPERATIONAL_ALERT_SECRET");
    if (!/^https:\/\/[A-Za-z0-9.-]+$/.test(url) || !/^[a-f0-9]{64}$/.test(secret)) return null;
    try {
      var response = org.jsoup.Jsoup.connect(url + "/api/integrations/kakao/operational-alerts").followRedirects(false)
        .ignoreContentType(true).ignoreHttpErrors(true).header("Authorization", "Bearer " + secret)
        .header("Accept", "application/json").maxBodySize(4096).timeout(5000).execute();
      if (response.statusCode() !== 200) return null;
      var parsed = JSON.parse(String(response.body()));
      return parsed.contract === "KLOL_OPERATIONAL_ALERTS_V1" && parsed.statuses ? parsed : null;
    } catch (ignoredFailure) { return null; }
  }
  var worker = createOperationalAlertWorker({
    read: read, write: write, request: request,
    enter: function () { return lock.tryLock(); }, leave: function () { lock.unlock(); }
  });
  var timer = setInterval(worker.poll, 60000);
  return { register: worker.register, stop: function () { clearInterval(timer); worker.stop(); } };
}());

function response(room, msg, sender, isGroupChat, replier, imageDB, packageName) {
  if (!KLOL_OPERATIONAL_ALERT || !/^운영알림연결 [a-f0-9]{32}$/.test(String(msg)) || !replier || !replier.reply) return;
  if (KLOL_OPERATIONAL_ALERT.register(String(room), String(msg), { reply: function (text) { return replier.reply(text); } }, String(packageName))) {
    replier.reply("운영 알림 수신 방을 연결했어요.");
  }
}

function onStartCompile() { if (KLOL_OPERATIONAL_ALERT) KLOL_OPERATIONAL_ALERT.stop(); }
