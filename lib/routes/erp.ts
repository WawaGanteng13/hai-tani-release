// F3: route ERP Fase 5 (kas/stok/HPP). Pola domain: registerXxxRoutes(app,
// deps) dengan dependensi eksplisit (tanpa akses global server.ts).
import type { CashTransaction, StockMutation, HppReport } from "../../src/types";
import { cashSaldo } from "../util";
import { requireSession } from "../session";

export interface ErpDeps {
  getCash: () => CashTransaction[];
  getStock: () => StockMutation[];
  getHpp: () => HppReport[];
  processCashEntry: (data: any) => { status: number; body: any };
  processStockEntry: (data: any) => { status: number; body: any };
  processHppGenerate: (data: any) => { status: number; body: any };
  resolveErpScope: (senderPhone?: string) => { isAdmin: boolean; farmerId: string | null; supplierId: string | null };
  stockSaldo: (supplierId: string, produk?: string) => Array<{ produk: string; satuan: string; saldo: number }>;
}

export function registerErpRoutes(app: any, deps: ErpDeps): void {
  app.post("/api/cash", requireSession(), (req: any, res: any) => {
    const r = deps.processCashEntry(req.body || {});
    res.status(r.status).json(r.body);
  });

  // GET daftar transaksi kas (baca: petani difilter miliknya, dashboard semua)
  app.get("/api/cash", requireSession(), (req: any, res: any) => {
    const q = req.query as any;
    const scope = deps.resolveErpScope(q.senderPhone);
    let rows = [...deps.getCash()];
    const farmerId = scope.farmerId || q.farmerId;
    if (farmerId) rows = rows.filter((c) => c.farmerId === farmerId);
    if (q.jenis) rows = rows.filter((c) => c.jenis === String(q.jenis).toUpperCase());
    if (q.kategori) rows = rows.filter((c) => c.kategori === q.kategori);
    if (q.komoditas) rows = rows.filter((c) => (c.komoditas || "").toLowerCase() === String(q.komoditas).toLowerCase());
    if (q.musimTanam) rows = rows.filter((c) => c.musimTanam === q.musimTanam);
    if (q.from) rows = rows.filter((c) => String(c.tanggal) >= String(q.from));
    if (q.to) rows = rows.filter((c) => String(c.tanggal) <= String(q.to));
    rows.sort((a, b) => (a.waktuCatat < b.waktuCatat ? 1 : -1));
    res.json(rows);
  });

  // GET ringkasan saldo kas per petani
  app.get("/api/cash/summary", requireSession(), (req: any, res: any) => {
    const q = req.query as any;
    const scope = deps.resolveErpScope(q.senderPhone);
    const farmerId = scope.farmerId || q.farmerId;
    if (!farmerId) {
      return res.status(400).json({ error: "Wajib sertakan farmerId (atau senderPhone petani terdaftar)." });
    }
    let rows = deps.getCash().filter((c) => c.farmerId === farmerId);
    if (q.komoditas) rows = rows.filter((c) => (c.komoditas || "").toLowerCase() === String(q.komoditas).toLowerCase());
    if (q.musimTanam) rows = rows.filter((c) => c.musimTanam === q.musimTanam);
    res.json({ farmerId, count: rows.length, ...cashSaldo(rows) });
  });

  // ============ ERP Fase 5: Stok Kios ============
  // POST catat mutasi stok (kios pemilik atau admin)
  app.post("/api/stock", requireSession(), (req: any, res: any) => {
    const r = deps.processStockEntry(req.body || {});
    res.status(r.status).json(r.body);
  });

  // GET daftar mutasi stok
  app.get("/api/stock", requireSession(), (req: any, res: any) => {
    const q = req.query as any;
    const scope = deps.resolveErpScope(q.senderPhone);
    let rows = [...deps.getStock()];
    const supplierId = scope.supplierId || q.supplierId;
    if (supplierId) rows = rows.filter((m) => m.supplierId === supplierId);
    if (q.produk) {
      const p = String(q.produk).toLowerCase();
      rows = rows.filter((m) => m.produk.toLowerCase().includes(p));
    }
    rows.sort((a, b) => (a.waktuCatat < b.waktuCatat ? 1 : -1));
    res.json(rows);
  });

  // GET saldo stok per kios (per produk + satuan)
  app.get("/api/stock/saldo", requireSession(), (req: any, res: any) => {
    const q = req.query as any;
    const scope = deps.resolveErpScope(q.senderPhone);
    const supplierId = scope.supplierId || q.supplierId;
    if (!supplierId) {
      return res.status(400).json({ error: "Wajib sertakan supplierId (atau senderPhone kios terdaftar)." });
    }
    res.json({ supplierId, saldo: deps.stockSaldo(supplierId, q.produk) });
  });

  // ============ ERP Fase 5: HPP Komoditas ============
  // POST generate laporan HPP dari transaksi kas
  app.post("/api/hpp/generate", requireSession(), (req: any, res: any) => {
    const r = deps.processHppGenerate(req.body || {});
    res.status(r.status).json(r.body);
  });

  // GET daftar laporan HPP
  app.get("/api/hpp", requireSession(), (req: any, res: any) => {
    const q = req.query as any;
    const scope = deps.resolveErpScope(q.senderPhone);
    let rows = [...deps.getHpp()];
    const farmerId = scope.farmerId || q.farmerId;
    if (farmerId) rows = rows.filter((h) => h.farmerId === farmerId);
    if (q.komoditas) {
      rows = rows.filter((h) => (h.komoditas || "").toLowerCase() === String(q.komoditas).toLowerCase());
    }
    res.json(rows);
  });
}
