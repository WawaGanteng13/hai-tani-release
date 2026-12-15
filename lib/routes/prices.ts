// F3: route harga pasar + komoditas + kebutuhan petani. Pola domain:
// registerXxxRoutes(app, deps) dengan dependensi eksplisit (tanpa akses
// global server.ts).
import type {
  FarmerNeed, FruitPrice, MarketCommodity, NeedKategori, NeedStatus,
} from "../../src/types";
import { requireSession } from "../session";

export interface PricesDeps {
  getCommodities: () => MarketCommodity[];
  getFruitPrices: () => FruitPrice[];
  getNeeds: () => FarmerNeed[];
  getFarmers: () => Array<{ id: string }>;
  getSuppliers: () => Array<{ id: string }>;
  fetchHargaPasar: () => Promise<{ tanggal: string; daftar: any[]; live: boolean }>;
  fetchHargaMantung: () => Promise<{ tanggal: string; daftar: any[]; live: boolean }>;
  fetchHargaBuah: () => Promise<{ tanggal: string; live: boolean; daftar: any[] }>;
  saveFruitToDisk: () => void;
  nextFruitId: () => string;
  saveNeedsToDisk: () => void;
  nextNeedId: () => string;
  bumpDataVersion: () => void;
  requireRequesterAdmin: (body: any, sessionAdmin?: any) => { ok: boolean; error?: string };
}

const NEED_KAT = ["PUPUK", "OBAT", "BIBIT", "LAINNYA"];
const NEED_ST = ["BARU", "DIHUBUNGKAN", "TERPENUHI", "BATAL"];

