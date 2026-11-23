import assert from "node:assert/strict";
import test from "node:test";
import { partyCopyReference } from "../src/modules/recruiting/application/party-copy-reference";
import { partyCopySnapshot } from "../src/modules/recruiting/application/party-copy-snapshot";

import {
  hashRecruitingRequestKey,
  hashKakaoV4EventId,
  kakaoRecruitCommandAccess,
  KAKAO_V4_EVENT_SCOPE,
  recruitingCommandRequestFingerprint,
  RecruitingApplicationError,
  RecruitingCommandHandler,
  toPublicPartyDto,
  toPublicScrimDto,
  type RecruitCommandReceipt,
  type RecruitingAuditEvent,
  type RecruitingCommand,
  type RecruitingCommandHandlerDependencies,
  type RecruitingOutboxEvent,
  type RecruitingTransactionContext,
  type RecruitParty,
  type ScrimRecruit,
} from "../src/modules/recruiting";

const now = new Date("2026-09-07T00:00:00.000Z");
const bodyDigestHex = "ab".repeat(32);

const scopes: Record<RecruitingCommand["type"], string> = {
  CREATE_PARTY: "bot:recruiting:party:create",
  SYNC_PARTY: "bot:recruiting:party:sync",
  UNDO_PARTY_COPY: "bot:recruiting:party:undo-copy",
  PARTY_MEMBER_ADD: "bot:recruiting:party:member-add",
  PARTY_MEMBER_REMOVE: "bot:recruiting:party:member-remove",
  GET_PARTY_STATUS: "bot:recruiting:party:status",
  FINISH_PARTY: "bot:recruiting:party:finish",
  CANCEL_PARTY: "bot:recruiting:party:cancel",
  RESET_PARTY: "admin:recruiting:party:reset",
  CREATE_SCRIM: "bot:recruiting:scrim:create",
  SYNC_SCRIM: "bot:recruiting:scrim:sync",
  ADD_SCRIM_PARTICIPANT: "bot:recruiting:scrim:participant-add",
  REMOVE_SCRIM_PARTICIPANT: "bot:recruiting:scrim:participant-remove",
  JOIN_SCRIM: "bot:recruiting:scrim:join",
  REOPEN_SCRIM: "bot:recruiting:scrim:reopen",
  CONFIRM_SCRIM: "bot:recruiting:scrim:confirm",
  FINISH_SCRIM: "bot:recruiting:scrim:finish",
  COMPLETE_SCRIM: "bot:recruiting:scrim:complete",
  CANCEL_SCRIM: "bot:recruiting:scrim:cancel",
};

const botActor = {
  kind: "BOT" as const,
  principalId: "bot:kakao",
  commandSource: "COMPAT_V1" as const,
  authorizationIntent: {
    kind: "KAKAO_HMAC" as const,
    keyId: "current",
    timestampSeconds: Math.floor(now.getTime() / 1_000),
    nonce: "nonce_1234567890abcdef",
    roomId: "room-1",
    senderId: "operator-1",
    bodyDigestHex,
    requireNonceClaim: true as const,
    transactionRecheck: true as const,
  },
};

function seal<T extends RecruitingCommand>(command: T): T {
  const requestFingerprint = recruitingCommandRequestFingerprint(command);
  return { ...command, metadata: { ...command.metadata, idempotency: { ...command.metadata.idempotency, requestFingerprint } } };
}

let commandSequence = 0;

function command<Type extends RecruitingCommand["type"]>(
  type: Type,
  aggregateId: string,
  expectedRevision: number,
  payload: Extract<RecruitingCommand, { type: Type }>["payload"],
  actor?: RecruitingCommand["metadata"]["actor"],
): Extract<RecruitingCommand, { type: Type }> {
  commandSequence += 1;
  const requestSuffix = `${type.toLowerCase()}-${commandSequence}`;
  const selectedActor = actor ?? {
    ...botActor,
    authorizationIntent: { ...botActor.authorizationIntent, nonce: `nonce_${requestSuffix}_12345678` },
  };
  return seal({
    type,
    aggregateId,
    metadata: {
      actor: selectedActor,
      requestId: `request-${requestSuffix}`,
      expectedRevision,
      issuedAt: now.toISOString(),
      idempotency: {
        scope: scopes[type],
        keyHash: hashRecruitingRequestKey(`key-${requestSuffix}-12345678`),
        requestFingerprint: new Uint8Array(32),
        bodyDigestHex,
      },
    },
    payload,
  } as Extract<RecruitingCommand, { type: Type }>);
}

type Snapshot = {
  parties: Map<string, RecruitParty>;
  scrims: Map<string, ScrimRecruit>;
  receipts: Map<string, RecruitCommandReceipt>;
  audits: RecruitingAuditEvent[];
  outbox: RecruitingOutboxEvent[];
  nonceBindings: Map<string, string>;
};

function cloneSnapshot(snapshot: Snapshot): Snapshot {
  return structuredClone(snapshot);
}

class Harness {
  snapshot: Snapshot = { parties: new Map(), scrims: new Map(), receipts: new Map(), audits: [], outbox: [], nonceBindings: new Map() };
  operations: string[] = [];
  failOutbox = false;
  activeDestructionTournamentIds: string[] = ["destruction-active-1"];
  transaction = {} as RecruitingTransactionContext;
  partyCopySnapshots = new Map<string, ReturnType<typeof partyCopySnapshot>>();

  dependencies(): RecruitingCommandHandlerDependencies {
    return {
      unitOfWork: {
        transaction: async <T>(operation: (transaction: RecruitingTransactionContext) => Promise<T>) => {
          const before = cloneSnapshot(this.snapshot);
          try {
            return await operation(this.transaction);
          } catch (error) {
            this.snapshot = before;
            throw error;
          }
        },
      },
      authorization: {
        recheck: async (_transaction, input) => {
          this.operations.push("authorization");
          if (input.actor.kind === "BOT") {
            if (input.actor.authorizationIntent.nonce === "blocked_nonce_123456") throw new Error("NONCE_REPLAYED");
            const identity = `${input.idempotency.scope}:${Buffer.from(input.idempotency.keyHash).toString("hex")}:${Buffer.from(input.idempotency.requestFingerprint).toString("hex")}`;
            const existing = this.snapshot.nonceBindings.get(input.actor.authorizationIntent.nonce);
            if (existing && existing !== identity) throw new Error("NONCE_REPLAYED");
            this.snapshot.nonceBindings.set(input.actor.authorizationIntent.nonce, identity);
          }
        },
      },
      receipts: {
        claim: async (_transaction, input) => {
          this.operations.push("claim");
          const key = Buffer.from(input.metadata.idempotency.keyHash).toString("hex");
          const receipt = this.snapshot.receipts.get(key);
          if (!receipt) return { kind: "CLAIMED" };
          return Buffer.from(receipt.requestHash).equals(input.metadata.idempotency.requestFingerprint)
            ? { kind: "REPLAY", receipt }
            : { kind: "MISMATCH" };
        },
        complete: async (_transaction, receipt) => {
          this.operations.push("receipt");
          this.snapshot.receipts.set(Buffer.from(receipt.keyHash).toString("hex"), receipt);
        },
      },
      repository: {
        allocateNextPartyIdentityForUpdate: async (_transaction, input) => {
          this.operations.push("allocate-party-number");
          const parties = [...this.snapshot.parties.values()].filter((party) => party.recruitDate === "2026-09-07");
          const latest = parties.sort((left, right) => right.resetSequence - left.resetSequence || right.recruitNumber - left.recruitNumber)[0];
          if (!latest) return { resetSequence: 0, recruitNumber: input.preferredRecruitNumber ?? 1 };
          if (input.preferredRecruitNumber !== null) {
            return parties.some((party) => party.resetSequence === latest.resetSequence && party.recruitNumber === input.preferredRecruitNumber)
              ? null
              : { resetSequence: latest.resetSequence, recruitNumber: input.preferredRecruitNumber };
          }
          return latest.recruitNumber < 99 ? { resetSequence: latest.resetSequence, recruitNumber: latest.recruitNumber + 1 } : null;
        },
        allocateNextScrimNumberForUpdate: async (_transaction, recruitDate) => {
          this.operations.push("allocate-scrim-number");
          const latest = [...this.snapshot.scrims.values()]
            .filter((scrim) => scrim.recruitDate === recruitDate)
            .sort((left, right) => right.scrimNumber - left.scrimNumber)[0];
          return latest ? latest.scrimNumber < 99 ? latest.scrimNumber + 1 : null : 1;
        },
        loadPartyForUpdate: async (_transaction, id) => {
          this.operations.push("load");
          return this.snapshot.parties.get(id) ?? null;
        },
        loadPartyCopySnapshot: async (_transaction, _party, code) => this.partyCopySnapshots.get(code) ?? null,
        loadScrimForUpdate: async (_transaction, id) => {
          this.operations.push("load");
          return this.snapshot.scrims.get(id) ?? null;
        },
        listActiveDestructionTournamentIdsForUpdate: async () => {
          this.operations.push("resolve-tournament");
          return [...this.activeDestructionTournamentIds];
        },
        saveParty: async (_transaction, input) => {
          this.operations.push("save");
          this.snapshot.parties.set(input.party.id, input.party);
        },
        saveScrim: async (_transaction, input) => {
          this.operations.push("save");
          this.snapshot.scrims.set(input.scrim.id, input.scrim);
        },
      },
      audit: {
        append: async (_transaction, event) => {
          this.operations.push("audit");
          this.snapshot.audits.push(event);
        },
      },
      outbox: {
        append: async (_transaction, event) => {
          this.operations.push("outbox");
          if (this.failOutbox) throw new Error("OUTBOX_UNAVAILABLE");
          this.snapshot.outbox.push(event);
        },
      },
      clock: {
        now: () => new Date(now),
        receiptExpiresAt: (createdAt) => new Date(createdAt.getTime() + 24 * 60 * 60 * 1_000),
      },
    };
  }
}

