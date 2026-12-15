// F3: route misc publik/util (health, peta, kartu, jejak, analitik). Pola
// domain: registerXxxRoutes(app, deps) dengan dependensi eksplisit (tanpa
// akses global server.ts).
import type {
  CashTransaction, FarmerRecord, HppReport, MarketCommodity, Offer, SupplierRecord,
} from "../../src/types";
import { calculateFertilizerRecommendation } from "../../src/utils/agronomy";
import { requireSession } from "../session";
import { escHtml, fmtRp, maskPhone } from "../util";

export interface MiscDeps {
  getFarmers: () => FarmerRecord[];
  getSuppliers: () => SupplierRecord[];
  getCommodities: () => MarketCommodity[];
  getAdmins: () => Array<{ id: string }>;
  getCash: () => CashTransaction[];
  getHpp: () => HppReport[];
  getOffers: () => Offer[];
  getEvents: () => any[];
  getNineRouterConfig: () => { isConfigured: boolean; model: string };
  getMetaModelConfig: () => { isConfigured: boolean; model: string };
  getNimConfig: () => { isConfigured: boolean; model: string };
  getGemini: () => unknown;
  layaUrl: string;
  isLayaDown: () => boolean;
  intentEngine: string;
  isGeminiDecisionUp: () => boolean;
  buildKartuPdf: (f: FarmerRecord) => Promise<ArrayBuffer>;
}

