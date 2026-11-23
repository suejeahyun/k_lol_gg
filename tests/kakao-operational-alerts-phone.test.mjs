import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = await readFile(new URL("../integrations/messengerbot-r/operational-alerts/KLOL_OPERATIONAL_ALERTS.js", import.meta.url), "utf8");

test("operations alerts stay in the explicitly paired room and fire once per state transition", () => {
  const code = "1".repeat(32);
  const room = "합성 운영 테스트";
  const values = new Map([["KLOL_OPERATIONAL_ALERT_ROOM", room], ["KLOL_OPERATIONAL_ALERT_PAIRING_CODE", code]]);
  const messages = [];
  const wrongRoomMessages = [];
  const context = {};
  runInNewContext(source, context);
  const clean = { contract: "KLOL_OPERATIONAL_ALERTS_V1", statuses: { dailyClose: "CLEAR", statistics: "CLEAR", riot: "CLEAR", siteNotices: "CLEAR" } };
  let observation = clean;
  const worker = context.createOperationalAlertWorker({
    enter: () => true, leave: () => undefined, request: () => structuredClone(observation),
    read: (key) => values.get(key) ?? "", write: (key, value) => values.set(key, value),
  });
  const text = "운영알림연결 " + code;
  assert.equal(worker.register("다른 방", text, { reply: (message) => wrongRoomMessages.push(message) }, "com.kakao.talk"), false);
  assert.equal(worker.register(room, text, { reply: (message) => messages.push(message) }, "com.kakao.talk"), true);
  assert.equal(worker.register(room, text, { reply: (message) => wrongRoomMessages.push(message) }, "com.kakao.talk"), false);
  worker.poll();
  observation = { ...clean, statuses: { ...clean.statuses, dailyClose: "ATTENTION" } };
  worker.poll();
  worker.poll();
  observation = { ...clean, statuses: { ...clean.statuses, dailyClose: "UNVERIFIED" } };
  worker.poll();
  assert.equal(messages.length, 1);
  assert.match(messages[0], /이상 · 카카오 06시 마감/u);
  observation = clean;
  worker.poll();
  assert.match(messages[1], /복구 · 카카오 06시 마감/u);
  observation = null;
  worker.poll();
  worker.poll();
  worker.poll();
  assert.match(messages[2], /이상 · 서버 상태 조회/u);
  observation = clean;
  worker.poll();
  assert.match(messages[3], /복구 · 서버 상태 조회/u);
  assert.equal(messages.length, 4);
  assert.deepEqual(wrongRoomMessages, []);
});
