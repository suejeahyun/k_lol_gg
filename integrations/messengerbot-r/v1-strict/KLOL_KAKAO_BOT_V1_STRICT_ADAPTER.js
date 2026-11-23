/* eslint-disable */
/* V1-visible constants. No legacy endpoint or bearer secret is retained. */
var BOT_CODE_VERSION = "KLOL_KAKAO_BOT_V40_R29_2026_10_14";
var BASE_URL = "https://k-lol-gg.vercel.app";
var WEB_INHOUSE_RESULT_UPLOAD_URL = BASE_URL + "/matches/submit";
var WEB_ADMIN_DISCIPLINE_CREATE_URL = BASE_URL + "/admin/discipline/new";
var WEB_DISCIPLINE_EVIDENCE_URL = BASE_URL + "/discipline/evidence";
var WEB_REGISTRATION_HUB_URL = BASE_URL + "/start";
var WEB_ACCOUNT_DISCIPLINE_URL = BASE_URL + "/account#discipline";
var RECRUIT_ROOM_LABEL = "K롤방 구인구직방";

/* These are dispatch tags only. They are never used as URLs. */
var PARTY_RECRUIT_CREATE_API_URL = "PARTY_CREATE";
var PARTY_RECRUIT_SYNC_API_URL = "PARTY_SYNC";
var PARTY_RECRUIT_FINISH_API_URL = "PARTY_FINISH";
var PARTY_RECRUIT_STATUS_API_URL = "PARTY_STATUS";
var SCRIM_RECRUIT_CREATE_API_URL = "SCRIM_CREATE";
var SCRIM_RECRUIT_STATUS_API_URL = "SCRIM_STATUS";

var PARTY_RECRUIT_SAVE_KEY = "KLOL_PARTY_RECRUIT_LAST_HASH_UNIFIED_V18";
var lastPartyRecruitHash = "";
var RECRUIT_SAVE_KEY = "KLOL_RECRUIT_LAST_HASH_UNIFIED_V24";
var lastRecruitHash = "";
var OPERATION_FORM_SAVE_KEY = "KLOL_OPERATION_FORM_LAST_HASH_V1";
var lastOperationFormHash = "";
var KLOL_V1_OPERATION_RAW_TEXT = "";

function botDiagLog(code) {
  try { Log.i("[KLOL_DIAG] " + code); } catch (ignored) {}
}

function isOpenChatBotInhouseLoadingNotice(text, sender) {
  var normalizedSender = trimText(normalizeText(String(sender || "")));
  var normalizedText = trimText(normalizeText(String(text || ""))).replace(/[ \t]+/g, " ");
  return normalizedSender.indexOf("\uC624\uD508\uCC44\uD305\uBD07") >= 0 &&
    /^\uB0B4\uC804\uAD6C\uC778 \uC591\uC2DD \uBD88\uB7EC\uC624\uB294 \uC911(?:\u2026|\.{3})?$/.test(normalizedText);
}

