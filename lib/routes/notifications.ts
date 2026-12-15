// F3: route notifikasi anomali + siaga hama. Pola domain:
// registerXxxRoutes(app, deps) dengan dependensi eksplisit (tanpa akses
// global server.ts).
import type { AdminUser, AnomalyNotification, FarmerRecord, MarketCommodity } from "../../src/types";
import { requireSession } from "../session";

interface PasarPriceLike { nama: string; satuan: string; harga: number }
type WaResult = {
  attempted: number; sent: number;
  failed: { nama: string; to: string; errorCode?: number; error?: string }[];
};

export interface NotificationsDeps {
  getNotifications: () => AnomalyNotification[];
  getCommodities: () => MarketCommodity[];
  getFarmers: () => FarmerRecord[];
  getPasarCache: () => { at: number; tanggal: string; daftar: PasarPriceLike[] } | null;
  detectPriceAnomalies: (daftar: PasarPriceLike[]) => void;
  broadcastWaText: (targets: { nama: string; noHp: string }[], body: string) => Promise<WaResult>;
  broadcastWaTemplate: (targets: { nama: string; noHp: string }[], template: string, lang: string, params: unknown[]) => Promise<WaResult>;
  openerTemplate: string;
  sanitizeText: (s: unknown, maxLen?: number) => string;
  requireRequesterAdmin: (body: any, sessionAdmin?: AdminUser) => { ok: boolean; error?: string };
}

