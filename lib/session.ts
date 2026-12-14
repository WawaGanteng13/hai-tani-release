// F3: sesi dashboard lintas-instance (Map memori + Firestore).
// Pola: initSession(deps) sekali saat boot, lalu pakai fungsi modul.
import crypto from "crypto";
import fs from "fs";
import type { AdminUser } from "../src/types";
import { sessionWrite, sessionRead, sessionDelete, sessionsLoadAll } from "./store";

export interface SessionDeps {
  dataDir: string;
  findAdminById: (id: string) => AdminUser | undefined;
}

let deps: SessionDeps | null = null;
export function initSession(d: SessionDeps): void {
  deps = d;
}

// SESSION_KEY_HEX bersama bila ada; fallback file lokal.
function sessionKey(): Buffer {
  const hex = String(process.env.SESSION_KEY_HEX || "").trim();
  if (/^[a-f0-9]{64}$/i.test(hex)) return Buffer.from(hex, "hex");
  const file = `${deps?.dataDir || "."}/.session-key`;
  try {
    if (!fs.existsSync(file)) {
      fs.writeFileSync(file, crypto.randomBytes(32).toString("hex"), { mode: 0o600 });
    }
    return Buffer.from(fs.readFileSync(file, "utf-8").trim(), "hex");
  } catch {
    return Buffer.from("tani-ai-dev-fallback-key-32b!!xxxxxxxx".slice(0, 32));
  }
}

const sessions = new Map<string, { adminId: string; exp: number }>();

export function mintSession(adminId: string): string {
  const sid = crypto.randomBytes(16).toString("hex");
  const sig = crypto.createHmac("sha256", sessionKey()).update(sid).digest("hex");
  const rec = { adminId, exp: Date.now() + 12 * 3600e3 };
  sessions.set(sid, rec);
  try { sessionWrite(sid, rec).catch(() => {}); } catch {}
  return `${sid}.${sig}`;
}

// Map memori jalur cepat; Firestore cadangan saat miss (restart/instance
// lain). Sliding-exp ditulis balik maks 1x/jam.
export async function readSessionAsync(req: any): Promise<{ adminId: string } | null> {
  const m = String(req.headers?.cookie || "").match(/tani_sid=([a-f0-9]{32})\.([a-f0-9]{64})/);
  if (!m) return null;
  if (crypto.createHmac("sha256", sessionKey()).update(m[1]).digest("hex") !== m[2]) return null;
  const now = Date.now();
  let s = sessions.get(m[1]);
  if (!s) {
    const remote = await sessionRead(m[1]);
    if (!remote || remote.exp < now) {
      sessions.delete(m[1]);
      if (remote) try { sessionDelete(m[1]).catch(() => {}); } catch {}
      return null;
    }
    s = { adminId: remote.adminId, exp: remote.exp };
    sessions.set(m[1], s);
  }
  if (s.exp < now) {
    sessions.delete(m[1]);
    try { sessionDelete(m[1]).catch(() => {}); } catch {}
    return null;
  }
  if (s.exp - now < 11 * 3600e3) {
    s.exp = now + 12 * 3600e3;
    try { sessionWrite(m[1], s).catch(() => {}); } catch {}
  }
  return { adminId: s.adminId };
}

export async function sessionsHydrate(): Promise<void> {
  try {
    const all = await sessionsLoadAll();
    const now = Date.now();
    let n = 0;
    for (const r of all) {
      if (r.exp > now) { sessions.set(r.sid, { adminId: r.adminId, exp: r.exp }); n++; }
    }
    if (n > 0) console.log(`[Store] hidrasi ${n} sesi dari Firestore.`);
  } catch {}
}

export function destroySession(sid: string): void {
  sessions.delete(sid);
  try { sessionDelete(sid).catch(() => {}); } catch {}
}

export function requireSession(roles?: string[]) {
  return (req: any, res: any, next: any) => {
    readSessionAsync(req).then((s) => {
      const adm = s ? deps?.findAdminById(s.adminId) : undefined;
      if (!adm || !adm.aktif) return res.status(401).json({ error: "Butuh login admin." });
      (req as any).sessionAdmin = adm;
      if (roles && roles.length && !roles.includes(adm.role)) {
        return res.status(403).json({ error: "Peran tidak diizinkan." });
      }
      next();
    }).catch(next);
  };
}