function createParty(partyId = "party-1") {
  return command("CREATE_PARTY", partyId, 0, {
    recruitDate: "2026-09-07",
    resetSequence: 0,
    recruitNumber: 1,
    partyType: "FLEX_RANK",
    title: "저녁 내전 모집",
    maximumMembers: 5,
    members: [{ name: "Alpha", position: "TOP", slotNo: 1, substitute: false }],
    scheduledStartAt: "2026-09-07T10:00:00.000Z",
    protectedUntil: null,
  });
}

test("R23 party copy reference rejects stale, reused-number identity and prior-day forms without mutations", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  await handler.handle(createParty());
  const original = harness.snapshot.parties.get("party-1")!;
  const reference = partyCopyReference(original);
  const guard = { operatingDate: original.recruitDate, saveReference: reference };
  const members = [...original.members, { name: "Bravo", position: "JGL" as const, slotNo: 2, substitute: false }];
  await handler.handle(command("SYNC_PARTY", original.id, 0, { members, copyGuard: guard }));
  const saved = structuredClone(harness.snapshot);
  // Even if the dispatcher resolves the newest revision, the copied token must win.
  await assert.rejects(handler.handle(command("SYNC_PARTY", original.id, 1, { members: original.members, copyGuard: guard })), { code: "REVISION_CONFLICT" });
  const latest = harness.snapshot.parties.get(original.id)!;
  for (const copyGuard of [
    { operatingDate: "2026-09-08", saveReference: partyCopyReference(latest) },
    { operatingDate: latest.recruitDate, saveReference: partyCopyReference({ ...latest, id: "old-party-same-number" }) },
  ]) await assert.rejects(handler.handle(command("SYNC_PARTY", original.id, 1, { members, copyGuard })), { code: "REVISION_CONFLICT" });
  assert.deepEqual(harness.snapshot, saved);
});

test("R24 latest copy rejects deletion and duplicate names atomically", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  await handler.handle(createParty());
  const party = harness.snapshot.parties.get("party-1")!;
  const copyGuard = { operatingDate: party.recruitDate, saveReference: partyCopyReference(party) };
  await assert.rejects(handler.handle(command("SYNC_PARTY", party.id, 0, {
    members: [...party.members, { name: "ＡＬＰＨＡ", position: "JGL", slotNo: 2, substitute: false }], copyGuard,
  })), { message: "PARTY_COPY_DUPLICATE_NAME" });
  assert.equal(harness.snapshot.parties.get(party.id)?.revision, 0);
  const before = structuredClone(harness.snapshot);
  await assert.rejects(handler.handle(command("SYNC_PARTY", party.id, 0, { members: [], copyGuard })), { message: "PARTY_COPY_REMOVAL" });
  assert.deepEqual(harness.snapshot, before);
});

test("R23 legacy copies are append-only for both member rows and metadata", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  await handler.handle(createParty());
  const party = harness.snapshot.parties.get("party-1")!;
  const copyGuard = { operatingDate: party.recruitDate, saveReference: null };
  for (const payload of [
    { members: [] },
    { members: party.members, startTimeText: "22:00", startTimeState: "PRESENT_VALUE" as const },
    { members: party.members, gameInfo: "다른 게임", gameInfoState: "PRESENT_VALUE" as const },
    { members: party.members, organizerText: "다른 사람", organizerState: "PRESENT_VALUE" as const },
  ]) await assert.rejects(handler.handle(command("SYNC_PARTY", party.id, 0, { ...payload, copyGuard })), { message: payload.members.length === 0 ? "PARTY_COPY_REMOVAL" : "PARTY_COPY_METADATA" });
  const members = [...party.members, { name: "Bravo", position: "JGL" as const, slotNo: 2, substitute: false }];
  await handler.handle(command("SYNC_PARTY", party.id, 0, { members, copyGuard }));
  assert.deepEqual(harness.snapshot.parties.get(party.id)?.members, members);
});

test("R23 unchanged full copy preserves revision, metadata and scheduled timestamp", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  await handler.handle(createParty());
  const party = harness.snapshot.parties.get("party-1")!;
  const result = await handler.handle(command("SYNC_PARTY", party.id, 0, {
    members: party.members,
    copyGuard: { operatingDate: party.recruitDate, saveReference: partyCopyReference(party) },
    startTimeText: party.startTimeText, startTimeState: "PRESENT_VALUE",
    gameInfo: party.gameInfo, gameInfoState: "PRESENT_VALUE",
    organizerText: null, organizerState: "PRESENT_EMPTY", scheduledStartAt: null,
  }));
  assert.equal(result.body.revision, 0);
  assert.deepEqual(harness.snapshot.parties.get(party.id), party);
});

test("R23 blank draft activates with participant name only and no organizer", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  const delivery = { eventId: "event-r23-draft-create", senderId: "sender-user-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", nonce: "r23_draft_nonce_12345678" };
  await handler.handle(v4Command("CREATE_PARTY", "party-draft-copy", 0, { ...createParty().payload, members: [], initialStatus: "DRAFT" }, delivery));
  const party = harness.snapshot.parties.get("party-draft-copy")!;
  const result = await handler.handle(v4Command("SYNC_PARTY", party.id, 0, {
    members: [{ name: "서지오", position: "TOP", slotNo: 1, substitute: false }],
    startTimeState: "PRESENT_EMPTY", gameInfoState: "PRESENT_EMPTY", organizerState: "PRESENT_EMPTY",
    copyGuard: { operatingDate: party.recruitDate, saveReference: partyCopyReference(party) },
  }, { ...delivery, eventId: "event-r23-draft-save", nonce: "r23_save_nonce_12345678" }));
  assert.equal(result.body.status, "IN_PROGRESS");
  assert.equal(result.body.data.registrationCreated, true);
  assert.equal(harness.snapshot.parties.get(party.id)?.members[0]?.name, "서지오");
  assert.equal(harness.snapshot.parties.get(party.id)?.organizerText, null);
});

test("ADR0011 finishing a draft cancels once and replay preserves its record and audit", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  const delivery = { eventId: "event-adr0011-draft-create", senderId: "sender-user-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", nonce: "adr0011_create_12345678" };
  await handler.handle(v4Command("CREATE_PARTY", "party-adr0011-draft", 0,
    { ...createParty().payload, partyType: "PARTY_NUMBER", members: [], initialStatus: "DRAFT" }, delivery));
  const finish = v4Command("FINISH_PARTY", "party-adr0011-draft", 0, {},
    { ...delivery, eventId: "event-adr0011-draft-finish", nonce: "adr0011_finish_12345678" });
  const result = await handler.handle(finish);
  assert.equal(result.body.status, "CANCELED");
  assert.equal(harness.snapshot.parties.get("party-adr0011-draft")?.revision, 1);
  assert.deepEqual(harness.snapshot.parties.get("party-adr0011-draft")?.members, []);
  const counts = { audits: harness.snapshot.audits.length, outbox: harness.snapshot.outbox.length };
  assert.equal((await handler.handle(finish)).replayed, true);
  assert.deepEqual({ audits: harness.snapshot.audits.length, outbox: harness.snapshot.outbox.length }, counts);
});

