import { createHash } from "node:crypto";

import type { RecruitMember, RecruitPartyPatchState, RecruitPartySlotPatch, RecruitPartyStatus, RecruitPartyType, ScrimLineup, ScrimParticipantTeam, ScrimRecruitStatus } from "../domain/recruiting";
import type { VerifiedKakaoWebhookIntent } from "../infrastructure/kakao-signature";
import type { TransactionSessionActor } from "@/modules/auth/domain/transaction-session";

export type RecruitingAdminAuthorizationIntent = Readonly<{
  kind: "ADMIN_SESSION";
  minimumRole: "ADMIN" | "SUPER_ADMIN";
  requireAdminSession: true;
  transactionRecheck: true;
}>;

export type RecruitingJobAuthorizationIntent = Readonly<{
  kind: "SIGNED_JOB";
  jobName: string;
  timestampSeconds: number;
  nonce: string;
  bodyDigestHex: string;
  transactionRecheck: true;
}>;

export type RecruitingCommandActor =
  | Readonly<{
      kind: "BOT";
      principalId: string;
      authorizationIntent: VerifiedKakaoWebhookIntent;
      /** The compatibility surface is part of the authorization policy, not caller metadata. */
      commandSource: "COMPAT_V1" | "RAW_V2" | "KAKAO_V4";
    }>
  | Readonly<{ kind: "ACCOUNT"; principalId: string; sessionActor: TransactionSessionActor; authorizationIntent: Readonly<{ kind: "APPROVED_ACCOUNT"; transactionRecheck: true }> }>
  | Readonly<{ kind: "ADMIN"; principalId: string; sessionActor: TransactionSessionActor; authorizationIntent: RecruitingAdminAuthorizationIntent }>
  | Readonly<{ kind: "JOB"; principalId: string; authorizationIntent: RecruitingJobAuthorizationIntent }>;

export type RecruitingCommandMetadata = Readonly<{
  actor: RecruitingCommandActor;
  requestId: string;
  expectedRevision: number;
  issuedAt: string;
  idempotency: Readonly<{
    scope: string;
    keyHash: Uint8Array;
    requestFingerprint: Uint8Array;
    bodyDigestHex: string;
  }>;
}>;

type Command<Type extends string, Payload> = Readonly<{
  type: Type;
  aggregateId: string;
  metadata: RecruitingCommandMetadata;
  payload: Payload;
}>;

export type PartyCommand =
  | Command<"CREATE_PARTY", Readonly<{ recruitDate: string; resetSequence: number | null; recruitNumber: number | null; partyType: RecruitPartyType; title: string; maximumMembers: number; members: readonly RecruitMember[]; startTimeText?: string | null; gameInfo?: string | null; organizerText?: string | null; scheduledStartAt: string | null; protectedUntil: string | null; initialStatus?: "DRAFT" }>>
  | Command<"SYNC_PARTY", Readonly<{ members: readonly RecruitMember[]; slotPatches?: readonly RecruitPartySlotPatch[]; copyGuard?: Readonly<{ operatingDate: string; saveReference: string | null; numberedCopy?: boolean; submittedPartyType?: RecruitPartyType; submittedMaximumMembers?: number }>; startTimeText?: string | null; startTimeState?: RecruitPartyPatchState; gameInfo?: string | null; gameInfoState?: RecruitPartyPatchState; organizerText?: string | null; organizerState?: RecruitPartyPatchState; scheduledStartAt?: string | null }>>
  | Command<"PARTY_MEMBER_ADD", Readonly<{ name: string; reserve?: boolean }>>
  | Command<"UNDO_PARTY_COPY", Readonly<Record<string, never>>>
  | Command<"PARTY_MEMBER_REMOVE", Readonly<{ name: string; reserve?: boolean }>>
  | Command<"GET_PARTY_STATUS", Readonly<Record<string, never>>>
  | Command<"FINISH_PARTY", Readonly<Record<string, never>>>
  | Command<"CANCEL_PARTY", Readonly<Record<string, never>>>
  | Command<"RESET_PARTY", Readonly<Record<string, never>>>;

export type ScrimFormCommandPayload = Readonly<{
      recruitDate: string;
      scrimNumber: number | null;
      tournamentId: string | null;
      legacyTournamentNumber?: number | null;
      requesterTeamId: string | null;
      title?: string | null;
      requesterTeamName?: string | null;
      opponentTeamName?: string | null;
      requesterLineup?: ScrimLineup | null;
      opponentLineup?: ScrimLineup | null;
      memo?: string | null;
      seriesRuleText?: string | null;
      scheduledAt: string | null;
      bestOf: number;
      organizerText?: string | null;
      initialStatus?: "DRAFT";
    }>;

