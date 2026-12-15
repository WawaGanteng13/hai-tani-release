// F3: parsing + pencatatan dokumen WA (PDF/DOCX/XLSX/CSV/TXT).
import type { DocumentRecord, FarmerRecord } from "../../src/types";
import { nextId } from "../next-id";
import { HARGA_ALIAS } from "../data/market";
import { DOC_SAPRODI } from "../data/patterns";
import { normalizePhone, sanitizeText } from "../util";

// F8: parsing dokumen WA. Dynamic-import agar boot tetap cepat;
// pdf-parse v2 API kelas (new PDFParse({data}).getText()).
export async function parseDocumentBuffer(buf: Buffer, mime: string, filename: string): Promise<{ text: string; tipe: string }> {
  const m = String(mime || "").toLowerCase();
  const fn = String(filename || "").toLowerCase();
  const isPdf = m.includes("pdf") || fn.endsWith(".pdf");
  const isDocx = m.includes("wordprocessingml") || m.includes("msword") || fn.endsWith(".docx") || fn.endsWith(".doc");
  const isXlsx = m.includes("spreadsheetml") || m.includes("ms-excel") || fn.endsWith(".xlsx") || fn.endsWith(".xls");
  const isCsv = m.includes("csv") || fn.endsWith(".csv");
  const isTxt = m.includes("text/plain") || fn.endsWith(".txt");
  if (isPdf) {
    const mod: any = await import("pdf-parse");
    const parser = new mod.PDFParse({ data: buf });
    const r = await parser.getText();
    return { text: String(r?.text || ""), tipe: "pdf" };
  }
  if (isDocx) {
    const mammoth: any = await import("mammoth");
    const r = await mammoth.extractRawText({ buffer: buf });
    return { text: String(r?.value || ""), tipe: "docx" };
  }
  if (isXlsx) {
    const XLSX: any = await import("xlsx");
    const wb = XLSX.read(buf, { type: "buffer" });
    const ws = wb.Sheets[wb.SheetNames[0]];
    return { text: String(XLSX.utils.sheet_to_csv(ws) || ""), tipe: "xlsx" };
  }
  if (isCsv || isTxt) return { text: buf.toString("utf-8"), tipe: isCsv ? "csv" : "txt" };
  throw new Error("format belum didukung");
}

// F8: ekstraksi entitas deterministik (tanpa LLM): kosakata komoditas reuse
// HARGA_ALIAS, harga via pola Rp, saprodi/alat via daftar kunci.
export function extractDocEntities(text: string): { komoditas: string[]; harga: string[]; saprodi: string[] } {
  const t = String(text || "").toLowerCase();
  const kom: string[] = [];
  for (const a of HARGA_ALIAS) for (const k of a.keys) {
    if (k.length < 3 || kom.includes(k)) continue;
    try {
      if (new RegExp(`\\b${k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(t)) kom.push(k);
    } catch { /* kunci tak-valid dilewati */ }
  }
  const harga = Array.from(new Set(
    (String(text || "").match(/rp\.?\s?[\d][\d.\s]*(?:,\d{1,2})?/gi) || []).map((s) => s.trim().slice(0, 24))
  )).slice(0, 20);
  const sap: string[] = [];
  for (const s of DOC_SAPRODI) {
    if (sap.includes(s)) continue;
    try {
      if (new RegExp(`\\b${s}\\b`).test(t)) sap.push(s);
    } catch { /* abaikan */ }
  }
  return { komoditas: kom.slice(0, 20), harga, saprodi: sap };
}

export interface DocLoggerDeps {
  getFarmers: () => FarmerRecord[];
  getDocuments: () => DocumentRecord[];
  saveDocuments: () => void;
  bumpDataVersion: () => void;
  emitCanonicalEvent: (e: any) => void;
}

// F8: catat dokumen terparsing -> JSON + event (tanpa cermin Sheets).
export function createDocLogger(deps: DocLoggerDeps) {
  return function logDocument(phone: string, namaFile: string, tipe: string, ukuranByte: number,
      ent: { komoditas: string[]; harga: string[]; saprodi: string[] }, mediaPath: string): DocumentRecord {
    const now = new Date().toISOString();
    const me = normalizePhone(phone);
    const fr = deps.getFarmers().find((f) => normalizePhone(f.noHp) === me);
    const ringkasan = [
      ent.komoditas.length ? `${ent.komoditas.length} komoditas (${ent.komoditas.slice(0, 5).join(", ")})` : "",
      ent.harga.length ? `${ent.harga.length} harga` : "",
      ent.saprodi.length ? `${ent.saprodi.length} saprodi/alat (${ent.saprodi.slice(0, 5).join(", ")})` : "",
    ].filter(Boolean).join("; ") || "tidak ada entitas dikenali";
    const rec: DocumentRecord = {
      id: nextId("DOC", deps.getDocuments().map((d) => d.id)),
      tanggal: now.substring(0, 10),
      phone: String(phone || ""),
      nama: fr?.nama || undefined,
      namaFile: sanitizeText(namaFile, 200) || "(tanpa nama)",
      tipe: String(tipe || "lainnya"),
      ukuranByte: Number(ukuranByte) || 0,
      komoditas: ent.komoditas,
      harga: ent.harga,
      saprodi: ent.saprodi,
      ringkasan,
      mediaPath: mediaPath || undefined,
      waktuCatat: now,
    };
    deps.getDocuments().unshift(rec);
    deps.saveDocuments();
    deps.bumpDataVersion();
    deps.emitCanonicalEvent({
      source: "wa-media", entity: "document", entityId: rec.id,
      action: "create", actor: phone,
      payload: { tipe, komoditas: ent.komoditas.length, harga: ent.harga.length },
    });
    return rec;
  };
}