function editablePartyPayload(base: RecruitParty, members: RecruitParty["members"] = base.members) {
  const reserveCount = Math.max(0, ...base.members.filter((row) => row.substitute).map((row) => row.slotNo),
    ...members.filter((row) => row.substitute).map((row) => row.slotNo)) + 1;
  const slotPatches = [false, true].flatMap((substitute) => Array.from({ length: substitute ? reserveCount : base.maximumMembers }, (_, index) => {
    const slotNo = index + 1;
    const row = members.find((member) => member.substitute === substitute && member.slotNo === slotNo);
    return { slotNo, substitute, state: row ? "PRESENT_VALUE" as const : "PRESENT_EMPTY" as const, value: row?.name ?? null };
  }));
  return {
    members, slotPatches, startTimeText: base.startTimeText, startTimeState: "PRESENT_VALUE" as const,
    gameInfo: base.gameInfo, gameInfoState: "PRESENT_VALUE" as const,
    organizerText: base.organizerText, organizerState: base.organizerText ? "PRESENT_VALUE" as const : "PRESENT_EMPTY" as const,
    copyGuard: { operatingDate: base.recruitDate, saveReference: "ABCDE-FGHJK",
      submittedPartyType: base.type, submittedMaximumMembers: base.maximumMembers },
  };
}

async function numberedPartyHarness() {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  const create = createParty();
  await handler.handle(command("CREATE_PARTY", "party-editable", 0, {
    ...create.payload, partyType: "PARTY_NUMBER", members: [
      { name: "합성첫째", position: null, slotNo: 1, substitute: false },
      { name: "합성둘째", position: null, slotNo: 3, substitute: false },
      { name: "합성예비", position: null, slotNo: 2, substitute: true },
    ], startTimeText: "20:00", gameInfo: "합성게임", organizerText: null,
  }));
  const base = harness.snapshot.parties.get("party-editable")!;
  harness.partyCopySnapshots.set("ABCDE-FGHJK", partyCopySnapshot(base));
  return { harness, handler, base };
}

test("stored numbered copies allow deletions, replacements and reserve moves in one atomic save", async () => {
  const { harness, handler, base } = await numberedPartyHarness();
  const payload = editablePartyPayload(base, [
    { name: "합성예비", position: null, slotNo: 2, substitute: false },
    { name: "합성교체", position: null, slotNo: 3, substitute: false },
  ]);
  const result = await handler.handle(command("SYNC_PARTY", base.id, base.revision, payload));
  const saved = harness.snapshot.parties.get(base.id)!;
  assert.deepEqual(saved.members, payload.members);
  assert.equal(saved.status, "IN_PROGRESS");
  assert.equal(result.body.data.copyChanged, true);
  const audits = harness.snapshot.audits.length;
  const same = await handler.handle(command("SYNC_PARTY", base.id, base.revision, payload));
  assert.equal(same.body.revision, saved.revision);
  assert.equal(same.body.data.copyChanged, false);
  assert.equal(harness.snapshot.audits.length, audits);
});

test("numbered copy saves replace the roster on the latest locked revision", async () => {
  const { harness, handler, base } = await numberedPartyHarness();
  const first = editablePartyPayload(base, [
    { name: "먼저보낸사람", position: null, slotNo: 1, substitute: false },
    { name: "먼저등록된예비", position: null, slotNo: 3, substitute: true },
  ]);
  const last = editablePartyPayload(base, [
    { name: "마지막교체", position: null, slotNo: 1, substitute: false },
    { name: "마지막추가", position: null, slotNo: 2, substitute: false },
  ]);
  const firstRequest = command("SYNC_PARTY", base.id, base.revision, {
    ...first, copyGuard: { ...first.copyGuard, saveReference: null, numberedCopy: true },
  });
  await handler.handle(firstRequest);
  const lastResult = await handler.handle(command("SYNC_PARTY", base.id, base.revision, {
    ...last, copyGuard: { ...last.copyGuard, saveReference: null, numberedCopy: true },
  }));
  const replay = await handler.handle(firstRequest);
  assert.equal(replay.replayed, true);
  assert.equal(lastResult.revision, base.revision + 2);
  assert.deepEqual(harness.snapshot.parties.get(base.id)?.members, last.members);
});

test("stored numbered copies merge independent edits and preserve the latest scheduled time", async () => {
  const { harness, handler, base } = await numberedPartyHarness();
  const scheduled = "2026-09-07T12:00:00.000Z";
  await handler.handle(command("SYNC_PARTY", base.id, 0, {
    ...editablePartyPayload(base), startTimeText: "21:00", scheduledStartAt: scheduled,
  }));
  await handler.handle(command("SYNC_PARTY", base.id, 0, {
    ...editablePartyPayload(base), gameInfo: "합성바뀐게임", scheduledStartAt: base.scheduledStartAt?.toISOString() ?? null,
  }));
  const saved = harness.snapshot.parties.get(base.id)!;
  assert.equal(saved.startTimeText, "21:00");
  assert.equal(saved.gameInfo, "합성바뀐게임");
  assert.equal(saved.scheduledStartAt?.toISOString(), scheduled);
  const before = structuredClone(harness.snapshot);
  await assert.rejects(handler.handle(command("SYNC_PARTY", base.id, 0, {
    ...editablePartyPayload(base, []), startTimeText: "22:00",
  })), /PARTY_COPY_EDIT_CONFLICT/);
  assert.deepEqual(harness.snapshot, before);
});

test("stored draft copies accept the same activated metadata and add the next participant", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  const delivery = { eventId: "event-editable-draft-create", senderId: "sender-user-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", nonce: "editable_draft_nonce_12345678" };
  await handler.handle(v4Command("CREATE_PARTY", "party-editable-draft", 0, {
    ...createParty().payload, partyType: "PARTY_NUMBER", members: [], initialStatus: "DRAFT", startTimeText: "미정", gameInfo: "미정",
  }, delivery));
  const base = harness.snapshot.parties.get("party-editable-draft")!;
  harness.partyCopySnapshots.set("ABCDE-FGHJK", partyCopySnapshot(base));
  const first = { name: "합성주최", position: null, slotNo: 1, substitute: false };
  const second = { name: "합성참가", position: null, slotNo: 2, substitute: false };
  const activated = { ...editablePartyPayload(base, [first]), startTimeText: "지금", gameInfo: "합성게임" };
  await handler.handle(command("SYNC_PARTY", base.id, 0, activated));
  await handler.handle(command("SYNC_PARTY", base.id, 0, { ...editablePartyPayload(base, [first, second]), startTimeText: "지금", gameInfo: "합성게임" }));
  assert.deepEqual(harness.snapshot.parties.get(base.id)?.members, [first, second]);
});

test("stored numbered copies reject missing main, reserve and metadata fields without deleting members", async () => {
  const { harness, handler, base } = await numberedPartyHarness();
  const complete = editablePartyPayload(base);
  for (const payload of [
    { ...complete, slotPatches: complete.slotPatches.filter((row) => row.substitute || row.slotNo !== 1) },
    { ...complete, slotPatches: complete.slotPatches.map((row) => !row.substitute && row.slotNo === 1 ? { ...row, state: "ABSENT" as const, value: null } : row) },
    { ...complete, slotPatches: complete.slotPatches.filter((row) => !row.substitute || row.slotNo !== 2) },
    { ...complete, slotPatches: complete.slotPatches.filter((row) => !row.substitute) },
    { ...complete, startTimeState: "ABSENT" as const },
    { ...complete, gameInfoState: "ABSENT" as const },
    { ...complete, slotPatches: undefined },
  ]) {
    const before = structuredClone(harness.snapshot);
    await assert.rejects(handler.handle(command("SYNC_PARTY", base.id, 0, payload)), /PARTY_COPY_INCOMPLETE/);
    assert.deepEqual(harness.snapshot, before);
  }
});

test("copy headers cannot change the locked party type or capacity even when every original row remains", async () => {
  const { harness, handler, base } = await numberedPartyHarness();
  const complete = editablePartyPayload(base);
  for (const saveReference of [complete.copyGuard.saveReference, partyCopyReference(base), null]) {
    for (const tampering of [
      { submittedMaximumMembers: base.maximumMembers - 1 },
      { submittedMaximumMembers: base.maximumMembers + 1 },
      { submittedPartyType: "FLEX_RANK" as const },
    ]) {
      const before = structuredClone(harness.snapshot);
      await assert.rejects(handler.handle(command("SYNC_PARTY", base.id, base.revision, {
        ...complete, copyGuard: { ...complete.copyGuard, saveReference, ...tampering },
      })), /PARTY_COPY_CONFLICT/);
      assert.deepEqual(harness.snapshot, before);
    }
  }
  const saved = await handler.handle(command("SYNC_PARTY", base.id, base.revision, complete));
  assert.equal(saved.body.data.copyChanged, false);
});