function isRetiredScrimInput(value) {
  var text = normalizePartyMemberMutationCommandText(value).replace(/ᄍ/g, "ㅉ");
  var member = null;
  if (text.indexOf("//") === 0 || /^\/\s/.test(text)) return false;
  if (text.charAt(0) === "/") text = text.substring(1);
  if (/^\s*\[K-?LOL\.GG\s*(?:멸망전\s*)?스크림\s*(?:구인\s*양식|상세)\]/.test(text)) return true;
  if (/[\r\n\u2028\u2029]/.test(text)) return false;
  member = parseMemberMutationCommand(text);
  if (member && member.surface === "SCRIM") return true;
  return /^(?:멸망전\s*)?스크림\s*(?:(?:구인|모집|현황|목록|상세|참가|확정|취소|마감|종료)(?:\s*#?\d+)?(?:\s+.*)?|#?\s*\d{1,2}\s*(?:쫑|ㅉ|마감|종료))$/.test(text) || /^멸망전\s*스크림$/.test(text);
}

/* Compact copy forms may include a saved-result line before the header. */
function handleCopyRosterForm(text, room, sender, replier) {
  var normalized = normalizePartyMemberMutationCommandText(text);
  var header = null;
  if (normalized.indexOf("//") === 0 || /^\/\s/.test(normalized)) return false;
  if (normalized.charAt(0) === "/") normalized = normalized.substring(1);
  header = /^\s*\[(파티|내전)\s*#\s*([1-9]\d{0,2})\](?:[ \t]+(?:[^\r\n]*[·ㆍ|][ \t]*)?\d{1,2}\/\d{1,2}명)?\s*$/m.exec(normalized);
  if (!header || !/^\s*(?:\d{1,2}|TOP|JUG|MID|ADC|SUP|탑|정글|미드|원딜|서폿)\s*\\?\s*[.)]/im.test(normalized)) return false;
  if (isKlolBotEchoSender(sender)) return true;
  handlePartyRecruitApi("", room || RECRUIT_ROOM_LABEL, String(text || ""), sender, replier, "명단 저장", header[1] === "내전" ? "FEATURES" : "RECRUIT");
  return true;
}

function v1GatewaySucceeded(result) {
  return Boolean(result && result.ok && v1GatewayFailureStatus(result) < 400 && (!result.body || result.body.ok !== false));
}

function v1GatewayFailureStatus(result) {
  var status = Number(result && result.status || 0);
  var bodyStatus = Number(result && result.body && result.body.statusCode || 0);
  if ((status === 0 || (status >= 200 && status < 300)) && bodyStatus >= 400) return bodyStatus;
  return status;
}

function v1GatewayFailureNotice(result, title) {
  var status = v1GatewayFailureStatus(result);
  var code = String(result && result.body && result.body.code || "");
  if (code === "WRONG_PROFILE") {
    return "[K-LOL.GG 휴대폰 봇 업데이트 필요]\n휴대폰 봇 코드를 최신 전체 설치본으로 교체해 주세요.";
  }
  if (code === "KAKAO_V4_TIMESTAMP_STALE") {
    return "[K-LOL.GG 휴대폰 시간 확인]\n휴대폰 날짜와 시간을 자동으로 설정한 뒤 다시 시도해 주세요.";
  }
  if (code === "INVALID_SIGNATURE") {
    return "[K-LOL.GG 연결 설정 확인]\n봇 인증 정보를 확인할 수 없습니다. 관리자에게 문의해주세요.";
  }
  if (status === 401 || status === 403) {
    return title + "\n요청 권한을 확인하지 못했습니다. 최신 전체 설치본인지 확인해 주세요.";
  }
  if (status === 400) {
    var validationReply = String(result && result.body && result.body.reply || "");
    if (validationReply !== "") return validationReply;
    return title + "\n입력 형식이 올바르지 않습니다. 양식을 확인한 뒤 다시 보내주세요.";
  }
  return title + "\n서버 연결이 원활하지 않습니다. 잠시 후 다시 시도해주세요.";
}

function normalizePartyMemberMutationCommandText(value) {
  var text = String(value || "");
  try {
    text = String(java.text.Normalizer.normalize(text, java.text.Normalizer.Form.NFKC));
  } catch (ignoredJavaNormalizationError) {
    try {
      if (typeof text.normalize === "function") text = text.normalize("NFKC");
    } catch (ignoredJsNormalizationError) { String(ignoredJsNormalizationError); }
  }
  return trimText(normalizeText(text).replace(/＃/g, "#")).replace(/[ \t]+/g, " ");
}

function partyMemberMutationNameLength(value) {
  return String(value || "").replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "_").length;
}

function parsePartyMemberMutationCommand(value) {
  var parsed = parseMemberMutationCommand(value);
  if (!parsed || parsed.surface !== "PARTY") return null;
  return {
    command: parsed.command === "ADD" ? "PARTY_MEMBER_ADD" : "PARTY_MEMBER_REMOVE",
    recruitNumber: parsed.recruitNumber,
    name: parsed.name
  };
}

function parseMemberMutationCommand(value) {
  var text = normalizePartyMemberMutationCommandText(value);
  var match = null;
  var recruitNumber = 0;
  var name = "";
  var prefix = "";
  var action = "";
  if (/[\r\n\u2028\u2029]/.test(text)) return null;
  if (text.indexOf("//") === 0 || /^\/\s/.test(text)) return null;
  if (text.charAt(0) === "/") text = text.substring(1);
  match = /^(구인상세|상세|내전\s*(?:상세|명단)|스크림\s*(?:상세|명단))\s+(?:\\?#\s*)?(\d{1,2})\s+((?:(?:예비|대기)\s*)?(?:추가(?:해|하기)?|추기|등록|참가|수정(?:해|하기)?|삭제(?:해|하기)?|삭재|제외|탈퇴))\s+(.+)$/.exec(text);
  if (!match) return null;
  prefix = String(match[1] || "").replace(/\s/g, "");
  recruitNumber = Number(match[2]);
  action = String(match[3] || "");
  name = String(match[4] || "").replace(/^[ \t]+|[ \t]+$/g, "").replace(/[ \t]+/g, " ");
  if (recruitNumber < 1 || recruitNumber > 99 || partyMemberMutationNameLength(name) < 1 || partyMemberMutationNameLength(name) > 80) return null;
  if ((/[\/,，、]/.test(name) && !(prefix.indexOf("내전") === 0 && /추가|추기|등록|참가|수정/.test(action) && (/^[^/]+(\/[^/]*){3,}$/.test(name) || /^[^/]+\/[a-z,\/ ]+$/i.test(name)))) || /[;；]/.test(name) || /^(?:추가|추기|등록|참가|수정|삭제|삭재|제외|탈퇴)(?:\s|$)/.test(name)) return null;
  if (/[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/.test(name)) return null;
  return {
    surface: prefix.indexOf("내전") === 0 ? "INHOUSE" : prefix.indexOf("스크림") === 0 ? "SCRIM" : "PARTY",
    profileId: prefix.indexOf("내전") === 0 ? "FEATURES" : "RECRUIT",
    command: (/추가|추기|등록|참가|수정/.test(action) ? "ADD" : "REMOVE"),
    recruitNumber: recruitNumber,
    name: name
  };
}

function handleMemberMutationCommand(text, room, sender, replier) {
  var parsed = parseMemberMutationCommand(text);
  if (!parsed) return false;
  handlePartyRecruitApi(
    parsed.command,
    room || RECRUIT_ROOM_LABEL,
    String(text || ""),
    sender,
    replier,
    "명단 " + (parsed.command === "ADD" ? "추가" : "삭제"),
    parsed.profileId
  );
  return true;
}

function handleRecruitCodeCommand(value, room, sender, replier) {
  var text = normalizePartyMemberMutationCommandText(value), match = null;
  if (/[\r\n\u2028\u2029]/.test(text) || text.indexOf("//") === 0 || /^\/\s/.test(text)) return false;
  if (text.charAt(0) === "/") text = text.substring(1);
  if (/^파티되돌리기\s+[2-9A-HJ-NP-Z]{5}-[2-9A-HJ-NP-Z]{5}\s+[1-9]\d{0,9}$/i.test(text)) {
    if (!isKlolBotEchoSender(sender)) handlePartyRecruitApi("", room || RECRUIT_ROOM_LABEL, String(value || ""), sender, replier, "명단 복구", "RECRUIT");
    return true;
  }
  match = /^(?:구인상세|상세)\s+(\S+)(?:\s+(.+))?$/.exec(text);
  if (match && match[2] && !parseMemberMutationCommand("상세 1 " + match[2])) return false;
  match = match || /^구인(?:마감|쫑|종료)\s+(\S+)$/.exec(text) || /^(\S+?)\s*(?:쫑|ㅉ|ᄍ|마감|종료)$/.exec(text);
  if (!match || !/^[2-9A-HJ-NP-Z]{5}-[2-9A-HJ-NP-Z]{5}$/.test(match[1].toUpperCase())) return false;
  if (isKlolBotEchoSender(sender)) return true;
  handlePartyRecruitApi("", room || RECRUIT_ROOM_LABEL, String(value || ""), sender, replier, "파티 모집", "RECRUIT");
  return true;
}

function handleInhouseFinishCommand(value, room, sender, replier) {
  var text = normalizePartyMemberMutationCommandText(value).replace(/ᄍ/g, "ㅉ");
  if (!/^\/?내전[^\S\r\n\u2028\u2029]*#?[^\S\r\n\u2028\u2029]*[1-9]\d{0,2}[^\S\r\n\u2028\u2029]*(?:쫑|ㅉ|마감|종료)$/.test(text)) return false;
  if (!isKlolBotEchoSender(sender)) handlePartyRecruitApi("", room, String(value), sender, replier, "내전 마감", "FEATURES");
  return true;
}

function v1ExtractSeasonRecruitNoFromSnapshot(text) {
  var lines = normalizeText(String(text || "")).split("\n");
  var headerText = lines.slice(0, 8).join("\n");
  var match = headerText.match(/(?:내전\s*(?:번호|NO|No|no)\s*[:：]?\s*#?\s*)(\d{1,3})/i);
  if (!match) match = headerText.match(/#\s*(\d{1,3})\s*(?:협곡\s*내전|협곡내전|내전)/i);
  if (!match) match = headerText.match(/(?:협곡\s*내전|협곡내전|내전)\s*(?:하실분|하실\s*분|구인|모집)?\s*#\s*(\d{1,3})/i);
  if (!match) match = headerText.match(/(?:협곡\s*내전|협곡내전|내전)\s*#\s*(\d{1,3})/i);
  if (match && Number(match[1]) >= 1 && Number(match[1]) <= 999) return Number(match[1]);
  return 1;
}

function v1SeasonApplyCompleteNotice() {
  return "[K-LOL.GG 구인구직방 참가 자동 등록 완료]\n내전 시작 10분전에 디스코드 내전 대기방으로 와주세요.";
}

function isSeasonApplySnapshotEnvelope(text) {
  var normalized = trimText(normalizeText(String(text || "")));
  var legacyForm = false;
  if (normalized.indexOf("//") === 0 || /^\/\s/.test(normalized)) return false;
  if (normalized.charAt(0) === "/") normalized = normalized.substring(1);
  legacyForm = /^\s*\*참가\s*신청\s*양식\*\s*$/m.test(normalized) && /^\s*EX\)\s*1\./im.test(normalized);
  return /^\s*📢\s*내전하실분\s*#\s*\d{1,3}\s*$/m.test(normalized) &&
    /^\s*》\s*(?:협곡|칼바람|증바람|증강칼바람)\s*$/m.test(normalized) &&
    /^\s*》\s*20\d{2}-\d{2}-\d{2}\s+(?:[01]?\d|2[0-3])\s*:\s*[0-5]\d\s*시작(?:\s+.*?)?\s*$/m.test(normalized) &&
    /^\s*👥\s*\d{1,2}\s*\/\s*\d{1,2}\s*명\s*$/m.test(normalized) &&
    legacyForm;
}

function isCompleteEmptySeasonApplySnapshot(text) {
  var lines = [];
  var capacityMatch = null;
  var capacity = 0;
  var slots = {};
  var row = null;
  var i = 0;
  var slotNo = 0;
  var value = "";
  text = trimText(normalizeText(String(text || "")));
  if (!isSeasonApplySnapshotEnvelope(text)) return false;
  if (text.indexOf("//") === 0 || /^\/\s/.test(text)) return false;
  if (text.charAt(0) === "/") text = text.substring(1);
  capacityMatch = text.match(/^\s*👥\s*\d{1,2}\s*\/\s*(\d{1,2})\s*명\s*$/m);
  if (!capacityMatch) return false;
  capacity = Number(capacityMatch[1]);
  if (capacity < 2 || capacity > 20) return false;
  lines = text.split("\n");
  for (i = 0; i < lines.length; i += 1) {
    row = trimText(String(lines[i] || "")).match(/^(\d{1,2})\s*\\?\s*[.)]\s*(.*)$/);
    if (!row) continue;
    slotNo = Number(row[1]);
    if (slotNo < 1 || slotNo > capacity) return false;
    value = trimText(String(row[2] || ""));
    if (value !== "") return false;
    slots[String(slotNo)] = true;
  }
  for (i = 1; i <= capacity; i += 1) {
    if (!slots[String(i)]) return false;
  }
  return Object.keys(slots).length === capacity;
}

function isSeasonApplyCandidateMessage(text) {
  var lines = [];
  var i = 0;
  var line = "";
  var row = null;
  text = normalizeText(String(text || ""));
  if (isPartyRecruitLikeMessage(text) && !isSeasonApplySnapshotEnvelope(text)) return false;
  if (!hasSeasonApplyForm(text) && !hasSeasonApplyWord(text)) return false;
  lines = text.split("\n");
  for (i = 0; i < lines.length; i++) {
    line = trimText(String(lines[i] || ""));
    if (isSeasonApplyExampleLine(line)) continue;
    row = line.match(/^(\d{1,2})(?:(?:\s*\\?\s*[.)])|\s+)(.*)$/);
    if (row && trimText(String(row[2] || "")) != "") return true;
  }
  return isCompleteEmptySeasonApplySnapshot(text);
}

function sendSearchPlayerCommand(text, room, sender, replier) {
  var result = null;
  var reply = "";
  try {
    result = KLOL_V1_GATEWAY.send("FEATURES", text, sender);
    if (v1GatewayFailureStatus(result) === 429) {
      replier.reply("[전적 검색 제한]\n잠시 후 다시 시도해주세요.");
      return;
    }
    if (!v1GatewaySucceeded(result)) {
      replier.reply(v1GatewayFailureNotice(result, "[전적 검색 오류]"));
      return;
    }
    reply = KLOL_V1_GATEWAY.replyText(result);
    if (reply != "") {
      replier.reply(reply);
      return;
    }
    replier.reply("[전적 검색 서버 응답 확인 필요]\n서버 응답이 비어 있습니다.");
  } catch (error) {
    replier.reply("[전적 검색 처리 오류]\n잠시 후 다시 시도해주세요.");
  }
}

function sendOpenchatCommand(text, replier) {
  var result = null;
  var reply = "";
  try {
    result = KLOL_V1_GATEWAY.send("FEATURES", text, "");
    if (!v1GatewaySucceeded(result)) {
      replier.reply(v1GatewayFailureNotice(result, "[전적/명령어 서버 오류]"));
      return;
    }
    reply = KLOL_V1_GATEWAY.replyText(result);
    if (reply != "") {
      replier.reply(reply);
      return;
    }
    replier.reply("[전적/명령어 서버 응답 확인 필요]\n서버 응답이 비어 있습니다.");
  } catch (error) {
    replier.reply("[전적/명령어 처리 오류]\n잠시 후 다시 시도해주세요.");
  }
}

function fetchSeasonRecruitStatusText(roomLabel, text, sender) {
  var result = null;
  var reply = "";
  try {
    result = KLOL_V1_GATEWAY.send("FEATURES", text, sender);
    if (!result.body) return "[내전현황 API 오류]\nJSON 응답이 아닙니다.\n잠시 후 다시 시도해주세요.";
    if (!v1GatewaySucceeded(result)) return v1GatewayFailureNotice(result, "[내전현황 오류]");
    if (result.body.empty === true) return "__NO_SEASON_RECRUIT_STATUS__";
    reply = KLOL_V1_GATEWAY.replyText(result);
    if (reply != "") return reply;
    return "[내전현황]\n현황 응답이 비어 있습니다.";
  } catch (error) {
    return "[내전현황 API 오류]\n잠시 후 다시 시도해주세요.";
  }
}

function handleSeasonApplyMessage(roomLabel, text, sender, replier) {
  var hash = "";
  var saved = "";
  var result = null;
  var reply = "";
  var recruitNo = v1ExtractSeasonRecruitNoFromSnapshot(text);
  try {
    text = normalizeText(text);
    hash = makeHash("season-apply:" + roomLabel + ":" + sender + ":" + String(Math.floor(new Date().getTime() / 10000)) + ":" + String(recruitNo) + ":" + text);
    if (lastRecruitHash == hash) return;
    saved = DataBase.getDataBase(RECRUIT_SAVE_KEY);
    if (saved == hash) {
      lastRecruitHash = hash;
      return;
    }
    result = KLOL_V1_GATEWAY.send("FEATURES", text, sender);
    if (!v1GatewaySucceeded(result)) {
      replier.reply(v1GatewayFailureNotice(result, "[참가 신청 등록 오류]"));
      return;
    }
    reply = KLOL_V1_GATEWAY.replyText(result);
    if (reply != "") {
      if (replier.reply(reply) === false) return;
      lastRecruitHash = hash;
      DataBase.setDataBase(RECRUIT_SAVE_KEY, hash);
      return;
    }
    if (result.body && result.body.ok === true && Number(result.body.pending || 0) === 0) {
      if (replier.reply(v1SeasonApplyCompleteNotice()) === false) return;
      lastRecruitHash = hash;
      DataBase.setDataBase(RECRUIT_SAVE_KEY, hash);
      return;
    }
    replier.reply("[참가 신청 등록 서버 응답 확인 필요]\n서버 응답이 비어 있습니다.");
  } catch (error) {
    replier.reply("[참가 신청 등록 API 오류]\n잠시 후 다시 시도해주세요.");
  }
}

function handlePartyRecruitApi(apiTag, roomLabel, text, sender, replier, label, profileId) {
  var result = null;
  var reply = "";
  try {
    result = KLOL_V1_GATEWAY.send(profileId || "RECRUIT", text, sender);
    if (!v1GatewaySucceeded(result)) {
      replier.reply(v1GatewayFailureNotice(result, "[K-LOL.GG " + label + "]"));
      return false;
    }
    reply = KLOL_V1_GATEWAY.replyText(result);
    if (result.body && (result.body.ignored === true || result.body.empty === true) && !result.body.reply) {
      return v1GatewaySucceeded(result);
    }
    if (result.body && result.body.reply !== undefined && String(result.body.reply || "") === "" && result.ok) {
      return result.body.ok !== false;
    }
    if (reply != "") {
      return replier.reply(reply) !== false && v1GatewaySucceeded(result);
    }
    replier.reply("[K-LOL.GG " + label + "]\n서버 응답을 확인하지 못했습니다. 잠시 후 다시 시도해주세요.");
    return false;
  } catch (error) {
    replier.reply("[K-LOL.GG " + label + "]\n서버 연결이 원활하지 않습니다. 잠시 후 다시 시도해주세요.");
    return false;
  }
}

function fetchPartyRecruitStatusText(silentWhenEmpty, messageText, room, sender) {
  var result = null;
  try {
    result = KLOL_V1_GATEWAY.send("RECRUIT", messageText, sender);
    if (!v1GatewaySucceeded(result)) return v1GatewayFailureNotice(result, "[K-LOL.GG 구인구직 현황]");
    if (result.body && result.body.empty === true && silentWhenEmpty) return "__NO_ACTIVE_PARTY_RECRUIT__";
    return KLOL_V1_GATEWAY.replyText(result);
  } catch (error) {
    return "[K-LOL.GG 구인구직 현황]\n\n현황을 불러오지 못했습니다.\n잠시 후 다시 시도해주세요.";
  }
}

function handleOperationFormMessage(room, text, sender, replier) {
  var hash = "";
  var saved = "";
  var result = null;
  var reply = "";
  try {
    text = canonicalizeOperationCandidateForGateway(KLOL_V1_OPERATION_RAW_TEXT || text);
    hash = makeHash("operation-form:" + room + ":" + sender + ":" + text);
    if (lastOperationFormHash == hash) return;
    saved = DataBase.getDataBase(OPERATION_FORM_SAVE_KEY);
    if (saved == hash) {
      lastOperationFormHash = hash;
      return;
    }
    result = KLOL_V1_GATEWAY.send("FEATURES", text, sender);
    if (!v1GatewaySucceeded(result)) {
      replier.reply(v1GatewayFailureNotice(result, "[K-LOL.GG 운영 양식]"));
      return;
    }
    if (result.body && result.body.duplicate === true && v1GatewaySucceeded(result)) {
      lastOperationFormHash = hash;
      DataBase.setDataBase(OPERATION_FORM_SAVE_KEY, hash);
      return;
    }
    reply = KLOL_V1_GATEWAY.replyText(result);
    if (reply != "") {
      if (replier.reply(reply) === false) return;
      if (v1GatewaySucceeded(result)) {
        lastOperationFormHash = hash;
        DataBase.setDataBase(OPERATION_FORM_SAVE_KEY, hash);
      }
      return;
    }
    replier.reply("[K-LOL.GG 운영 양식]\n서버 응답을 확인하지 못했습니다. 잠시 후 다시 시도해주세요.");
  } catch (error) {
    replier.reply("[K-LOL.GG 운영 양식]\n서버 연결이 원활하지 않습니다. 잠시 후 다시 시도해주세요.");
  }
}

/*
 * V40 R2's active site-first branch never creates a managed image session.
 * With normal settings and a clean session store, imageDB therefore produces
 * no reply and no HTTP request. Keep that exact active behavior here.
 */
function handleManagedImage(room, sender, imageBase64, replier) {
  return false;
}

function replyManagedImageFallback(room, sender, replier) {
  return false;
}

/*
 * Operation-form routing is intentionally structural. The canonical V1
 * predicate remains available as isOperationFormCompleteMessage in the built
 * artifact, while response() uses this candidate predicate so an incomplete
 * form can receive the server's field-specific validation reply.
 */
function normalizeOperationCandidateText(value) {
  var input = String(value || "");
  var output = "";
  var index = 0;
  var code = 0;
  input = input.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  input = input.replace(/[\u00a0\u2007\u202f\u3000]/g, " ");
  for (index = 0; index < input.length; index += 1) {
    code = input.charCodeAt(index);
    output += code >= 65281 && code <= 65374 ? String.fromCharCode(code - 65248) : input.charAt(index);
  }
  return output;
}

function makeOperationCandidateLabelRegex(label) {
  var compact = normalizeOperationCandidateText(label).replace(/\s+/g, "");
  var pattern = "";
  var index = 0;
  var character = "";
  for (index = 0; index < compact.length; index += 1) {
    character = compact.charAt(index).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (index > 0) pattern += "\\s*";
    pattern += character;
  }
  return new RegExp(
    "^\\s*(?:(?:\\(\\s*)?\\d+\\s*(?:\\\\\\s*)?(?:[.)]\\s*)?)?" +
    pattern + "(?:\\s*:\\s*|\\s+|(?=$)|(?=\\())"
  );
}

function hasOperationCandidateLabelWithSyntax(text, label) {
  var lines = normalizeOperationCandidateText(text).split("\n");
  var pattern = makeOperationCandidateLabelRegex(label);
  var index = 0;
  for (index = 0; index < lines.length; index += 1) {
    if (hasOperationCandidateFieldSyntax(lines[index]) && pattern.test(lines[index])) return true;
  }
  return false;
}

function hasOperationCandidateFieldSyntax(line) {
  line = normalizeOperationCandidateText(line);
  return /^\s*(?:\(\s*)?\d+\s*(?:\\\s*)?[.)]/.test(line) || /:/.test(line);
}

function operationCandidateDefinitions() {
  return [
    ["friends", "지인", ["지인 이름", "지인 닉네임", "이용기간", "디스코드 닉네임 변경"]],
    ["suggestions", "건의", ["본인 이름 및 닉네임", "건의 사유", "건의 내용"]],
    ["meetups", "(?:모임|정모)", ["주최자 이름 및 닉네임", "일자", "장소", "참여자 명단"]],
    ["leaves", "외출", ["이름 및 닉네임", "외출기간", "외출사유", "외출범위"]]
  ];
}

function detectOperationFormHeaderType(text, forms) {
  var lines = normalizeOperationCandidateText(text).split("\n");
  var formIndex = 0;
  var lineIndex = 0;
  var pattern = null;
  for (formIndex = 0; formIndex < forms.length; formIndex += 1) {
    pattern = new RegExp(
      "^\\s*(?:[-*#>》•▪▶]\\s*)?(?:(?:\\(\\s*)?\\d+\\s*(?:\\\\\\s*)?[.)]\\s*)?" +
      "(?:<|&lt;)\\s*" + forms[formIndex][1] + "\\s*(?:>|&gt;)\\s*$",
      "i"
    );
    for (lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      if (pattern.test(lines[lineIndex])) return forms[formIndex][0];
    }
  }
  return "";
}

function detectOperationFormCandidateType(text) {
  var forms = operationCandidateDefinitions();
  var normalized = normalizeOperationCandidateText(text);
  var headerType = detectOperationFormHeaderType(normalized, forms);
  var bestType = "";
  var bestScore = 0;
  var tied = false;
  var formIndex = 0;
  var labelIndex = 0;
  var score = 0;
  if (headerType != "") return headerType;
  for (formIndex = 0; formIndex < forms.length; formIndex += 1) {
    score = 0;
    for (labelIndex = 0; labelIndex < forms[formIndex][2].length; labelIndex += 1) {
      if (hasOperationCandidateLabelWithSyntax(normalized, forms[formIndex][2][labelIndex])) score += 1;
    }
    if (score > bestScore) {
      bestType = forms[formIndex][0];
      bestScore = score;
      tied = false;
    } else if (score == bestScore && score > 0) {
      tied = true;
    }
  }
  return bestScore >= 2 && !tied ? bestType : "";
}

function isOperationFormCandidateMessage(text) {
  return detectOperationFormCandidateType(text) != "";
}

function canonicalizeOperationCandidateForGateway(text) {
  var normalized = normalizeOperationCandidateText(text);
  var formType = detectOperationFormCandidateType(normalized);
  var forms = operationCandidateDefinitions();
  var labels = [];
  var lines = normalized.split("\n");
  var formIndex = 0;
  var lineIndex = 0;
  var labelIndex = 0;
  var match = null;
  for (formIndex = 0; formIndex < forms.length; formIndex += 1) {
    if (forms[formIndex][0] == formType) labels = forms[formIndex][2];
  }
  if (formType == "") return trimText(normalized);
  for (lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    for (labelIndex = 0; labelIndex < labels.length; labelIndex += 1) {
      if (!hasOperationCandidateFieldSyntax(lines[lineIndex])) continue;
      match = makeOperationCandidateLabelRegex(labels[labelIndex]).exec(lines[lineIndex]);
      if (!match) continue;
      lines[lineIndex] = labels[labelIndex] + ": " + lines[lineIndex].substring(match[0].length);
      break;
    }
  }
  return trimText(lines.join("\n"));
}