export type SyncScrimCommandPayload = Readonly<{
  recruitDate: string;
  scrimNumber: number;
  tournamentId: string | null;
  legacyTournamentNumber: number | null;
  requesterTeamId: string | null;
  opponentTeamId?: string | null;
  title: string | null;
  requesterTeamName: string | null;
  opponentTeamName: string | null;
  requesterLineup: ScrimLineup | null;
  opponentLineup: ScrimLineup | null;
  memo: string | null;
  seriesRuleText: string | null;
  scheduledAt: string | null;
  bestOf: number;
  organizerText?: string | null;
}>;

export type ScrimCommand =
  | Command<"CREATE_SCRIM", ScrimFormCommandPayload>
  | Command<"SYNC_SCRIM", SyncScrimCommandPayload>
  | Command<"ADD_SCRIM_PARTICIPANT", Readonly<{ name: string; team?: ScrimParticipantTeam; position?: "TOP" | "JGL" | "MID" | "ADC" | "SUP" | "ALL" }>>
  | Command<"REMOVE_SCRIM_PARTICIPANT", Readonly<{ name: string; team?: ScrimParticipantTeam }>>
  | Command<"JOIN_SCRIM", Readonly<{ opponentTeamId: string }>>
  | Command<"REOPEN_SCRIM", Readonly<Record<string, never>>>
  | Command<"CONFIRM_SCRIM", Readonly<Record<string, never>>>
  | Command<"FINISH_SCRIM", Readonly<Record<string, never>>>
  | Command<"COMPLETE_SCRIM", Readonly<Record<string, never>>>
  | Command<"CANCEL_SCRIM", Readonly<Record<string, never>>>;

export type RecruitingCommand = PartyCommand | ScrimCommand;

export type KakaoRecruitCommandAccess = "PUBLIC_CREATE" | "PUBLIC_READ" | "PUBLIC_JOIN" | "ROOM_MEMBER_MUTATION" | "OWNER_OR_MANAGER" | "ADMIN" | "DENY";

/**
 * Every V4 command shares one durable event namespace. This prevents an event
 * ID from being reused for a different command family without relying on the
 * command text or content hash as its identity.
 */
export const KAKAO_V4_EVENT_SCOPE = "bot:kakao-v4:event";

const COMPAT_V1_MEMBER_COMMANDS: ReadonlySet<RecruitingCommand["type"]> = new Set([
  "SYNC_PARTY",
  "UNDO_PARTY_COPY",
  "PARTY_MEMBER_ADD",
  "PARTY_MEMBER_REMOVE",
  "FINISH_PARTY",
  "SYNC_SCRIM",
  "ADD_SCRIM_PARTICIPANT",
  "REMOVE_SCRIM_PARTICIPANT",
  "FINISH_SCRIM",
]);

/** PARTY compatibility lookups must select only states mutable by the command. */
export function partyCompatTargetStatuses(type: RecruitingCommand["type"]): readonly RecruitPartyStatus[] | undefined {
  // Finish resolves these states in order, not in one reset-sorted query.
  if (type === "FINISH_PARTY") return ["IN_PROGRESS", "DRAFT"];
  if (type === "SYNC_PARTY") return ["DRAFT", "IN_PROGRESS"];
  if (type === "PARTY_MEMBER_ADD" || type === "PARTY_MEMBER_REMOVE") return ["IN_PROGRESS"];
  return undefined;
}

/** SCRIM compatibility lookups must not route a close command to a terminal row. */
export function scrimCompatTargetStatuses(type: RecruitingCommand["type"]): readonly Exclude<ScrimRecruitStatus, "DRAFT">[] | undefined {
  if (type === "FINISH_SCRIM" || type === "SYNC_SCRIM" || type === "ADD_SCRIM_PARTICIPANT" || type === "REMOVE_SCRIM_PARTICIPANT") {
    return ["RECRUITING", "MATCHED", "CONFIRMED"];
  }
  return undefined;
}

/** Server-side policy for commands received through the signed Kakao webhook. */
export function kakaoRecruitCommandAccess(
  type: RecruitingCommand["type"],
  source: "COMPAT_V1" | "RAW_V2" | "KAKAO_V4" = "RAW_V2",
): KakaoRecruitCommandAccess {
  if (type === "CREATE_PARTY" || type === "CREATE_SCRIM") return "PUBLIC_CREATE";
  if (type === "GET_PARTY_STATUS") return "PUBLIC_READ";
  if (type === "JOIN_SCRIM") return "PUBLIC_JOIN";
  if ((source === "COMPAT_V1" || source === "KAKAO_V4") && COMPAT_V1_MEMBER_COMMANDS.has(type)) return "ROOM_MEMBER_MUTATION";
  if (type === "RESET_PARTY") return "DENY";
  if (type === "CANCEL_PARTY" || type === "CANCEL_SCRIM" || type === "REOPEN_SCRIM") return "ADMIN";
  return "OWNER_OR_MANAGER";
}