test("stored numbered explicit blanks clear metadata and roster while legacy copies remain append-only", async () => {
  const { harness, handler, base } = await numberedPartyHarness();
  const blank = { ...editablePartyPayload(base, []), startTimeState: "PRESENT_EMPTY" as const, startTimeText: null,
    gameInfoState: "PRESENT_EMPTY" as const, gameInfo: null, scheduledStartAt: null };
  await handler.handle(command("SYNC_PARTY", base.id, 0, blank));
  const empty = harness.snapshot.parties.get(base.id)!;
  assert.equal(empty.status, "IN_PROGRESS");
  assert.deepEqual(empty.members, []);
  assert.equal(empty.startTimeText, "미정");
  assert.equal(empty.gameInfo, "미입력");
  assert.equal(empty.scheduledStartAt, null);
  const before = structuredClone(harness.snapshot);
  await assert.rejects(handler.handle(command("SYNC_PARTY", base.id, empty.revision, {
    ...editablePartyPayload(empty), startTimeText: "22:00",
    copyGuard: { operatingDate: empty.recruitDate, saveReference: null },
  })), /PARTY_COPY_METADATA/);
  assert.deepEqual(harness.snapshot, before);
});

function createScrim(scrimId = "scrim-1") {
  return command("CREATE_SCRIM", scrimId, 0, {
    recruitDate: "2026-09-07",
    scrimNumber: 1,
    tournamentId: "destruction-1",
    requesterTeamId: "team-a",
    scheduledAt: "2026-09-07T11:00:00.000Z",
    bestOf: 3,
  });
}

test("BOT idempotency fingerprints bind the signed room, sender, and command source", () => {
  const original = createParty("party-room-bound");
  const otherRoom = {
    ...original,
    metadata: {
      ...original.metadata,
      actor: {
        ...botActor,
        authorizationIntent: { ...botActor.authorizationIntent, roomId: "room-2" },
      },
    },
  } satisfies Extract<RecruitingCommand, { type: "CREATE_PARTY" }>;
  assert.notDeepEqual(
    Buffer.from(recruitingCommandRequestFingerprint(original)),
    Buffer.from(recruitingCommandRequestFingerprint(otherRoom)),
  );
  const otherSender = {
    ...original,
    metadata: {
      ...original.metadata,
      actor: {
        ...botActor,
        authorizationIntent: { ...botActor.authorizationIntent, senderId: "operator-2" },
      },
    },
  } satisfies Extract<RecruitingCommand, { type: "CREATE_PARTY" }>;
  assert.notDeepEqual(
    Buffer.from(recruitingCommandRequestFingerprint(original)),
    Buffer.from(recruitingCommandRequestFingerprint(otherSender)),
  );
  const rawV2 = {
    ...original,
    metadata: {
      ...original.metadata,
      actor: { ...botActor, commandSource: "RAW_V2" as const },
    },
  } satisfies Extract<RecruitingCommand, { type: "CREATE_PARTY" }>;
  assert.notDeepEqual(
    Buffer.from(recruitingCommandRequestFingerprint(original)),
    Buffer.from(recruitingCommandRequestFingerprint(rawV2)),
  );
});

test("party create, sync, status and finish use the domain while mutations commit in atomic order", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  const created = await handler.handle(createParty());
  assert.equal(created.revision, 0);
  assert.equal(harness.snapshot.parties.get("party-1")?.sourceRoomId, "room-1");
  assert.equal(harness.snapshot.parties.get("party-1")?.sourceSenderId, "operator-1");
  assert.deepEqual(harness.operations, ["authorization", "claim", "load", "save", "audit", "outbox", "receipt"]);

  harness.operations = [];
  const synced = await handler.handle(command("SYNC_PARTY", "party-1", 0, {
    members: [
      { name: "Alpha", position: "TOP", slotNo: 1, substitute: false },
      { name: "Bravo", position: "JGL", slotNo: 2, substitute: false },
    ],
  }));
  assert.equal(synced.revision, 1);
  assert.equal(synced.body.data.memberCount, 2);
  assert.equal(synced.body.data.reserveCount, 0);

  harness.operations = [];
  const semanticNoOp = await handler.handle(command("SYNC_PARTY", "party-1", 1, {
    members: [
      { name: "Alpha", position: "TOP", slotNo: 1, substitute: false },
      { name: "Bravo", position: "JGL", slotNo: 2, substitute: false },
    ],
  }));
  assert.equal(semanticNoOp.revision, 1);
  assert.equal(semanticNoOp.replayed, false);
  assert.deepEqual(harness.operations, ["authorization", "claim", "load", "receipt"]);

  harness.operations = [];
  const status = await handler.handle(command("GET_PARTY_STATUS", "party-1", 1, {}));
  assert.equal(status.body.status, "IN_PROGRESS");
  assert.deepEqual(harness.operations, ["authorization", "claim", "load", "receipt"]);

  const finished = await handler.handle(command("FINISH_PARTY", "party-1", 1, {}));
  assert.equal(finished.body.status, "FINISHED");
  assert.equal(finished.revision, 2);
});

test("V4 slot patches preserve absent rows, delete explicit empty rows, and use stored party shape", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  await handler.handle(createParty("party-slot-patch"));
  await handler.handle(command("SYNC_PARTY", "party-slot-patch", 0, {
    members: [
      { name: "Alpha", position: "TOP", slotNo: 1, substitute: false },
      { name: "Bravo", position: "JGL", slotNo: 2, substitute: false },
    ],
  }));
  harness.operations = [];
  const result = await handler.handle(command("SYNC_PARTY", "party-slot-patch", 1, {
    members: [],
    slotPatches: [
      { slotNo: 1, substitute: false, state: "PRESENT_EMPTY", value: null },
      { slotNo: 2, substitute: false, state: "ABSENT", value: null },
      { slotNo: 3, substitute: false, state: "PRESENT_VALUE", value: "Charlie" },
    ],
  }));
  const stored = harness.snapshot.parties.get("party-slot-patch")!;
  assert.equal(result.revision, 2);
  assert.equal(stored.type, "FLEX_RANK");
  assert.equal(stored.title, "저녁 내전 모집");
  assert.equal(stored.maximumMembers, 5);
  assert.deepEqual(stored.members, [
    { name: "Bravo", position: "JGL", slotNo: 2, substitute: false },
    { name: "Charlie", position: "MID", slotNo: 3, substitute: false },
  ]);
  assert.deepEqual(harness.operations, ["authorization", "claim", "load", "save", "audit", "outbox", "receipt"]);
});

test("atomic party member commands compose on the locked latest revision and persist stable outcomes", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  await handler.handle(createParty("party-member-atomic"));

  const addedBravo = await handler.handle(command("PARTY_MEMBER_ADD", "party-member-atomic", 0, { name: "Bravo" }));
  assert.equal(addedBravo.revision, 1);
  assert.deepEqual({
    action: addedBravo.body.data.action,
    outcome: addedBravo.body.data.outcome,
    name: addedBravo.body.data.name,
    slotNo: addedBravo.body.data.slotNo,
    substitute: addedBravo.body.data.substitute,
    memberCount: addedBravo.body.data.memberCount,
    reserveCount: addedBravo.body.data.reserveCount,
  }, { action: "ADD", outcome: "APPLIED", name: "Bravo", slotNo: 2, substitute: false, memberCount: 2, reserveCount: 0 });

  const addedCharlie = await handler.handle(command("PARTY_MEMBER_ADD", "party-member-atomic", 0, { name: "Charlie" }));
  assert.equal(addedCharlie.revision, 2, "the command applies to the aggregate loaded under the transaction lock");
  assert.deepEqual(harness.snapshot.parties.get("party-member-atomic")?.members.map((member) => member.name), ["Alpha", "Bravo", "Charlie"]);

  const mutationAuditCount = harness.snapshot.audits.length;
  const duplicate = await handler.handle(command("PARTY_MEMBER_ADD", "party-member-atomic", 0, { name: "bravo" }));
  assert.equal(duplicate.revision, 2);
  assert.equal(duplicate.body.data.outcome, "ALREADY_PRESENT");
  const missing = await handler.handle(command("PARTY_MEMBER_REMOVE", "party-member-atomic", 0, { name: "Missing" }));
  assert.equal(missing.revision, 2);
  assert.equal(missing.body.data.outcome, "NOT_FOUND");
  assert.equal(harness.snapshot.audits.length, mutationAuditCount, "business no-ops write receipts but no audit/outbox mutation");

  const removed = await handler.handle(command("PARTY_MEMBER_REMOVE", "party-member-atomic", 0, { name: "Alpha" }));
  assert.equal(removed.revision, 3);
  assert.deepEqual(harness.snapshot.parties.get("party-member-atomic")?.members.map((member) => [member.name, member.slotNo, member.substitute]), [
    ["Bravo", 2, false],
    ["Charlie", 3, false],
  ]);
  assert.equal(removed.body.data.outcome, "APPLIED");
});