export function registerPricesRoutes(app: any, deps: PricesDeps): void {
  // GET market commodities & anomaly prices
  app.get("/api/commodities", (_req: any, res: any) => {
    res.json(deps.getCommodities());
  });

  app.get("/api/harga-pasar", async (req: any, res: any) => {
    try {
      const sumber = String((req.query as any)?.sumber || "siska").toLowerCase();
      if (sumber === "buah") {
        const b = await deps.fetchHargaBuah();
        res.json({
          sumber: "InfoPangan DKI Jakarta + Input Admin",
          tanggal: b.tanggal,
          live: b.live,
          count: b.daftar.length,
          daftar: b.daftar,
        });
        return;
      }
      if (sumber === "mantung" || sumber === "semua") {
        const mt = await deps.fetchHargaMantung();
        if (sumber === "mantung") {
          res.json({
            sumber: "Pasar Mantung Kab. Malang",
            tanggal: mt.tanggal,
            live: mt.live,
            count: mt.daftar.length,
            daftar: mt.daftar,
          });
          return;
        }
        const s = await deps.fetchHargaPasar();
        res.json({
          sumber: "SISKAPERBAPO Disperindag Jatim + Pasar Mantung Kab. Malang",
          siska: { tanggal: s.tanggal, live: s.live, count: s.daftar.length, daftar: s.daftar },
          mantung: { tanggal: mt.tanggal, live: mt.live, count: mt.daftar.length, daftar: mt.daftar },
        });
        return;
      }
      const { tanggal, daftar, live } = await deps.fetchHargaPasar();
      res.json({
        sumber: "SISKAPERBAPO Disperindag Jatim",
        tanggal,
        live,
        count: daftar.length,
        daftar,
      });
    } catch (e: any) {
      res.status(502).json({ error: "Gagal mengambil harga pasar", detail: String(e?.message || e) });
    }
  });

  // Harga buah input admin (digabung sumber live di ?sumber=buah).
  app.get("/api/fruit-prices", requireSession(), (_req: any, res: any) => {
    res.json(deps.getFruitPrices());
  });
  app.post("/api/fruit-prices", requireSession(), (req: any, res: any) => {
    const gate = deps.requireRequesterAdmin(req.body, (req as any).sessionAdmin);
    if (!gate.ok) {
      return res.status(403).json({ error: gate.error });
    }
    const nama = String(req.body?.nama || "").trim().slice(0, 60);
    const satuan = String(req.body?.satuan || "").trim().slice(0, 12) || "kg";
    const harga = Number(req.body?.harga) || 0;
    const pasar = String(req.body?.pasar || "").trim().slice(0, 60);
    if (!nama || harga <= 0) {
      return res.status(400).json({ error: "nama + harga (>0) wajib." });
    }
    const dupe = deps.getFruitPrices().some((r) => r.nama.toLowerCase() === nama.toLowerCase());
    if (dupe) {
      return res.status(409).json({ error: "Buah ini sudah ada. Hapus dulu untuk ganti harga." });
    }
    const rec: FruitPrice = { id: deps.nextFruitId(), nama, satuan, harga, pasar: pasar || undefined, waktuCatat: new Date().toISOString() };
    deps.getFruitPrices().unshift(rec);
    deps.saveFruitToDisk();
    deps.bumpDataVersion();
    res.json(rec);
  });
  app.delete("/api/fruit-prices/:id", requireSession(), (req: any, res: any) => {
    const gate = deps.requireRequesterAdmin(req.body, (req as any).sessionAdmin);
    if (!gate.ok) {
      return res.status(403).json({ error: gate.error });
    }
    const id = String(req.params.id || "").toUpperCase();
    const ix = deps.getFruitPrices().findIndex((r) => r.id.toUpperCase() === id);
    if (ix < 0) {
      return res.status(404).json({ error: "Baris buah tidak ditemukan." });
    }
    const [gone] = deps.getFruitPrices().splice(ix, 1);
    deps.saveFruitToDisk();
    deps.bumpDataVersion();
    res.json({ deleted: gone.id });
  });

  app.get("/api/farmer-needs", requireSession(), (_req: any, res: any) => {
    res.json(deps.getNeeds());
  });
  app.post("/api/farmer-needs", requireSession(), (req: any, res: any) => {
    const gate = deps.requireRequesterAdmin(req.body, (req as any).sessionAdmin);
    if (!gate.ok) {
      return res.status(403).json({ error: gate.error });
    }
    const farmerId = String(req.body?.farmerId || "").trim();
    const kategori = String(req.body?.kategori || "").toUpperCase();
    const item = String(req.body?.item || "").trim().slice(0, 80);
    const jumlah = String(req.body?.jumlah || "").trim().slice(0, 30) || undefined;
    const catatan = String(req.body?.catatan || "").trim().slice(0, 300) || undefined;
    if (!deps.getFarmers().some((f) => f.id === farmerId)) {
      return res.status(400).json({ error: "farmerId tidak dikenal." });
    }
    if (!NEED_KAT.includes(kategori) || !item) {
      return res.status(400).json({ error: "kategori (PUPUK/OBAT/BIBIT/LAINNYA) + item wajib." });
    }
    const now = new Date().toISOString();
    const rec: FarmerNeed = { id: deps.nextNeedId(), farmerId, kategori: kategori as NeedKategori, item, jumlah, status: "BARU", catatan, createdAt: now, updatedAt: now };
    deps.getNeeds().unshift(rec);
    deps.saveNeedsToDisk();
    deps.bumpDataVersion();
    res.json(rec);
  });
  app.patch("/api/farmer-needs/:id", requireSession(), (req: any, res: any) => {
    const gate = deps.requireRequesterAdmin(req.body, (req as any).sessionAdmin);
    if (!gate.ok) {
      return res.status(403).json({ error: gate.error });
    }
    const id = String(req.params.id || "").toUpperCase();
    const n = deps.getNeeds().find((x) => x.id.toUpperCase() === id);
    if (!n) {
      return res.status(404).json({ error: "Kebutuhan tidak ditemukan." });
    }
    if (req.body?.status !== undefined) {
      const st = String(req.body.status || "").toUpperCase();
      if (!NEED_ST.includes(st)) {
        return res.status(400).json({ error: "status tidak dikenal." });
      }
      n.status = st as NeedStatus;
    }
    if (req.body?.supplierId !== undefined) {
      const sid = String(req.body.supplierId || "").trim();
      if (sid && !deps.getSuppliers().some((s) => s.id === sid)) {
        return res.status(400).json({ error: "supplierId tidak dikenal." });
      }
      n.supplierId = sid || undefined;
      if (sid && n.status === "BARU") n.status = "DIHUBUNGKAN";
    }
    if (req.body?.item !== undefined) {
      const item = String(req.body.item || "").trim().slice(0, 80);
      if (!item) {
        return res.status(400).json({ error: "item tidak boleh kosong." });
      }
      n.item = item;
    }
    if (req.body?.jumlah !== undefined) n.jumlah = String(req.body.jumlah || "").trim().slice(0, 30) || undefined;
    if (req.body?.catatan !== undefined) n.catatan = String(req.body.catatan || "").trim().slice(0, 300) || undefined;
    n.updatedAt = new Date().toISOString();
    deps.saveNeedsToDisk();
    deps.bumpDataVersion();
    res.json(n);
  });
  app.delete("/api/farmer-needs/:id", requireSession(), (req: any, res: any) => {
    const gate = deps.requireRequesterAdmin(req.body, (req as any).sessionAdmin);
    if (!gate.ok) {
      return res.status(403).json({ error: gate.error });
    }
    const id = String(req.params.id || "").toUpperCase();
    const ix = deps.getNeeds().findIndex((r) => r.id.toUpperCase() === id);
    if (ix < 0) {
      return res.status(404).json({ error: "Kebutuhan tidak ditemukan." });
    }
    const [gone] = deps.getNeeds().splice(ix, 1);
    deps.saveNeedsToDisk();
    deps.bumpDataVersion();
    res.json({ deleted: gone.id });
  });

  // POST simulate or update commodity price
  app.post("/api/commodities/update", requireSession(), (req: any, res: any) => {
    const gate = deps.requireRequesterAdmin(req.body, (req as any).sessionAdmin);
    if (!gate.ok) {
      return res.status(403).json({ error: gate.error });
    }
    const { id, hargaBaru, penyebab } = req.body;
    const item = deps.getCommodities().find((c) => c.id === id);
    if (!item) {
      return res.status(404).json({ error: "Komoditas tidak ditemukan" });
    }

    const hargaLama = item.hargaSekarang;
    const baru = Number(hargaBaru) || hargaLama;
    const perubahan = ((baru - item.hargaKemarin) / item.hargaKemarin) * 100;

    item.hargaKemarin = hargaLama;
    item.hargaSekarang = baru;
    item.perubahanPersen = Number(perubahan.toFixed(2));
    item.tanggalUpdate = new Date().toLocaleDateString("id-ID", { day: "2-digit", month: "short", year: "numeric" });

    // Evaluate anomaly thresholds (+/- 15%)
    if (item.perubahanPersen >= 20) {
      item.statusAnomali = "LONJAKAN_EKSTREM";
      item.pesanAnomali = `Lonjakan ekstrem (+${item.perubahanPersen}%) akibat fluktuasi pasokan dan cuaca. ${penyebab || ""}`;
    } else if (item.perubahanPersen <= -20) {
      item.statusAnomali = "PENURUNAN_DRASTIS";
      item.pesanAnomali = `Penurunan drastis (${item.perubahanPersen}%) di bawah acuan pasar. ${penyebab || ""}`;
    } else if (Math.abs(item.perubahanPersen) >= 10) {
      item.statusAnomali = "PERINGATAN_FLUKTUASI";
      item.pesanAnomali = `Perubahan harga signifikan (${item.perubahanPersen}%). Pantau ketat dinamika pasar.`;
    } else {
      item.statusAnomali = "NORMAL";
      item.pesanAnomali = "Kondisi harga relatif stabil dalam rentang normal.";
    }

    // Append to trend
    item.tren7Hari.push({
      tanggal: new Date().toLocaleDateString("id-ID", { day: "2-digit", month: "short" }),
      harga: baru,
    });
    if (item.tren7Hari.length > 7) {
      item.tren7Hari.shift();
    }

    deps.bumpDataVersion();
    res.json(item);
  });
}
