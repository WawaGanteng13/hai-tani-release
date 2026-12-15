// F3: route CRUD petani. Pola domain: registerXxxRoutes(app, deps)
// dengan dependensi eksplisit (tanpa akses global server.ts).
import type { AdminUser, FarmerRecord } from "../../src/types";
import { nextId } from "../next-id";
import { nextSheetRow } from "../sheet-row";
import { requireSession } from "../session";

export interface FarmersDeps {
  getFarmers: () => FarmerRecord[];
  setFarmers: (rows: FarmerRecord[]) => void;
  saveFarmers: () => void;
  bumpDataVersion: () => void;
  checkFarmerCompleteness: (record: Partial<FarmerRecord>) => { isComplete: boolean; missingFields: string[] };
  emitCanonicalEvent: (e: {
    source: string; entity: string; entityId: string; action: string;
    actor?: unknown; payload: Record<string, unknown>;
  }) => void;
  requireAdminOrSelf: (body: any, selfPhone?: unknown) => { ok: boolean; error?: string };
  requireRequesterAdmin: (body: any, sessionAdmin?: AdminUser) => { ok: boolean; error?: string };
}

export function registerFarmersRoutes(app: any, deps: FarmersDeps): void {
  app.get("/api/farmers", requireSession(), (_req: any, res: any) => {
    res.json(deps.getFarmers());
  });

  // POST add new farmer
  app.post("/api/farmers", requireSession(), (req: any, res: any) => {
    const data = req.body;
    const gateF = deps.requireAdminOrSelf(data, data?.noHp);
    if (!gateF.ok) {
      return res.status(403).json({ error: gateF.error });
    }
    const check = deps.checkFarmerCompleteness(data);
    if (!check.isComplete) {
      return res.status(400).json({
        error: "Data petani belum lengkap. Harap lengkapi seluruh informasi pokok sebelum menyimpan ke database.",
        missingFields: check.missingFields,
      });
    }

    const rows = deps.getFarmers();
    const newFarmer: FarmerRecord = {
      id: nextId("TANI", rows.map((f) => f.id)),
      timestamp: new Date().toISOString().replace("T", " ").substring(0, 19),
      nama: data.nama,
      noHp: data.noHp || "+62 8xx-xxxx-xxxx",
      alamat: data.alamat || `Desa Binaan, ${data.kabupaten || "Sentra"}`,
      kabupaten: data.kabupaten || "Subang",
      luasLahan: Number(data.luasLahan) || 1.0,
      luasLahanFormatted: data.luasLahanFormatted || `${data.luasLahan || 1.0} Ha`,
      komoditas: data.komoditas,
      varietas: data.varietas || "Lokal Unggul",
      estimasiPanen: data.estimasiPanen || "November 2026",
      estimasiHasilTon: Number(data.estimasiHasilTon) || Number(((Number(data.luasLahan) || 1) * 6).toFixed(1)),
      statusVerifikasi: data.statusVerifikasi || "Terverifikasi",
      catatanAI: data.catatanAI || "Data dicatat melalui sistem TaniAI.",
      syncStatus: "synced",
      googleSheetRow: nextSheetRow(
        rows.map((f) => f.googleSheetRow),
        rows.length,
      ),
      latitude: data.latitude !== undefined ? Number(data.latitude) : -6.5 + (Math.random() * 0.1 - 0.05),
      longitude: data.longitude !== undefined ? Number(data.longitude) : 107.5 + (Math.random() * 0.1 - 0.05),
      supplierTerhubungId: data.supplierTerhubungId || undefined,
    };
    rows.unshift(newFarmer);
    deps.saveFarmers();
    deps.bumpDataVersion();
    deps.emitCanonicalEvent({
      source: "dashboard", entity: "farmer", entityId: newFarmer.id,
      action: "create", actor: (req as any).sessionAdmin?.noHp,
      payload: { nama: newFarmer.nama, komoditas: newFarmer.komoditas, luasLahan: newFarmer.luasLahan, kabupaten: newFarmer.kabupaten, statusVerifikasi: newFarmer.statusVerifikasi },
    });
    res.status(201).json(newFarmer);
  });

  // PUT update existing farmer
  app.put("/api/farmers/:id", requireSession(), (req: any, res: any) => {
    const { id } = req.params;
    const data = req.body;
    const gate = deps.requireRequesterAdmin(data, (req as any).sessionAdmin);
    if (!gate.ok) {
      return res.status(403).json({ error: gate.error });
    }
    const rows = deps.getFarmers();
    const idx = rows.findIndex((f) => f.id === id);
    if (idx === -1) {
      return res.status(404).json({ error: "Data petani tidak ditemukan." });
    }
    const current = rows[idx];
    const updated: FarmerRecord = {
      ...current,
      nama: data.nama !== undefined ? data.nama : current.nama,
      noHp: data.noHp !== undefined ? data.noHp : current.noHp,
      alamat: data.alamat !== undefined ? data.alamat : current.alamat,
      kabupaten: data.kabupaten !== undefined ? data.kabupaten : current.kabupaten,
      luasLahan: data.luasLahan !== undefined ? Number(data.luasLahan) : current.luasLahan,
      luasLahanFormatted: data.luasLahan !== undefined ? `${data.luasLahan} Ha` : current.luasLahanFormatted,
      komoditas: data.komoditas !== undefined ? data.komoditas : current.komoditas,
      varietas: data.varietas !== undefined ? data.varietas : current.varietas,
      estimasiPanen: data.estimasiPanen !== undefined ? data.estimasiPanen : current.estimasiPanen,
      estimasiHasilTon: data.estimasiHasilTon !== undefined ? Number(data.estimasiHasilTon) : current.estimasiHasilTon,
      statusVerifikasi: data.statusVerifikasi !== undefined ? data.statusVerifikasi : current.statusVerifikasi,
      catatanAI: data.catatanAI !== undefined ? data.catatanAI : current.catatanAI,
      latitude: data.latitude !== undefined ? Number(data.latitude) : current.latitude,
      longitude: data.longitude !== undefined ? Number(data.longitude) : current.longitude,
      supplierTerhubungId: data.supplierTerhubungId !== undefined ? data.supplierTerhubungId : current.supplierTerhubungId,
      syncStatus: "synced",
    };
    rows[idx] = updated;
    deps.saveFarmers();
    deps.bumpDataVersion();
    res.json(updated);
  });

  // POST verify farmer status
  app.post("/api/farmers/:id/verify", requireSession(), (req: any, res: any) => {
    const { id } = req.params;
    const gateV = deps.requireRequesterAdmin(req.body, (req as any).sessionAdmin);
    if (!gateV.ok) {
      return res.status(403).json({ error: gateV.error });
    }
    const farmer = deps.getFarmers().find((f) => f.id === id);
    if (!farmer) {
      return res.status(404).json({ error: "Petani tidak ditemukan." });
    }
    farmer.statusVerifikasi = "Terverifikasi";
    farmer.catatanAI = `Divalidasi langsung oleh Petugas PPL Lapangan pada ${new Date().toLocaleDateString("id-ID")}. Polygon dan berkas lahan lengkap.`;
    deps.saveFarmers();
    deps.bumpDataVersion();
    deps.emitCanonicalEvent({
      source: "dashboard", entity: "farmer", entityId: farmer.id,
      action: "verify", actor: (req as any).sessionAdmin?.noHp,
      payload: { nama: farmer.nama, statusVerifikasi: farmer.statusVerifikasi },
    });
    res.json({ success: true, farmer });
  });

  // DELETE farmer by ID
  app.delete("/api/farmers/:id", requireSession(), (req: any, res: any) => {
    const { id } = req.params;
    const gate = deps.requireRequesterAdmin(req.body, (req as any).sessionAdmin);
    if (!gate.ok) {
      return res.status(403).json({ error: gate.error });
    }
    const rows = deps.getFarmers();
    const before = rows.length;
    deps.setFarmers(rows.filter((f) => f.id !== id));
    if (deps.getFarmers().length === before) {
      return res.status(404).json({ error: "Data petani tidak ditemukan." });
    }
    deps.saveFarmers();
    deps.bumpDataVersion();
    res.json({ success: true, message: `Data petani ${id} berhasil dihapus.` });
  });
}