test("scrim participant shortcuts compose on the locked latest revision across room members", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  await handler.handle(createScrim("scrim-participant-atomic"));

  const roomMember = (senderId: string, nonce: string) => ({
    ...botActor,
    authorizationIntent: { ...botActor.authorizationIntent, senderId, nonce },
  });
  const first = await handler.handle(command("ADD_SCRIM_PARTICIPANT", "scrim-participant-atomic", 0, {
    name: "Alpha", team: "REQUESTER", position: "TOP",
  }, roomMember("sender-room-member-a", "scrim_member_a_nonce_123456")));
  const second = await handler.handle(command("ADD_SCRIM_PARTICIPANT", "scrim-participant-atomic", 0, {
    name: "Bravo", team: "REQUESTER", position: "MID",
  }, roomMember("sender-room-member-b", "scrim_member_b_nonce_123456")));

  assert.equal(first.body.revision, 1);
  assert.equal(second.body.revision, 2, "a stale pre-lock revision composes from the row locked in the transaction");
  assert.deepEqual(harness.snapshot.scrims.get("scrim-participant-atomic")?.requesterLineup, {
    top: "Alpha", jungle: null, mid: "Bravo", adc: null, support: null,
  });

  const mutationAuditCount = harness.snapshot.audits.length;
  const duplicate = await handler.handle(command("ADD_SCRIM_PARTICIPANT", "scrim-participant-atomic", 0, {
    name: "alpha", team: "REQUESTER", position: "TOP",
  }, roomMember("sender-room-member-a", "scrim_member_dup_nonce_12345")));
  assert.equal(duplicate.body.revision, 2);
  assert.equal(duplicate.body.data.outcome, "ALREADY_PRESENT");
  assert.equal(harness.snapshot.audits.length, mutationAuditCount, "idempotent no-ops do not emit another mutation event");
});

test("party member command validation and ambiguous removal fail closed before persistence", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  const invalid = command("PARTY_MEMBER_ADD", "party-invalid-member", 0, { name: "valid" });
  for (const payload of [{ name: "valid", reserve: "true" }, { name: "valid", reserve: true, slotNo: 1 }]) {
    assert.throws(() => handler.handle({ ...invalid, payload } as unknown as RecruitingCommand),
      (error: unknown) => error instanceof RecruitingApplicationError && error.code === "INVALID_COMMAND");
  }
  assert.throws(
    () => handler.handle({ ...invalid, payload: { name: " bad " } } as unknown as RecruitingCommand),
    (error: unknown) => error instanceof RecruitingApplicationError && error.code === "INVALID_COMMAND",
  );
  assert.deepEqual(harness.operations, []);

  await handler.handle(command("CREATE_PARTY", "party-ambiguous-member", 0, {
    ...createParty("unused-party").payload,
    members: [
      { name: "Same", position: "TOP", slotNo: 1, substitute: false },
      { name: "same", position: null, slotNo: 1, substitute: true },
    ],
  }));
  const before = structuredClone(harness.snapshot.parties.get("party-ambiguous-member"));
  await assert.rejects(
    handler.handle(command("PARTY_MEMBER_REMOVE", "party-ambiguous-member", 0, { name: "ＳＡＭＥ" })),
    (error: unknown) => error instanceof RecruitingApplicationError && error.code === "AMBIGUOUS_MEMBER",
  );
  assert.deepEqual(harness.snapshot.parties.get("party-ambiguous-member"), before);

  const limitHarness = new Harness();
  const limitHandler = new RecruitingCommandHandler(limitHarness.dependencies());
  await limitHandler.handle(command("CREATE_PARTY", "party-member-limit", 0, {
    recruitDate: "2026-09-07", resetSequence: 0, recruitNumber: 19,
    partyType: "PARTY_NUMBER", title: "총 명단 한도", maximumMembers: 1,
    members: [
      { name: "Main", position: null, slotNo: 1, substitute: false },
      ...Array.from({ length: 98 }, (_, index) => ({
        name: `Reserve-${index + 1}`, position: null, slotNo: index + 1, substitute: true,
      })),
    ],
    scheduledStartAt: null, protectedUntil: null,
  }));
  await assert.rejects(
    limitHandler.handle(command("PARTY_MEMBER_ADD", "party-member-limit", 0, { name: "Overflow" })),
    (error: unknown) => error instanceof RecruitingApplicationError && error.code === "RECRUIT_MEMBER_LIMIT_EXCEEDED",
  );
  assert.equal(limitHarness.snapshot.parties.get("party-member-limit")?.members.length, 99);
});

test("party cancel and SUPER-only reset are distinct terminal commands", async () => {
  const cancelHarness = new Harness();
  const cancelHandler = new RecruitingCommandHandler(cancelHarness.dependencies());
  await cancelHandler.handle(createParty("party-cancel"));
  assert.equal((await cancelHandler.handle(command("CANCEL_PARTY", "party-cancel", 0, {}))).body.status, "CANCELED");

  const regularAdmin = {
    kind: "ADMIN" as const,
    principalId: "admin-1",
    sessionActor: { userAccountId: "admin-1", sessionId: "session-1", role: "ADMIN" as const, authVersion: 0 },
    authorizationIntent: { kind: "ADMIN_SESSION" as const, minimumRole: "ADMIN" as const, requireAdminSession: true as const, transactionRecheck: true as const },
  };
  const superAdmin = { ...regularAdmin, sessionActor: { ...regularAdmin.sessionActor, role: "SUPER_ADMIN" as const }, authorizationIntent: { ...regularAdmin.authorizationIntent, minimumRole: "SUPER_ADMIN" as const } };
  const resetHarness = new Harness();
  const resetHandler = new RecruitingCommandHandler(resetHarness.dependencies());
  await resetHandler.handle(createParty("party-reset"));
  const invalidReset = command("RESET_PARTY", "party-reset", 0, {}, regularAdmin);
  assert.throws(() => resetHandler.handle(invalidReset), (error: unknown) => error instanceof RecruitingApplicationError && error.code === "INVALID_AUTHORIZATION_INTENT");
  assert.equal((await resetHandler.handle(command("RESET_PARTY", "party-reset", 0, {}, superAdmin))).body.status, "RESET");
});

test("scrim create, join, reopen, confirm, complete and cancel enforce the state machine", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  await handler.handle(createScrim());
  assert.equal(harness.snapshot.scrims.get("scrim-1")?.sourceRoomId, "room-1");
  assert.equal(harness.snapshot.scrims.get("scrim-1")?.sourceSenderId, "operator-1");
  assert.equal((await handler.handle(command("JOIN_SCRIM", "scrim-1", 0, { opponentTeamId: "team-b" }))).body.status, "MATCHED");
  assert.equal((await handler.handle(command("REOPEN_SCRIM", "scrim-1", 1, {}))).body.status, "RECRUITING");
  assert.equal((await handler.handle(command("JOIN_SCRIM", "scrim-1", 2, { opponentTeamId: "team-c" }))).body.status, "MATCHED");
  assert.equal((await handler.handle(command("CONFIRM_SCRIM", "scrim-1", 3, {}))).body.status, "CONFIRMED");
  assert.equal((await handler.handle(command("COMPLETE_SCRIM", "scrim-1", 4, {}))).body.status, "COMPLETED");

  const cancelledHarness = new Harness();
  const cancelledHandler = new RecruitingCommandHandler(cancelledHarness.dependencies());
  await cancelledHandler.handle(createScrim("scrim-cancel"));
  assert.equal((await cancelledHandler.handle(command("CANCEL_SCRIM", "scrim-cancel", 0, {}))).body.status, "CANCELED");
});

