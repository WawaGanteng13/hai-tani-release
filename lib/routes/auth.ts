// F3: route auth dashboard. Pola domain: registerXxxRoutes(app, deps)
// dengan dependensi eksplisit (tanpa akses global server.ts).
import crypto from "crypto";
import type { AdminUser } from "../../src/types";
import { mintSession, readSessionAsync, destroySession } from "../session";

export interface AuthDeps {
  getAdmins: () => AdminUser[];
  findAdmin: (phone?: string) => AdminUser | undefined;
  saveAdmins: () => void;
  requireRequesterAdmin: (body: any, sessionAdmin?: AdminUser) => { ok: boolean; error?: string };
}

export function registerAuthRoutes(app: any, deps: AuthDeps): void {
  app.post("/api/auth/setup-password", async (req: any, res: any) => {
    const { noHp, password } = req.body || {};
    if (!noHp || !String(password || "").trim() || String(password).length < 8) {
      return res.status(400).json({ error: "noHp + password ≥8 karakter wajib." });
    }
    const anyHash = deps.getAdmins().some((a: any) => (a as any).passwordHash);
    const target = deps.findAdmin(noHp);
    if (!target) return res.status(404).json({ error: "Admin tidak dikenal." });
    if ((target as any).passwordHash) return res.status(400).json({ error: "Password sudah diset." });
    if (anyHash) {
      const s = await readSessionAsync(req);
      const me = s ? deps.getAdmins().find((a) => a.id === s.adminId) : undefined;
      if (!me || !me.aktif || (me.role !== "ADMIN_UTAMA" && me.role !== "SUPER_ADMIN")) {
        return res.status(403).json({ error: "Hanya Admin Utama bersesi boleh mereset password." });
      }
    } else if (!deps.requireRequesterAdmin(req.body, (req as any).sessionAdmin).ok) {
      return res.status(403).json({ error: "Butuh pengesah admin (migrasi satu-kali)." });
    }
    const salt = crypto.randomBytes(8).toString("hex");
    (target as any).passwordHash = `${salt}:${crypto.scryptSync(String(password), salt, 32).toString("hex")}`;
    deps.saveAdmins();
    return res.json({ success: true });
  });
  app.post("/api/auth/login", (req: any, res: any) => {
    const { noHp, password } = req.body || {};
    const adm = deps.findAdmin(noHp);
    const [salt, hash] = String((adm as any)?.passwordHash || "").split(":");
    let ok = false;
    try {
      ok = !!adm && !!salt && !!hash && crypto.timingSafeEqual(
        Buffer.from(hash, "hex"),
        crypto.scryptSync(String(password || ""), salt, 32),
      );
    } catch { ok = false; }
    if (!ok) return res.status(401).json({ error: "No HP / password salah." });
    const proto1 = String(req.headers?.["x-forwarded-proto"] || "").split(",")[0].trim();
    const lax1 = proto1 === "https" ? "; SameSite=None; Secure" : "; SameSite=Lax";
    res.setHeader("Set-Cookie", `tani_sid=${mintSession(adm.id)}; HttpOnly${lax1}; Path=/; Max-Age=43200`);
    return res.json({ success: true, nama: adm.nama, role: adm.role });
  });
  app.post("/api/auth/logout", (req: any, res: any) => {
    const m = String(req.headers?.cookie || "").match(/tani_sid=([a-f0-9]{32})\./);
    if (m) destroySession(m[1]);
    const proto2 = String(req.headers?.["x-forwarded-proto"] || "").split(",")[0].trim();
    const lax2 = proto2 === "https" ? "; SameSite=None; Secure" : "; SameSite=Lax";
    res.setHeader("Set-Cookie", `tani_sid=; HttpOnly${lax2}; Path=/; Max-Age=0`);
    return res.json({ success: true });
  });
  app.get("/api/auth/me", async (req: any, res: any) => {
    const s = await readSessionAsync(req);
    const adm = s ? deps.getAdmins().find((a) => a.id === s.adminId) : undefined;
    if (!adm || !adm.aktif) return res.status(401).json({ error: "Belum login." });
    return res.json({ id: adm.id, nama: adm.nama, role: adm.role, noHp: adm.noHp });
  });
}
