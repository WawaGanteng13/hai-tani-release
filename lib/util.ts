// F3: utilitas murni hasil ekstraksi server.ts (tanpa state global).
import crypto from "crypto";
import type { CashTransaction } from "../src/types";

export function normalizePhone(phone?: string): string {
  const s = String(phone ?? "");
  if (!s) return "";
  let p = s.replace(/[^0-9]/g, "");
  if (p.startsWith("62")) {
    p = "0" + p.slice(2);
  }
  return p;
}

// 08xx/+62 campur → 62xxxxxxxxxx (format `to` Meta).
export function toWaNumber(phone?: string): string {
  let p = String(phone || "").replace(/[^0-9]/g, "");
  if (p.startsWith("0")) p = "62" + p.slice(1);
  else if (/^8[0-9]{8,12}$/.test(p)) p = "62" + p;
  return p;
}

export function waMonth(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export function isValidWaCoords(lat: unknown, lng: unknown): boolean {
  const la = Number(lat);
  const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln)) return false;
  if (la < -90 || la > 90 || ln < -180 || ln > 180) return false;
  if (la === 0 && ln === 0) return false; // Null Island = bukan lokasi nyata
  return true;
}

export function waLocationMapsUrl(lat: number, lng: number): string {
  return `https://maps.google.com/?q=${Number(lat).toFixed(6)},${Number(lng).toFixed(6)}`;
}

// Bbox kasar Indonesia; di luar ini diterima tapi ditandai lemah (minta konfirmasi desa).
export function isIndonesiaCoords(lat: number, lng: number): boolean {
  return Number(lat) >= -11 && Number(lat) <= 6 && Number(lng) >= 95 && Number(lng) <= 141;
}

export function parseQtyKg(s: string): number | undefined {
  const m = String(s || "").match(/(\d+(?:[.,]\d+)?)\s*(ton|kuintal|kwintal|kilogram|kg|kilo|t\b|kw\b)/i);
  if (!m) return undefined;
  const v = Number(m[1].replace(/\./g, "").replace(/,/g, "."));
  if (!Number.isFinite(v) || v <= 0) return undefined;
  const u = m[2].toLowerCase();
  if (u.startsWith("ton") || u === "t") return v * 1000;
  if (u.startsWith("ku") || u.startsWith("kw")) return v * 100;
  return v;
}

// "50000", "50.000", "50rb", "8,5rb", "Rp 8.500/kg" -> rupiah per kg.
// Tolak di luar 100..2.000.000 agar qty ("10 kg") tak terbaca sebagai harga.
// Klausa ke-4: kata komoditas boleh di antara keyword dan angka
// ("jual agave 50000 per kg") — angka WAJIB diikuti penanda satuan harga
// (rb/ribu/k//kg/per kg) agar qty ("jual 500 kg") tak salah baca.
export function parseRpPerKg(s: string): number | undefined {
  const t = String(s || "").toLowerCase();
  const clause = t.match(/(?:harga|budget|jual|tawar|minta|deal)\s*(?:rp\.?|rupiah)?\s*([\d.,]+)\s*(rb|ribu|k\b)?/)
    || t.match(/(?:rp\.?|rupiah)\s*([\d.,]+)\s*(rb|ribu|k\b)?/)
    || t.match(/([\d.,]+)\s*(rb|ribu)\b/)
    || t.match(/\b(?:jual|tawar|minta|harga|budget|deal)\b[\s\S]{0,40}?([\d.,]+)\s*(rb|ribu|k\b|\/kg|per\s?kg)/)
    || t.match(/^\s*([\d.,]+)\s*(\/kg|per\s?kg|\bkg\b)?\s*$/);
  if (!clause) return undefined;
  let v = Number(clause[1].replace(/\./g, "").replace(/,/g, "."));
  if (!Number.isFinite(v) || v <= 0) return undefined;
  if (clause[2] && /^(rb|ribu|k)$/.test(clause[2].trim())) v = v * 1000;
  if (v < 100 || v > 2000000) return undefined;
  return Math.round(v);
}