test("legacy scrim form fields remain durable in the typed aggregate", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  await handler.handle(command("CREATE_SCRIM", "scrim-legacy", 0, {
    recruitDate: "2026-09-07", scrimNumber: 2, tournamentId: null, legacyTournamentNumber: 14,
    requesterTeamId: null, title: "별빛단 스크림", requesterTeamName: "별빛단", opponentTeamName: "달빛단",
    requesterLineup: { top: "가", jungle: "나", mid: "다", adc: "라", support: "마" },
    opponentLineup: { top: "바", jungle: "사", mid: "아", adc: "자", support: "차" },
    memo: "즐겁게", seriesRuleText: "3판2선", scheduledAt: "2026-09-07T12:30:00.000Z", bestOf: 3,
  }));
  const stored = harness.snapshot.scrims.get("scrim-legacy");
  assert.equal(stored?.legacyTournamentNumber, 14);
  assert.equal(stored?.requesterTeamName, "별빛단");
  assert.equal(stored?.requesterLineup?.jungle, "나");
  assert.equal(stored?.legacyMemo, "즐겁게");
});

test("signed V1 scrim forms infer exactly one active destruction tournament inside the transaction", async () => {
  const harness = new Harness();
  harness.activeDestructionTournamentIds = ["destruction-active-only"];
  const handler = new RecruitingCommandHandler(harness.dependencies());
  const v1Command = command("CREATE_SCRIM", "scrim-v1-inferred", 0, {
    recruitDate: "2026-09-07", scrimNumber: 4, tournamentId: null, legacyTournamentNumber: null,
    requesterTeamId: null, requesterTeamName: "별빛단", scheduledAt: null, bestOf: 3,
  });

  const created = await handler.handle(v1Command);
  assert.equal(created.body.data.tournamentId, "destruction-active-only");
  assert.equal(created.body.data.legacyTournamentNumber, null);
  assert.equal(harness.snapshot.scrims.get("scrim-v1-inferred")?.tournamentId, "destruction-active-only");
  assert.equal(harness.snapshot.audits[0]?.after.tournamentId, "destruction-active-only");
  assert.deepEqual(harness.operations, ["authorization", "claim", "load", "resolve-tournament", "save", "audit", "outbox", "receipt"]);

  harness.operations = [];
  harness.activeDestructionTournamentIds = ["changed-one", "changed-two"];
  const replay = await handler.handle(v1Command);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.body, created.body);
  assert.deepEqual(harness.operations, ["authorization", "claim"]);
});

test("signed V1 scrim inference rejects zero or multiple active destruction tournaments atomically", async () => {
  for (const [candidates, expectedCode] of [
    [[], "ACTIVE_DESTRUCTION_TOURNAMENT_NOT_FOUND"],
    [["destruction-active-a", "destruction-active-b"], "ACTIVE_DESTRUCTION_TOURNAMENT_AMBIGUOUS"],
  ] as const) {
    const harness = new Harness();
    harness.activeDestructionTournamentIds = [...candidates];
    const handler = new RecruitingCommandHandler(harness.dependencies());
    await assert.rejects(
      handler.handle(command("CREATE_SCRIM", `scrim-${expectedCode.toLowerCase()}`, 0, {
        recruitDate: "2026-09-07", scrimNumber: 5, tournamentId: null, legacyTournamentNumber: null,
        requesterTeamId: null, requesterTeamName: "별빛단", scheduledAt: null, bestOf: 3,
      })),
      (error: unknown) => error instanceof RecruitingApplicationError && error.code === expectedCode,
    );
    assert.equal(harness.snapshot.scrims.size, 0);
    assert.equal(harness.snapshot.receipts.size, 0);
    assert.equal(harness.snapshot.audits.length, 0);
    assert.equal(harness.snapshot.outbox.length, 0);
    assert.equal(harness.snapshot.nonceBindings.size, 0);
  }
});

test("full scrim sync is revision-bound, audited and idempotently replayed", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  await handler.handle(command("CREATE_SCRIM", "scrim-sync", 0, {
    recruitDate: "2026-09-07", scrimNumber: 3, tournamentId: null, legacyTournamentNumber: 14,
    requesterTeamId: null, title: "별빛단 스크림", requesterTeamName: "별빛단", opponentTeamName: null,
    requesterLineup: { top: "가", jungle: "나", mid: "다", adc: "라", support: "마" },
    opponentLineup: null, memo: null, seriesRuleText: "3판2선", scheduledAt: null, bestOf: 3,
  }));
  const syncCommand = command("SYNC_SCRIM", "scrim-sync", 0, {
    recruitDate: "2026-09-07", scrimNumber: 3, tournamentId: null, legacyTournamentNumber: 14,
    requesterTeamId: null, title: "별빛단 스크림 구인", requesterTeamName: "별빛단", opponentTeamName: "달빛단",
    requesterLineup: { top: "새가", jungle: "새나", mid: "새다", adc: "새라", support: "새마" },
    opponentLineup: { top: "바", jungle: "사", mid: "아", adc: "자", support: "차" },
    memo: "수정 메모", seriesRuleText: "5판3선", scheduledAt: "2026-09-07T13:00:00.000Z", bestOf: 5,
  });
  const synced = await handler.handle(syncCommand);
  assert.equal(synced.revision, 1);
  assert.equal(synced.body.status, "MATCHED");
  assert.equal(synced.body.data.opponentTeamName, "달빛단");
  assert.equal(synced.body.data.bestOf, 5);
  assert.equal((await handler.handle(syncCommand)).replayed, true);
  assert.equal(harness.snapshot.audits.filter((event) => event.action === "RECRUITING_SYNC_SCRIM").length, 1);
  assert.equal(harness.snapshot.outbox.filter((event) => event.eventType === "RECRUITING_SYNC_SCRIM").length, 1);
  const audit = harness.snapshot.audits.find((event) => event.action === "RECRUITING_SYNC_SCRIM");
  assert.equal(audit?.before?.bestOf, 3);
  assert.equal(audit?.after.bestOf, 5);
});

test("durable receipt replay returns before load and same request key with another body conflicts", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  const original = createParty();
  const first = await handler.handle(original);
  harness.operations = [];
  const replay = await handler.handle(original);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.body, first.body);
  assert.deepEqual(harness.operations, ["authorization", "claim"]);

  const changed = seal({
    ...original,
    metadata: {
      ...original.metadata,
      actor: { ...botActor, authorizationIntent: { ...botActor.authorizationIntent, nonce: "nonce_changed_body_123456" } },
    },
    payload: { ...original.payload, title: "변경된 본문" },
  });
  await assert.rejects(() => handler.handle(changed), (error: unknown) => error instanceof RecruitingApplicationError && error.code === "IDEMPOTENCY_MISMATCH");
  assert.equal(harness.snapshot.parties.get("party-1")?.title, "저녁 내전 모집");
});

test("one signed Kakao delivery received by two installations mutates canonical room state once", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  const deliveryId = `delivery-${"7".repeat(32)}`;
  const firstActor = { ...botActor, authorizationIntent: { ...botActor.authorizationIntent, installationId: `install-${"1".repeat(32)}`, deliveryId, nonce: "nonce_installation_a_123456" } };
  const first = command("CREATE_PARTY", "party-two-installations", 0, {
    recruitDate: "2026-09-09", resetSequence: 0, recruitNumber: 17, partyType: "FLEX_RANK",
    title: "설치본 중복 방지", maximumMembers: 5, members: [], scheduledStartAt: null, protectedUntil: null,
  }, firstActor);
  const second = seal({
    ...first,
    metadata: {
      ...first.metadata,
      requestId: "request-installation-b",
      actor: { ...botActor, authorizationIntent: { ...botActor.authorizationIntent, installationId: `install-${"2".repeat(32)}`, senderId: "operator-from-second-installation", deliveryId, nonce: "nonce_installation_b_123456" } },
    },
  });
  const created = await handler.handle(first);
  const replay = await handler.handle(second);
  assert.equal(created.replayed, false);
  assert.equal(replay.replayed, true);
  assert.equal(harness.snapshot.parties.size, 1);
  assert.equal(harness.snapshot.audits.filter((event) => event.action === "RECRUITING_CREATE_PARTY").length, 1);
  assert.equal(harness.snapshot.outbox.filter((event) => event.eventType === "RECRUITING_CREATE_PARTY").length, 1);
});

test("server-clock party metadata fallback is identical on durable replay", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  const original = command("CREATE_PARTY", "party-meta-replay", 0, {
    recruitDate: "2026-09-07", resetSequence: 0, recruitNumber: 8, partyType: "FLEX_RANK",
    title: "재생 시간 고정", maximumMembers: 5, members: [], startTimeText: null, gameInfo: null,
    scheduledStartAt: null, protectedUntil: null,
  });
  const first = await handler.handle(original);
  const replay = await handler.handle(original);
  assert.equal(first.body.data.startTimeText, "09:00");
  assert.equal(first.body.data.gameInfo, "미입력");
  assert.equal(replay.replayed, true);
  assert.equal(replay.body.data.startTimeText, "09:00");
  assert.deepEqual(replay.body, first.body);
  assert.equal(harness.snapshot.parties.get("party-meta-replay")?.startTimeText, "09:00");
});

