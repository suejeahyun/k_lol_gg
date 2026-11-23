import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";

const secret = process.env.KAKAO_OPERATIONAL_ALERT_SECRET;
const room = process.env.KAKAO_OPERATIONAL_ALERT_ROOM;
const origin = process.env.V2_PUBLIC_ORIGIN ?? "https://k-lol-gg.vercel.app";
if (!secret || !/^[a-f0-9]{64}$/u.test(secret) || !room || room !== room.trim() || room.length > 100 || /[\u0000-\u001f]/u.test(room) ||
    !/^https:\/\/[A-Za-z0-9.-]+$/u.test(origin)) {
  throw new Error("Set KAKAO_OPERATIONAL_ALERT_SECRET, KAKAO_OPERATIONAL_ALERT_ROOM, and a valid V2_PUBLIC_ORIGIN.");
}
const source = await readFile(new URL("../integrations/messengerbot-r/operational-alerts/KLOL_OPERATIONAL_ALERTS.js", import.meta.url), "utf8");
const pairingPath = new URL("../.private/kakao-operational-alert-pairing.txt", import.meta.url);
const outputPath = new URL("../.private/KLOL_OPERATIONAL_ALERTS_PRIVATE.js", import.meta.url);
const code = randomBytes(16).toString("hex");
const values = {
  KLOL_OPERATIONAL_ALERT_SECRET: secret,
  KLOL_OPERATIONAL_ALERT_ROOM: room,
  KLOL_OPERATIONAL_ALERT_ORIGIN: origin,
  KLOL_OPERATIONAL_ALERT_PAIRING_CODE: code,
};
const setup = Object.entries(values).map(([key, value]) => `DataBase.setDataBase(${JSON.stringify(key)}, ${JSON.stringify(value)});`).join("\n");
await mkdir(new URL("../.private/", import.meta.url), { recursive: true });
await writeFile(outputPath, `if (String(DataBase.getDataBase("KLOL_OPERATIONAL_ALERT_SETUP") || "") !== ${JSON.stringify(code)}) {\n${setup}\nDataBase.setDataBase("KLOL_OPERATIONAL_ALERT_SETUP", ${JSON.stringify(code)});\n}\n${source}`, { mode: 0o600 });
await writeFile(pairingPath, `운영알림연결 ${code}\n`, { mode: 0o600 });
console.log("Created the private MessengerBot script and one-use pairing command in .private/.");