const COMMAND_SCOPE_SUFFIX: Readonly<Record<RecruitingCommand["type"], string>> = {
  CREATE_PARTY: "recruiting:party:create",
  SYNC_PARTY: "recruiting:party:sync",
  UNDO_PARTY_COPY: "recruiting:party:undo-copy",
  PARTY_MEMBER_ADD: "recruiting:party:member-add",
  PARTY_MEMBER_REMOVE: "recruiting:party:member-remove",
  GET_PARTY_STATUS: "recruiting:party:status",
  FINISH_PARTY: "recruiting:party:finish",
  CANCEL_PARTY: "recruiting:party:cancel",
  RESET_PARTY: "recruiting:party:reset",
  CREATE_SCRIM: "recruiting:scrim:create",
  SYNC_SCRIM: "recruiting:scrim:sync",
  ADD_SCRIM_PARTICIPANT: "recruiting:scrim:participant-add",
  REMOVE_SCRIM_PARTICIPANT: "recruiting:scrim:participant-remove",
  JOIN_SCRIM: "recruiting:scrim:join",
  REOPEN_SCRIM: "recruiting:scrim:reopen",
  CONFIRM_SCRIM: "recruiting:scrim:confirm",
  FINISH_SCRIM: "recruiting:scrim:finish",
  COMPLETE_SCRIM: "recruiting:scrim:complete",
  CANCEL_SCRIM: "recruiting:scrim:cancel",
};

export function recruitingCommandScope(
  actorKind: RecruitingCommandActor["kind"],
  type: RecruitingCommand["type"],
  commandSource?: Extract<RecruitingCommandActor, { kind: "BOT" }>["commandSource"],
) {
  if (actorKind === "BOT" && commandSource === "KAKAO_V4") return KAKAO_V4_EVENT_SCOPE;
  if (type === "RESET_PARTY") return "admin:recruiting:party:reset";
  return `${actorKind === "ACCOUNT" ? "account" : actorKind === "ADMIN" ? "admin" : "bot"}:${COMMAND_SCOPE_SUFFIX[type]}`;
}

export function hashKakaoV4EventId(eventId: string) {
  if (!/^event-[A-Za-z0-9._:-]{8,121}$/u.test(eventId)) throw new Error("INVALID_KAKAO_V4_EVENT_ID");
  return createHash("sha256").update("klol-v4:event-key:v1\0").update(eventId).digest();
}

export function kakaoV4EventRequestFingerprint(input: Readonly<{
  principalId: string;
  bodyDigestHex: string;
}>) {
  return createHash("sha256").update([
    "klol-v4:event-request:v1",
    input.principalId,
    KAKAO_V4_EVENT_SCOPE,
    input.bodyDigestHex,
  ].join("\0")).digest();
}

function canonicalJson(value: unknown): string {
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).filter((key) => record[key] !== undefined).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

export function recruitingCommandRequestFingerprint(command: RecruitingCommand): Uint8Array {
  if (command.metadata.actor.kind === "BOT" && command.metadata.actor.commandSource === "KAKAO_V4") {
    return kakaoV4EventRequestFingerprint({
      principalId: command.metadata.actor.principalId,
      bodyDigestHex: command.metadata.idempotency.bodyDigestHex,
    });
  }
  const actorBinding = command.metadata.actor.kind === "BOT"
    ? command.metadata.actor.authorizationIntent.deliveryId ? {
        kind: command.metadata.actor.kind,
        principalId: command.metadata.actor.principalId,
        commandSource: command.metadata.actor.commandSource,
        roomId: command.metadata.actor.authorizationIntent.roomId,
        deliveryId: command.metadata.actor.authorizationIntent.deliveryId,
      } : {
        kind: command.metadata.actor.kind,
        principalId: command.metadata.actor.principalId,
        commandSource: command.metadata.actor.commandSource,
        roomId: command.metadata.actor.authorizationIntent.roomId,
        senderId: command.metadata.actor.authorizationIntent.senderId,
      }
    : { kind: command.metadata.actor.kind, principalId: command.metadata.actor.principalId };
  return createHash("sha256")
    .update("klol-v2:recruiting-command:v3\0")
    .update(command.metadata.idempotency.scope)
    .update("\0")
    .update(command.metadata.idempotency.bodyDigestHex)
    .update("\0")
    .update(canonicalJson({ actorBinding, type: command.type, aggregateId: command.aggregateId, expectedRevision: command.metadata.expectedRevision, payload: command.payload }))
    .digest();
}

export function sealRecruitingCommand<T extends RecruitingCommand>(command: T): T {
  return {
    ...command,
    metadata: {
      ...command.metadata,
      idempotency: {
        ...command.metadata.idempotency,
        requestFingerprint: recruitingCommandRequestFingerprint(command),
      },
    },
  };
}

/** Raw request keys are accepted only at the adapter boundary and persisted as this domain-separated digest. */
export function hashRecruitingRequestKey(requestKey: string): Uint8Array {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/u.test(requestKey)) throw new Error("INVALID_RECRUIT_REQUEST_KEY");
  return createHash("sha256").update("klol-v2:recruiting-request-key:v1\0").update(requestKey).digest();
}