export function fmtRp(n: number): string {
  return `Rp${Number(n || 0).toLocaleString("id-ID")}`;
}

export function fmtKg(kg: number): string {
  const v = Number(kg || 0);
  if (v >= 1000) {
    const ton = v / 1000;
    return `${Number.isInteger(ton) ? String(ton) : ton.toLocaleString("id-ID")} ton`;
  }
  return `${v.toLocaleString("id-ID")} kg`;
}

export function komMatch(a: string, b: string): boolean {
  const x = String(a || "").toLowerCase().trim();
  const y = String(b || "").toLowerCase().trim();
  if (!x || !y) return false;
  return x.includes(y) || y.includes(x);
}

export function maskPhone(hp: unknown): string {
  const s = String(hp || "");
  return s.length > 4 ? s.slice(0, -4).replace(/[0-9]/g, "•") + s.slice(-4) : "••••";
}

export function parseRupiah(text: string): number | undefined {
  const t = String(text || "").toLowerCase();
  const mult: Record<string, number> = { miliar: 1e9, milyar: 1e9, juta: 1e6, jt: 1e6, ribu: 1e3, rb: 1e3 };
  const m = t.match(/([\d][\d.,]*)\s*(miliar|milyar|juta|jt|ribu|rb)\b/);
  if (m) {
    const n = parseIdNumber(m[1]);
    if (n !== undefined) return Math.round(n * (mult[m[2]] || 1));
  }
  const rp = t.match(/\brp\b\.?\s*([\d][\d.,]*)/);
  if (rp) {
    const n = parseIdNumber(rp[1]);
    if (n !== undefined) return Math.round(n);
  }
  const bare = [...t.matchAll(/[\d][\d.,]*/g)].map((x) => x[0]);
  if (bare.length === 1) {
    const n = parseIdNumber(bare[0]);
    if (n !== undefined) return Math.round(n);
  }
  return undefined;
}

export function parseQtySatuan(text: string): { qty?: number; satuan?: string } {
  const m = String(text || "").toLowerCase().match(/([\d][\d.,]*)\s*(sak|kg|kilogram|liter|botol|bungkus|pak|unit|karung|ton)\b/);
  if (!m) return {};
  const qty = parseIdNumber(m[1]);
  if (qty === undefined) return {};
  const unitMap: Record<string, string> = { kilogram: "kg", karung: "sak" };
  const satuan = unitMap[m[2]] || m[2];
  if (satuan === "ton") return { qty: Math.round(qty * 1000 * 100) / 100, satuan: "kg" };
  return { qty: Math.round(qty * 100) / 100, satuan };
}

export function parseKg(text: string): number | undefined {
  const m = String(text || "").toLowerCase().match(/([\d][\d.,]*)\s*(ton|kg|kilo|kwintal|kuintal|kw)\b/);
  if (!m) return undefined;
  const n = parseIdNumber(m[1]);
  if (n === undefined) return undefined;
  const mult = m[2] === "ton" ? 1000 : m[2].startsWith("k") && m[2] !== "kg" && m[2] !== "kilo" ? 100 : 1;
  return Math.round(n * mult * 100) / 100;
}

// Identitas pemilik dari nomor pengirim, atau dari nama/noHp yang disebut di teks (admin)
export function matchNameInText(lower: string, name: string): boolean {
  const n = (name || "").toLowerCase().trim();
  if (!n) return false;
  // Nama lengkap disebut utuh, atau >=2 kata khas (>=4 huruf) muncul di teks.
  // Mencegah nama kios panjang ("Kios Pupuk Lengkap ...") tak pernah cocok.
  if (lower.includes(n)) return true;
  const words = n.split(/[^a-z]+/).filter((w) => w.length >= 4);
  return words.filter((w) => lower.includes(w)).length >= 2;
}