test("signed V1 creates allocate the party number inside the mutation transaction", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  const created = await handler.handle(command("CREATE_PARTY", "party-auto-number", 0, {
    recruitDate: "2026-09-07",
    resetSequence: null,
    recruitNumber: null,
    partyType: "PARTY_NUMBER",
    title: "5인 파티 구인",
    maximumMembers: 5,
    members: [],
    scheduledStartAt: null,
    protectedUntil: null,
  }));
  assert.equal(created.body.data.recruitNumber, 1);
  assert.equal(created.body.data.startTimeText, "09:00");
  assert.equal(created.body.data.gameInfo, "미입력");
  assert.deepEqual(harness.operations, ["authorization", "claim", "allocate-party-number", "load", "save", "audit", "outbox", "receipt"]);
  assert.equal((await handler.handle(command("CREATE_PARTY", "party-auto-number-2", 0, {
    recruitDate: "2026-09-07",
    resetSequence: null,
    recruitNumber: 7,
    partyType: "PARTY_NUMBER",
    title: "7번 파티",
    maximumMembers: 5,
    members: [],
    scheduledStartAt: null,
    protectedUntil: null,
  }))).body.data.recruitNumber, 7);
});

test("a malformed replay receipt is rejected even when its request hash matches", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  const original = createParty("party-malformed-receipt");
  await handler.handle(original);
  const receiptKey = Buffer.from(original.metadata.idempotency.keyHash).toString("hex");
  const receipt = harness.snapshot.receipts.get(receiptKey)!;
  harness.snapshot.receipts.set(receiptKey, { ...receipt, body: { ...receipt.body, revision: 999 } });
  await assert.rejects(() => handler.handle(original), (error: unknown) => error instanceof RecruitingApplicationError && error.code === "IDEMPOTENCY_MISMATCH");
});

test("outbox failure rolls repository, audit, outbox, and receipt back together", async () => {
  const harness = new Harness();
  harness.failOutbox = true;
  const handler = new RecruitingCommandHandler(harness.dependencies());
  await assert.rejects(() => handler.handle(createParty()), /OUTBOX_UNAVAILABLE/);
  assert.equal(harness.snapshot.parties.size, 0);
  assert.equal(harness.snapshot.audits.length, 0);
  assert.equal(harness.snapshot.outbox.length, 0);
  assert.equal(harness.snapshot.receipts.size, 0);
  assert.equal(harness.snapshot.nonceBindings.size, 0);
  assert.deepEqual(harness.operations, ["authorization", "claim", "load", "save", "audit", "outbox"]);
});

test("BOT body binding, JOB restriction, stale revision, and authorization failures happen before mutation", async () => {
  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  const forged = createParty();
  const badBodyActor = { ...botActor, authorizationIntent: { ...botActor.authorizationIntent, bodyDigestHex: "cd".repeat(32) } };
  assert.throws(() => handler.handle({ ...forged, metadata: { ...forged.metadata, actor: badBodyActor } }), (error: unknown) => error instanceof RecruitingApplicationError && error.code === "INVALID_AUTHORIZATION_INTENT");

  const jobActor = {
    kind: "JOB" as const,
    principalId: "job:recruit-auto-finish",
    authorizationIntent: { kind: "SIGNED_JOB" as const, jobName: "recruit-auto-finish", timestampSeconds: Math.floor(now.getTime() / 1_000), nonce: "job_nonce_123456789", bodyDigestHex, transactionRecheck: true as const },
  };
  const invalidJobCommand = command("CREATE_SCRIM", "scrim-job", 0, createScrim().payload, jobActor);
  assert.throws(() => handler.handle(invalidJobCommand), (error: unknown) => error instanceof RecruitingApplicationError && error.code === "INVALID_AUTHORIZATION_INTENT");

  await handler.handle(createParty("party-stale"));
  await assert.rejects(() => handler.handle(command("SYNC_PARTY", "party-stale", 9, { members: [] })), (error: unknown) => error instanceof RecruitingApplicationError && error.code === "REVISION_CONFLICT");

  const jobHarness = new Harness();
  const jobHandler = new RecruitingCommandHandler(jobHarness.dependencies());
  await jobHandler.handle(createParty("party-job"));
  assert.equal((await jobHandler.handle(command("FINISH_PARTY", "party-job", 0, {}, jobActor))).body.status, "FINISHED");

  const nonceHarness = new Harness();
  const nonceHandler = new RecruitingCommandHandler(nonceHarness.dependencies());
  const blockedActor = { ...botActor, authorizationIntent: { ...botActor.authorizationIntent, nonce: "blocked_nonce_123456" } };
  const blocked = command("CREATE_PARTY", "party-blocked", 0, createParty("unused-party").payload, blockedActor);
  await assert.rejects(() => nonceHandler.handle(blocked), /NONCE_REPLAYED/);
  assert.equal(nonceHarness.snapshot.parties.size, 0);
  assert.deepEqual(nonceHarness.operations, ["authorization"]);
});

test("public party and scrim DTOs expose only reviewed fields", () => {
  const party: RecruitParty = {
    id: "party-1", revision: 4, sourceRoomId: null, sourceSenderId: null, recruitDate: "2026-09-07", resetSequence: 2, recruitNumber: 3,
    type: "ARAM", status: "IN_PROGRESS", title: "칼바람", maximumMembers: 5,
    members: [{ name: "private-name", position: null, slotNo: 1, substitute: false }],
    startTimeText: "21:00", gameInfo: "미입력", organizerText: "재현",
    scheduledStartAt: null, protectedUntil: new Date(now), lastActivityAt: new Date(now),
  };
  assert.deepEqual(Object.keys(toPublicPartyDto(party)).sort(), ["gameInfo", "id", "maximumMembers", "memberCount", "members", "organizerText", "recruitCode", "recruitDate", "recruitNumber", "scheduledStartAt", "startTimeText", "status", "title", "type"]);
  assert.deepEqual(toPublicPartyDto(party).members, party.members);
  const scrim: ScrimRecruit = { id: "scrim-1", revision: 2, sourceRoomId: null, sourceSenderId: null, opponentSenderId: null, recruitDate: "2026-09-07", scrimNumber: 1, tournamentId: "destruction-1", legacyTournamentNumber: null, requesterTeamId: "team-a", opponentTeamId: "team-b", requesterLineup: null, opponentLineup: null, legacyMemo: null, legacySeriesRuleText: null, status: "MATCHED", scheduledAt: null, bestOf: 3 };
  assert.deepEqual(Object.keys(toPublicScrimDto(scrim)).sort(), ["bestOf", "id", "legacyTournamentNumber", "memo", "opponentLineup", "opponentTeamId", "opponentTeamName", "organizerText", "recruitDate", "requesterLineup", "requesterTeamId", "requesterTeamName", "scheduledAt", "scrimNumber", "seriesRuleText", "status", "title", "tournamentId"]);
  assert.equal("revision" in toPublicScrimDto(scrim), false);
});

function v4Command<Type extends RecruitingCommand["type"]>(
  type: Type,
  aggregateId: string,
  expectedRevision: number,
  payload: Extract<RecruitingCommand, { type: Type }>["payload"],
  input: Readonly<{ eventId: string; senderId: string; nonce: string; digest?: string }>,
): Extract<RecruitingCommand, { type: Type }> {
  const digest = input.digest ?? bodyDigestHex;
  return seal({
    type,
    aggregateId,
    metadata: {
      actor: {
        kind: "BOT" as const,
        principalId: "bot:kakao:v4:install-11111111111111111111111111111111",
        commandSource: "KAKAO_V4" as const,
        authorizationIntent: {
          kind: "KAKAO_HMAC" as const,
          keyId: "recruit-current",
          timestampSeconds: Math.floor(now.getTime() / 1_000),
          nonce: input.nonce,
          installationId: "install-11111111111111111111111111111111",
          deliveryId: input.eventId,
          roomId: "room-v4-canonical",
          senderId: input.senderId,
          bodyDigestHex: digest,
          requireNonceClaim: true as const,
          transactionRecheck: true as const,
        },
      },
      requestId: `request-${input.eventId}`,
      expectedRevision,
      issuedAt: now.toISOString(),
      idempotency: {
        scope: KAKAO_V4_EVENT_SCOPE,
        keyHash: hashKakaoV4EventId(input.eventId),
        requestFingerprint: new Uint8Array(32),
        bodyDigestHex: digest,
      },
    },
    payload,
  } as unknown as Extract<RecruitingCommand, { type: Type }>);
}