export function registerNotificationsRoutes(app: any, deps: NotificationsDeps): void {
  app.post("/api/notifications/scan", requireSession(), (req: any, res: any) => {
    const gate = deps.requireRequesterAdmin(req.body, (req as any).sessionAdmin);
    if (!gate.ok) {
      return res.status(403).json({ error: gate.error });
    }
    const cache = deps.getPasarCache();
    const daftar = (cache?.daftar || []) as PasarPriceLike[];
    const before = deps.getNotifications().length;
    try {
      deps.detectPriceAnomalies(daftar);
    } catch (e: any) {
      return res.status(502).json({ error: "Deteksi gagal", detail: String(e?.message || e) });
    }
    res.json({
      ok: true,
      scanned: daftar.length,
      cacheAt: cache ? new Date(cache.at).toISOString() : null,
      baru: deps.getNotifications().length - before,
      anomali: deps.getCommodities()
        .filter((c) => c.statusAnomali !== "NORMAL")
        .map((c) => ({ nama: c.nama, status: c.statusAnomali, pct: c.perubahanPersen, harga: c.hargaSekarang, kemarin: c.hargaKemarin })),
    });
  });

  // POST broadcast anomaly notification to farmers
  app.post("/api/notifications/broadcast", requireSession(), async (req: any, res: any) => {
    const gate = deps.requireRequesterAdmin(req.body, (req as any).sessionAdmin);
    if (!gate.ok) {
      return res.status(403).json({ error: gate.error });
    }
    const { komoditasId } = req.body;
    const commodity = deps.getCommodities().find((c) => c.id === komoditasId);
    if (!commodity) {
      return res.status(404).json({ error: "Komoditas tidak ditemukan" });
    }

    // Find farmers growing this commodity
    const matchingFarmers = deps.getFarmers().filter((f) =>
      f.komoditas.toLowerCase().includes(commodity.nama.toLowerCase().split(" ")[0])
    );

    const isSurge = commodity.statusAnomali === "LONJAKAN_EKSTREM";
    const alertMessage = isSurge
      ? `📢 [TaniAI ALERT HARGA PASAR]\nBpk/Ibu Petani ${commodity.nama}, harga pasar melonjak tinggi mencapai Rp ${commodity.hargaSekarang.toLocaleString("id-ID")}/kg (+${commodity.perubahanPersen}%).\n💡 Rekomendasi: ${commodity.rekomendasiPetani}`
      : `⚠️ [TaniAI PERINGATAN PASAR]\nBpk/Ibu Petani ${commodity.nama}, harga pasar mengalami pelemahan di Rp ${commodity.hargaSekarang.toLocaleString("id-ID")}/kg (${commodity.perubahanPersen}%).\n💡 Rekomendasi: ${commodity.rekomendasiPetani}`;

    const newNotif: AnomalyNotification = {
      id: `notif-${Date.now()}`,
      komoditas: commodity.nama,
      tipeAnomali: commodity.statusAnomali as any,
      pesanPeringatan: alertMessage,
      waktuKirim: new Date().toLocaleDateString("id-ID", { day: "2-digit", month: "short", year: "numeric" }) + ", " + new Date().toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" }) + " WIB",
      jumlahPetaniTerdampak: Math.max(matchingFarmers.length, 1),
      status: "Terkirim",
      targetPetaniNames: matchingFarmers.length > 0 ? matchingFarmers.map((f) => f.nama) : ["Seluruh Petani Terdaftar"],
    };

    deps.getNotifications().unshift(newNotif);
    // viaWa=true → teks (butuh jendela 24 jam; di luar itu 131047).
    // viaWa="template" → template statis pembuka jendela (terkirim kapan pun).
    let wa: WaResult | { attempted: 0; reason: string } = { attempted: 0, reason: "viaWa tidak diminta" };
    if (req.body?.viaWa === true) {
      if (matchingFarmers.length > 0) {
        wa = await deps.broadcastWaText(matchingFarmers.map((f) => ({ nama: f.nama, noHp: f.noHp })), alertMessage);
      } else {
        wa = { attempted: 0, reason: "tanpa petani target bernomor" };
      }
    } else if (req.body?.viaWa === "template") {
      if (matchingFarmers.length > 0) {
        wa = await deps.broadcastWaTemplate(matchingFarmers.map((f) => ({ nama: f.nama, noHp: f.noHp })), deps.openerTemplate, "id", []);
      } else {
        wa = { attempted: 0, reason: "tanpa petani target bernomor" };
      }
    }
    res.json({ success: true, notification: newNotif, recipientsCount: newNotif.jumlahPetaniTerdampak, wa });
  });

  // GET notifications list
  app.get("/api/notifications", requireSession(), (_req: any, res: any) => {
    res.json(deps.getNotifications());
  });

  app.post("/api/notifications/pest-broadcast", requireSession(), async (req: any, res: any) => {
    const gate = deps.requireRequesterAdmin(req.body, (req as any).sessionAdmin);
    if (!gate.ok) {
      return res.status(403).json({ error: gate.error });
    }
    const komoditas = deps.sanitizeText(req.body?.komoditas || "Padi", 80) || "Padi";
    const hama = deps.sanitizeText(req.body?.hama || "wereng", 80) || "wereng";
    const anjuran = deps.sanitizeText(req.body?.anjuran || "Lapor PPL, pasang perangkap kuning, semprot neem 2ml/L pagi hari.", 500);
    const target = deps.getFarmers().filter((f) => (f.komoditas || "").toLowerCase().includes(komoditas.toLowerCase().split(" ")[0]));
    const pesan = `🐛 *[TaniAI SIAGA HAMA]*\nYth. Petani ${komoditas},\nWaspada serangan ${hama}.\n💡 ${anjuran}\n_Lapor PPL bila >10% rumpun terdampak._`;
    const notif: AnomalyNotification = {
      id: `pest-${Date.now()}`,
      komoditas,
      tipeAnomali: "PERINGATAN_PASAR",
      pesanPeringatan: pesan,
      waktuKirim: new Date().toLocaleString("id-ID") + " WIB",
      jumlahPetaniTerdampak: Math.max(target.length, 1),
      status: "Terkirim",
      targetPetaniNames: target.length ? target.map((f) => f.nama) : ["Seluruh Petani Terdaftar"],
    };
    deps.getNotifications().unshift(notif);
    let wa: WaResult | { attempted: 0; reason: string } = { attempted: 0, reason: "viaWa tidak diminta" };
    if (req.body?.viaWa === true) {
      if (target.length > 0) {
        wa = await deps.broadcastWaText(target.map((f) => ({ nama: f.nama, noHp: f.noHp })), pesan);
      } else {
        wa = { attempted: 0, reason: "tanpa petani target bernomor" };
      }
    } else if (req.body?.viaWa === "template") {
      if (target.length > 0) {
        wa = await deps.broadcastWaTemplate(target.map((f) => ({ nama: f.nama, noHp: f.noHp })), deps.openerTemplate, "id", []);
      } else {
        wa = { attempted: 0, reason: "tanpa petani target bernomor" };
      }
    }
    res.json({ success: true, notification: notif, wa });
  });
}
