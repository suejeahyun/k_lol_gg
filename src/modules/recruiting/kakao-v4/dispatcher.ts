import { createHash } from "node:crypto";

import type { VerifiedKakaoWebhookIntent } from "../infrastructure/kakao-signature";
import {
  KAKAO_V4_EVENT_SCOPE,
  hashKakaoV4EventId,
  partyCompatTargetStatuses,
  scrimCompatTargetStatuses,
  sealRecruitingCommand,
  type RecruitingCommand,
} from "../application/commands";
import type { RecruitingCodeTarget, RecruitingCommandResult, RecruitingCompatTargetInput, RecruitingPartyReplay, RecruitingPartyReplayInput } from "../application/ports";
import { isPartyFormCode } from "../application/party-copy-snapshot";
import { decodeV1StrictScrimTimeText } from "../domain/v1-strict-scrim-time";
import { recruitingOperatingDateKey } from "../domain/operating-day";
import { parseRecruitFormReference } from "../domain/kakao-recruit-reference";
import {
  KakaoAssistantError,
  type KakaoOpenChatStatusDto,
  type KakaoPlayerRecordDto,
  type KakaoRankingDto,
  type KakaoScheduledNoticeDto,
  type KakaoSeasonSnapshotCommand,
  type KakaoSeasonSnapshotDto,
  type KakaoV4StaticReceiptDto,
} from "../kakao-assistant/domain";
import type { OperationFormPayloadByType, OperationFormType } from "../operation-forms/domain";
import type { OperationFormMutationResult } from "../operation-forms/postgres-operation-forms";
import { usesKakaoV1StrictResponse, type KakaoV4CommandEnvelope } from "./domain";
import type { KakaoV4InstallationAuthorization } from "./installation-scope";
import {
  v1StrictPartyDetailReply,
  v1StrictPartyStatusReply,
  v1StrictPartyTemplate,
} from "./v1-strict-party-replies";
import {
  inhouseCopyFormReply,
  inhouseSaveReply,
  v1StrictOperationFormReply,
  v1StrictPlayerRecordReply,
  v1StrictRankingReply,
  v1StrictSeasonReply,
} from "./v1-strict-replies";
import {
  requiredProfileForKakaoV4Command,
  type CanonicalKakaoV4Command,
  type KakaoV4RecruitTarget,
} from "./canonical-command";

type SignedAssistantInput = Readonly<{
  actorPrincipalId: string;
  intent: VerifiedKakaoWebhookIntent;
  requestKey: string;
  scope: string;
  now?: Date;
}>;

export type KakaoV4RecruitingPort = Readonly<{
  handle(command: RecruitingCommand): Promise<RecruitingCommandResult>;
  findPartyEventReplay?(input: RecruitingPartyReplayInput): Promise<RecruitingPartyReplay | null>;
  resolveCompatTarget(input: RecruitingCompatTargetInput): Promise<Readonly<{ id: string; revision: number }> | null>;
  resolvePartyRecruitCode?(input: Readonly<{ sourceRoomId: string; code: string }>): Promise<RecruitingCodeTarget | null>;
  resolveScrimUpsert(input: Readonly<{
    sourceRoomId: string;
    recruitDate: string;
    requestedScrimNumber: number | null;
  }>): Promise<Readonly<{
    scrimNumber: number;
    existing: KakaoOpenChatStatusDto["scrims"][number] | null;
  }> | null>;
}>;

export type KakaoV4AssistantPort = Readonly<{
  getOpenChatStatus(input: SignedAssistantInput & Readonly<{
    projection?: "PARTY" | "SCRIM";
    partyTarget?: Readonly<{ recruitDate: string; recruitNumber: number; partyId?: string }>;
    now?: Date;
    afterMutation?: boolean;
  }>): Promise<Readonly<{ body: KakaoOpenChatStatusDto; replayed: boolean }>>;
  syncSeasonSnapshot(input: SignedAssistantInput & Readonly<{
    command: KakaoSeasonSnapshotCommand;
    requestId: string;
    afterMutation?: boolean;
  }>): Promise<Readonly<{ body: KakaoSeasonSnapshotDto; replayed: boolean }>>;
  getPlayerRecord?(input: SignedAssistantInput & Readonly<{ query: string; mode: "RECORD" | "RECENT" }>): Promise<Readonly<{ body: KakaoPlayerRecordDto; replayed: boolean }>>;
  getRanking?(input: SignedAssistantInput): Promise<Readonly<{ body: KakaoRankingDto; replayed: boolean }>>;
  getScheduledNotice?(input: SignedAssistantInput & Readonly<{ slot: string | null }>): Promise<Readonly<{ body: KakaoScheduledNoticeDto; replayed: boolean }>>;
  recordV4StaticReply?(input: SignedAssistantInput & Readonly<{ legacyReply: string }>): Promise<Readonly<{ body: KakaoV4StaticReceiptDto; replayed: boolean }>>;
}>;

export type KakaoV4OperationFormsPort = Readonly<{
  submit(input: Readonly<{
    actorPrincipalId: string;
    intent: VerifiedKakaoWebhookIntent;
    requestId: string;
    idempotency: Readonly<{ requestKey: string; bodyDigestHex: string; eventScope: typeof KAKAO_V4_EVENT_SCOPE }>;
    formType: OperationFormType;
    payload: OperationFormPayloadByType[OperationFormType];
  }>): Promise<OperationFormMutationResult>;
}>;

export type KakaoV4DispatchContext = Readonly<{
  envelope: KakaoV4CommandEnvelope;
  keyId: string;
  requestDigestHex: string;
  requestId: string;
  authorization: KakaoV4InstallationAuthorization;
  /** Trusted server instant; the envelope timestamp is only an authentication input. */
  now?: Date;
}>;

export type KakaoV4DispatcherResult = Readonly<{
  kind: "PARTY" | "SCRIM" | "SEASON" | "PLAYER" | "OPERATIONS";
  action: CanonicalKakaoV4Command["action"];
  aggregate: unknown;
  legacyReply: string;
  replayed: boolean;
}>;

export class KakaoV4DispatcherError extends Error {
  constructor(
    readonly code: "PROFILE_MISMATCH" | "NOT_FOUND" | "INVALID_COMMAND" | "INVALID_FORM" | "UNAVAILABLE",
    readonly missingFields: readonly string[] = Object.freeze([]),
  ) {
    super(code);
    this.name = "KakaoV4DispatcherError";
  }
}