test("V4 room scope allows cross-sender snapshots and finish while preserving durable event receipts", async () => {
  assert.equal(kakaoRecruitCommandAccess("SYNC_PARTY", "KAKAO_V4"), "ROOM_MEMBER_MUTATION");
  assert.equal(kakaoRecruitCommandAccess("PARTY_MEMBER_ADD", "KAKAO_V4"), "ROOM_MEMBER_MUTATION");
  assert.equal(kakaoRecruitCommandAccess("PARTY_MEMBER_REMOVE", "KAKAO_V4"), "ROOM_MEMBER_MUTATION");
  assert.equal(kakaoRecruitCommandAccess("FINISH_PARTY", "KAKAO_V4"), "ROOM_MEMBER_MUTATION");
  assert.equal(kakaoRecruitCommandAccess("SYNC_SCRIM", "KAKAO_V4"), "ROOM_MEMBER_MUTATION");

  const harness = new Harness();
  const handler = new RecruitingCommandHandler(harness.dependencies());
  const created = await handler.handle(v4Command("CREATE_PARTY", "party-v4-shared", 0, {
    recruitDate: "2026-09-07", resetSequence: 0, recruitNumber: 11,
    partyType: "PARTY_NUMBER", title: "공용 모집", maximumMembers: 5,
    members: [{ name: "A", position: null, slotNo: 1, substitute: false }],
    startTimeText: null, gameInfo: null, scheduledStartAt: null, protectedUntil: null,
  }, {
    eventId: "event-v4-create-00000001", senderId: "sender-user-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    nonce: "v4_create_nonce_12345678",
  }));
  assert.equal(created.body.data.startTimeText, "09:00");
  assert.equal(created.body.data.gameInfo, "미입력");

  const snapshots = [
    [{ name: "A", position: null, slotNo: 1, substitute: false }],
    [{ name: "B", position: null, slotNo: 1, substitute: false }],
    [{ name: "A", position: null, slotNo: 1, substitute: false }],
    [],
  ] as const;
  const actors = ["b", "c", "b", "c"];
  let revision = 0;
  let secondSnapshot: Extract<RecruitingCommand, { type: "SYNC_PARTY" }> | null = null;
  for (let index = 0; index < snapshots.length; index += 1) {
    const mutation = v4Command("SYNC_PARTY", "party-v4-shared", revision, { members: snapshots[index] }, {
      eventId: `event-v4-sync-0000000${index + 1}`,
      senderId: `sender-user-${actors[index]!.repeat(32)}`,
      nonce: `v4_sync_nonce_${index}_12345678`,
    });
    const result = await handler.handle(mutation);
    revision = result.revision;
    if (index === 1) secondSnapshot = mutation;
  }
  assert.equal(revision, 3);
  assert.equal(harness.snapshot.receipts.size, 5);
  assert.equal(harness.snapshot.audits.length, 4);
  assert.equal(harness.snapshot.outbox.length, 4);
  assert.deepEqual(harness.snapshot.parties.get("party-v4-shared")?.members, []);

  const auditCount = harness.snapshot.audits.length;
  const replay = await handler.handle(secondSnapshot!);
  assert.equal(replay.replayed, true);
  assert.equal(harness.snapshot.audits.length, auditCount);
  assert.deepEqual(harness.snapshot.parties.get("party-v4-shared")?.members, []);

  const finished = await handler.handle(v4Command("FINISH_PARTY", "party-v4-shared", revision, {}, {
    eventId: "event-v4-finish-0000001",
    senderId: "sender-user-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    nonce: "v4_finish_nonce_1234567",
  }));
  assert.equal(finished.body.status, "FINISHED");

  const conflicting = v4Command("FINISH_PARTY", "party-v4-shared", revision, {}, {
    eventId: "event-v4-finish-0000001",
    senderId: "sender-user-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    nonce: "v4_conflict_nonce_12345",
    digest: "cd".repeat(32),
  });
  await assert.rejects(
    () => handler.handle(conflicting),
    (error: unknown) => error instanceof RecruitingApplicationError && error.code === "IDEMPOTENCY_MISMATCH",
  );
});

test("V4 automatic scrim number is allocated after receipt claim and replays before a second allocation", async () => {
  const harness = new Harness();
  harness.activeDestructionTournamentIds = ["destruction-v4-active"];
  const handler = new RecruitingCommandHandler(harness.dependencies());
  const command = v4Command("CREATE_SCRIM", "scrim-v4-auto", 0, {
    recruitDate: "2026-09-07",
    scrimNumber: null,
    tournamentId: null,
    legacyTournamentNumber: null,
    requesterTeamId: null,
    title: "하늘단 스크림 구인",
    requesterTeamName: "하늘단",
    opponentTeamName: null,
    requesterLineup: null,
    opponentLineup: null,
    memo: null,
    seriesRuleText: "3판2선",
    scheduledAt: null,
    bestOf: 3,
  }, {
    eventId: "event-v4-scrim-auto-0001",
    senderId: "sender-user-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    nonce: "v4_scrim_auto_nonce_123456",
  });
  const first = await handler.handle(command);
  const allocations = harness.operations.filter((operation) => operation === "allocate-scrim-number").length;
  const replay = await handler.handle(command);
  assert.equal(first.body.data.scrimNumber, 1);
  assert.equal(replay.replayed, true);
  assert.equal(replay.body.data.scrimNumber, 1);
  assert.equal(harness.operations.filter((operation) => operation === "allocate-scrim-number").length, allocations);
});

test("V4 scrim draft activates with one inferred tournament and a server-time fallback", async () => {
  const harness = new Harness();
  harness.activeDestructionTournamentIds = ["destruction-v4-active"];
  const handler = new RecruitingCommandHandler(harness.dependencies());
  const aggregateId = "scrim-v4-draft";
  const draft = await handler.handle(v4Command("CREATE_SCRIM", aggregateId, 0, {
    recruitDate: "2026-09-07",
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
  }, {
    eventId: "event-v4-scrim-draft-0001",
    senderId: "sender-user-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    nonce: "v4_scrim_draft_nonce_1234",
  }));
  assert.equal(draft.body.status, "DRAFT");
  assert.equal(harness.snapshot.scrims.get(aggregateId)?.tournamentId, null);

  const activated = await handler.handle(v4Command("SYNC_SCRIM", aggregateId, 0, {
    recruitDate: "2026-09-07",
    scrimNumber: 1,
    tournamentId: null,
    legacyTournamentNumber: null,
    requesterTeamId: null,
    opponentTeamId: null,
    title: null,
    requesterTeamName: "하늘단",
    opponentTeamName: null,
    requesterLineup: null,
    opponentLineup: null,
    memo: null,
    seriesRuleText: "3판2선",
    scheduledAt: null,
    bestOf: 3,
    organizerText: "재현",
  }, {
    eventId: "event-v4-scrim-draft-0002",
    senderId: "sender-user-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    nonce: "v4_scrim_activate_nonce_12",
  }));
  const stored = harness.snapshot.scrims.get(aggregateId);
  assert.equal(activated.body.status, "RECRUITING");
  assert.equal(stored?.tournamentId, "destruction-v4-active");
  assert.equal(stored?.organizerText, "재현");
  assert.equal(stored?.scheduledAt?.toISOString(), now.toISOString());
});

test("V4 request fingerprint is stable across server-resolved revisions but changes with the signed body", () => {
  const base = v4Command("SYNC_PARTY", "party-v4-fingerprint", 3, { members: [] }, {
    eventId: "event-v4-fingerprint-001",
    senderId: "sender-user-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    nonce: "v4_fingerprint_nonce_123",
  });
  const latestRevision = seal({ ...base, metadata: { ...base.metadata, expectedRevision: 9 } });
  assert.deepEqual(Buffer.from(base.metadata.idempotency.requestFingerprint), Buffer.from(latestRevision.metadata.idempotency.requestFingerprint));
  const changedBody = v4Command("SYNC_PARTY", "party-v4-fingerprint", 3, { members: [] }, {
    eventId: "event-v4-fingerprint-001",
    senderId: "sender-user-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    nonce: "v4_fingerprint_nonce_123",
    digest: "ef".repeat(32),
  });
  assert.notDeepEqual(Buffer.from(base.metadata.idempotency.requestFingerprint), Buffer.from(changedBody.metadata.idempotency.requestFingerprint));
});
