// F2: abstraksi store JSON <-> Firestore.
// Fase percontohan: koleksi `users` dual-write (JSON otoritatif).
// STORE_BACKEND=json (default) | dual (cerminkan Firestore) | firestore.
// Prod memakai ADC (SA Cloud Run); lokal/emulator via FIRESTORE_EMULATOR_HOST.
import { Firestore, Timestamp } from "@google-cloud/firestore";
import type { UserRecord } from "../src/types";

export type StoreBackend = "json" | "dual" | "firestore";

export function storeBackend(): StoreBackend {
  const v = String(process.env.STORE_BACKEND || "json").toLowerCase().trim();
  if (v === "dual" || v === "firestore") return v;
  return "json";
}

let fs_: Firestore | null = null;
export function firestore(): Firestore | null {
  if (storeBackend() === "json") return null;
  if (!fs_) {
    fs_ = new Firestore({
      projectId: process.env.FIRESTORE_PROJECT || undefined,
      databaseId: process.env.FIRESTORE_DB || "haitani",
    });
  }
  return fs_;
}

// Firestore menolak `undefined` di level mana pun: hapus rekursif di objek,
// jadikan null di array (semantik JSON.stringify).
function deepClean(v: unknown): unknown {
  if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : deepClean(x)));
  if (v && typeof v === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (x === undefined) continue;
      o[k] = deepClean(x);
    }
    return o;
  }
  return v;
}

function cleanDoc(u: UserRecord): Record<string, unknown> {
  return deepClean({ ...(u as unknown as Record<string, unknown>) }) as Record<string, unknown>;
}

// Upsert 1 dokumen user. Idempotent; aman dipanggil fire-and-forget.
export async function mirrorUser(u: UserRecord): Promise<boolean> {
  const db = firestore();
  if (!db) return false;
  const id = String(u.phone || "").replace(/[^0-9]/g, "") || "unknown";
  return mirrorDoc("users", id, cleanDoc(u));
}

// Antre per-dokumen: mirror fire-and-forget boleh balapan; rantai ini
// menjamin urutan tulis sama dengan urutan panggil per dokumen.
const docChains = new Map<string, Promise<void>>();
function chained(key: string, fn: () => Promise<void>): Promise<void> {
  const prev = docChains.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  docChains.set(key, next.then(
    () => undefined,
    () => undefined,
  ));
  return next;
}

// Upsert 1 dokumen sembarang koleksi (TULIS PENUH, bukan merge: merge tak bisa
// menghapus field seperti pendingAsk yang di-clear).
export async function mirrorDoc(collection: string, id: string, data: Record<string, unknown>): Promise<boolean> {
  const db = firestore();
  if (!db) return false;
  try {
    await chained(`${collection}/${id}`, async () => {
      await db.collection(collection).doc(String(id)).set(deepClean(data) as Record<string, unknown>);
    });
    return true;
  } catch (err) {
    console.error(`[Store] mirror ${collection} gagal:`, (err as Error)?.message || err);
    return false;
  }
}

// Cermin seluruh koleksi (batch tulis penuh). Untuk koleksi kecil/jarang berubah;
// koleksi panas (users) memakai mirror per-baris di titik mutasi.
export async function mirrorCollection(
  collection: string,
  rows: Array<Record<string, unknown>>,
  getId: (row: Record<string, unknown>, index: number) => string,
): Promise<boolean> {
  const db = firestore();
  if (!db) return false;
  try {
    await chained(`${collection}/*`, async () => {
      const CHUNK = 400;
      for (let i = 0; i < rows.length; i += CHUNK) {
        const batch = db.batch();
        for (let j = i; j < Math.min(i + CHUNK, rows.length); j++) {
          const id = String(getId(rows[j], j) || `${collection}-${j}`);
          batch.set(db.collection(collection).doc(id), deepClean(rows[j]) as Record<string, unknown>);
        }
        await batch.commit();
      }
    });
    return true;
  } catch (err) {
    console.error(`[Store] mirror ${collection} gagal:`, (err as Error)?.message || err);
    return false;
  }
}

export const rowId = (row: Record<string, unknown>, index: number): string =>
  String((row as { id?: unknown }).id || `row-${index}`);

// ---- Sesi admin persisten (koleksi `sessions`, TTL via field expireAt) ----
export interface SessionDoc { adminId: string; exp: number }

export async function sessionWrite(sid: string, s: SessionDoc): Promise<boolean> {
  const db = firestore();
  if (!db) return false;
  try {
    await db.collection("sessions").doc(sid).set({
      adminId: s.adminId, exp: s.exp, expireAt: Timestamp.fromMillis(s.exp),
    });
    return true;
  } catch (err) {
    console.error("[Store] sessionWrite gagal:", (err as Error)?.message || err);
    return false;
  }
}

export async function sessionRead(sid: string): Promise<SessionDoc | null> {
  const db = firestore();
  if (!db) return null;
  try {
    const d = await db.collection("sessions").doc(sid).get();
    if (!d.exists) return null;
    const v = d.data() as any;
    if (!v || typeof v.adminId !== "string" || typeof v.exp !== "number") return null;
    return { adminId: v.adminId, exp: v.exp };
  } catch (err) {
    console.error("[Store] sessionRead gagal:", (err as Error)?.message || err);
    return null;
  }
}

export async function sessionDelete(sid: string): Promise<void> {
  const db = firestore();
  if (!db) return;
  try { await db.collection("sessions").doc(sid).delete(); } catch {}
}

export async function sessionsLoadAll(): Promise<Array<{ sid: string } & SessionDoc>> {
  const db = firestore();
  if (!db) return [];
  try {
    const snap = await db.collection("sessions").get();
    const out: Array<{ sid: string } & SessionDoc> = [];
    snap.forEach((d) => {
      const v = d.data() as any;
      if (v && typeof v.adminId === "string" && typeof v.exp === "number") {
        out.push({ sid: d.id, adminId: v.adminId, exp: v.exp });
      }
    });
    return out;
  } catch (err) {
    console.error("[Store] sessionsLoadAll gagal:", (err as Error)?.message || err);
    return [];
  }
}