export function parseIdNumber(raw: string): number | undefined {
  let num = String(raw || "").trim();
  if (!num) return undefined;
  if (num.includes(",")) {
    // "1.500.000,75" / "2,5": titik = ribuan, koma = desimal
    num = num.replace(/\./g, "").replace(",", ".");
  } else if (/^\d{1,3}(\.\d{3})+$/.test(num)) {
    // "1.500.000" / "1.500": grup tepat 3 digit = pemisah ribuan
    num = num.replace(/\./g, "");
  } // satu titik non-ribuan ("1.5") dibiarkan sebagai desimal
  const n = parseFloat(num);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function isValidIsoDate(s: any): boolean {
  if (typeof s !== "string" || !s) return false;
  const t = Date.parse(s);
  return !Number.isNaN(t);
}

export function isValidMusim(s: any): boolean {
  if (s === undefined || s === null || s === "") return true;
  return typeof s === "string" && /^MT-\d{4}-\d+$/.test(s.trim());
}

export function cashSaldo(rows: CashTransaction[]): { masuk: number; keluar: number; saldo: number; perKategori: Record<string, number> } {
  let masuk = 0;
  let keluar = 0;
  const perKategori: Record<string, number> = {};
  for (const r of rows) {
    if (r.jenis === "MASUK") masuk += r.jumlahRp;
    else keluar += r.jumlahRp;
    perKategori[r.kategori] = (perKategori[r.kategori] || 0) + r.jumlahRp;
  }
  return { masuk, keluar, saldo: masuk - keluar, perKategori };
}

export function hashPhone(p?: string): string {
  if (!p) return "";
  try {
    return crypto.createHash("sha256").update(String(p)).digest("hex");
  } catch {
    return "";
  }
}

export function clipText(s: any, n = 8000): string {
  const t = String(s ?? "");
  return t.length > n ? t.slice(0, n) + "…" : t;
}

export function sanitizeText(s: unknown, maxLen = 2000): string {
  if (typeof s !== "string") return "";
  return s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").slice(0, maxLen).trim();
}

export function escHtml(s: unknown): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => (({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }) as any)[c]);
}

export function escAttr(s: unknown): string {
  return escHtml(s).replace(/[\r\n]+/g, " ");
}

export function stripCodeFences(t: string): string {
  return String(t || "").replace(/^```[a-zA-Z]*\s*\n?/, "").replace(/```\s*$/, "").trim();
}

export function extractAckReplyText(text: string): string {
  const t = stripCodeFences(String(text || "")).trim();
  const m = t.match(/\{[\s\S]*\}/);
  if (m) {
    try {
      const j = JSON.parse(m[0]);
      if (typeof j.reply === "string" && j.reply.trim()) return j.reply.trim().slice(0, 3500);
    } catch { /* jatuh ke teks mentah */ }
  }
  return t.slice(0, 3500);
}

// F3: kupas balasan LLM yang membungkus ganda ("reply": "{...}") atau terpotong.
// Input non-JSON dikembalikan apa adanya.
export function unwrapNestedReply(text: string): string {
  const t = String(text || "");
  const s = t.trim();
  if (!s.startsWith("{")) return t;
  try {
    const inner = JSON.parse(s);
    if (inner && typeof inner.reply === "string") return unwrapNestedReply(inner.reply);
    return t;
  } catch {
    // JSON terpotong: ambil nilai "reply" hingga kutip penutup ATAU akhir string.
    const m = s.match(/"reply"\s*:\s*"/);
    if (!m || m.index === undefined) return t;
    let raw = "";
    let esc = false;
    for (let i = m.index + m[0].length; i < s.length; i++) {
      const c = s[i];
      if (esc) { raw += "\\" + c; esc = false; continue; }
      if (c === "\\") { esc = true; continue; }
      if (c === '"') break;
      raw += c;
    }
    if (esc) raw += "\\";
    try {
      const unesc = JSON.parse('"' + raw + '"');
      return String(unesc).trim() ? String(unesc) : t;
    } catch {
      const manual = raw.replace(/\\n/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\");
      return manual.trim() ? manual : t;
    }
  }
}