export function registerMiscRoutes(app: any, deps: MiscDeps): void {
  app.get("/api/health", (_req: any, res: any) => {
    const nineCfg = deps.getNineRouterConfig();
    res.json({
      status: "ok",
      app: "TaniAI - WhatsApp & Google Sheets Agri-Agent",
      version: "1.0.0",
      time: new Date().toISOString(),
      farmersCount: deps.getFarmers().length,
      commoditiesCount: deps.getCommodities().length,
      adminsCount: deps.getAdmins().length,
      hasGeminiKey: !!(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== "MY_GEMINI_API_KEY"),
      hasMetaKey: deps.getMetaModelConfig().isConfigured,
      nineRouter: {
        configured: nineCfg.isConfigured,
        model: nineCfg.model,
      },
      meta: {
        configured: deps.getMetaModelConfig().isConfigured,
        model: deps.getMetaModelConfig().model,
      },
      nim: {
        configured: deps.getNimConfig().isConfigured,
        model: deps.getNimConfig().model,
      },
      laya: { url: deps.layaUrl, down: deps.isLayaDown() },
      decision: {
        engine: deps.intentEngine,
        geminiAvailable: !!deps.getGemini() && deps.isGeminiDecisionUp(),
      },
    });
  });

  // GET Google Maps Platform API key config
  app.get("/api/config/maps-key", requireSession(), (_req: any, res: any) => {
    const apiKey =
      process.env.VITE_GOOGLE_MAPS_API_KEY ||
      process.env.GOOGLE_MAPS_API_KEY ||
      "";
    res.json({ apiKey });
  });

  // GET Agronomy Fertilizer Recommendation
  app.get("/api/agronomy/fertilizer", requireSession(), (req: any, res: any) => {
    const crop = (req.query.crop as string) || "Padi";
    const ha = parseFloat(req.query.ha as string) || 1.0;
    const result = calculateFertilizerRecommendation(crop, ha);
    res.json(result);
  });

  // GET ringkasan aktivitas terakhir (umpan dasbor admin)
  app.get("/api/aktivitas", requireSession(), (_req: any, res: any) => {
    const teks = (e: any): string => {
      const p = e?.payload || {};
      const nama = p.nama || p.noHp || p.komoditas || e?.entityId || "";
      const id = nama ? ` ${nama}` : "";
      switch (`${e?.entity}:${e?.action}`) {
        case "offer:deal": return `Kesepakatan${id}`;
        case "offer:create": return `Penawaran baru${id}`;
        case "commodity:price": return `Update harga${id}`;
        case "farmer:create": return `Petani terdaftar${id}`;
        case "farmer:update": return `Data petani diubah${id}`;
        case "user:create": return `Pendaftaran${id}`;
        case "cash:create": return `Kas tercatat${id}`;
        default:
          break;
      }
      switch (e?.action) {
        case "deal": return `Kesepakatan${id}`;
        case "flagged": return `Perlu perhatian${id}`;
        case "followup": return `Tindak lanjut${id}`;
        case "followup_fail": return `Tindak lanjut gagal${id}`;
        case "ack": return `Konfirmasi${id}`;
        case "budget": return `Anggaran${id}`;
        case "close": return `Penutupan${id}`;
        case "onboarded_weak": return `Pendaftaran parsial${id}`;
        case "loc_draft": return `Draf lokasi${id}`;
        case "create": return `${e?.entity || "Data"} baru${id}`;
        case "update": return `${e?.entity || "Data"} diubah${id}`;
        default: return `${e?.action || "?"}${id}`;
      }
    };
    res.json(
      (Array.isArray(deps.getEvents()) ? deps.getEvents() : [])
        .slice(0, 25)
        .map((e: any) => ({ ts: e?.ts || "", aksi: String(e?.action || ""), teks: teks(e) })),
    );
  });

  app.get("/api/analytics/correlation", requireSession(), (_req: any, res: any) => {
    const farmers = deps.getFarmers();
    const xs = farmers.map((f) => Number(f.luasLahan) || 0);
    const ys = farmers.map((f) => Number(f.estimasiHasilTon) || 0);
    const n = xs.length;
    if (n < 2) return res.json({ n, r: 0 });
    const mx = xs.reduce((a, b) => a + b, 0) / n;
    const my = ys.reduce((a, b) => a + b, 0) / n;
    let num = 0, dx = 0, dy = 0;
    for (let i = 0; i < n; i++) { num += (xs[i] - mx) * (ys[i] - my); dx += (xs[i] - mx) ** 2; dy += (ys[i] - my) ** 2; }
    const r = dx && dy ? Number((num / Math.sqrt(dx * dy)).toFixed(3)) : 0;
    res.json({ n, r });
  });

  // Simulasi intervensi Dinas (resapan gudang, CAS 30-45 hari, subsidi ongkir, OP murah).
  app.post("/api/interventions/simulate", requireSession(), (req: any, res: any) => {
    const b = req.body || {};
    const ton = Number(b.estimasiTon || deps.getFarmers().reduce((a, f) => a + (f.estimasiHasilTon || 0), 0));
    const harga = Number(b.hargaKg || 12000);
    const resapan = Math.min(1, Math.max(0, Number(b.resapanPersen ?? 20) / 100));
    const casHari = Math.min(45, Math.max(0, Number(b.casHari ?? 30)));
    const subsidiKg = Math.max(0, Number(b.subsidiOngkirKg ?? 0));
    const opKg = Math.max(0, Number(b.operasiPasarKg ?? 0));
    const nilaiTerserap = Math.round(ton * 1000 * resapan * harga);
    const nilaiCas = Math.round(ton * 1000 * (1 - resapan) * harga * (casHari / 45) * 0.05);
    const biayaSubsidi = Math.round(ton * 1000 * subsidiKg);
    const nilaiOp = Math.round(opKg * harga);
    res.json({ ton, harga, resapan: resapan * 100, casHari, nilaiTerserap, nilaiCas, biayaSubsidi, nilaiOp });
  });

  // HALAMAN PUBLIK (tanpa sesi): ringkasan statistik + titik peta teranonimasi.
  // Tanpa noHp/kontak/alamat detail. Nama + komoditas + kabupaten tampil sesuai
  // prinsip Sheets transparan (petani mendaftar untuk terdata di peta).
  app.get("/api/publik/ringkas", (_req: any, res: any) => {
    try {
      const farmers = deps.getFarmers()
        .filter((f) => typeof f.latitude === "number" && typeof f.longitude === "number")
        .map((f) => ({
          id: f.id, nama: f.nama, komoditas: f.komoditas, kabupaten: f.kabupaten || "",
          latitude: f.latitude, longitude: f.longitude, statusVerifikasi: f.statusVerifikasi,
        }));
      const suppliers = deps.getSuppliers()
        .filter((s) => typeof s.latitude === "number" && typeof s.longitude === "number")
        .map((s) => ({
          id: s.id, nama: s.nama, kategori: s.kategori, kabupaten: s.kabupaten || "",
          latitude: s.latitude, longitude: s.longitude, statusKemitraan: s.statusKemitraan,
          produkUnggulan: s.produkUnggulan || [], stokTersedia: (s as any).stokTersedia || "",
          jamBuka: (s as any).jamBuka || "",
        }));
      const anomaliAktif = deps.getCommodities().filter(
        (c) => c.statusAnomali === "LONJAKAN_EKSTREM" || c.statusAnomali === "PENURUNAN_DRASTIS"
      ).length;
      const dealTercatat = deps.getOffers().filter((o) => o.status === "DEAL").length;
      const totalLuasHa = Math.round(deps.getFarmers().reduce((n, f) => n + (Number(f.luasLahan) || 0), 0) * 10) / 10;
      res.json({
        stats: {
          petani: deps.getFarmers().length, pemasok: deps.getSuppliers().length, totalLuasHa,
          komoditas: deps.getCommodities().length, anomaliAktif, deal: dealTercatat,
        },
        peta: { farmers, suppliers },
        updatedAt: new Date().toISOString(),
      });
    } catch (e: any) {
      res.status(500).json({ error: "Gagal memuat ringkasan publik" });
    }
  });

  // FR-04: Kartu Tanda Registrasi PDF + QR. PUBLIK (tanpa sesi) agar bisa dibuka
  // petani dari tautan WA; no HP tampil termasking. Field kartu non-rahasia
  // (sejalan prinsip Sheets transparan).
  app.get("/api/kartu/:id", async (req: any, res: any) => {
    try {
      const id = String(req.params.id || "").toUpperCase();
      const f = deps.getFarmers().find((x) => x.id.toUpperCase() === id);
      if (!f) { res.status(404).json({ error: "Petani tidak ditemukan" }); return; }
      const pdf = await deps.buildKartuPdf(f);
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="kartu-${f.id}.pdf"`);
      res.send(Buffer.from(pdf));
    } catch (e: any) {
      res.status(500).json({ error: "Gagal membuat kartu", detail: String(e?.message || e) });
    }
  });

  app.get("/api/trace/:id", (req: any, res: any) => {
    const f = deps.getFarmers().find((x) => x.id === String(req.params.id || "").toUpperCase());
    if (!f) return res.status(404).send("ID tidak ditemukan di database TaniAI.");
    const cashRows = deps.getCash().filter((c) => c.farmerId === f.id);
    const biaya = cashRows.filter((c) => c.jenis === "KELUAR").reduce((s, c) => s + c.jumlahRp, 0);
    const hppn = deps.getHpp().filter((h) => h.farmerId === f.id);
    const masked = maskPhone(f.noHp);
    const steps = [
      { t: "Didata", d: `${f.timestamp} — via ${f.googleSheetRow ? "Sheets baris #" + f.googleSheetRow : "aplikasi"}` },
      { t: "Verifikasi", d: f.statusVerifikasi },
      ...(hppn.length
        ? [{ t: "HPP", d: `${fmtRp(hppn[0].hppPerKg)}/kg dari ${fmtRp(hppn[0].totalBiayaRp)} (${hppn[0].musimTanam || "tanpa musim"})` }]
        : []),
      { t: "Transaksi kas", d: `${cashRows.length} tercatat, total biaya ${fmtRp(biaya)}` },
    ];
    res.send(`<!DOCTYPE html><html lang="id"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Jejak ${escHtml(f.id)} — TaniAI</title></head><body style="font-family:system-ui;max-width:640px;margin:24px auto;padding:0 16px;color:#1e293b"><h2>🌾 Jejak Panen ${escHtml(f.id)}</h2><p><b>${escHtml(f.nama)}</b> — ${escHtml(f.komoditas)}${f.varietas ? " (" + escHtml(f.varietas) + ")" : ""}<br>${escHtml(f.alamat)}${f.kabupaten ? ", " + escHtml(f.kabupaten) : ""}<br>Lahan ${escHtml(f.luasLahan)} Ha • Estimasi ${escHtml(f.estimasiHasilTon)} ton • WA ${escHtml(masked)}</p><ol>${steps.map((s) => `<li><b>${escHtml(s.t)}</b>: ${escHtml(s.d)}</li>`).join("")}</ol><p style="color:#64748b;font-size:12px">Terverifikasi oleh TaniAI — pindai QR pada kemasan untuk membuka halaman ini.</p></body></html>`);
  });
}