function deterministicAggregateId(eventId: string, domain: "PARTY" | "SCRIM") {
  const hex = createHash("sha256").update(`klol-v4:${domain.toLowerCase()}:aggregate:v1\0${eventId}`).digest("hex").slice(0, 32).split("");
  hex[12] = "4";
  hex[16] = ["8", "9", "a", "b"][Number.parseInt(hex[16]!, 16) % 4]!;
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

function actorPrincipalId(envelope: KakaoV4CommandEnvelope) {
  return `bot:kakao:v4:${envelope.installationId}`;
}

function authorizationIntent(context: KakaoV4DispatchContext): VerifiedKakaoWebhookIntent {
  return Object.freeze({
    kind: "KAKAO_HMAC" as const,
    keyId: context.keyId,
    timestampSeconds: context.envelope.timestamp,
    nonce: context.envelope.nonce,
    installationId: context.envelope.installationId,
    deliveryId: context.envelope.eventId,
    roomId: context.authorization.roomId,
    senderId: context.envelope.senderId,
    bodyDigestHex: context.requestDigestHex,
    requireNonceClaim: true as const,
    transactionRecheck: true as const,
  });
}

function signedInput(context: KakaoV4DispatchContext): SignedAssistantInput {
  return Object.freeze({
    actorPrincipalId: actorPrincipalId(context.envelope),
    intent: authorizationIntent(context),
    requestKey: context.envelope.eventId,
    scope: KAKAO_V4_EVENT_SCOPE,
    now: context.now,
  });
}

function commandMetadata(context: KakaoV4DispatchContext, expectedRevision: number) {
  return {
    actor: {
      kind: "BOT" as const,
      principalId: actorPrincipalId(context.envelope),
      authorizationIntent: authorizationIntent(context),
      commandSource: "KAKAO_V4" as const,
    },
    requestId: context.requestId,
    expectedRevision,
    issuedAt: new Date(context.envelope.timestamp * 1_000).toISOString(),
    idempotency: {
      scope: KAKAO_V4_EVENT_SCOPE,
      keyHash: hashKakaoV4EventId(context.envelope.eventId),
      requestFingerprint: new Uint8Array(32),
      bodyDigestHex: context.requestDigestHex,
    },
  };
}

type PartyMemberMutationAction = "ADD" | "REMOVE";
type PartyMemberMutationOutcome = "APPLIED" | "ALREADY_PRESENT" | "NOT_FOUND";

function partyMemberMutationReply(input: Readonly<{
  recruitNumber: number;
  action: PartyMemberMutationAction;
  outcome: PartyMemberMutationOutcome;
  name: string;
  slotNo: number | null;
  substitute: boolean | null;
  memberCount: number;
  reserveCount: number;
  maximumMembers: number;
}>) {
  const slotLabel = input.slotNo !== null && input.substitute !== null
    ? ` · ${input.substitute ? `예비 ${String(input.slotNo)}번` : `${String(input.slotNo)}번`}`
    : "";
  const outcomeLine = input.action === "ADD"
    ? input.outcome === "APPLIED"
      ? `추가 완료: ${input.name}${slotLabel}`
      : `이미 명단에 있습니다: ${input.name}${slotLabel}`
    : input.outcome === "APPLIED"
      ? `삭제 완료: ${input.name}${slotLabel}`
      : `명단에서 찾지 못했습니다: ${input.name}`;
  return [
    `[K-LOL.GG 파티 #${String(input.recruitNumber)} 명단]`,
    outcomeLine,
    `현재 ${String(input.memberCount)}/${String(input.maximumMembers)}명 · 예비 ${String(input.reserveCount)}명`,
  ].join("\n");
}

function partyMemberBusinessReply(input: Readonly<{
  recruitNumber: number;
  name: string;
  reason: "TARGET_NOT_FOUND" | "AMBIGUOUS_MEMBER" | "RECRUIT_MEMBER_LIMIT_EXCEEDED";
}>) {
  if (input.reason === "TARGET_NOT_FOUND") return [
    `[K-LOL.GG 파티 #${String(input.recruitNumber)} 명단]`,
    "현재 운영일의 수정 가능한 모집을 찾지 못했습니다.",
    "구인현황에서 모집번호를 확인해 주세요.",
  ].join("\n");
  if (input.reason === "AMBIGUOUS_MEMBER") return [
    `[K-LOL.GG 파티 #${String(input.recruitNumber)} 명단]`,
    `동명이인이 있어 자동 삭제할 수 없습니다: ${input.name}`,
    "상세 전체 양식에서 삭제할 사람의 줄을 비운 뒤 전송해 주세요.",
  ].join("\n");
  return [
    `[K-LOL.GG 파티 #${String(input.recruitNumber)} 명단]`,
    "참가자와 예비 명단의 전체 한도(99명)에 도달했습니다.",
    `추가하지 못한 이름: ${input.name}`,
  ].join("\n");
}

function partyMemberResultData(
  data: RecruitingCommandResult["body"]["data"],
  expected: Readonly<{ recruitNumber: number; action: PartyMemberMutationAction; name: string }>,
) {
  const outcome = data.outcome;
  const memberCount = data.memberCount;
  const reserveCount = data.reserveCount;
  const maximumMembers = data.maximumMembers;
  const slotNo = data.slotNo;
  const substitute = data.substitute;
  if (
    data.action !== expected.action ||
    (outcome !== "APPLIED" && outcome !== "ALREADY_PRESENT" && outcome !== "NOT_FOUND") ||
    (expected.action === "ADD" && outcome === "NOT_FOUND") ||
    (expected.action === "REMOVE" && outcome === "ALREADY_PRESENT") ||
    typeof memberCount !== "number" || !Number.isSafeInteger(memberCount) || memberCount < 0 ||
    typeof reserveCount !== "number" || !Number.isSafeInteger(reserveCount) || reserveCount < 0 ||
    typeof maximumMembers !== "number" || !Number.isSafeInteger(maximumMembers) || maximumMembers < 1 ||
    (slotNo !== null && (typeof slotNo !== "number" || !Number.isSafeInteger(slotNo) || slotNo < 1 || slotNo > 99)) ||
    (substitute !== null && typeof substitute !== "boolean") ||
    ((slotNo === null) !== (substitute === null))
  ) return null;
  return Object.freeze({
    recruitNumber: typeof data.recruitNumber === "number" ? data.recruitNumber : expected.recruitNumber,
    action: expected.action,
    outcome,
    name: typeof data.name === "string" && data.name.length > 0 ? data.name : expected.name,
    slotNo,
    substitute,
    memberCount,
    reserveCount,
    maximumMembers,
  });
}

function partyTemplate(input: Parameters<typeof v1StrictPartyTemplate>[0]) {
  return v1StrictPartyTemplate(input);
}

function scrimLines(scrim: KakaoOpenChatStatusDto["scrims"][number], v1Strict = false) {
  const organizer = "organizerText" in scrim && typeof scrim.organizerText === "string" ? scrim.organizerText : null;
  const participants = [scrim.requesterLineup, scrim.opponentLineup]
    .flatMap((lineup) => lineup ? Object.values(lineup) : [])
    .filter((name): name is string => typeof name === "string" && name.length > 0);
  return [
    `#${scrim.scrimNumber} ${scrim.requesterTeamName ?? "요청팀 미정"} vs ${scrim.opponentTeamName ?? "상대구함"} / ${scrimTime(scrim, v1Strict)} / ${scrimRule(scrim)} / ${scrimStatusLabel(scrim.status)}`,
    `주최자: ${organizer || "미입력"}${participants.length > 0 ? ` · 참여 ${participants.join(", ")}` : ""}`,
  ].join("\n");
}

function scrimMemberMutationReply(input: Readonly<{
  recruitNumber: number;
  action: "ADD" | "REMOVE";
  outcome: "APPLIED" | "ALREADY_PRESENT" | "NOT_FOUND";
  name: string;
}>) {
  const outcomeLine = input.action === "ADD"
    ? input.outcome === "APPLIED"
      ? `추가 완료: ${input.name}`
      : `이미 명단에 있습니다: ${input.name}`
    : input.outcome === "APPLIED"
      ? `삭제 완료: ${input.name}`
      : `명단에서 찾지 못했습니다: ${input.name}`;
  return [`[K-LOL.GG 스크림 #${input.recruitNumber} 명단]`, outcomeLine].join("\n");
}

function scrimMemberBusinessReply(input: Readonly<{
  recruitNumber: number;
  name: string;
  reason: "TARGET_NOT_FOUND" | "AMBIGUOUS_SCRIM_PARTICIPANT" | "SCRIM_PARTICIPANT_LIMIT_EXCEEDED";
}>) {
  if (input.reason === "TARGET_NOT_FOUND") return [
    `[K-LOL.GG 스크림 #${input.recruitNumber} 명단]`,
    "현재 운영일의 수정 가능한 스크림을 찾지 못했습니다.",
    "스크림현황에서 번호를 확인해 주세요.",
  ].join("\n");
  if (input.reason === "AMBIGUOUS_SCRIM_PARTICIPANT") return [
    `[K-LOL.GG 스크림 #${input.recruitNumber} 명단]`,
    `양 팀에 같은 이름이 있어 자동 삭제할 수 없습니다: ${input.name}`,
    "스크림 상세 양식에서 해당 라인의 이름을 지운 뒤 전송해 주세요.",
  ].join("\n");
  return [
    `[K-LOL.GG 스크림 #${input.recruitNumber} 명단]`,
    "우리 팀의 다섯 라인이 모두 찼습니다.",
    `추가하지 못한 이름: ${input.name}`,
  ].join("\n");
}

function scrimStatusReply(scrims: KakaoOpenChatStatusDto["scrims"], v1Strict = false) {
  if (scrims.length === 0) return "[K-LOL.GG 스크림 현황]\n\n현재 모집중/확정된 스크림이 없습니다.";
  return `[K-LOL.GG 스크림 현황]\n🔎 전체 양식: 스크림상세 번호\n\n${scrims.map((scrim) => `${scrimLines(scrim, v1Strict)}\n└ 스크림상세 ${scrim.scrimNumber}`).join("\n")}`;
}

function scrimStatusLabel(status: string) {
  const labels: Readonly<Record<string, string>> = {
    RECRUITING: "모집중", MATCHED: "매칭완료", CONFIRMED: "확정",
    COMPLETED: "완료", CANCELED: "취소", CANCELLED: "취소",
  };
  return labels[status] ?? status;
}

function scrimTime(scrim: Pick<KakaoOpenChatStatusDto["scrims"][number], "scheduledAt" | "memo">, v1Strict = false) {
  if (!scrim.scheduledAt) return v1Strict ? decodeV1StrictScrimTimeText(scrim.memo) ?? "미정" : "미정";
  const value = new Date(scrim.scheduledAt);
  if (Number.isNaN(value.getTime())) return "미정";
  const kst = new Date(value.getTime() + 9 * 60 * 60 * 1_000);
  return `${kst.getUTCMonth() + 1}/${kst.getUTCDate()} ${String(kst.getUTCHours()).padStart(2, "0")}:${String(kst.getUTCMinutes()).padStart(2, "0")}`;
}

function scrimRule(scrim: Pick<KakaoOpenChatStatusDto["scrims"][number], "seriesRuleText" | "bestOf">) {
  return scrim.seriesRuleText ?? (scrim.bestOf ? `${scrim.bestOf}판` : "판수 미정");
}

function scrimFormLines(scrim: KakaoOpenChatStatusDto["scrims"][number], v1Strict = false) {
  const requester = scrim.requesterLineup ?? { top: null, jungle: null, mid: null, adc: null, support: null };
  const opponent = scrim.opponentLineup ?? { top: null, jungle: null, mid: null, adc: null, support: null };
  return [
    `운영일: ${scrim.recruitDate}`,
    `번호: #${scrim.scrimNumber}`,
    `일시: ${scrimTime(scrim, v1Strict)}`,
    `방식: ${scrimRule(scrim)}`,
    `주최자: ${"organizerText" in scrim && typeof scrim.organizerText === "string" ? scrim.organizerText : ""}`,
    "",
    `우리팀: ${scrim.requesterTeamName ?? ""}`,
    `TOP: ${requester.top ?? ""}`,
    `JUG: ${requester.jungle ?? ""}`,
    `MID: ${requester.mid ?? ""}`,
    `ADC: ${requester.adc ?? ""}`,
    `SUP: ${requester.support ?? ""}`,
    "",
    `상대팀: ${scrim.opponentTeamName ?? ""}`,
    `TOP: ${opponent.top ?? ""}`,
    `JUG: ${opponent.jungle ?? ""}`,
    `MID: ${opponent.mid ?? ""}`,
    `ADC: ${opponent.adc ?? ""}`,
    `SUP: ${opponent.support ?? ""}`,
  ];
}

function scrimDetailReply(scrim: KakaoOpenChatStatusDto["scrims"][number], v1Strict = false) {
  return [
    "[K-LOL.GG 멸망전 스크림 상세]", "", scrimLines(scrim, v1Strict), "", ...scrimFormLines(scrim, v1Strict),
  ].join("\n");
}

function scrimTemplate(recruitDate: string, scrimNumber: number | null = null) {
  return [
    "[K-LOL.GG 스크림 구인 양식]", "", `운영일: ${recruitDate}`, `번호: #${scrimNumber ?? "자동배정"}`, "",
    "일시: ", "방식: 3판2선", "주최자: ", "", "우리팀: ", "TOP: ", "JUG: ", "MID: ", "ADC: ", "SUP: ", "",
    "상대팀: ", "TOP: ", "JUG: ", "MID: ", "ADC: ", "SUP: ",
  ].join("\n");
}

function inhouseModeSelection(unsupportedMode: string | null) {
  return [
    "[K-LOL.GG 내전 종목 선택]",
    ...(unsupportedMode ? [`지원하지 않는 종목입니다: ${unsupportedMode}`] : []),
    "",
    "원하는 종목을 선택해주세요.",
    "- /내전구인 협곡",
    "- /내전구인 칼바람",
    "- /내전구인 증바람",
  ].join("\n");
}

function inhouseTemplate(command: Readonly<{
  applyDate: string;
  recruitNumber: number;
  capacity: number;
  time: string;
  mode: "RIFT" | "ARAM" | "AUGMENT_ARAM";
  operatingDate?: string;
  saveReference?: string;
  formCode?: string;
}>) {
  return inhouseCopyFormReply({
    kind: "SEASON_APPLICATION_SNAPSHOT", seasonId: "", applyDate: command.applyDate,
    recruitNo: command.recruitNumber, entries: [], appliedCount: 0, reserveCount: 0,
    confirmedCount: 0, pendingCount: 0, cancelledCount: 0,
    formCode: command.formCode, saveReference: command.saveReference, operatingDate: command.operatingDate,
    roundMetadata: { recruitNo: command.recruitNumber, mode: command.mode, capacity: command.capacity,
      startTimeText: command.time === "미정" ? null : command.time, scheduledStartAt: null,
      noticeText: null, revision: 0, status: "DRAFT" },
  });
}

function participationGuide(publicOrigin: string) {
  return [
    "[K-LOL.GG 내전 참가 방법 안내]",
    "",
    "1. 내전현황에서 모집 번호 확인",
    "2. 내전상세 번호 → 최신 양식 전체 복사",
    "3. 빈 번호에 내 이름 입력 (정원이 차면 예비 칸)",
    "4. 메시지 전체 전송 → 저장 결과 확인",
    "",
    "협곡은 라인 필수: 이름/top,mid 또는 이름/탑/미드",
    "이름/top,all = 주 탑 · 부 나머지 전부",
    "이름/all = 모든 라인 가능",
    "칼바람·증바람은 이름만 작성하면 돼요.",
    "",
    "미가입자도 접수할 수 있어요. 정확히 일치하는 활성 회원이 한 명이면 참가 명단에 자동 연결돼요.",
    "동명이인은 이름(닉네임)으로 구분해주세요.",
    `${publicOrigin}/signup`,
  ].join("\n");
}

const DEPRECATED_SCRIM_REPLIES = Object.freeze({
  DEPRECATED_JOIN: "[K-LOL.GG 스크림 참가 명령 사용 안 함]\n스크림 양식에 직접 입력해주세요.",
  DEPRECATED_CONFIRM: "[K-LOL.GG 스크림 확정 명령 사용 안 함]\n최신 스크림 양식을 다시 보내주세요.",
  DEPRECATED_CANCEL: "[K-LOL.GG 스크림 취소 명령 사용 안 함]\n스크림은 오전 6시에 자동 종료됩니다.",
  DEPRECATED_FINISH: "[K-LOL.GG 스크림 수동 종료 사용 안 함]\n스크림은 매일 오전 6시에 자동 종료됩니다.",
});

function playerRecordReply(body: KakaoPlayerRecordDto, publicOrigin = "https://k-lol-gg.vercel.app") {
  const title = body.player?.riotId ?? "플레이어";
  if (!body.player) return `[${title} ${body.mode === "RECENT" ? "최근 경기" : "전적"}]\n\n일치하는 플레이어를 찾지 못했습니다.`;
  const recent = body.recentMatches.slice(0, body.mode === "RECENT" ? 10 : 1).map((match, index) => `${index + 1}. ${match.won ? "승" : "패"} | ${match.championName || "챔피언 미정"} | ${match.kills}/${match.deaths}/${match.assists}`);
  const playerUrl = `${publicOrigin.replace(/\/$/u, "")}/players/${body.player.playerId}`;
  if (body.mode === "RECENT") return [`[${title} 최근 경기]`, "", ...(recent.length > 0 ? recent : ["표시할 최근 경기가 없습니다."]), "", playerUrl].join("\n");
  const summary = body.summary;
  const lines = [`[${title} 전적]`, ""];
  if (body.season) lines.push(`시즌: ${body.season.name}`);
  if (body.currentTier || body.peakTier) lines.push(`티어: ${body.currentTier ?? "-"} / ${body.peakTier ?? "-"}`);
  if (summary) {
    lines.push(`참여: ${summary.participationCount}회 / ${summary.totalGames}세트`);
    lines.push(`전적: ${summary.wins}승 ${summary.losses}패 (${legacyPercent(summary.winRate)})`);
    lines.push(`KDA: ${summary.kda.toFixed(2)} (${summary.kills}/${summary.deaths}/${summary.assists})`);
    lines.push(`MVP: ${summary.mvpCount}회`);
  } else {
    lines.push("집계된 시즌 전적이 없습니다.");
  }
  const latest = body.recentMatches[0];
  if (latest) lines.push("", `최근: ${latest.won ? "승" : "패"} ${latest.championName || "챔피언 미정"} ${latest.kills}/${latest.deaths}/${latest.assists}`);
  lines.push("", playerUrl);
  return lines.join("\n");
}

function legacyPercent(value: number) {
  const number = Number.isFinite(value) ? value : 0;
  return `${String(Math.round(number * 10) / 10).replace(/\.0$/u, "")}%`;
}

function rankingReply(body: KakaoRankingDto) {
  const rows = body.rows.slice(0, 5).map((row) => `${row.rank}. ${row.riotId || row.displayName} | 승률 ${legacyPercent(row.winRate)} | 참여 ${row.participationCount}회 | ${row.totalGames}세트 | KDA ${row.kda.toFixed(2)}`);
  return ["🏆 K-LOL.GG 랭킹 TOP 5", `기준: 내전 참여 ${body.minimumParticipation}회 이상`, "", ...(rows.length > 0 ? rows : ["표시할 랭킹 기록이 없습니다."])].join("\n");
}

const OPERATION_STATIC_REPLIES = Object.freeze({
  REGISTRATION_HUB: [
    "[K-LOL.GG 쉬운 등록 센터]",
    "처음 사용하셔도 괜찮아요. 필요한 항목의 링크를 누르면 됩니다.",
    "▶ https://k-lol-gg.vercel.app/start", "",
    "① 내전 결과 등록",
    "경기 정보와 결과 사진 2~3장을 한 화면에서 제출합니다.",
    "▶ https://k-lol-gg.vercel.app/matches/submit", "",
    "② 주의·경고·벤 등록 (관리자)",
    "대상 검색부터 사유·근거 사진 등록까지 한 화면에서 처리합니다.",
    "▶ https://k-lol-gg.vercel.app/admin/discipline/new",
    "※ 관리자 로그인이 필요하며, 권한이 없으면 등록할 수 없습니다.", "",
    "③ 경고 차감 사진 제출",
    "본인의 진행 과제를 선택하고 남은 사진을 한 번에 제출합니다.",
    "▶ https://k-lol-gg.vercel.app/discipline/evidence",
    "※ 본인 계정 로그인이 필요합니다.", "",
    "등록과 사진 제출은 로그인한 본인 계정 기준으로 처리됩니다.",
  ].join("\n"),
  INHOUSE_RESULT: [
    "[K-LOL.GG 내전 결과 등록]", "가장 쉬운 등록 방법을 안내합니다.", "",
    "1. 아래 링크를 엽니다.", "2. 세트 수·회차·팀 밸런스를 확인합니다.",
    "3. 결과 사진 2~3장을 한 번에 올리고 제출합니다.", "",
    "▶ https://k-lol-gg.vercel.app/matches/submit", "",
    "로그인하면 진행 중인 제출을 자동으로 찾아 이어서 할 수 있습니다.",
  ].join("\n"),
  INHOUSE_RESULT_STATUS: [
    "[K-LOL.GG 내전 결과 제출 현황]",
    "사이트에 로그인하면 진행 중인 내 제출을 자동으로 확인할 수 있습니다.", "",
    "▶ https://k-lol-gg.vercel.app/matches/submit",
  ].join("\n"),
  DISCIPLINE_CREATE: [
    "[K-LOL.GG 관리자 경고 등록]",
    "관리자 화면에서 대상 검색 → 종류 선택 → 사유·사진 등록 순서로 진행합니다.", "",
    "▶ https://k-lol-gg.vercel.app/admin/discipline/new", "",
    "※ 관리자 로그인과 2차 인증이 필요하며, 완료 후 이 화면으로 돌아옵니다.",
  ].join("\n"),
  DISCIPLINE_EVIDENCE: [
    "[K-LOL.GG 경고 차감 사진 제출]",
    "사이트에 로그인하면 본인의 진행 과제만 자동으로 표시됩니다.",
    "로그인 계정 기준으로 남은 사진을 한 번에 제출할 수 있습니다.", "",
    "▶ https://k-lol-gg.vercel.app/discipline/evidence",
  ].join("\n"),
  DISCIPLINE_STATUS: [
    "[K-LOL.GG 내 경고 현황]", "내정보에서 경고 상태와 남은 사진 수를 확인하세요.", "",
    "▶ https://k-lol-gg.vercel.app/account#discipline",
  ].join("\n"),
});

function scheduledNoticeReply(body: KakaoScheduledNoticeDto) {
  const labels = { TOP: "탑", JGL: "정글", MID: "미드", ADC: "원딜", SUP: "서포터" } as const;
  const shortageLabels = body.shortagePositions.map((position) => labels[position]);
  return [
    "[K-LOL.GG 내전 공지 미리보기]",
    "읽기 전용 미리보기이며 실제 방 자동 발송은 하지 않았습니다.",
    `날짜: ${body.date}${body.slot ? ` · 시간: ${body.slot}시` : ""}`,
    body.seasonId ? "활성 시즌 신청 현황" : "활성 시즌이 없습니다.",
    `신청 ${body.total}/${body.targetCount} · 남은 인원 ${body.remaining}명`,
    `포지션: 탑 ${body.positionCounts.TOP} · 정글 ${body.positionCounts.JGL} · 미드 ${body.positionCounts.MID} · 원딜 ${body.positionCounts.ADC} · 서포터 ${body.positionCounts.SUP}`,
    `부족 포지션: ${shortageLabels.length > 0 ? shortageLabels.join(", ") : "없음"}`,
  ].join("\n");
}

function compactInhouseNickname(value: string) {
  const normalized = value.normalize("NFKC").replace(/[\r\n]+/gu, " ").replace(/\s+/gu, " ").trim();
  const characters = Array.from(normalized);
  return characters.length > 9 ? `${characters.slice(0, 9).join("")}...` : normalized;
}

function inhouseMemberRosterLabel(entry: KakaoSeasonSnapshotDto["entries"][number]) {
  const memberName = (entry.player?.memberName || entry.suppliedName).normalize("NFKC").replace(/[\r\n/]+/gu, " ").replace(/\s+/gu, " ").trim();
  const nickname = compactInhouseNickname(entry.player?.displayName || "");
  return nickname && nickname.normalize("NFKC") !== memberName.normalize("NFKC")
    ? `${memberName} / ${nickname}`
    : memberName;
}

export function formatInhouseMemberReply(
  body: KakaoSeasonSnapshotDto,
  input: Readonly<{ action: "ADD" | "REMOVE"; recruitNumber: number; name: string; reserve?: boolean; positionsSpecified?: boolean }>,
) {
  const applied = input.action === "ADD"
    ? (body.createdCount ?? 0) + (body.updatedCount ?? 0) > 0
    : body.cancelledCount > 0;
  const outcome = input.action === "ADD"
    ? applied
      ? input.positionsSpecified && (body.createdCount ?? 0) === 0 && (body.updatedCount ?? 0) > 0
        ? `${input.reserve ? "예비 " : ""}라인 수정 완료: ${input.name}`
        : `${input.reserve ? "예비 " : ""}추가 완료: ${input.name}`
      : `이미 명단에 있습니다: ${input.name}`
    : applied ? `삭제 완료: ${input.name}` : `명단에서 찾지 못했습니다: ${input.name}`;
  if (body.roundMetadata) return `${outcome}\n\n${inhouseSaveReply(body)}`;
  const capacity = 10;
  const entries = body.entries
    .filter((entry) => entry.status !== "CANCELLED")
    .sort((left, right) => left.slotNo - right.slotNo);
  const isReserve = (entry: KakaoSeasonSnapshotDto["entries"][number]) =>
    Boolean(entry.reserve || entry.status === "RESERVE" || entry.status === "MATCHED_RESERVE");
  const reserveEntries = entries.filter(isReserve);
  const mainEntries = entries.filter((entry) => !isReserve(entry));
  return [
    `[K-LOL.GG 내전 #${input.recruitNumber} 명단] ${outcome} 현재 ${mainEntries.length}/${capacity}명 · 예비 ${reserveEntries.length}명`, "",
    ...(body.legacyReply ? [body.legacyReply] : [
      ...mainEntries.map((entry) => `${entry.slotNo}. ${inhouseMemberRosterLabel(entry)}`),
      ...reserveEntries.map((entry, index) => `예비 ${index + 1}. ${inhouseMemberRosterLabel(entry)}`),
      ...(entries.length === 0 ? ["아직 참가자가 없습니다."] : []),
    ]),
  ].join("\n");
}

export class KakaoV4CommandDispatcher {
  constructor(private readonly dependencies: Readonly<{
    recruiting: KakaoV4RecruitingPort;
    assistant: KakaoV4AssistantPort;
    publicOrigin?: string;
    operationForms?: KakaoV4OperationFormsPort;
  }>) {}

  async dispatch(context: KakaoV4DispatchContext, command: CanonicalKakaoV4Command): Promise<KakaoV4DispatcherResult> {
    context = { ...context, now: context.now ?? new Date() };
    if (!Number.isFinite(context.now!.getTime())) throw new KakaoV4DispatcherError("INVALID_COMMAND");
    const requiredProfile = requiredProfileForKakaoV4Command(command);
    if (
      context.envelope.profileId !== requiredProfile ||
      context.authorization.capabilityProfile !== requiredProfile
    ) throw new KakaoV4DispatcherError("PROFILE_MISMATCH");

    if (command.domain === "PARTY") return this.party(context, command);
    if (command.domain === "SCRIM") return this.scrim(context, command);
    if (command.domain === "PLAYER") return this.player(context, command);
    if (command.domain === "OPERATIONS") return this.operations(context, command);
    return this.season(context, command);
  }

  private async operations(
    context: KakaoV4DispatchContext,
    command: Extract<CanonicalKakaoV4Command, { domain: "OPERATIONS" }>,
  ): Promise<KakaoV4DispatcherResult> {
    if (command.action === "SUBMIT_FORM") {
      if (!this.dependencies.operationForms) throw new KakaoV4DispatcherError("UNAVAILABLE");
      const result = await this.dependencies.operationForms.submit({
        actorPrincipalId: actorPrincipalId(context.envelope),
        intent: authorizationIntent(context),
        requestId: context.requestId,
        idempotency: {
          requestKey: context.envelope.eventId,
          bodyDigestHex: context.requestDigestHex,
          eventScope: KAKAO_V4_EVENT_SCOPE,
        },
        formType: command.formType,
        payload: command.payload,
      });
      const embeddedReply = typeof result.body.reply === "string" ? result.body.reply : null;
      return Object.freeze({
        kind: "OPERATIONS",
        action: command.action,
        aggregate: result.body,
        legacyReply: usesKakaoV1StrictResponse(context.envelope)
          ? v1StrictOperationFormReply(command.formType)
          : embeddedReply ?? `[K-LOL.GG 운영 양식]\n${command.formType} 양식을 접수했습니다.`,
        replayed: result.replayed,
      });
    }
    if (command.action === "SCHEDULE_NOTICE") {
      if (!this.dependencies.assistant.getScheduledNotice) throw new KakaoV4DispatcherError("UNAVAILABLE");
      const result = await this.dependencies.assistant.getScheduledNotice({ ...signedInput(context), slot: command.slot });
      return Object.freeze({ kind: "OPERATIONS", action: command.action, aggregate: result.body, legacyReply: scheduledNoticeReply(result.body), replayed: result.replayed });
    }
    if (!this.dependencies.assistant.recordV4StaticReply) throw new KakaoV4DispatcherError("UNAVAILABLE");
    const legacyReply = command.action === "INVALID_FORM"
      ? `[K-LOL.GG 양식 필드 누락]\n필수 항목을 확인해 주세요: ${command.missingFields.join(", ")}`
      : OPERATION_STATIC_REPLIES[command.action];
    const receipt = await this.dependencies.assistant.recordV4StaticReply({ ...signedInput(context), legacyReply });
    if (command.action === "INVALID_FORM") throw new KakaoV4DispatcherError("INVALID_FORM", command.missingFields);
    return Object.freeze({
      kind: "OPERATIONS",
      action: command.action,
      aggregate: receipt.body,
      legacyReply: receipt.body.legacyReply,
      replayed: receipt.replayed,
    });
  }

  private async player(context: KakaoV4DispatchContext, command: Extract<CanonicalKakaoV4Command, { domain: "PLAYER" }>): Promise<KakaoV4DispatcherResult> {
    if (command.action === "RANKING") {
      if (!this.dependencies.assistant.getRanking) throw new KakaoV4DispatcherError("INVALID_COMMAND");
      const result = await this.dependencies.assistant.getRanking(signedInput(context));
      return Object.freeze({
        kind: "PLAYER",
        action: command.action,
        aggregate: result.body,
        legacyReply: usesKakaoV1StrictResponse(context.envelope) ? v1StrictRankingReply(result.body) : rankingReply(result.body),
        replayed: result.replayed,
      });
    }
    if (!this.dependencies.assistant.getPlayerRecord) throw new KakaoV4DispatcherError("INVALID_COMMAND");
    const result = await this.dependencies.assistant.getPlayerRecord({ ...signedInput(context), query: command.query, mode: command.action });
    return Object.freeze({
      kind: "PLAYER",
      action: command.action,
      aggregate: result.body,
      legacyReply: usesKakaoV1StrictResponse(context.envelope)
        ? v1StrictPlayerRecordReply(result.body, this.dependencies.publicOrigin)
        : playerRecordReply(result.body, this.dependencies.publicOrigin),
      replayed: result.replayed,
    });
  }

  private async openChatStatus(context: KakaoV4DispatchContext, projection?: "PARTY" | "SCRIM", afterMutation = false, partyTarget?: Readonly<{ recruitDate: string; recruitNumber: number; partyId?: string }>) {
    return this.dependencies.assistant.getOpenChatStatus({
      ...signedInput(context),
      projection,
      partyTarget: partyTarget ? { recruitDate: partyTarget.recruitDate, recruitNumber: partyTarget.recruitNumber,
        ...(partyTarget.partyId ? { partyId: partyTarget.partyId } : {}) } : undefined,
      now: context.now,
      afterMutation,
    });
  }

  private async appendLatestPartyStatus(context: KakaoV4DispatchContext, reply: string) {
    try {
      const status = await this.openChatStatus(context, "PARTY", true);
      const statusReply = v1StrictPartyStatusReply(status.body.parties);
      return `${reply}\n\n${statusReply}`;
    } catch {
      return `${reply}\n\n현재 구인 목록을 불러오지 못했어요.\n구인현황을 입력해 주세요.`;
    }
  }

  private async appendLatestScrimStatus(context: KakaoV4DispatchContext, reply: string, v1Strict: boolean) {
    try {
      const status = await this.openChatStatus(context, "SCRIM", true);
      return `${reply}\n\n${scrimStatusReply(status.body.scrims, v1Strict)}`;
    } catch {
      return `${reply}\n\n[K-LOL.GG 스크림 현황]\n조회 실패. 스크림현황을 입력해 주세요.`;
    }
  }

  private async appendLatestInhouseStatus(context: KakaoV4DispatchContext, body: KakaoSeasonSnapshotDto, reply: string) {
    try {
      const result = await this.dependencies.assistant.syncSeasonSnapshot({
        ...signedInput(context), requestId: context.requestId, afterMutation: true,
        command: { action: "STATUS", seasonId: body.seasonId, applyDate: body.applyDate, recruitNo: null, participants: [] },
      });
      return `${reply}\n\n${v1StrictSeasonReply(result.body, "STATUS")}`;
    } catch {
      return `${reply}\n\n현재 목록을 불러오지 못했어요. 내전현황을 입력해주세요.`;
    }
  }

  private async latestPartyForm(context: KakaoV4DispatchContext, recruitNumber: number, reply?: string, target?: Readonly<{ recruitDate: string; partyId?: string; recruitCode?: string }>) {
    try {
      const date = target?.recruitDate ?? recruitingOperatingDateKey(context.now!);
      const status = await this.openChatStatus(context, "PARTY", true, { recruitDate: date, recruitNumber, ...(target?.partyId ? { partyId: target.partyId } : {}) });
      const party = status.body.parties.find((item) => item.recruitDate === date && item.recruitNumber === recruitNumber && (!target?.partyId || item.id === target.partyId));
      if (!party) return `${reply ?? "저장했습니다."}\n\n최신 양식을 찾지 못했습니다. 구인현황을 확인해 주세요.`;
      const form = v1StrictPartyDetailReply(party, recruitNumber);
      return reply ? `${reply}\n\n${form}` : form;
    } catch {
      return `${reply ?? "저장했습니다."}\n\n최신 양식 조회 실패. 상세 ${target?.recruitCode ?? recruitNumber}을 입력해 주세요.`;
    }
  }

  private async unavailablePartyReply(
    context: KakaoV4DispatchContext,
    target: Readonly<{ recruitDate: string; recruitNumber: number | null; partyId?: string; recruitCode?: string }>,
    action: "SYNC" | "FINISH",
    stateChanged = false,
  ): Promise<KakaoV4DispatcherResult> {
    const closed = target.recruitNumber === null ? null : await this.dependencies.recruiting.resolveCompatTarget({
      kind: "PARTY", sourceRoomId: context.authorization.roomId,
      recruitDate: target.recruitDate, recruitNumber: target.recruitNumber,
      ...(target.partyId ? { partyId: target.partyId } : {}),
      allowedPartyStatuses: ["FINISHED", "CANCELED", "RESET"],
    });
    const reply = closed
      ? `[K-LOL.GG 파티 #${target.recruitNumber}]\n이미 마감되거나 종료된 파티입니다.\n이 양식으로는 저장할 수 없어요. 구인현황에서 진행 중인 모집을 확인해 주세요.`
      : stateChanged
        ? `[K-LOL.GG 파티 #${target.recruitNumber}]\n모집 상태가 바뀌어 이번 요청으로는 마감하지 않았어요.\n${target.recruitCode ? `구인상세 ${target.recruitCode}` : "구인현황"}을 확인한 뒤 ${target.recruitCode ?? target.recruitNumber}ㅉ로 다시 마감해 주세요.`
      : action === "FINISH"
        ? ["[K-LOL.GG 구인구직 마무리]",
          `현재 운영일의 진행 중인 모집번호 #${target.recruitNumber}를 찾지 못했습니다.`,
          "최신 구인현황을 확인해 주세요.", `내전 모집을 마치려면: 내전 ${target.recruitNumber}ㅉ`].join("\n")
        : `[K-LOL.GG 파티 #${target.recruitNumber}]\n저장하지 않았어요. 현재 운영일의 이 모집을 찾지 못했습니다.\n구인현황에서 모집번호를 확인하고 최신 양식을 받아 주세요.`;
    return Object.freeze({ kind: "PARTY", action, aggregate: null,
      legacyReply: await this.appendLatestPartyStatus(context, reply), replayed: false });
  }

  private async resolve(context: KakaoV4DispatchContext, kind: "PARTY" | "SCRIM", target: KakaoV4RecruitTarget) {
    const resolved = await this.dependencies.recruiting.resolveCompatTarget({
      kind,
      sourceRoomId: context.authorization.roomId,
      recruitDate: target.recruitDate,
      recruitNumber: target.recruitNumber,
    });
    if (!resolved) throw new KakaoV4DispatcherError("NOT_FOUND");
    return resolved;
  }

  private async party(
    context: KakaoV4DispatchContext,
    command: Extract<CanonicalKakaoV4Command, { domain: "PARTY" }>,
  ): Promise<KakaoV4DispatcherResult> {
    if (command.action === "UNDO_COPY") {
      const target = await this.dependencies.recruiting.resolvePartyRecruitCode?.({ sourceRoomId: context.authorization.roomId, code: command.recruitCode });
      const unavailable = { kind: "PARTY" as const, action: command.action, aggregate: null, replayed: false,
        legacyReply: "명단을 되돌리지 않았어요. 최대 10분 동안 마지막 저장자만 복구할 수 있어요. 이후 수정·마감이나 운영일이 바뀌면 복구할 수 없어요." };
      if (!target) return unavailable;
      let result: RecruitingCommandResult;
      try {
        result = await this.dependencies.recruiting.handle(sealRecruitingCommand({
          type: "UNDO_PARTY_COPY", aggregateId: target.id, metadata: commandMetadata(context, command.revision), payload: {},
        }));
      } catch (error) {
        if (error instanceof Error && ["PARTY_UNDO_UNAVAILABLE", "PARTY_COPY_CONFLICT", "REVISION_CONFLICT"].includes("code" in error ? String(error.code) : error.message)) return unavailable;
        throw error;
      }
      const reply = await this.latestPartyForm(context, target.recruitNumber, `✅ 파티 #${target.recruitNumber} 직전 명단 복구 완료`, { ...target, partyId: target.id, recruitCode: command.recruitCode });
      return { kind: "PARTY", action: command.action, aggregate: result.body, replayed: result.replayed, legacyReply: reply };
    }
    const operation = command.action === "BY_CODE" ? command.operation : command.action;
    if (operation === "ADD_MEMBER" || operation === "REMOVE_MEMBER" || operation === "FINISH") {
      const replay = await this.dependencies.recruiting.findPartyEventReplay?.({
        actorPrincipalId: actorPrincipalId(context.envelope), eventId: context.envelope.eventId,
        bodyDigestHex: context.requestDigestHex, sourceRoomId: context.authorization.roomId, now: context.now!,
        commandType: operation === "FINISH" ? "FINISH_PARTY" : operation === "ADD_MEMBER" ? "PARTY_MEMBER_ADD" : "PARTY_MEMBER_REMOVE",
      });
      if (replay) {
        const target = { ...replay.target, partyId: replay.target.id };
        let reply: string;
        if (operation === "FINISH") {
          reply = await this.appendLatestPartyStatus(context,
            `✅ 파티 #${target.recruitNumber} ${replay.body.status === "CANCELED" ? "초안 취소" : "마감"} 완료`);
        } else {
          const data = partyMemberResultData(replay.body.data, { recruitNumber: target.recruitNumber,
            action: operation === "ADD_MEMBER" ? "ADD" : "REMOVE", name: "name" in command ? command.name : "" });
          if (!data) throw new KakaoV4DispatcherError("UNAVAILABLE");
          reply = await this.latestPartyForm(context, target.recruitNumber, partyMemberMutationReply(data), target);
        }
        return { kind: "PARTY", action: command.action, aggregate: replay.body, legacyReply: reply, replayed: true };
      }
    }
    if (command.action === "BY_CODE" || command.action === "SYNC" && parseRecruitFormReference(command.payload.parsedForm?.saveReference)) {
      const reference = command.action === "SYNC" ? parseRecruitFormReference(command.payload.parsedForm?.saveReference)! : null;
      const fixedCode = command.action === "BY_CODE" ? command.recruitCode : reference!.code;
      const resolved = await this.dependencies.recruiting.resolvePartyRecruitCode?.({ sourceRoomId: context.authorization.roomId, code: fixedCode });
      if (!resolved || command.action === "SYNC" && resolved.recruitNumber !== command.target.recruitNumber) {
        return Object.freeze({ kind: "PARTY", action: command.action, aggregate: null,
          legacyReply: "저장하지 않았어요. 모집코드와 모집번호에 맞는 파티를 찾지 못했어요. 구인현황에서 해당 모집을 확인해 주세요.", replayed: false });
      }
      if (resolved.status !== "DRAFT" && resolved.status !== "IN_PROGRESS") {
        return Object.freeze({ kind: "PARTY", action: command.action, aggregate: null,
          legacyReply: `[K-LOL.GG 파티 #${resolved.recruitNumber}]\n모집코드: ${fixedCode}\n이미 마감되거나 종료된 파티입니다. 이 코드는 다른 모집에 재사용되지 않아요.`, replayed: false });
      }
      const target = { recruitDate: resolved.recruitDate, recruitNumber: resolved.recruitNumber, partyId: resolved.id, recruitCode: fixedCode };
      if (command.action === "BY_CODE") {
        return this.party(context, command.operation === "ADD_MEMBER" || command.operation === "REMOVE_MEMBER"
          ? { domain: "PARTY", action: command.operation, target, name: command.name, ...(command.reserve ? { reserve: true } : {}) }
          : { domain: "PARTY", action: command.operation, target });
      }
      command = { ...command, target };
    }
    const v1Strict = usesKakaoV1StrictResponse(context.envelope);
    if (command.action === "STATUS" || command.action === "DETAIL") {
      const status = await this.openChatStatus(context, "PARTY", false, command.action === "DETAIL" ? command.target : undefined);
      const parties = command.action === "STATUS"
        ? status.body.parties
        : status.body.parties.filter((party) => party.recruitDate === command.target.recruitDate && party.recruitNumber === command.target.recruitNumber);
      const missingDetail = command.action === "DETAIL" && parties.length === 0;
      return Object.freeze({
        kind: "PARTY" as const,
        action: command.action,
        aggregate: command.action === "DETAIL" ? parties[0] ?? null : parties,
        legacyReply: v1Strict
          ? command.action === "DETAIL"
            ? v1StrictPartyDetailReply(parties[0] ?? null, command.target.recruitNumber)
            : v1StrictPartyStatusReply(parties)
          : command.action === "DETAIL" && missingDetail
            ? `[K-LOL.GG 요청 실패]\n진행 중인 파티 #${command.target.recruitNumber}을 찾지 못했습니다.`
            : command.action === "DETAIL" ? v1StrictPartyDetailReply(parties[0]!, command.target.recruitNumber) : v1StrictPartyStatusReply(parties),
        replayed: status.replayed,
      });
    }

    if (command.action === "ADD_MEMBER" || command.action === "REMOVE_MEMBER") {
      const commandType = command.action === "ADD_MEMBER" ? "PARTY_MEMBER_ADD" as const : "PARTY_MEMBER_REMOVE" as const;
      const target = await this.dependencies.recruiting.resolveCompatTarget({
        kind: "PARTY",
        sourceRoomId: context.authorization.roomId,
        recruitDate: command.target.recruitDate,
        recruitNumber: command.target.recruitNumber,
        ...(command.target.partyId ? { partyId: command.target.partyId } : {}),
        allowedPartyStatuses: partyCompatTargetStatuses(commandType),
      });
      if (!target) {
        const reply = partyMemberBusinessReply({
          recruitNumber: command.target.recruitNumber,
          name: command.name,
          reason: "TARGET_NOT_FOUND",
        });
        return Object.freeze({
          kind: "PARTY",
          action: command.action,
          aggregate: null,
          legacyReply: await this.appendLatestPartyStatus(context, reply),
          replayed: false,
        });
      }
      const action = command.action === "ADD_MEMBER" ? "ADD" as const : "REMOVE" as const;
      const memberCommand = sealRecruitingCommand({
        type: commandType,
        aggregateId: target.id,
        metadata: commandMetadata(context, target.revision),
        payload: { name: command.name, ...(command.reserve ? { reserve: true } : {}) },
      });
      let result: RecruitingCommandResult;
      try {
        result = await this.dependencies.recruiting.handle(memberCommand);
      } catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error
          ? (error as { code?: unknown }).code
          : undefined;
        if (code === "AMBIGUOUS_MEMBER" || code === "RECRUIT_MEMBER_LIMIT_EXCEEDED") {
          const reply = partyMemberBusinessReply({
            recruitNumber: command.target.recruitNumber,
            name: command.name,
            reason: code,
          });
          return Object.freeze({
            kind: "PARTY",
            action: command.action,
            aggregate: null,
            legacyReply: await this.appendLatestPartyStatus(context, reply),
            replayed: false,
          });
        }
        throw error;
      }
      const data = partyMemberResultData(result.body.data, {
        recruitNumber: command.target.recruitNumber,
        action,
        name: command.name,
      });
      if (!data) throw new KakaoV4DispatcherError("UNAVAILABLE");
      // A concurrent original may commit between the preflight read and handle.
      // Bind the follow-up form to that receipt, not today's pre-resolved number.
      const committedReplay = result.replayed ? await this.dependencies.recruiting.findPartyEventReplay?.({
        actorPrincipalId: actorPrincipalId(context.envelope), eventId: context.envelope.eventId,
        bodyDigestHex: context.requestDigestHex, sourceRoomId: context.authorization.roomId, now: context.now!, commandType,
      }) : null;
      const replyTarget = committedReplay ? { ...committedReplay.target, partyId: committedReplay.target.id } : command.target;
      if (result.replayed && !committedReplay && result.body.aggregateId !== target.id) throw new KakaoV4DispatcherError("UNAVAILABLE");
      return Object.freeze({
        kind: "PARTY",
        action: command.action,
        aggregate: result.body,
        legacyReply: await this.latestPartyForm(context, data.recruitNumber, partyMemberMutationReply(data), replyTarget),
        replayed: result.replayed,
      });
    }

    if (command.action === "CREATE") {
      const recruitingCommand = sealRecruitingCommand({
        type: "CREATE_PARTY",
        aggregateId: deterministicAggregateId(context.envelope.eventId, "PARTY"),
        metadata: commandMetadata(context, 0),
        payload: {
          recruitDate: command.payload.recruitDate,
          resetSequence: null,
          recruitNumber: command.payload.preferredRecruitNumber,
          partyType: command.payload.partyType,
          title: command.payload.title,
          maximumMembers: command.payload.maximumMembers,
          members: [],
          startTimeText: "미정",
          gameInfo: "미정",
          organizerText: null,
          scheduledStartAt: null,
          protectedUntil: null,
          initialStatus: "DRAFT",
        },
      });
      const result = await this.dependencies.recruiting.handle(recruitingCommand);
      const recruitNumber = typeof result.body.data.recruitNumber === "number" ? result.body.data.recruitNumber : null;
      if (recruitNumber === null) throw new KakaoV4DispatcherError("UNAVAILABLE");
      return Object.freeze({
        kind: "PARTY" as const,
        action: command.action,
        aggregate: result.body,
        legacyReply: v1Strict
          ? v1StrictPartyTemplate({
              id: result.body.aggregateId,
              revision: result.body.revision,
              formCode: typeof result.body.data.formCode === "string" ? result.body.data.formCode : undefined,
              recruitNumber,
              recruitDate: typeof result.body.data.recruitDate === "string" ? result.body.data.recruitDate : command.payload.recruitDate,
              partyType: command.payload.partyType,
              title: command.payload.title,
              maximumMembers: command.payload.maximumMembers,
            })
          : partyTemplate({
              id: result.body.aggregateId,
              revision: result.body.revision,
              formCode: typeof result.body.data.formCode === "string" ? result.body.data.formCode : undefined,
              recruitNumber,
              recruitDate: typeof result.body.data.recruitDate === "string" ? result.body.data.recruitDate : command.payload.recruitDate,
              partyType: command.payload.partyType,
              title: command.payload.title,
              maximumMembers: command.payload.maximumMembers,
            }),
        replayed: result.replayed,
      });
    }

    let recruitingCommand: RecruitingCommand;
    if (command.action === "FINISH") {
      let target: Awaited<ReturnType<KakaoV4RecruitingPort["resolveCompatTarget"]>> = null;
      // Preserve the existing active-party target even if a later reset left a
      // draft with the same number. Draft cancellation is only the fallback.
      for (const status of partyCompatTargetStatuses("FINISH_PARTY") ?? []) {
        target = await this.dependencies.recruiting.resolveCompatTarget({
          kind: "PARTY",
          sourceRoomId: context.authorization.roomId,
          recruitDate: command.target.recruitDate,
          recruitNumber: command.target.recruitNumber,
          ...(command.target.partyId ? { partyId: command.target.partyId } : {}),
          allowedPartyStatuses: [status],
        });
        if (target) break;
      }
      if (!target) {
        return this.unavailablePartyReply(context, command.target, command.action);
      }
      recruitingCommand = sealRecruitingCommand({
        type: "FINISH_PARTY",
        aggregateId: target.id,
        metadata: commandMetadata(context, target.revision),
        payload: {},
      });
    } else {
      const automaticRecruitNumber = command.target.recruitNumber === null;
      if (automaticRecruitNumber && (command.payload.parsedForm?.saveReference || command.payload.parsedForm?.numberedCopy)) {
        return Object.freeze({ kind: "PARTY", action: command.action, aggregate: null,
          legacyReply: "저장하지 않았어요. 복사한 명단의 모집번호를 바꿀 수 없어요. 상세 번호로 양식을 받아 주세요.", replayed: false });
      }
      const target = command.target.recruitNumber !== null
        ? await this.dependencies.recruiting.resolveCompatTarget({
            kind: "PARTY",
            sourceRoomId: context.authorization.roomId,
            recruitDate: command.target.recruitDate,
            recruitNumber: command.target.recruitNumber,
            ...(command.target.partyId ? { partyId: command.target.partyId } : {}),
            allowedPartyStatuses: partyCompatTargetStatuses("SYNC_PARTY"),
          })
        : null;
      if (!automaticRecruitNumber && !target) {
        return this.unavailablePartyReply(context, command.target, command.action);
      }
      if (automaticRecruitNumber && command.payload.members.length === 0) {
        throw new KakaoV4DispatcherError("INVALID_FORM");
      }
      recruitingCommand = target
        ? sealRecruitingCommand({
            type: "SYNC_PARTY",
            aggregateId: target.id,
            metadata: commandMetadata(context, target.revision),
            payload: {
              members: command.payload.members,
              copyGuard: command.payload.parsedForm ? {
                operatingDate: command.target.partyId || command.payload.parsedForm.numberedCopy ? command.target.recruitDate : recruitingOperatingDateKey(context.now!),
                saveReference: command.payload.parsedForm.saveReference,
                ...(command.payload.parsedForm.numberedCopy ? { numberedCopy: true } : {}),
                submittedPartyType: command.payload.parsedForm.submittedTitle?.partyType,
                submittedMaximumMembers: command.payload.parsedForm.submittedTitle?.maximumMembers,
              } : undefined,
              slotPatches: command.payload.parsedForm?.slots.map((slot) => ({
                slotNo: slot.slotNo,
                substitute: slot.kind === "RESERVE",
                state: slot.state,
                value: slot.value,
              })),
              startTimeText: command.payload.startTimeText,
              startTimeState: command.payload.parsedForm?.startTime.state,
              gameInfo: command.payload.gameInfo,
              gameInfoState: command.payload.parsedForm?.gameInfo.state,
              organizerText: command.payload.organizerText,
              organizerState: command.payload.parsedForm?.organizer.state,
              scheduledStartAt: command.payload.scheduledStartAt,
            },
          })
        : sealRecruitingCommand({
            type: "CREATE_PARTY",
            aggregateId: deterministicAggregateId(context.envelope.eventId, "PARTY"),
            metadata: commandMetadata(context, 0),
            payload: {
              recruitDate: command.payload.recruitDate,
              resetSequence: null,
              recruitNumber: command.payload.preferredRecruitNumber,
              partyType: command.payload.partyType,
              title: command.payload.title,
              maximumMembers: command.payload.maximumMembers,
              members: command.payload.members,
              startTimeText: command.payload.startTimeText,
              gameInfo: command.payload.gameInfo,
              organizerText: command.payload.organizerText,
              scheduledStartAt: command.payload.scheduledStartAt ?? null,
              protectedUntil: command.payload.protectedUntil ?? null,
            },
          });
    }
    let result: RecruitingCommandResult;
    try {
      result = await this.dependencies.recruiting.handle(recruitingCommand);
    } catch (error) {
      const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
      const copyError = error instanceof Error ? error.message : "";
      const copyMessages: Record<string, string> = {
        PARTY_COPY_CONFLICT: `저장하지 않았어요. ${command.target.recruitCode ? "명단버전이 만료되었거나 달라요" : "양식코드가 오래되었거나 달라요"}. 아래 최신 양식을 복사해 다시 작성해 주세요.`,
        PARTY_COPY_REMOVAL: `저장하지 않았어요. 이 양식은 삭제·교체를 지원하지 않아요. 취소: 상세 ${command.target.recruitCode ?? command.target.recruitNumber} 삭제 이름`,
        PARTY_COPY_METADATA: "저장하지 않았어요. 모집 정보가 달라졌어요. 아래 최신 양식을 복사해 다시 작성해 주세요.",
        PARTY_COPY_EDIT_CONFLICT: "저장하지 않았어요. 같은 항목을 다른 사람이 먼저 수정했어요. 아래 최신 양식을 복사해 다시 작성해 주세요.",
        PARTY_COPY_INCOMPLETE: "저장하지 않았어요. 번호 행이나 예비 행이 빠졌어요. 이름만 지우고 번호는 남겨 주세요. 아래 양식 전체를 복사해 다시 작성해 주세요.",
        PARTY_COPY_FULL: "저장하지 않았어요. 참가 정원이 찼어요. 대기를 원하면 아래 예비 칸에 이름을 적어 주세요.",
        PARTY_COPY_POSITION_TAKEN: "저장하지 않았어요. 해당 라인에 먼저 참가한 분이 있어요. 빈 라인이나 예비 칸을 선택해 주세요.",
        PARTY_COPY_DUPLICATE_NAME: "저장하지 않았어요. 같은 이름이 중복되어 있어요. 구분할 수 있는 이름을 적어 주세요.",
      };
      if (copyError === "RECRUIT_NOT_MUTABLE" || command.action === "FINISH" && code === "REVISION_CONFLICT") {
        return this.unavailablePartyReply(context, command.target, command.action, code === "REVISION_CONFLICT");
      }
      if (command.action === "SYNC" && copyMessages[copyError]) {
        return Object.freeze({ kind: "PARTY", action: command.action, aggregate: null,
          legacyReply: await this.latestPartyForm(context, command.target.recruitNumber ?? 0, copyMessages[copyError], command.target), replayed: false });
      }
      if (command.action === "SYNC" && (code === "REVISION_CONFLICT" || code === "AMBIGUOUS_MEMBER")) {
        const message = code === "AMBIGUOUS_MEMBER"
          ? "저장하지 않았습니다. 같은 이름이 중복되어 있습니다. 최신 양식에서 이름을 구분해 주세요."
          : "저장하지 않았습니다. 양식이 오래되었거나 기존 명단과 다릅니다. 최신 양식을 복사해 다시 입력해 주세요.";
        return Object.freeze({ kind: "PARTY", action: command.action, aggregate: null,
          legacyReply: await this.latestPartyForm(context, command.target.recruitNumber ?? 0, message, command.target), replayed: false });
      }
      if (error instanceof Error && error.message === "EMPTY_DRAFT_ACTIVATION") {
        return Object.freeze({ kind: "PARTY", action: command.action, aggregate: null,
          legacyReply: "아직 등록하지 않았어요. 빈 양식에 첫 참가자 이름을 입력한 뒤 전체 전송해 주세요.", replayed: false });
      }
      throw error;
    }
    const data = result.body.data;
    const recruitNumber = typeof data.recruitNumber === "number" ? data.recruitNumber : null;
    if (recruitNumber === null) throw new KakaoV4DispatcherError("UNAVAILABLE");
    const registered = data.registrationCreated === true || recruitingCommand.type === "CREATE_PARTY";
    const addedNames = registered && Array.isArray(data.copyAddedNames)
      ? data.copyAddedNames.filter((name): name is string => typeof name === "string") : [];
    const registeredNames = addedNames.slice(0, 3).map((name) => {
      const characters = [...name.trim().replace(/\s+/gu, " ")];
      return characters.length > 40 ? characters.slice(0, 39).join("") + "…" : characters.join("");
    }).join(", ") + (addedNames.length > 3 ? ` 외 ${addedNames.length - 3}명` : "");
    const editableCopy = command.action === "SYNC" && isPartyFormCode(command.payload.parsedForm?.saveReference);
    const addedCount = Array.isArray(data.copyAddedNames) ? data.copyAddedNames.length : 0;
    const removedCount = typeof data.copyRemovedCount === "number" ? data.copyRemovedCount : 0;
    const movedCount = typeof data.copyMovedCount === "number" ? data.copyMovedCount : 0;
    const numberedChange = command.action === "SYNC" && command.payload.parsedForm?.numberedCopy && (addedCount || removedCount || movedCount)
      ? `\n명단 추가 ${addedCount}명 · 삭제 ${removedCount}명${movedCount ? ` · 자리 이동 ${movedCount}명` : ""}` : "";
    const undoCode = data.copyUndoAvailable && typeof data.formCode === "string" ? parseRecruitFormReference(data.formCode)?.code : null;
    const undoHint = undoCode ? `\n직전 명단 복구(최대 10분): 파티되돌리기 ${undoCode} ${result.revision}` : "";
    const saveReply = command.action === "FINISH"
      ? `✅ 파티 #${recruitNumber} ${result.body.status === "CANCELED" ? "초안 취소" : "마감"} 완료`
      : data.copyChanged === false
        ? editableCopy
          ? `이번 요청으로 변경된 내용은 없어요.\n예전 양식의 빈칸으로는 이후 참가자를 삭제하지 않아요. 아래 최신 양식에서 이름을 지우거나 '구인상세 ${command.action === "SYNC" ? command.target.recruitCode ?? recruitNumber : recruitNumber} 삭제 이름'을 입력해 주세요.`
          : "이미 같은 내용으로 저장되어 있어요."
        : `✅ 파티${registered ? "등록" : "수정"} 완료 · #${recruitNumber}${registeredNames ? ` · ${registeredNames}` : ""}${numberedChange}${undoHint}`;
    const legacyReply = command.action === "SYNC" && (editableCopy && data.copyChanged === false || command.target.partyId && command.target.recruitDate !== recruitingOperatingDateKey(context.now!))
      ? await this.latestPartyForm(context, recruitNumber, saveReply, command.target)
      : await this.appendLatestPartyStatus(context, saveReply);
    return Object.freeze({ kind: "PARTY", action: command.action, aggregate: result.body, legacyReply, replayed: result.replayed });
  }

  private async scrim(
    context: KakaoV4DispatchContext,
    command: Extract<CanonicalKakaoV4Command, { domain: "SCRIM" }>,
  ): Promise<KakaoV4DispatcherResult> {
    if (command.action === "RESERVE") {
      const recruitingCommand = sealRecruitingCommand({
        type: "CREATE_SCRIM",
        aggregateId: deterministicAggregateId(context.envelope.eventId, "SCRIM"),
        metadata: commandMetadata(context, 0),
        payload: {
          recruitDate: command.recruitDate,
          scrimNumber: null,
          tournamentId: null,
          legacyTournamentNumber: null,
          requesterTeamId: null,
          title: null,
          requesterTeamName: null,
          opponentTeamName: null,
          requesterLineup: null,
          opponentLineup: null,
          memo: null,
          seriesRuleText: "3판2선",
          scheduledAt: null,
          bestOf: 3,
          organizerText: null,
          initialStatus: "DRAFT",
        },
      });
      const result = await this.dependencies.recruiting.handle(recruitingCommand);
      const scrimNumber = typeof result.body.data.scrimNumber === "number" ? result.body.data.scrimNumber : null;
      if (scrimNumber === null) throw new KakaoV4DispatcherError("UNAVAILABLE");
      return Object.freeze({
        kind: "SCRIM",
        action: command.action,
        aggregate: result.body,
        legacyReply: scrimTemplate(command.recruitDate, scrimNumber),
        replayed: result.replayed,
      });
    }
    if (command.action === "FINISH") {
      const v1Strict = usesKakaoV1StrictResponse(context.envelope);
      const target = await this.dependencies.recruiting.resolveCompatTarget({
        kind: "SCRIM",
        sourceRoomId: context.authorization.roomId,
        recruitDate: command.target.recruitDate,
        recruitNumber: command.target.recruitNumber,
        allowedScrimStatuses: scrimCompatTargetStatuses("FINISH_SCRIM"),
      });
      if (!target) {
        const reply = [
          "[K-LOL.GG 스크림 마무리]",
          `현재 운영일의 진행 중인 스크림 #${String(command.target.recruitNumber)}을 찾지 못했습니다.`,
          "최신 스크림현황을 확인해 주세요.",
        ].join("\n");
        return Object.freeze({
          kind: "SCRIM",
          action: command.action,
          aggregate: null,
          legacyReply: await this.appendLatestScrimStatus(context, reply, v1Strict),
          replayed: false,
        });
      }
      const result = await this.dependencies.recruiting.handle(sealRecruitingCommand({
        type: "FINISH_SCRIM",
        aggregateId: target.id,
        metadata: commandMetadata(context, target.revision),
        payload: {},
      }));
      const reply = `[K-LOL.GG 스크림 #${String(command.target.recruitNumber)}]\n모집을 마감했습니다.`;
      return Object.freeze({
        kind: "SCRIM",
        action: command.action,
        aggregate: result.body,
        legacyReply: await this.appendLatestScrimStatus(context, reply, v1Strict),
        replayed: result.replayed,
      });
    }
    if (
      command.action === "DEPRECATED_JOIN" ||
      command.action === "DEPRECATED_CONFIRM" ||
      command.action === "DEPRECATED_CANCEL" ||
      command.action === "DEPRECATED_FINISH"
    ) {
      if (!this.dependencies.assistant.recordV4StaticReply) throw new KakaoV4DispatcherError("UNAVAILABLE");
      const receipt = await this.dependencies.assistant.recordV4StaticReply({
        ...signedInput(context),
        legacyReply: DEPRECATED_SCRIM_REPLIES[command.action],
      });
      return Object.freeze({
        kind: "SCRIM",
        action: command.action,
        aggregate: null,
        legacyReply: receipt.body.legacyReply,
        replayed: receipt.replayed,
      });
    }
    if (command.action === "STATUS" || command.action === "DETAIL") {
      const v1Strict = usesKakaoV1StrictResponse(context.envelope);
      const status = await this.openChatStatus(context, "SCRIM");
      const scrims = command.action === "STATUS"
        ? status.body.scrims
        : status.body.scrims.filter((scrim) => scrim.recruitDate === command.target.recruitDate && scrim.scrimNumber === command.target.recruitNumber);
      if (command.action === "DETAIL" && scrims.length === 0) {
        if (v1Strict) {
          return Object.freeze({
            kind: "SCRIM",
            action: command.action,
            aggregate: null,
            legacyReply: `[K-LOL.GG 멸망전 스크림 상세]\n\n스크림 #${String(command.target.recruitNumber)}을 찾지 못했습니다.`,
            replayed: status.replayed,
          });
        }
        throw new KakaoV4DispatcherError("NOT_FOUND");
      }
      return Object.freeze({
        kind: "SCRIM",
        action: command.action,
        aggregate: command.action === "DETAIL" ? scrims[0] : scrims,
        legacyReply: command.action === "DETAIL" ? scrimDetailReply(scrims[0]!, v1Strict) : scrimStatusReply(scrims, v1Strict),
        replayed: status.replayed,
      });
    }

    if (command.action === "ADD_MEMBER" || command.action === "REMOVE_MEMBER") {
      const v1Strict = usesKakaoV1StrictResponse(context.envelope);
      const target = await this.dependencies.recruiting.resolveCompatTarget({
        kind: "SCRIM",
        sourceRoomId: context.authorization.roomId,
        recruitDate: command.target.recruitDate,
        recruitNumber: command.target.recruitNumber,
      });
      if (!target) {
        const reply = scrimMemberBusinessReply({
          recruitNumber: command.target.recruitNumber,
          name: command.name,
          reason: "TARGET_NOT_FOUND",
        });
        return Object.freeze({
          kind: "SCRIM",
          action: command.action,
          aggregate: null,
          legacyReply: await this.appendLatestScrimStatus(context, reply, v1Strict),
          replayed: false,
        });
      }
      const action = command.action === "ADD_MEMBER" ? "ADD" as const : "REMOVE" as const;
      const memberCommand = sealRecruitingCommand({
        type: command.action === "ADD_MEMBER" ? "ADD_SCRIM_PARTICIPANT" : "REMOVE_SCRIM_PARTICIPANT",
        aggregateId: target.id,
        metadata: commandMetadata(context, target.revision),
        payload: command.action === "ADD_MEMBER"
          ? { name: command.name, team: "REQUESTER", position: "ALL" }
          : { name: command.name },
      });
      let result: RecruitingCommandResult;
      try {
        result = await this.dependencies.recruiting.handle(memberCommand);
      } catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error
          ? (error as { code?: unknown }).code
          : error instanceof Error
            ? error.message
            : undefined;
        if (code === "AMBIGUOUS_SCRIM_PARTICIPANT" || code === "SCRIM_PARTICIPANT_LIMIT_EXCEEDED") {
          const reply = scrimMemberBusinessReply({
            recruitNumber: command.target.recruitNumber,
            name: command.name,
            reason: code,
          });
          return Object.freeze({
            kind: "SCRIM",
            action: command.action,
            aggregate: null,
            legacyReply: await this.appendLatestScrimStatus(context, reply, v1Strict),
            replayed: false,
          });
        }
        throw error;
      }
      const data = result.body.data;
      const outcome = data.outcome;
      if (data.action !== action || (outcome !== "APPLIED" && outcome !== "ALREADY_PRESENT" && outcome !== "NOT_FOUND")) {
        throw new KakaoV4DispatcherError("UNAVAILABLE");
      }
      const reply = scrimMemberMutationReply({
        recruitNumber: command.target.recruitNumber,
        action,
        outcome,
        name: typeof data.name === "string" && data.name.length > 0 ? data.name : command.name,
      });
      return Object.freeze({
        kind: "SCRIM",
        action: command.action,
        aggregate: result.body,
        legacyReply: await this.appendLatestScrimStatus(context, reply, v1Strict),
        replayed: result.replayed,
      });
    }

    let recruitingCommand: RecruitingCommand;
    if (command.action === "CREATE") {
      recruitingCommand = sealRecruitingCommand({
        type: "CREATE_SCRIM",
        aggregateId: deterministicAggregateId(context.envelope.eventId, "SCRIM"),
        metadata: commandMetadata(context, 0),
        payload: command.payload,
      });
    } else if (command.action === "UPSERT") {
      const resolution = command.payload.scrimNumber === null ? null : await this.dependencies.recruiting.resolveScrimUpsert({
        sourceRoomId: context.authorization.roomId,
        recruitDate: command.payload.recruitDate,
        requestedScrimNumber: command.payload.scrimNumber,
      });
      if (command.payload.scrimNumber !== null && !resolution) throw new KakaoV4DispatcherError("INVALID_COMMAND");
      const scrimNumber = resolution?.scrimNumber ?? null;
      const existing = resolution?.existing ?? null;
      const payload = {
        recruitDate: command.payload.recruitDate,
        scrimNumber,
        tournamentId: existing?.tournamentId ?? null,
        legacyTournamentNumber: command.payload.legacyTournamentNumber ?? existing?.legacyTournamentNumber ?? null,
        requesterTeamId: existing?.requesterTeamId ?? null,
        opponentTeamId: existing?.opponentTeamId ?? null,
        title: command.payload.title,
        requesterTeamName: command.payload.requesterTeamName,
        opponentTeamName: command.payload.opponentTeamName,
        requesterLineup: command.payload.requesterLineup,
        opponentLineup: command.payload.opponentLineup,
        memo: command.payload.memo,
        seriesRuleText: command.payload.seriesRuleText,
        scheduledAt: command.payload.scheduledAt,
        bestOf: command.payload.bestOf,
        organizerText: command.payload.organizerText,
      };
      recruitingCommand = existing
        ? sealRecruitingCommand({
            type: "SYNC_SCRIM",
            aggregateId: existing.id,
            metadata: commandMetadata(context, existing.revision),
            payload: { ...payload, scrimNumber: existing.scrimNumber },
          })
        : sealRecruitingCommand({
            type: "CREATE_SCRIM",
            aggregateId: deterministicAggregateId(context.envelope.eventId, "SCRIM"),
            metadata: commandMetadata(context, 0),
            payload,
          });
    } else if (command.action === "SYNC") {
      const target = await this.resolve(context, "SCRIM", command.target);
      recruitingCommand = sealRecruitingCommand({
        type: "SYNC_SCRIM",
        aggregateId: target.id,
        metadata: commandMetadata(context, target.revision),
        payload: command.payload,
      });
    } else {
      throw new KakaoV4DispatcherError("INVALID_COMMAND");
    }
    const result = await this.dependencies.recruiting.handle(recruitingCommand);
    const resultScrim = result.body.data as unknown as KakaoOpenChatStatusDto["scrims"][number];
    const v1Strict = usesKakaoV1StrictResponse(context.envelope);
    return Object.freeze({
      kind: "SCRIM",
      action: command.action,
      aggregate: result.body,
      legacyReply: recruitingCommand.type === "CREATE_SCRIM"
        ? "[K-LOL.GG 스크림 등록 완료]"
        : command.action === "UPSERT"
          ? [`[스크림 #${resultScrim.scrimNumber} 반영]`, `상태: ${scrimStatusLabel(resultScrim.status)}`, "", ...scrimFormLines({
              ...resultScrim,
              memo: v1Strict ? command.payload.memo : resultScrim.memo,
            }, v1Strict)].join("\n")
          : `[스크림 #${String(result.body.data.scrimNumber)} 반영]\n상태: ${String(result.body.status)}`,
      replayed: result.replayed,
    });
  }

  private async season(
    context: KakaoV4DispatchContext,
    command: Extract<CanonicalKakaoV4Command, { domain: "SEASON" }>,
  ): Promise<KakaoV4DispatcherResult> {
    if (command.action === "TEMPLATE") {
      return Object.freeze({
        kind: "SEASON",
        action: command.action,
        aggregate: null,
        legacyReply: inhouseModeSelection(command.unsupportedMode),
        replayed: false,
      });
    }
    if (command.action === "RESERVE") {
      const result = await this.dependencies.assistant.syncSeasonSnapshot({
        ...signedInput(context),
        requestId: context.requestId,
        command: {
          action: "RESERVE",
          seasonId: null,
          applyDate: command.applyDate,
          recruitNo: command.recruitNumber,
          mode: command.mode,
          roundMetadata: {
            capacity: command.capacity,
            startTimeText: command.time === "미정" ? null : command.time,
            scheduledStartAt: command.time === "미정" ? null : new Date(`${command.applyDate}T${command.time}:00+09:00`).toISOString(),
            gameInfo: null,
            organizerText: null,
            noticeText: null,
          },
          participants: [],
        },
      });
      if (result.body.recruitNo === null) throw new KakaoV4DispatcherError("UNAVAILABLE");
      return Object.freeze({
        kind: "SEASON", action: command.action, aggregate: result.body,
        legacyReply: inhouseTemplate({ ...command, recruitNumber: result.body.recruitNo, operatingDate: result.body.operatingDate, saveReference: result.body.saveReference, formCode: result.body.formCode }),
        replayed: result.replayed,
      });
    }
    if (command.action === "JOIN_GUIDE") {
      const publicOrigin = (this.dependencies.publicOrigin ?? "https://k-lol-gg.vercel.app").replace(/\/$/u, "");
      return Object.freeze({ kind: "SEASON", action: command.action, aggregate: null, legacyReply: participationGuide(publicOrigin), replayed: false });
    }
    if (command.action === "FINISH") {
      let result: Awaited<ReturnType<KakaoV4AssistantPort["syncSeasonSnapshot"]>>;
      try {
        result = await this.dependencies.assistant.syncSeasonSnapshot({
          ...signedInput(context),
          requestId: context.requestId,
          command: {
            action: "FINISH",
            seasonId: command.seasonId,
            applyDate: command.applyDate,
            recruitNo: command.recruitNumber,
            participants: [],
          },
        });
      } catch (error) {
        if (error instanceof KakaoAssistantError && error.code === "NOT_FOUND") {
          return Object.freeze({
            kind: "SEASON",
            action: command.action,
            aggregate: null,
            legacyReply: [
              "[K-LOL.GG 내전 마무리]",
              `현재 운영일의 진행 중인 내전 #${String(command.recruitNumber)}을 찾지 못했습니다.`,
              "최신 내전현황을 확인해 주세요.",
            ].join("\n"),
            replayed: false,
          });
        }
        throw error;
      }
      return Object.freeze({
        kind: "SEASON",
        action: command.action,
        aggregate: result.body,
        legacyReply: [
          `✅ 내전 #${String(command.recruitNumber)} 모집 마감`,
          "신규 접수를 마감하고 참가 명단을 보관했어요.",
          "", v1StrictSeasonReply(result.body, "STATUS"),
        ].join("\n"),
        replayed: result.replayed,
      });
    }
    if (command.action === "ADD_MEMBER" || command.action === "REMOVE_MEMBER") {
      let result: Awaited<ReturnType<KakaoV4AssistantPort["syncSeasonSnapshot"]>>;
      try {
        result = await this.dependencies.assistant.syncSeasonSnapshot({
          ...signedInput(context),
          requestId: context.requestId,
          command: command.action === "ADD_MEMBER"
            ? {
                action: "ADD_PARTICIPANT",
                seasonId: command.seasonId,
                applyDate: command.applyDate,
                recruitNo: command.recruitNumber,
                name: command.name,
                ...(command.mainPosition === undefined ? {} : { mainPosition: command.mainPosition }),
                ...(command.subPositions === undefined ? {} : { subPositions: command.subPositions }),
                reserve: command.reserve ?? false,
                participants: [],
              }
            : {
                action: "REMOVE_PARTICIPANT",
                seasonId: command.seasonId,
                applyDate: command.applyDate,
                recruitNo: command.recruitNumber,
                name: command.name,
                reserve: command.reserve ?? false,
                participants: [],
              },
        });
      } catch (error) {
        if (error instanceof KakaoAssistantError && error.publicMessage) {
          return Object.freeze({ kind: "SEASON", action: command.action, aggregate: null, replayed: false,
            legacyReply: `아직 저장되지 않았어요.\n${error.publicMessage}\n\n내전상세 ${command.recruitNumber}에서 최신 양식을 확인해 주세요.` });
        }
        if (error instanceof KakaoAssistantError && error.code === "NOT_FOUND") {
          return Object.freeze({
          kind: "SEASON", action: command.action, aggregate: null,
            legacyReply: [
              `[K-LOL.GG 내전 #${command.recruitNumber} 명단]`,
              "현재 운영일의 수정 가능한 내전을 찾지 못했습니다.",
              "내전현황에서 번호를 확인해 주세요.",
            ].join("\n"),
            replayed: false,
          });
        }
        throw error;
      }
      return Object.freeze({
        kind: "SEASON", action: command.action, aggregate: result.body,
        legacyReply: await this.appendLatestInhouseStatus(context, result.body, formatInhouseMemberReply(result.body, {
          action: command.action === "ADD_MEMBER" ? "ADD" : "REMOVE",
          recruitNumber: command.recruitNumber,
          name: command.name,
          reserve: command.reserve,
          positionsSpecified: command.mainPosition !== undefined,
        })),
        replayed: result.replayed,
      });
    }
    const seasonCommand: KakaoSeasonSnapshotCommand = command.action === "SYNC"
      ? {
          action: "SYNC",
          seasonId: command.seasonId,
          applyDate: command.applyDate,
          recruitNo: command.recruitNumber,
          mode: command.mode,
          roundMetadata: command.roundMetadata,
          participants: command.participants,
          ...(command.observedSlotNos ? { observedSlotNos: command.observedSlotNos } : {}),
          ...(command.preserveSlotNos ? { preserveSlotNos: command.preserveSlotNos } : {}),
          ...(command.reserveSectionObserved ? { reserveSectionObserved: true } : {}),
          ...(command.copyGuard ? { copyGuard: command.copyGuard } : {}),
        }
      : {
          action: "STATUS",
          seasonId: command.seasonId,
          applyDate: command.applyDate,
          recruitNo: command.action === "DETAIL" ? command.recruitNumber : null,
          participants: [],
        };
    let result: Awaited<ReturnType<KakaoV4AssistantPort["syncSeasonSnapshot"]>>;
    try {
      result = await this.dependencies.assistant.syncSeasonSnapshot({
        ...signedInput(context),
        command: seasonCommand,
        requestId: context.requestId,
      });
    } catch (error) {
      if (command.action === "SYNC" && error instanceof KakaoAssistantError &&
          (error.code === "PRECONDITION_FAILED" || error.code === "INVALID_STATE" || error.code === "CONFLICT" || error.code === "INVALID_INPUT")) {
        const latestOperatingDate = recruitingOperatingDateKey(context.now!);
        const latest = await this.dependencies.assistant.syncSeasonSnapshot({
          ...signedInput(context), requestId: context.requestId,
          command: { action: "STATUS", seasonId: command.seasonId, applyDate: latestOperatingDate, recruitNo: command.applyDate === latestOperatingDate ? command.recruitNumber : null, participants: [] },
        }).catch(() => null);
        return Object.freeze({
          kind: "SEASON", action: command.action, aggregate: latest?.body ?? null, replayed: latest?.replayed ?? false,
          legacyReply: ["아직 저장되지 않았어요.",
            error.publicMessage ?? (error.code === "INVALID_STATE" ? "마감된 내전입니다. 내전현황에서 진행 중인 명단을 확인해주세요." :
              error.code === "CONFLICT" ? "신청 가능한 자리가 없거나 모집 상태가 바뀌었습니다. 아래 명단에서 빈칸 또는 예비를 확인해주세요." :
                "다른 사람이 먼저 수정했거나 입력을 확인해야 해요. 아래 최신 양식에서 다시 작성해주세요."),
            "", latest ? v1StrictSeasonReply(latest.body, "DETAIL") : `내전상세 ${command.recruitNumber}에서 최신 양식을 확인해 주세요.`,
          ].join("\n"),
        });
      }
      if (
        command.action !== "SYNC" && usesKakaoV1StrictResponse(context.envelope) &&
        error instanceof KakaoAssistantError && error.code === "NOT_FOUND"
      ) {
        return Object.freeze({
          kind: "SEASON",
          action: command.action,
          aggregate: null,
          legacyReply: "[내전현황]\n현재 등록된 내전 신청 현황이 없습니다.",
          replayed: false,
        });
      }
      throw error;
    }
    return Object.freeze({
      kind: "SEASON",
      action: command.action,
      aggregate: result.body,
      legacyReply: command.action === "SYNC"
        ? await this.appendLatestInhouseStatus(context, result.body, inhouseSaveReply(result.body, this.dependencies.publicOrigin))
        : v1StrictSeasonReply(result.body, command.action),
      replayed: result.replayed,
    });
  }
}
