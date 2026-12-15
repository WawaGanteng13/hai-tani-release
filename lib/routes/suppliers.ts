// F3: route CRUD supplier/kios. Pola domain: registerXxxRoutes(app, deps)
// dengan dependensi eksplisit (tanpa akses global server.ts).
import type { AdminUser, SupplierRecord } from "../../src/types";
import { requireSession } from "../session";

export interface SuppliersDeps {
  getSuppliers: () => SupplierRecord[];
  setSuppliers: (rows: SupplierRecord[]) => void;
  saveSuppliers: () => void;
  bumpDataVersion: () => void;
  saveSupplierRecord: (
    draft: Partial<SupplierRecord>,
    activeAdmin?: AdminUser,
    senderPhone?: string,
    source?: string,
  ) => SupplierRecord;
  requireAdminOrSelf: (body: any, selfPhone?: unknown) => { ok: boolean; error?: string };
  requireRequesterAdmin: (body: any, sessionAdmin?: AdminUser) => { ok: boolean; error?: string };
}

export function registerSuppliersRoutes(app: any, deps: SuppliersDeps): void {
  app.get("/api/suppliers", requireSession(), (_req: any, res: any) => {
    res.json(deps.getSuppliers());
  });

  // POST add new supplier / saprodi partner
  app.post("/api/suppliers", requireSession(), (req: any, res: any) => {
    const data = req.body;
    const gateS = deps.requireAdminOrSelf(data, data?.kontak);
    if (!gateS.ok) {
      return res.status(403).json({ error: gateS.error });
    }
    if (!data.nama) {
      return res.status(400).json({ error: "Nama supplier/kios wajib diisi." });
    }

    const newSupplier = deps.saveSupplierRecord(data, (req as any).sessionAdmin, data?.kontak, "dashboard");
    res.status(201).json(newSupplier);
  });

  // PUT update supplier
  app.put("/api/suppliers/:id", requireSession(), (req: any, res: any) => {
    const { id } = req.params;
    const data = req.body;
    const gate = deps.requireRequesterAdmin(data, (req as any).sessionAdmin);
    if (!gate.ok) {
      return res.status(403).json({ error: gate.error });
    }
    const rows = deps.getSuppliers();
    const idx = rows.findIndex((s) => s.id === id);
    if (idx === -1) {
      return res.status(404).json({ error: "Supplier tidak ditemukan." });
    }

    const current = rows[idx];
    const updated: SupplierRecord = {
      ...current,
      nama: data.nama !== undefined ? data.nama : current.nama,
      kategori: data.kategori !== undefined ? data.kategori : current.kategori,
      kontak: data.kontak !== undefined ? data.kontak : current.kontak,
      alamat: data.alamat !== undefined ? data.alamat : current.alamat,
      kabupaten: data.kabupaten !== undefined ? data.kabupaten : current.kabupaten,
      latitude: data.latitude !== undefined ? Number(data.latitude) : current.latitude,
      longitude: data.longitude !== undefined ? Number(data.longitude) : current.longitude,
      statusKemitraan: data.statusKemitraan !== undefined ? data.statusKemitraan : current.statusKemitraan,
      produkUnggulan: Array.isArray(data.produkUnggulan) ? data.produkUnggulan : current.produkUnggulan,
      stokTersedia: data.stokTersedia !== undefined ? data.stokTersedia : current.stokTersedia,
      radiusLayananKm: data.radiusLayananKm !== undefined ? Number(data.radiusLayananKm) : current.radiusLayananKm,
      jamBuka: data.jamBuka !== undefined ? data.jamBuka : current.jamBuka,
      petaniBinaanCount: data.petaniBinaanCount !== undefined ? Number(data.petaniBinaanCount) : current.petaniBinaanCount,
      catatan: data.catatan !== undefined ? data.catatan : current.catatan,
      syncStatus: "synced",
    };

    rows[idx] = updated;
    deps.saveSuppliers();
    deps.bumpDataVersion();
    res.json(updated);
  });

  // DELETE supplier by ID
  app.delete("/api/suppliers/:id", requireSession(), (req: any, res: any) => {
    const { id } = req.params;
    const gate = deps.requireRequesterAdmin(req.body, (req as any).sessionAdmin);
    if (!gate.ok) {
      return res.status(403).json({ error: gate.error });
    }
    const rows = deps.getSuppliers();
    const before = rows.length;
    deps.setSuppliers(rows.filter((s) => s.id !== id));
    if (deps.getSuppliers().length === before) {
      return res.status(404).json({ error: "Supplier tidak ditemukan." });
    }
    deps.saveSuppliers();
    deps.bumpDataVersion();
    res.json({ success: true, message: `Data supplier ${id} berhasil dihapus.` });
  });
}
