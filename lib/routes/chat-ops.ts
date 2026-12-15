// F3: route operasional chat/WA kecil. Pola domain: registerXxxRoutes(app,
// deps) dengan dependensi eksplisit (tanpa akses global server.ts).
import { waMonth } from "../util";
import { requireSession } from "../session";

interface WaNumberLike { id: string; label: string }
interface WebhookLogLike { id: string; timestamp: string; event: string; detail: string; status: string }

export interface ChatOpsDeps {
  getFarmersCount: () => number;
  getWebhookLogs: () => WebhookLogLike[];
  freeQuota: number;
  waNumbers: () => WaNumberLike[];
  waUsage: (phoneId: string) => number;
  waQuota: () => { sticky: Record<string, unknown> };
}

export function registerChatOpsRoutes(app: any, deps: ChatOpsDeps): void {
  app.get("/api/wa/quota", requireSession(), async (_req: any, res: any) => {
    const month = waMonth();
    res.json({
      ok: true,
      month,
      freeQuota: deps.freeQuota,
      numbers: deps.waNumbers().map((n) => ({
        id: n.id,
        label: n.label,
        sent: deps.waUsage(n.id),
        remaining: Math.max(0, deps.freeQuota - deps.waUsage(n.id)),
      })),
      stickyUsers: Object.keys(deps.waQuota().sticky).length,
    });
  });

  app.post("/api/webhook/test-ping", requireSession(), (_req: any, res: any) => {
    const timestamp = new Date().toISOString().replace("T", " ").substring(0, 19);
    const logItem = {
      id: `wh-ping-${Date.now()}`,
      timestamp,
      event: "test_ping",
      detail: "Uji koneksi ping dari antarmuka Webhook Google Apps Script",
      status: "ACTIVE",
    };
    const logs = deps.getWebhookLogs();
    logs.unshift(logItem);
    if (logs.length > 50) logs.pop();

    res.json({
      ok: true,
      timestamp,
      message: "Endpoint Webhook TaniAI aktif dan siap menerima panggilan dari Google Apps Script onEdit",
      farmersCount: deps.getFarmersCount(),
    });
  });

  // GET Webhook Logs
  app.get("/api/webhook/logs", requireSession(), (_req: any, res: any) => {
    res.json(deps.getWebhookLogs());
  });

  // Explicit cancellation endpoint
  app.post("/api/chat/cancel", requireSession(), (_req: any, res: any) => {
    console.log("[AI Cost Optimizer] Client requested explicit cancellation.");
    res.json({ ok: true, message: "Proses AI dibatalkan untuk menghemat token." });
  });
}
