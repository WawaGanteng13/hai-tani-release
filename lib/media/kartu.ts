// F3: kartu registrasi petani (basis URL publik + PDF A6 + QR). Murni, tanpa state.
import fs from "fs";
import QRCode from "qrcode";
import { jsPDF } from "jspdf";
import { maskPhone } from "../util";
import type { FarmerRecord } from "../../src/types";

export function cleanHost(h: unknown, fb = "localhost:3000"): string {
  const s = String(h || fb).slice(0, 80);
  return /^[\w.\-:]+$/.test(s) ? s : fb;
}

// FR-04: basis URL publik untuk tautan kartu WA. Urutan: env eksplisit ->
// file status tunnel ops (otomatis ikut URL ngrok aktif) -> host request.
export function kartuPublicBase(fallbackHost: string): string {
  const env = (process.env.KARTU_PUBLIC_BASE || "").trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(env)) return env;
  try {
    const last = fs.readFileSync("C:\\Users\\USER\\hai-tani-ops\\last-status.txt", "utf8");
    const m = last.match(/pub=(https?:\/\/[^\s]+)/);
    if (m) return m[1].replace(/\/+$/, "");
  } catch (_e) { /* abaikan: pakai host request */ }
  const proto = /localhost|127\.0\.0\.1/i.test(fallbackHost) ? "http" : "https";
  return `${proto}://${cleanHost(fallbackHost)}`;
}

// FR-04: susun PDF Kartu Tanda Registrasi (A6) + QR ID petani.
export async function buildKartuPdf(f: FarmerRecord): Promise<ArrayBuffer> {
  const qr = await QRCode.toDataURL(`HAITANI:${f.id}`, { width: 240, margin: 1 });
  const doc = new jsPDF({ unit: "mm", format: [105, 148] });
  doc.setFillColor(5, 150, 105);
  doc.rect(0, 0, 105, 26, "F");
  doc.setTextColor(255, 255, 255);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(11);
  doc.text("KARTU TANDA REGISTRASI PETANI", 52.5, 10, { align: "center" });
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9);
  doc.text("Hai Tani - Kang Tani AI", 52.5, 17, { align: "center" });
  doc.setTextColor(20, 20, 20);
  const rows: Array<[string, string]> = [
    ["ID", f.id],
    ["Nama", f.nama || "-"],
    ["No HP", maskPhone(f.noHp)],
    ["Komoditas", [f.komoditas, f.varietas].filter(Boolean).join(" / ") || "-"],
    ["Luas Lahan", f.luasLahanFormatted || `${Number(f.luasLahan || 0)} Ha`],
    ["Kabupaten", f.kabupaten || "-"],
    ["Status", f.statusVerifikasi || "-"],
    ["Terdaftar", String(f.timestamp || "").slice(0, 10) || "-"],
  ];
  let y = 34;
  doc.setFontSize(10);
  for (const [k, v] of rows) {
    const val = String(v || "-").slice(0, 34);
    doc.setFont("helvetica", "bold");
    doc.text(`${k}:`, 10, y);
    doc.setFont("helvetica", "normal");
    doc.text(val, 38, y);
    y += 7;
  }
  doc.addImage(qr, "PNG", 32.5, 94, 40, 40);
  doc.setFontSize(8);
  doc.text(`Pindai: HAITANI:${f.id}`, 52.5, 139, { align: "center" });
  return doc.output("arraybuffer");
}
