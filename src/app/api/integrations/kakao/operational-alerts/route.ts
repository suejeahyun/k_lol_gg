import { operationalAlertStatuses } from "@/modules/operations/application/operational-health";
import { readOperationalHealth } from "@/modules/operations/infrastructure/postgres-operational-health";
import { verifyVercelCronBearer } from "@/modules/operations/infrastructure/vercel-kakao-daily-close";
import { getDatabase } from "@/platform/db/client";
import { noStoreJsonResponse } from "@/platform/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const secret = process.env.KAKAO_OPERATIONAL_ALERT_SECRET;
  if (new URL(request.url).search || !secret || !/^[a-f0-9]{64}$/u.test(secret) ||
      !verifyVercelCronBearer(request.headers.get("authorization"), secret)) {
    return noStoreJsonResponse({ code: "UNAUTHORIZED" }, { status: 401 });
  }
  try {
    const snapshot = await readOperationalHealth(getDatabase());
    return noStoreJsonResponse({ contract: "KLOL_OPERATIONAL_ALERTS_V1", checkedAt: snapshot.checkedAt, statuses: operationalAlertStatuses(snapshot) });
  } catch {
    return noStoreJsonResponse({ code: "UNAVAILABLE" }, { status: 503 });
  }
}
