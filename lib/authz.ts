// F3: gerbang otorisasi tulis (dipakai lintas domain). Factory dengan
// dependensi eksplisit agar bisa diuji tanpa server.
import type { AdminUser } from "../src/types";
import { normalizePhone } from "./util";

export interface AuthzDeps {
  getAdmins: () => AdminUser[];
  findAdmin: (phone?: string) => AdminUser | undefined;
}

export type Gate = { ok: boolean; error?: string };

export interface Authz {
  requireRequesterAdmin: (body: any, sessionAdmin?: AdminUser) => Gate;
  requireSuperAdmin: (body: any, sessionAdmin?: AdminUser) => Gate;
  requesterIdentity: (body: any) => string;
  requireAdminOrSelf: (body: any, selfPhone?: unknown) => Gate;
}

export function createAuthz(deps: AuthzDeps): Authz {
  // Syarat pendaftar/pencabut admin: harus admin aktif yang sudah terdaftar.
  // Menutup eskalasi hak akses (pendaftaran admin oleh sembarang pengirim).
  // Pengecualian bootstrap: bila belum ada admin aktif sama sekali.
  function requireRequesterAdmin(body: any, sessionAdmin?: AdminUser): Gate {
    const activeAdmins = deps.getAdmins().filter((a) => a.aktif);
    if (activeAdmins.length === 0) return { ok: true };
    // Sesi login otoritatif: requesterNoHp tak boleh meminjam identitas admin lain.
    if (sessionAdmin) {
      const claimed = normalizePhone(body?.requesterNoHp);
      if (claimed && claimed !== normalizePhone(sessionAdmin.noHp)) {
        return { ok: false, error: "requesterNoHp tidak cocok dengan sesi login." };
      }
      if (!sessionAdmin.aktif || !deps.findAdmin(sessionAdmin.noHp)) {
        return { ok: false, error: "Sesi login bukan admin aktif." };
      }
      return { ok: true };
    }
    const req = deps.findAdmin(body?.requesterNoHp);
    if (!req) {
      return { ok: false, error: "Hanya admin aktif terdaftar yang boleh menambah/mencabut admin. Sertakan requesterNoHp admin pengesah." };
    }
    return { ok: true };
  }

  // F1: tambah/cabut ADMIN hanya oleh SUPER_ADMIN (nomor Setiawan kanonis).
  function requireSuperAdmin(body: any, sessionAdmin?: AdminUser): Gate {
    // Sesi login otoritatif: peran dibaca dari sesi, bukan body.
    if (sessionAdmin) {
      const claimed = normalizePhone(body?.requesterNoHp);
      if (claimed && claimed !== normalizePhone(sessionAdmin.noHp)) {
        return { ok: false, error: "requesterNoHp tidak cocok dengan sesi login." };
      }
      if (!sessionAdmin.aktif || sessionAdmin.role !== "SUPER_ADMIN") {
        return { ok: false, error: "Hanya SUPER_ADMIN yang boleh menambah/mencabut admin." };
      }
      return { ok: true };
    }
    const req = deps.findAdmin(body?.requesterNoHp);
    if (!req || !req.aktif || req.role !== "SUPER_ADMIN") {
      return { ok: false, error: "Hanya SUPER_ADMIN yang boleh menambah/mencabut admin." };
    }
    return { ok: true };
  }

  // Identitas pengirim tulis: requesterNoHp (operator dashboard) atau senderPhone (chat/WA).
  function requesterIdentity(body: any): string {
    return String(body?.requesterNoHp || body?.senderPhone || "");
  }

  // Tulis petani/supplier: admin boleh semua; non-admin hanya data miliknya sendiri
  // (noHp/kontak = nomor pengirim) agar swadaftar via chat tetap jalan.
  function requireAdminOrSelf(body: any, selfPhone?: unknown): Gate {
    const ident = requesterIdentity(body);
    if (deps.findAdmin(ident)) return { ok: true };
    const a = normalizePhone(ident);
    const b = normalizePhone(String(selfPhone ?? ""));
    if (a && b && a === b) return { ok: true };
    return { ok: false, error: "Aksi ini butuh admin aktif (requesterNoHp) atau nomor pemilik data (senderPhone = noHp/kontak)." };
  }

  return { requireRequesterAdmin, requireSuperAdmin, requesterIdentity, requireAdminOrSelf };
}
