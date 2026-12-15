// F3: route CRUD admin dashboard. Pola domain: registerXxxRoutes(app,
// deps) dengan dependensi eksplisit (tanpa akses global server.ts).
import type { AdminUser } from "../../src/types";
import { nextId } from "../next-id";
import { requireSession } from "../session";

export interface AdminsDeps {
  getAdmins: () => AdminUser[];
  setAdmins: (rows: AdminUser[]) => void;
  findAdmin: (phone?: string) => AdminUser | undefined;
  saveAdmins: () => void;
  bumpDataVersion: () => void;
  requireSuperAdmin: (body: any, sessionAdmin?: AdminUser) => { ok: boolean; error?: string };
}

export function registerAdminsRoutes(app: any, deps: AdminsDeps): void {
  // GET all recognized admin numbers
  app.get("/api/admins", requireSession(), (_req: any, res: any) => {
    res.json(deps.getAdmins().map((a) => ({ id: a.id, nama: a.nama, noHp: a.noHp, instansi: a.instansi, role: a.role, izinAkses: a.izinAkses, aktif: a.aktif, waktuTerdaftar: a.waktuTerdaftar, didaftarkanOleh: a.didaftarkanOleh, appointedBy: a.appointedBy })));
  });

  // POST add new admin phone number
  app.post("/api/admins", requireSession(), (req: any, res: any) => {
    const { nama, noHp, instansi, role, izinAkses } = req.body;
    if (!nama || !noHp) {
      return res.status(400).json({ error: "Nama dan nomor WhatsApp wajib diisi." });
    }
    const gate = deps.requireSuperAdmin(req.body, (req as any).sessionAdmin);
    if (!gate.ok) {
      return res.status(403).json({ error: gate.error });
    }
    if (String(role || "").toUpperCase() === "SUPER_ADMIN") {
      return res.status(403).json({ error: "SUPER_ADMIN hanya via migrasi server (env SUPER_ADMIN_PHONE)." });
    }

    const existing = deps.findAdmin(noHp);
    if (existing) {
      return res.status(400).json({ error: `Nomor ini sudah terdaftar sebagai admin (${existing.nama})` });
    }

    const newAdmin: AdminUser = {
      id: nextId("ADM", deps.getAdmins().map((a) => a.id)),
      nama: nama.trim(),
      noHp: noHp.trim(),
      instansi: instansi || "Dinas Pertanian / PPL Lapangan",
      role: role || "PETUGAS_PPL",
      izinAkses: izinAkses || ["rekap_data", "ekspor_sheets", "verifikasi_petani"],
      aktif: true,
      waktuTerdaftar: new Date().toLocaleDateString("id-ID", { day: "2-digit", month: "short", year: "numeric" }),
      didaftarkanOleh: req.body?.requesterNoHp ? String(req.body.requesterNoHp).trim() : undefined,
      appointedBy: req.body?.requesterNoHp ? String(req.body.requesterNoHp).trim() : undefined,
    };

    deps.getAdmins().push(newAdmin);
    deps.saveAdmins();
    deps.bumpDataVersion();
    res.status(201).json(newAdmin);
  });

  // DELETE or deactivate admin phone number
  app.delete("/api/admins/:id", requireSession(), (req: any, res: any) => {
    const { id } = req.params;
    if (id === "ADM-001") {
      return res.status(403).json({ error: "Super Admin utama tidak dapat dihapus." });
    }
    const target = deps.getAdmins().find((a) => a.id === id);
    if (target && target.role === "SUPER_ADMIN") {
      return res.status(403).json({ error: "Akun SUPER_ADMIN tidak dapat dihapus via API." });
    }
    const gate = deps.requireSuperAdmin(req.body, (req as any).sessionAdmin);
    if (!gate.ok) {
      return res.status(403).json({ error: gate.error });
    }
    if (deps.getAdmins().filter((a) => a.aktif).length <= 1 && deps.getAdmins().some((a) => a.id === id && a.aktif)) {
      return res.status(400).json({ error: "Admin aktif terakhir tidak dapat dihapus." });
    }
    const before = deps.getAdmins().length;
    deps.setAdmins(deps.getAdmins().filter((a) => a.id !== id));
    if (deps.getAdmins().length === before) {
      return res.status(404).json({ error: "Admin tidak ditemukan." });
    }
    deps.saveAdmins();
    deps.bumpDataVersion();
    res.json({ success: true, message: "Nomor admin berhasil dihapus." });
  });
}
