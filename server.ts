import express from "express";
import path from "path";
import fs from "fs";
import { spawn, ChildProcess } from "child_process";
import crypto from "node:crypto";
import https from "node:https";
import dotenv from "dotenv";
import QRCode from "qrcode";
import { jsPDF } from "jspdf";
import { GoogleGenAI } from "@google/genai";
import ffmpegPath from "ffmpeg-static";
import {
  INITIAL_FARMERS,
  INITIAL_COMMODITIES,
  INITIAL_NOTIFICATIONS,
  INITIAL_STRATEGIC_RECOMMENDATION,
  INITIAL_ADMINS,
  INITIAL_SUPPLIERS,
} from "./src/data/mockData";
import {
  FarmerRecord,
  MarketCommodity,
  AnomalyNotification,
  StrategicRecommendation,
  AdminUser,
  SupplierRecord,
  CashTransaction,
  StockMutation,
  HppReport,
  UserRecord,
  UserRole,
  OnboardingState,
  FarmerCommodity,
  Offer,
  OfferLine,
  OfferStatus,
  FruitPrice,
  FarmerNeed,
  NeedStatus,
  NeedKategori,
  FeedbackRecord,
  FeedbackKategori,
  DocumentRecord,
  ProductRecord,
  ProductKategori,
  AffiliateSale,
  UserMemory,
} from "./src/types";
import { calculateFertilizerRecommendation } from "./src/utils/agronomy";
import { REFERENSI_PERTANIAN } from "./src/data/referensi_pertanian";
import { nextId } from "./lib/next-id";
import { nextSheetRow } from "./lib/sheet-row";
import { initSheetsSync, enqueueSheetSync, drainSheetsQueue, getSheetsStatus, getSheetsRemote } from "./lib/sheets-sync";
import { buildDecisionPrompt, parseDecisionResponse } from "./lib/decision";
import { mirrorUser, mirrorDoc, mirrorCollection, rowId } from "./lib/store";
import {
  normalizePhone, toWaNumber, waMonth, isValidWaCoords, waLocationMapsUrl,
  isIndonesiaCoords, parseQtyKg, parseRpPerKg, fmtRp, fmtKg, komMatch,
  maskPhone, parseRupiah, parseQtySatuan, parseKg, matchNameInText,
  parseIdNumber, isValidIsoDate, isValidMusim, cashSaldo,
  hashPhone, clipText, sanitizeText, escHtml, escAttr, stripCodeFences,
  extractAckReplyText,
} from "./lib/util";
import {
  ADD_WORDS, PILOT_MARKETS, ERP_CASH_RE, ERP_STOCK_RE, ERP_HPP_RE,
  ERP_QTY_UNIT_RE, isSupplierIntent, isCacheWorthyReply, getNormalizedCacheKey,
  isQuerySafeToCache, isRegistrationQuery, isListingQuery, isAnalyticsQuery,
  isAddRegex, needsReasoningMsg, isDeterministicFarmerData,
  scrubUnmentionedEstimates, detectPasar, detectErpIntent,
} from "./lib/chat/intent";
import {
  checkFarmerCompleteness, checkSupplierCompleteness,
  formatIncompleteFarmerPrompt, formatDuplicateAskPrompt,
  formatSuccessFarmerRegistration, formatSuccessSupplierRegistration,
  formatIncompleteSupplierPrompt, formatSuccessCash, formatSuccessStock,
  formatSuccessHpp,
} from "./lib/chat/format";
import { initSession, readSessionAsync, sessionsHydrate, requireSession } from "./lib/session";
import { registerAuthRoutes } from "./lib/routes/auth";
import { registerFarmersRoutes } from "./lib/routes/farmers";
import { registerSuppliersRoutes } from "./lib/routes/suppliers";
import { registerErpRoutes } from "./lib/routes/erp";
import { registerOffersRoutes } from "./lib/routes/offers";
import { registerNotificationsRoutes } from "./lib/routes/notifications";
import { registerChatOpsRoutes } from "./lib/routes/chat-ops";
import { registerPricesRoutes } from "./lib/routes/prices";
import { createAuthz } from "./lib/authz";
import { registerAdminsRoutes } from "./lib/routes/admins";
import { registerSheetsRoutes } from "./lib/routes/sheets";
import { registerMiscRoutes } from "./lib/routes/misc";
import { registerAiRoutes } from "./lib/routes/ai";
import { registerProvidersRoutes } from "./lib/routes/providers";
import { registerWaRoutes } from "./lib/routes/wa";
import { registerChatRoutes } from "./lib/routes/chat";
import multer from "multer";

dotenv.config();

// In-memory data stores (with local disk-backed persistence)
let farmersDb: FarmerRecord[] = [...INITIAL_FARMERS];
let commoditiesDb: MarketCommodity[] = [...INITIAL_COMMODITIES];
let notificationsDb: AnomalyNotification[] = [...INITIAL_NOTIFICATIONS];
let latestRecommendation: StrategicRecommendation = { ...INITIAL_STRATEGIC_RECOMMENDATION };
let latestRecommendationDataHash = "";
let lastRecommendationGeneratedAt = Date.now();
let adminsDb: AdminUser[] = [...INITIAL_ADMINS];
let suppliersDb: SupplierRecord[] = [...INITIAL_SUPPLIERS];

// ERP Fase 5: kas tani, mutasi stok kios, laporan HPP (disk-backed seperti db lain)
let cashDb: CashTransaction[] = [];
let stockDb: StockMutation[] = [];
let hppDb: HppReport[] = [];

// F1: identitas + onboarding + anti-spam per nomor WA (disk-backed).
let usersDb: UserRecord[] = [];
const SUPER_ADMIN_PHONE = (process.env.SUPER_ADMIN_PHONE || "6281977358208").trim();

// F2: multi-komoditas append-only (disk-backed).
let komoditasDb: FarmerCommodity[] = [];

// F3: negosiator buyer-petani (disk-backed).
let offersDb: Offer[] = [];

// F7: log Saran & Masukan (disk-backed).
let feedbackDb: FeedbackRecord[] = [];

// F8: dokumen WA terparsing (disk-backed).
let documentsDb: DocumentRecord[] = [];

// F4: katalog produk toko mitra + penjualan afiliasi (disk-backed).
let productsDb: ProductRecord[] = [];
let affiliateDb: AffiliateSale[] = [];
// Keputusan Wawa: usahakan komisi afiliasi 3% dari harga jual normal.
const AFFILIATE_PCT = 3;

// Harga pasar live SISKAPERBAPO Disperindag Jatim (cache 30 menit)
interface PasarPrice {
  nama: string;
  satuan: string;
  harga: number;
}
let pasarCache: { at: number; tanggal: string; daftar: PasarPrice[] } | null = null;
const PASAR_TTL_MS = 30 * 60 * 1000;

function stripHtmlTags(s: string): string {
  return (s || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

async function fetchHargaPasar(): Promise<{ tanggal: string; daftar: PasarPrice[]; live: boolean }> {
  const now = Date.now();
  if (pasarCache && now - pasarCache.at < PASAR_TTL_MS) {
    return { tanggal: pasarCache.tanggal, daftar: pasarCache.daftar, live: false };
  }
  const d = new Date();
  const tanggal = `${String(d.getDate()).padStart(2, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${d.getFullYear()}`;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    const res = await fetch("https://siskaperbapo.jatimprov.go.id/harga/tabel.nodesign", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `tanggal=${encodeURIComponent(tanggal)}&kabkota=&pasar=`,
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    const html = await res.text();
    const daftar: PasarPrice[] = [];
    const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let rm: RegExpExecArray | null;
    while ((rm = rowRe.exec(html)) !== null) {
      const cellRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
      const cells: string[] = [];
      let cm: RegExpExecArray | null;
      while ((cm = cellRe.exec(rm[1])) !== null) cells.push(stripHtmlTags(cm[1]));
      if (cells.length >= 4 && /^\d+$/.test(cells[0] || "")) {
        const harga = parseIdNumber(cells[3] || "");
        if (cells[1] && harga !== undefined) daftar.push({ nama: cells[1], satuan: cells[2] || "kg", harga });
      }
    }
    if (daftar.length > 0) {
      pasarCache = { at: now, tanggal, daftar };
      try { detectPriceAnomalies(daftar); } catch { /* detektor tak boleh ganggu chat */ }
      return { tanggal, daftar, live: true };
    }
  } catch (e) {
    console.log("[HargaPasar] fetch gagal, pakai cache:", (e as Error)?.message || e);
  }
  if (pasarCache) return { tanggal: pasarCache.tanggal, daftar: pasarCache.daftar, live: false };
  return { tanggal, daftar: [], live: false };
}

// ---- Auto-EWS: deteksi anomali dari harga live SISKAPERBAPO ----
// Berjalan tiap fetch live sukses (sync, murah: ~5 komoditas). Hanya mencatat
// transisi status -> notifikasi "Pending" untuk admin; broadcast ke petani tetap
// manual 1-tap (hemat biaya WA, anti-spam). Tak boleh throw ke pemanggil.
function detectPriceAnomalies(daftar: PasarPrice[]): void {
  try {
    if (!Array.isArray(daftar) || daftar.length === 0) return;
    const today = new Date().toLocaleDateString("id-ID", { day: "2-digit", month: "short", year: "numeric" });
    for (const item of commoditiesDb) {
      const cn = String(item.nama || "").toLowerCase();
      const alias = HARGA_ALIAS.find((a) => a.keys.some((k) => cn.includes(k)));
      if (!alias) continue;
      const row = daftar.find((d) => {
        const dn = String(d.nama || "").toLowerCase();
        return alias.keys.some((k) => dn.includes(k));
      });
      const live = Number(row?.harga);
      const base = Number(item.hargaSekarang);
      if (!(live > 0) || !(base > 0)) continue;
      const pct = Number((((live - base) / base) * 100).toFixed(2));
      const st: MarketCommodity["statusAnomali"] = pct >= 20 ? "LONJAKAN_EKSTREM"
        : pct <= -20 ? "PENURUNAN_DRASTIS"
        : Math.abs(pct) >= 10 ? "PERINGATAN_FLUKTUASI" : "NORMAL";
      if (st === item.statusAnomali) continue;
      item.hargaKemarin = base;
      item.hargaSekarang = live;
      item.perubahanPersen = pct;
      item.statusAnomali = st;
      item.tanggalUpdate = today;
      item.pesanAnomali = st === "NORMAL" ? "Kondisi harga relatif stabil dalam rentang normal."
        : st === "LONJAKAN_EKSTREM" ? `Lonjakan ekstrem (+${pct}%) terdeteksi otomatis dari SISKAPERBAPO.`
        : st === "PENURUNAN_DRASTIS" ? `Penurunan drastis (${pct}%) terdeteksi otomatis dari SISKAPERBAPO.`
        : `Perubahan signifikan (${pct}%) terdeteksi otomatis dari SISKAPERBAPO.`;
      item.tren7Hari.push({ tanggal: new Date().toLocaleDateString("id-ID", { day: "2-digit", month: "short" }), harga: live });
      if (item.tren7Hari.length > 7) item.tren7Hari.shift();
      if (st !== "NORMAL") {
        const growers = farmersDb.filter((f) => String(f.komoditas || "").toLowerCase().split(/[;,]/).some((c) => {
          const cc = c.trim();
          return cc && (alias.keys.some((k) => cc.includes(k)) || cn.includes(cc));
        }));
        notificationsDb.unshift({
          id: `NOTIF-${Date.now()}-${item.id}`,
          komoditas: item.nama,
          tipeAnomali: (st === "PERINGATAN_FLUKTUASI" ? "PERINGATAN_PASAR" : st) as AnomalyNotification["tipeAnomali"],
          pesanPeringatan: item.pesanAnomali || "",
          waktuKirim: new Date().toISOString(),
          jumlahPetaniTerdampak: growers.length,
          status: "Pending",
          targetPetaniNames: growers.slice(0, 20).map((g) => g.nama),
        });
        emitCanonicalEvent({
          source: "ews-auto", entity: "commodity", entityId: item.id,
          action: "anomaly", actor: "sistem",
          payload: { nama: item.nama, harga: live, pct, status: st },
        });
      }
      bumpDataVersion();
    }
  } catch (err) {
    console.error("[EWS] deteksi gagal:", (err as Error)?.message || err);
  }
}
const HARGA_ALIAS: Array<{ keys: string[]; match: string[] }> = [
  { keys: ["rawit"], match: ["cabe rawit merah"] },
  { keys: ["keriting"], match: ["cabe merah keriting"] },
  { keys: ["cabai", "cabe", "lombok"], match: ["cabe rawit merah", "cabe merah keriting", "cabe merah besar"] },
  { keys: ["bawang merah"], match: ["bawang merah"] },
  { keys: ["bawang putih"], match: ["bawang putih"] },
  { keys: ["bawang"], match: ["bawang merah", "bawang putih"] },
  { keys: ["jagung"], match: ["jagung pipilan kering"] },
  { keys: ["beras", "padi", "gabah"], match: ["beras premium", "beras medium"] },
  { keys: ["kedelai", "kedele"], match: ["kacang kedelai lokal", "kacang kedelai impor"] },
  { keys: ["tomat"], match: ["tomat"] },
  { keys: ["kentang"], match: ["kentang"] },
  { keys: ["kubis"], match: ["kol/kubis"] },
  { keys: ["kol"], match: ["kol/kubis"] },
  { keys: ["wortel", "wortal"], match: ["wortel"] },
  { keys: ["buncis"], match: ["buncis"] },
  { keys: ["ketela", "singkong"], match: ["ketela pohon"] },
  { keys: ["ubi"], match: ["ketela pohon"] },
  { keys: ["kacang hijau"], match: ["kacang hijau"] },
  { keys: ["kacang tanah"], match: ["kacang tanah"] },
  { keys: ["telur"], match: ["telur ayam ras"] },
  { keys: ["ayam"], match: ["daging ayam ras", "telur ayam ras"] },
  { keys: ["urea"], match: ["pupuk urea"] },
  { keys: ["npk", "phonska"], match: ["pupuk npk"] },
  { keys: ["za"], match: ["pupuk za"] },
  { keys: ["kcl"], match: ["pupuk kcl"] },
  { keys: ["sp36", "sp-36", "sp 36"], match: ["pupuk sp"] },
  { keys: ["pupuk"], match: ["pupuk urea", "pupuk npk", "pupuk sp", "pupuk za", "pupuk kcl"] },
];

const KOMODITAS_ID: Record<string, number> = {
  "cabe rawit merah": 50, "cabe merah keriting": 37, "cabe merah besar": 38,
  "bawang merah": 39, "bawang putih": 49, "jagung pipilan kering": 25,
  "beras premium": 2, "beras medium": 4,
  "kacang kedelai lokal": 33, "kacang kedelai impor": 32,
  "tomat": 46, "kentang": 45, "kol/kubis": 44, "wortel": 47, "buncis": 48,
  "ketela pohon": 43, "kacang hijau": 41, "kacang tanah": 42,
  "telur ayam ras": 16, "daging ayam ras": 13,
  "pupuk urea": 87, "pupuk npk": 85, "pupuk sp": 86, "pupuk za": 88, "pupuk kcl": 84,
};

interface PasarRow {
  lokasi: string;
  harga: number;
  tanggal: string;
}
const pasarKomoditasCache = new Map<number, { at: number; rows: PasarRow[] }>();

async function fetchPasarKomoditas(id: number): Promise<PasarRow[]> {
  const now = Date.now();
  const hit = pasarKomoditasCache.get(id);
  if (hit && now - hit.at < PASAR_TTL_MS) return hit.rows;
  const d = new Date();
  const tgl = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    const res = await fetch("https://siskaperbapo.jatimprov.go.id/harga-komoditas", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `komoditas=${id}&tanggal_akhir=${tgl}`,
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    const html = await res.text();
    const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
    let dates: string[] = [];
    const rows: PasarRow[] = [];
    let rm: RegExpExecArray | null;
    while ((rm = rowRe.exec(html)) !== null) {
      const cellRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
      const cells: string[] = [];
      let cm: RegExpExecArray | null;
      while ((cm = cellRe.exec(rm[1])) !== null) cells.push(stripHtmlTags(cm[1]));
      if (cells.length < 3) continue;
      if (/^no$/i.test(cells[0] || "") && /lokasi/i.test(cells[1] || "")) {
        dates = cells.slice(2);
        continue;
      }
      const lokasi = cells[1] || "";
      if (!lokasi || /propinsi/i.test(lokasi)) continue;
      for (let i = cells.length - 1; i >= 2; i--) {
        const h = parseIdNumber(cells[i] || "");
        if (h !== undefined) {
          const rawT = dates[i - 2] || "";
          const dm = rawT.match(/(\d{4})-(\d{2})-(\d{2})/);
          rows.push({ lokasi, harga: h, tanggal: dm ? `${dm[3]}-${dm[2]}-${dm[1]}` : rawT });
          break;
        }
      }
    }
    if (rows.length > 0) {
      pasarKomoditasCache.set(id, { at: now, rows });
      return rows;
    }
  } catch (e) {
    console.log("[HargaPasar] fetch per-pasar gagal:", (e as Error)?.message || e);
  }
  if (hit) return hit.rows;
  return [];
}

// Harga sayur live Pasar Mantung Kab. Malang (Dinas TPH / mantung.malangkab.go.id,
// ~40 komoditas sayur, update harian). Sertifikat TLS situs ini tidak dikenali
// Node -> pakai https.request rejectUnauthorized:false KHUSUS host ini (data publik).
interface MantungPrice {
  nama: string;
  satuan: string;
  harga: number;
  trend: string;
  alasan: string;
}
let mantungCache: { at: number; tanggal: string; daftar: MantungPrice[] } | null = null;

function fetchHttpsTextInsecure(url: string, redirects = 2): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { rejectUnauthorized: false, timeout: 15000, headers: { "User-Agent": "TaniAI-HargaBot/1.0" } },
      (res) => {
        const loc = res.headers.location;
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && loc && redirects > 0) {
          res.resume();
          fetchHttpsTextInsecure(new URL(loc, url).toString(), redirects - 1).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error("HTTP " + res.statusCode));
          return;
        }
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          body += c;
          if (body.length > 2 * 1024 * 1024) {
            req.destroy();
            reject(new Error("respons terlalu besar"));
          }
        });
        res.on("end", () => resolve(body));
        res.on("error", reject);
      }
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", reject);
  });
}

const EN_MONTH: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", mei: "05", jun: "06",
  jul: "07", aug: "08", agu: "08", sep: "09", oct: "10", okt: "10", nov: "11", dec: "12", des: "12",
};

function mantungDateId(raw: string): string {
  const m = (raw || "").match(/(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/);
  if (!m) return (raw || "").trim();
  const mo = EN_MONTH[m[2].slice(0, 3).toLowerCase()] || "01";
  return `${m[1].padStart(2, "0")}-${mo}-${m[3]}`;
}

async function fetchHargaMantung(): Promise<{ tanggal: string; daftar: MantungPrice[]; live: boolean }> {
  const now = Date.now();
  if (mantungCache && now - mantungCache.at < PASAR_TTL_MS) {
    return { tanggal: mantungCache.tanggal, daftar: mantungCache.daftar, live: false };
  }
  const d = new Date();
  const todayId = `${String(d.getDate()).padStart(2, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${d.getFullYear()}`;
  try {
    const html = await fetchHttpsTextInsecure("https://mantung.malangkab.go.id/");
    const strip = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const daftar: MantungPrice[] = [];
    const dates: string[] = [];
    const seenNames = new Set<string>();
    for (const chunk of html.split("Lihat Detail")) {
      const t = strip(chunk).slice(-500);
      // Tempered groups: nama & alasan tak boleh menelan blok harga kartu sebelumnya.
      const m = t.match(/((?:(?!Rp\s*[\d.]|Update:)[\s\S]){2,70}?)\s*Rp\s*([\d.]+)\s*\/\s*([A-Za-z]+)\s*(Naik|Turun|Stabil)?((?:(?!Rp\s*[\d.])[\s\S]){0,120}?)\s*Update:\s*(\d{1,2}\s+\w+\s+\d{4})?\s*$/);
      if (!m) continue;
      const nama = m[1].replace(/^[\s\S]*?(Tutup|Export to CSV)\s+/, "").replace(/\s+/g, " ").trim();
      const harga = parseIdNumber(m[2] || "");
      if (!nama || nama.length < 2 || /harga sayuran/i.test(nama) || harga === undefined || seenNames.has(nama.toLowerCase())) continue;
      seenNames.add(nama.toLowerCase());
      daftar.push({ nama, satuan: m[3] || "Kg", harga, trend: m[4] || "Stabil", alasan: (m[5] || "").replace(/\s+/g, " ").trim() });
      if (m[6]) dates.push(m[6]);
    }
    if (daftar.length > 0) {
      const freq = new Map<string, number>();
      for (const x of dates) freq.set(x, (freq.get(x) || 0) + 1);
      let mode = "";
      let best = 0;
      for (const [x, c] of freq) if (c > best) { best = c; mode = x; }
      const tanggal = mode ? mantungDateId(mode) : todayId;
      mantungCache = { at: now, tanggal, daftar };
      return { tanggal, daftar, live: true };
    }
  } catch (e) {
    console.log("[HargaMantung] fetch gagal, pakai cache:", (e as Error)?.message || e);
  }
  if (mantungCache) return { tanggal: mantungCache.tanggal, daftar: mantungCache.daftar, live: false };
  return { tanggal: todayId, daftar: [], live: false };
}

// Alias query user -> nama komoditas di Pasar Mantung (komoditas yg tumpang tindih
// dengan SISKAPERBAPO dijawab dari KEDUA sumber agar petani bisa membandingkan).
const MANTUNG_ALIAS: Array<{ keys: string[]; match: string[] }> = [
  { keys: ["rawit"], match: ["cabe rawit"] },
  { keys: ["keriting"], match: ["cabe keriting"] },
  { keys: ["cabe besar"], match: ["cabe besar"] },
  { keys: ["cabai", "cabe", "lombok"], match: ["cabe rawit", "cabe keriting", "cabe besar"] },
  { keys: ["bawang merah"], match: ["bawang merah"] },
  { keys: ["bawang putih"], match: ["bawang putih"] },
  { keys: ["daun bawang", "bawang prei", "prei", "layur", "segon"], match: ["prei", "layur", "segon"] },
  { keys: ["bombay", "bombai"], match: ["bombay"] },
  { keys: ["tomat"], match: ["tomat buah", "tomat sayur"] },
  { keys: ["kentang"], match: ["kentang"] },
  { keys: ["kubis", "kol"], match: ["kubis"] },
  { keys: ["wortel", "wortal"], match: ["wortel"] },
  { keys: ["buncis"], match: ["buncis"] },
  { keys: ["brokoli", "brocoli"], match: ["brokoli"] },
  { keys: ["bunga kol", "kembang kol"], match: ["bunga kol"] },
  { keys: ["sawi"], match: ["sawi daging", "sawi putih"] },
  { keys: ["seledri", "sledri"], match: ["seledri"] },
  { keys: ["terong", "terung"], match: ["terong"] },
  { keys: ["timun", "ketimun"], match: ["timun", "ketimun"] },
  { keys: ["selada"], match: ["selada"] },
  { keys: ["andewi", "endive"], match: ["andewi"] },
  { keys: ["jamur"], match: ["jamur kuping", "jamur tiram"] },
  { keys: ["kapri"], match: ["kapri"] },
  { keys: ["lobak"], match: ["lobak"] },
  { keys: ["manisa", "labusiem", "labu siem", "siem"], match: ["manisa", "labusiem"] },
  { keys: ["kacang merah"], match: ["kacang merah"] },
];

function mantungTrendEmoji(t: string): string {
  if (/naik/i.test(t || "")) return "📈";
  if (/turun/i.test(t || "")) return "📉";
  return "➡️";
}

// F3: PILOT_MARKETS/detectPasar pindah ke lib/chat/intent.ts

function normLok(s: string): string {
  return (s || "").toLowerCase().replace(/[^a-z]/g, "");
}

function komoditasIdOf(nama: string): number | undefined {
  const key = (nama || "").toLowerCase().split(" /")[0].replace(/\s*\(.*\)\s*$/, "").trim();
  for (const [k, id] of Object.entries(KOMODITAS_ID)) {
    if (key.includes(k)) return id;
  }
  return undefined;
}

function hargaKeyHit(lower: string, key: string): boolean {
  if (key.length <= 3) return new RegExp(`\\b${key}\\b`).test(lower);
  return lower.includes(key);
}

async function formatHargaPasarReply(message: string): Promise<string> {
  const lower = (message || "").toLowerCase();
  // Tentukan sumber yg dibutuhkan dari intent dulu (hemat 1 fetch di jalur cepat).
  const siskaHit = HARGA_ALIAS.find((a) => a.keys.some((k) => hargaKeyHit(lower, k)));
  const mantungHit = MANTUNG_ALIAS.find((a) => a.keys.some((k) => hargaKeyHit(lower, k)));
  const sayurGenerik = !siskaHit && !mantungHit && /sayur|lalap/.test(lower);
  const pasarQ = detectPasar(lower);
  const isMantungPasar = !!pasarQ && /mantung|pujon/.test(normLok(pasarQ));
  const isPrei = /daun bawang|bawang prei|\bprei\b|layur|segon/.test(lower);
  const needSiska = !isPrei && !!(siskaHit || (!mantungHit && !sayurGenerik && !isMantungPasar));
  const needMantung = !!(mantungHit || sayurGenerik || isMantungPasar);
  const [s, mt] = await Promise.all([
    needSiska ? fetchHargaPasar() : Promise.resolve({ tanggal: "", daftar: [] as PasarPrice[], live: false }),
    needMantung ? fetchHargaMantung() : Promise.resolve({ tanggal: "", daftar: [] as MantungPrice[], live: false }),
  ]);
  const tanggal = s.tanggal || mt.tanggal;
  const byName = (want: string) => s.daftar.find((p) => p.nama.toLowerCase().includes(want));
  let picks: PasarPrice[] = [];
  if (needSiska && s.daftar.length > 0) {
    for (const a of HARGA_ALIAS) {
      if (a.keys.some((k) => hargaKeyHit(lower, k))) {
        picks = a.match.map(byName).filter((p): p is PasarPrice => !!p);
        if (picks.length > 0) break;
      }
    }
    if (picks.length === 0) {
      picks = ["beras premium", "cabe rawit merah", "bawang merah", "jagung pipilan kering"]
        .map(byName)
        .filter((p): p is PasarPrice => !!p);
    }
  }
  // Picks Mantung: semua varian yg cocok (maks 6 baris, dedup nama).
  const mWant: string[] = mantungHit
    ? mantungHit.match
    : (sayurGenerik || isMantungPasar ? ["tomat", "cabe rawit", "bawang merah", "kubis", "wortel", "kentang"] : []);
  const seen = new Set<string>();
  const mPicks: MantungPrice[] = [];
  for (const w of mWant) {
    for (const p of mt.daftar) {
      if (p.nama.toLowerCase().includes(w) && !seen.has(p.nama)) {
        seen.add(p.nama);
        mPicks.push(p);
      }
    }
  }
  const mLinesAll = mPicks.slice(0, 6).map((p) => {
    const extra = p.alasan && /naik|turun/i.test(p.trend) ? ` — ${p.alasan}` : "";
    return `• ${p.nama} *(Mantung)*: Rp ${p.harga.toLocaleString("id-ID")}/${p.satuan} ${mantungTrendEmoji(p.trend)}${extra}`;
  });
  if (pasarQ && !isMantungPasar && picks.length > 0) {
    const withId = picks
      .map((p) => ({ p, id: komoditasIdOf(p.nama) }))
      .filter((x): x is { p: PasarPrice; id: number } => x.id !== undefined);
    if (withId.length > 0) {
      const tables = await Promise.all(withId.map((x) => fetchPasarKomoditas(x.id)));
      const want = normLok(pasarQ);
      let foundAny = false;
      const mLines = withId.map((x, idx) => {
        const rows = tables[idx]
          .slice()
          .sort((a, b) => Number(b.lokasi.toLowerCase().startsWith("pasar")) - Number(a.lokasi.toLowerCase().startsWith("pasar")));
        const hitRow = rows.find((r) => {
          const a = normLok(r.lokasi);
          return a.includes(want) || want.includes(a);
        });
        if (hitRow) {
          foundAny = true;
          const short = x.p.nama.split(" /")[0];
          return `• ${short} di *${hitRow.lokasi}*: Rp ${hitRow.harga.toLocaleString("id-ID")}/${x.p.satuan} (${hitRow.tanggal})`;
        }
        return `• ${x.p.nama}: data pasar tidak ada, rata-rata Jatim Rp ${x.p.harga.toLocaleString("id-ID")}/${x.p.satuan}`;
      });
      if (foundAny) {
        const banding = mLinesAll.length > 0 ? `\n\n⚖️ *Pembanding Pasar Mantung (${mt.tanggal}):*\n${mLinesAll.join("\n")}` : "";
        const src = mLinesAll.length > 0
          ? "SISKAPERBAPO Disperindag Jatim + Pasar Mantung Kab. Malang"
          : "SISKAPERBAPO Disperindag Jatim";
        return `📊 *Harga Pasar (${tanggal}):*\n${mLines.join("\n")}${banding}\n\n🔎 _Sumber: ${src}_\n\nApakah Bapak/Ibu ingin mendaftarkan komoditas dan perkiraan waktu panen?`;
      }
    }
  }
  if (picks.length === 0 && mPicks.length === 0) {
    return `📊 *Informasi Harga Pasar:*\n\nMohon maaf, data harga pasar SISKAPERBAPO Jatim sedang tidak bisa diakses saat ini. Silakan coba lagi beberapa menit lagi atau cek langsung di siskaperbapo.jatimprov.go.id/harga/tabel`;
  }
  const lines = picks.map((p) => `• ${p.nama}: Rp ${p.harga.toLocaleString("id-ID")}/${p.satuan}`);
  const src: string[] = [];
  if (picks.length > 0) src.push("SISKAPERBAPO Disperindag Jatim");
  if (mLinesAll.length > 0) src.push(`Pasar Mantung Kab. Malang (${mt.tanggal})`);
  const head = picks.length > 0 && mLinesAll.length === 0 ? `📊 *Harga Pasar Jatim (${tanggal}):*` : `📊 *Harga Pasar (${tanggal}):*`;
  return `${head}\n${[...lines, ...mLinesAll].join("\n")}\n\n🔎 _Sumber: ${src.join(" + ")}_\n\nApakah Bapak/Ibu ingin mendaftarkan komoditas dan perkiraan waktu panen?`;
}

// Disk-backed persistence directories & paths
const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), "data");
const FARMERS_FILE = path.join(DATA_DIR, "farmers_db.json");
const ADMINS_FILE = path.join(DATA_DIR, "admins_db.json");
const SUPPLIERS_FILE = path.join(DATA_DIR, "suppliers_db.json");
const CASH_FILE = path.join(DATA_DIR, "cash_db.json");
const STOCK_FILE = path.join(DATA_DIR, "stock_db.json");
const HPP_FILE = path.join(DATA_DIR, "hpp_db.json");
const USERS_FILE = path.join(DATA_DIR, "users_db.json");
const KOMODITAS_FILE = path.join(DATA_DIR, "komoditas_db.json");
const OFFERS_FILE = path.join(DATA_DIR, "offers_db.json");
const FEEDBACK_FILE = path.join(DATA_DIR, "feedback_db.json");
const FEEDBACK_CSV = path.join(DATA_DIR, "feedback_db.csv");
const DOCUMENTS_FILE = path.join(DATA_DIR, "documents_db.json");
const FRUIT_FILE = path.join(DATA_DIR, "fruit_db.json");
const NEEDS_FILE = path.join(DATA_DIR, "needs_db.json");
let fruitPricesDb: FruitPrice[] = [];
let needsDb: FarmerNeed[] = [];
const PRODUCTS_FILE = path.join(DATA_DIR, "products_db.json");
const AFFILIATE_FILE = path.join(DATA_DIR, "affiliate_db.json");

// Webhook audit logs
let webhookLogs: Array<{ id: string; timestamp: string; event: string; detail: string; status: string }> = [
  {
    id: "wh-init",
    timestamp: new Date().toISOString().replace("T", " ").substring(0, 19),
    event: "system_init",
    detail: "Sistem Webhook TaniAI siap menerima data dua arah dari Google Apps Script",
    status: "READY",
  },
];

function readJsonSafe<T>(file: string, fallback: T, label: string): T {
  try {
    if (!fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
  } catch (err) {
    console.error(`[Storage] ${label} korup, pakai data awal:`, (err as Error)?.message);
    try {
      fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
    } catch {}
    return fallback;
  }
}

function initPersistence() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    // Cloud: tolak boot bila data wajib hilang (mis. mount GCS gagal) —
    // jangan sajikan data contoh sebagai prod. Aktif via REQUIRE_DATA_SEED=true.
    // Deploy perdana ke bucket kosong: turunkan flag, deploy, naikkan lagi.
    if (process.env.REQUIRE_DATA_SEED === "true" && !fs.existsSync(FARMERS_FILE)) {
      console.error(`[Storage] FATAL: ${FARMERS_FILE} tidak ada (mount ${DATA_DIR} gagal?) — tolak boot.`);
      process.exit(1);
    }
    const farmersData = readJsonSafe<unknown>(FARMERS_FILE, [], "farmers_db.json");
    if (Array.isArray(farmersData) && farmersData.length > 0) {
      farmersDb = (farmersData as FarmerRecord[]).map((f: FarmerRecord) => {
        const init = INITIAL_FARMERS.find((i) => i.id === f.id);
        return {
          ...f,
          latitude: f.latitude ?? init?.latitude ?? -6.5 + (Math.random() * 0.1 - 0.05),
          longitude: f.longitude ?? init?.longitude ?? 107.5 + (Math.random() * 0.1 - 0.05),
          supplierTerhubungId: f.supplierTerhubungId ?? init?.supplierTerhubungId,
        };
      });
      console.log(`[Storage] Berhasil memuat ${farmersDb.length} data petani dari disk (${FARMERS_FILE})`);
    } else if (!fs.existsSync(FARMERS_FILE)) {
      saveFarmersToDisk();
    }

    const adminsData = readJsonSafe<unknown>(ADMINS_FILE, [], "admins_db.json");
    if (Array.isArray(adminsData) && adminsData.length > 0) {
      adminsDb = adminsData as AdminUser[];
      console.log(`[Storage] Berhasil memuat ${adminsDb.length} admin dari disk (${ADMINS_FILE})`);
    } else if (!fs.existsSync(ADMINS_FILE)) {
      saveAdminsToDisk();
    }

    const suppliersData = readJsonSafe<unknown>(SUPPLIERS_FILE, [], "suppliers_db.json");
    if (Array.isArray(suppliersData) && suppliersData.length > 0) {
      suppliersDb = suppliersData as SupplierRecord[];
      console.log(`[Storage] Berhasil memuat ${suppliersDb.length} data supplier dari disk (${SUPPLIERS_FILE})`);
    } else if (!fs.existsSync(SUPPLIERS_FILE)) {
      saveSuppliersToDisk();
    }

    const cashData = readJsonSafe<unknown>(CASH_FILE, [], "cash_db.json");
    if (Array.isArray(cashData) && cashData.length > 0) {
      cashDb = cashData as CashTransaction[];
      console.log(`[Storage] Berhasil memuat ${cashDb.length} transaksi kas dari disk (${CASH_FILE})`);
    }

    const stockData = readJsonSafe<unknown>(STOCK_FILE, [], "stock_db.json");
    if (Array.isArray(stockData) && stockData.length > 0) {
      stockDb = stockData as StockMutation[];
      console.log(`[Storage] Berhasil memuat ${stockDb.length} mutasi stok dari disk (${STOCK_FILE})`);
    }

    const hppData = readJsonSafe<unknown>(HPP_FILE, [], "hpp_db.json");
    if (Array.isArray(hppData) && hppData.length > 0) {
      hppDb = hppData as HppReport[];
      console.log(`[Storage] Berhasil memuat ${hppDb.length} laporan HPP dari disk (${HPP_FILE})`);
    }

    const usersData = readJsonSafe<unknown>(USERS_FILE, [], "users_db.json");
    if (Array.isArray(usersData) && usersData.length > 0) {
      usersDb = usersData as UserRecord[];
      console.log(`[Storage] Berhasil memuat ${usersDb.length} user WA dari disk (${USERS_FILE})`);
    }

    const offersData = readJsonSafe<unknown>(OFFERS_FILE, [], "offers_db.json");
    if (Array.isArray(offersData) && offersData.length > 0) {
      offersDb = offersData as Offer[];
      console.log(`[Storage] Berhasil memuat ${offersDb.length} penawaran negosiasi dari disk (${OFFERS_FILE})`);
    }

    const feedbackData = readJsonSafe<unknown>(FEEDBACK_FILE, [], "feedback_db.json");
    if (Array.isArray(feedbackData) && feedbackData.length > 0) {
      feedbackDb = feedbackData as FeedbackRecord[];
      console.log(`[Storage] Berhasil memuat ${feedbackDb.length} saran/masukan dari disk (${FEEDBACK_FILE})`);
    }
    const docData = readJsonSafe<unknown>(DOCUMENTS_FILE, [], "documents_db.json");
    if (Array.isArray(docData) && docData.length > 0) {
      documentsDb = docData as DocumentRecord[];
      console.log(`[Storage] Berhasil memuat ${documentsDb.length} dokumen dari disk (${DOCUMENTS_FILE})`);
    }
    const prdData = readJsonSafe<unknown>(PRODUCTS_FILE, [], "products_db.json");
    if (Array.isArray(prdData) && prdData.length > 0) {
      productsDb = prdData as ProductRecord[];
      console.log(`[Storage] Berhasil memuat ${productsDb.length} produk afiliasi dari disk (${PRODUCTS_FILE})`);
    }
    const buhData = readJsonSafe<unknown>(FRUIT_FILE, [], "fruit_db.json");
    if (Array.isArray(buhData) && buhData.length > 0) {
      fruitPricesDb = buhData as FruitPrice[];
      console.log(`[Storage] Berhasil memuat ${fruitPricesDb.length} harga buah admin dari disk (${FRUIT_FILE})`);
    }
    const ndData = readJsonSafe<unknown>(NEEDS_FILE, [], "needs_db.json");
    if (Array.isArray(ndData) && ndData.length > 0) {
      needsDb = ndData as FarmerNeed[];
      console.log(`[Storage] Berhasil memuat ${needsDb.length} kebutuhan saprodi dari disk (${NEEDS_FILE})`);
    }
    const affData = readJsonSafe<unknown>(AFFILIATE_FILE, [], "affiliate_db.json");
    if (Array.isArray(affData) && affData.length > 0) {
      affiliateDb = affData as AffiliateSale[];
      console.log(`[Storage] Berhasil memuat ${affiliateDb.length} penjualan afiliasi dari disk (${AFFILIATE_FILE})`);
    }

    const kmdData = readJsonSafe<unknown>(KOMODITAS_FILE, [], "komoditas_db.json");
    if (Array.isArray(kmdData) && kmdData.length > 0) {
      komoditasDb = kmdData as FarmerCommodity[];
      console.log(`[Storage] Berhasil memuat ${komoditasDb.length} komoditas dari disk (${KOMODITAS_FILE})`);
    }
    // F2: migrasi sekali-jalan — tiap petani tanpa baris KMD dapat 1 baris AKTIF
    // dari field legacy-nya. Idempoten (petani berbaris dilewati).
    {
      let added = 0;
      const now = new Date().toISOString();
      for (const f of farmersDb) {
        const has = komoditasDb.some((k) => k.farmerId === f.id);
        if (has || !String(f.komoditas || "").trim()) continue;
        komoditasDb.push({
          id: nextId("KMD", komoditasDb.map((k) => k.id)),
          farmerId: f.id,
          komoditas: String(f.komoditas).trim(),
          varietas: f.varietas || "",
          luasHa: Number(f.luasLahan) || 0,
          estimasiPanen: f.estimasiPanen || "",
          estimasiHasilTon: Number(f.estimasiHasilTon) || 0,
          status: "AKTIF",
          createdAt: now,
          updatedAt: now,
        });
        added++;
      }
      if (added > 0) {
        saveKomoditasToDisk();
        console.log(`[Storage] Migrasi F2: ${added} baris komoditas dari data legacy.`);
      }
    }

    // F1: migrasi SUPER_ADMIN kanonis (env SUPER_ADMIN_PHONE, default ADM-006).
    // Idempoten + reversibel (ubah env bila nomor berganti).
    const saHit = adminsDb.find((a) => normalizePhone(a.noHp) === normalizePhone(SUPER_ADMIN_PHONE) && a.aktif);
    if (saHit && saHit.role !== "SUPER_ADMIN") {
      saHit.role = "SUPER_ADMIN";
      saveAdminsToDisk();
      console.log(`[Storage] ${saHit.id} diangkat SUPER_ADMIN (${maskPhone(saHit.noHp)})`);
    }

    // F3: migrasi terminologi tengkulak→buyer (sekali-jalan, idempoten).
    // Nilai lama di disk: users role "TENGKULAK", suppliers kategori
    // "Offtaker & Pengepul". Riwayat events_db.json dibiarkan apa adanya.
    {
      let migrated = 0;
      for (const u of usersDb) {
        if ((u as { role?: string }).role === "TENGKULAK") {
          u.role = "BUYER";
          migrated++;
          try { mirrorUser(u).catch(() => {}); } catch {}
        }
      }
      for (const s of suppliersDb) {
        const rec = s as unknown as { kategori?: string; nama?: string };
        if (rec.kategori === "Offtaker & Pengepul") {
          rec.kategori = "Buyer & Offtaker";
          migrated++;
        }
        if (typeof rec.nama === "string" && rec.nama.includes("Offtaker & Pengepul")) {
          rec.nama = rec.nama.replace(/Offtaker & Pengepul/g, "Buyer");
          migrated++;
        }
      }
      if (migrated > 0) {
        saveUsersToDisk();
        saveSuppliersToDisk();
        console.log(`[Storage] Migrasi F3 terminologi buyer: ${migrated} baris.`);
      }
    }

    // Event log dimuat terpisah via loadEventsDb() (dipanggil di startServer,
    // setelah semua deklarasi top-level — menghindari TDZ).
  } catch (err) {
    console.error("[Storage] Inisialisasi storage lokal gagal:", err);
  }
}

function writeJsonAtomic(file: string, data: unknown, label: string) {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const tmp = `${file}.tmp`;
    // F1-durability: fsync isi + direktori agar rename tahan crash/restart.
    // (GCS Fuse boleh mengabaikan fsync; di POSIX lokal ini jaminan nyata.)
    // Catatan: semua baca/tulis di sini sinkron, jadi dalam SATU instance
    // tak ada interleaving event-loop — mutex tak menambah apa pun.
    // Multi-instance tetap dilarang (max-instances=1) sampai migrasi Firestore.
    const fd = fs.openSync(tmp, "w");
    try {
      fs.writeFileSync(fd, JSON.stringify(data, null, 2), "utf-8");
      try { fs.fsyncSync(fd); } catch {}
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    try {
      const dfd = fs.openSync(path.dirname(file), "r");
      try { fs.fsyncSync(dfd); } catch {} finally { try { fs.closeSync(dfd); } catch {} }
    } catch {}
  } catch (err) {
    console.error(`[Storage] Gagal menyimpan ${label}:`, err);
  }
}

// ---- Training store: simpan dulu (JSONL append-only lokal, bukan Sheets) ----
// Satu berkas per hari: data/training/events-YYYY-MM-DD.jsonl (gitignored).
// Media biner (voice/image) disimpan terpisah di data/training/media/HARI/;
// JSONL hanya mencatat path relatif + transkrip/hasil analisis.
// Privasi: nomor pengirim TIDAK disimpan mentah, hanya hash sha256.
// Tak pernah melempar: kegagalan simpan hanya di-log agar bot tak terpengaruh.
// Nonaktifkan darurat via env TRAINING_STORE_OFF=1.
const TRAINING_DIR = path.join(DATA_DIR, "training");
// F3: hashPhone/clipText pindah ke lib/util.ts
function trainingLog(entry: Record<string, unknown>): void {
  try {
    if (process.env.TRAINING_STORE_OFF === "1") return;
    if (!fs.existsSync(TRAINING_DIR)) fs.mkdirSync(TRAINING_DIR, { recursive: true });
    const day = new Date().toISOString().slice(0, 10);
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n";
    fs.appendFileSync(path.join(TRAINING_DIR, `events-${day}.jsonl`), line, "utf-8");
  } catch (err) {
    console.error("[Training] gagal simpan:", (err as any)?.message || err);
  }
}
// Simpan biner media untuk training; kembalikan path relatif ("" bila gagal).
function trainingSaveMedia(kind: "voice" | "image" | "document", buf: Buffer, mime: string): string {
  try {
    const day = new Date().toISOString().slice(0, 10);
    const dir = path.join(TRAINING_DIR, "media", day);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const m = String(mime || "").toLowerCase();
    const ext = m.includes("png") ? "png"
      : m.includes("jpeg") || m.includes("jpg") ? "jpg"
      : m.includes("webp") ? "webp"
      : m.includes("ogg") ? "ogg"
      : m.includes("mp3") || m.includes("mpeg") ? "mp3"
      : m.includes("wav") ? "wav"
      : m.includes("pdf") ? "pdf"
      : m.includes("wordprocessingml") || m.includes("msword") ? "docx"
      : m.includes("spreadsheetml") || m.includes("ms-excel") ? "xlsx"
      : m.includes("csv") ? "csv"
      : m.includes("text/plain") ? "txt"
      : kind === "image" ? "jpg" : kind === "document" ? "bin" : "webm";
    const id = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const rel = `media/${day}/${kind}-${id}.${ext}`;
    fs.writeFileSync(path.join(TRAINING_DIR, rel), buf);
    return rel;
  } catch (err) {
    console.error("[Training] gagal simpan media:", (err as any)?.message || err);
    return "";
  }
}

// nextId: single source di ./lib/next-id (ada self-check).
function saveFarmersToDisk() {
  writeJsonAtomic(FARMERS_FILE, farmersDb, "farmers_db.json");
  try { mirrorCollection("farmers", farmersDb as any, rowId).catch(() => {}); } catch {}
}

function saveAdminsToDisk() {
  writeJsonAtomic(ADMINS_FILE, adminsDb, "admins_db.json");
  try { mirrorCollection("admins", adminsDb as any, rowId).catch(() => {}); } catch {}
}

function saveSuppliersToDisk() {
  writeJsonAtomic(SUPPLIERS_FILE, suppliersDb, "suppliers_db.json");
  try { mirrorCollection("suppliers", suppliersDb as any, rowId).catch(() => {}); } catch {}
}

function saveCashToDisk() {
  writeJsonAtomic(CASH_FILE, cashDb, "cash_db.json");
  try { mirrorCollection("cash", cashDb as any, rowId).catch(() => {}); } catch {}
}

function saveStockToDisk() {
  writeJsonAtomic(STOCK_FILE, stockDb, "stock_db.json");
  try { mirrorCollection("stock", stockDb as any, rowId).catch(() => {}); } catch {}
}

function saveHppToDisk() {
  writeJsonAtomic(HPP_FILE, hppDb, "hpp_db.json");
  try { mirrorCollection("hpp", hppDb as any, rowId).catch(() => {}); } catch {}
}

function saveUsersToDisk() {
  writeJsonAtomic(USERS_FILE, usersDb, "users_db.json");
}

function saveKomoditasToDisk() {
  writeJsonAtomic(KOMODITAS_FILE, komoditasDb, "komoditas_db.json");
  try { mirrorCollection("komoditas", komoditasDb as any, rowId).catch(() => {}); } catch {}
}

function saveOffersToDisk() {
  writeJsonAtomic(OFFERS_FILE, offersDb, "offers_db.json");
  try { mirrorCollection("offers", offersDb as any, rowId).catch(() => {}); } catch {}
}

function saveFeedbackToDisk() {
  writeJsonAtomic(FEEDBACK_FILE, feedbackDb, "feedback_db.json");
  try { mirrorCollection("feedback", feedbackDb as any, rowId).catch(() => {}); } catch {};
  // CSV audit append-only (selalu tulis-ulang ringan: skala kecil).
  try {
    const q = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const lines = ["id,tanggal,nama,phone,kategori,pesan,konteks,status,waktuCatat",
      ...feedbackDb.map((f) => [f.id, f.tanggal, f.nama, f.phone, f.kategori, f.pesan, f.konteks, f.status, f.waktuCatat].map(q).join(","))];
    fs.writeFileSync(FEEDBACK_CSV, lines.join("\n") + "\n");
  } catch (err) { console.error("[Storage] Gagal tulis feedback_db.csv:", (err as any)?.message || err); }
}

// F7: catat saran/komplain/ketidaktahuan -> JSON + event (cermin Sheets otomatis).
function logFeedback(phone: string, kategori: FeedbackKategori, pesan: string, konteks?: string): FeedbackRecord {
  const now = new Date().toISOString();
  const me = normalizePhone(phone);
  const fr = farmersDb.find((f) => normalizePhone(f.noHp) === me);
  const rec: FeedbackRecord = {
    id: nextId("FDB", feedbackDb.map((f) => f.id)),
    tanggal: now.substring(0, 10),
    phone: String(phone || ""),
    nama: fr?.nama || undefined,
    kategori,
    pesan: sanitizeText(pesan, 500) || "(kosong)",
    konteks: konteks ? sanitizeText(konteks, 300) : undefined,
    status: "BARU",
    waktuCatat: now,
  };
  feedbackDb.unshift(rec);
  saveFeedbackToDisk();
  bumpDataVersion();
  emitCanonicalEvent({
    source: "wa-chat", entity: "feedback", entityId: rec.id,
    action: "create", actor: phone,
    payload: { kategori, status: "BARU" },
  });
  return rec;
}

function saveDocumentsToDisk() {
  writeJsonAtomic(DOCUMENTS_FILE, documentsDb, "documents_db.json");
  try { mirrorCollection("documents", documentsDb as any, rowId).catch(() => {}); } catch {}
}

// F8: parsing dokumen WA (PDF/DOCX/XLSX/CSV/TXT). Dynamic-import agar boot
// tetap cepat; pdf-parse v2 API kelas (new PDFParse({data}).getText()).
async function parseDocumentBuffer(buf: Buffer, mime: string, filename: string): Promise<{ text: string; tipe: string }> {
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

const DOC_SAPRODI = ["pupuk", "urea", "npk", "phonska", "kcl", "tsp", "sp36", "za", "kompos",
  "pestisida", "insektisida", "fungisida", "herbisida", "bibit", "benih",
  "traktor", "sprayer", "pompa", "cangkul"];

// F8: ekstraksi entitas deterministik (tanpa LLM): kosakata komoditas reuse
// HARGA_ALIAS, harga via pola Rp, saprodi/alat via daftar kunci.
function extractDocEntities(text: string): { komoditas: string[]; harga: string[]; saprodi: string[] } {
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

// F8: catat dokumen terparsing -> JSON + event (tanpa cermin Sheets).
function logDocument(phone: string, namaFile: string, tipe: string, ukuranByte: number,
    ent: { komoditas: string[]; harga: string[]; saprodi: string[] }, mediaPath: string): DocumentRecord {
  const now = new Date().toISOString();
  const me = normalizePhone(phone);
  const fr = farmersDb.find((f) => normalizePhone(f.noHp) === me);
  const ringkasan = [
    ent.komoditas.length ? `${ent.komoditas.length} komoditas (${ent.komoditas.slice(0, 5).join(", ")})` : "",
    ent.harga.length ? `${ent.harga.length} harga` : "",
    ent.saprodi.length ? `${ent.saprodi.length} saprodi/alat (${ent.saprodi.slice(0, 5).join(", ")})` : "",
  ].filter(Boolean).join("; ") || "tidak ada entitas dikenali";
  const rec: DocumentRecord = {
    id: nextId("DOC", documentsDb.map((d) => d.id)),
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
  documentsDb.unshift(rec);
  saveDocumentsToDisk();
  bumpDataVersion();
  emitCanonicalEvent({
    source: "wa-media", entity: "document", entityId: rec.id,
    action: "create", actor: phone,
    payload: { tipe, komoditas: ent.komoditas.length, harga: ent.harga.length },
  });
  return rec;
}

function saveProductsToDisk() {
  writeJsonAtomic(PRODUCTS_FILE, productsDb, "products_db.json");
  try { mirrorCollection("products", productsDb as any, rowId).catch(() => {}); } catch {}
}

function saveAffiliateToDisk() {
  writeJsonAtomic(AFFILIATE_FILE, affiliateDb, "affiliate_db.json");
  try { mirrorCollection("affiliate", affiliateDb as any, rowId).catch(() => {}); } catch {}
}

function saveFruitToDisk() {
  writeJsonAtomic(FRUIT_FILE, fruitPricesDb, "fruit_db.json");
  try { mirrorCollection("fruit", fruitPricesDb as any, rowId).catch(() => {}); } catch {}
}

function nextFruitId(): string {
  let n = 0;
  for (const r of fruitPricesDb) {
    const m = /^BUH-(\d+)$/.exec(r.id || "");
    if (m) n = Math.max(n, Number(m[1]));
  }
  return `BUH-${String(n + 1).padStart(3, "0")}`;
}

function saveNeedsToDisk() {
  writeJsonAtomic(NEEDS_FILE, needsDb, "needs_db.json");
  try { mirrorCollection("needs", needsDb as any, rowId).catch(() => {}); } catch {}
}

function nextNeedId(): string {
  let n = 0;
  for (const r of needsDb) {
    const m = /^NDB-(\d+)$/.exec(r.id || "");
    if (m) n = Math.max(n, Number(m[1]));
  }
  return `NDB-${String(n + 1).padStart(3, "0")}`;
}

// Harga buah: live InfoPangan DKI Jakarta (API publik, cache 30 mnt) digabung
// baris input admin. Buah live = Semangka + Jeruk Medan (commodity 24/25).
const BUAH_LIVE_IDS = new Set([24, 25]);
let buahCache: { at: number; tanggal: string; daftar: Array<{ nama: string; satuan: string; harga: number; asal: string }> } | null = null;
async function fetchHargaBuah(): Promise<{ tanggal: string; live: boolean; daftar: Array<{ nama: string; satuan: string; harga: number; asal: string }> }> {
  const admin = fruitPricesDb.map((r) => ({ nama: r.nama, satuan: r.satuan, harga: r.harga, asal: "admin" }));
  const now = Date.now();
  if (buahCache && now - buahCache.at < 30 * 60 * 1000) {
    return { tanggal: buahCache.tanggal, live: true, daftar: [...buahCache.daftar, ...admin] };
  }
  try {
    const res = await fetch("https://infopangan.jakarta.go.id/api2/v1/public/master-data/commodities", {
      signal: AbortSignal.timeout(20000),
      headers: { "user-agent": "HaiTani/1.0", accept: "application/json" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j: any = await res.json();
    const rows: any[] = Array.isArray(j?.data?.data) ? j.data.data : [];
    const live = rows
      .filter((x) => BUAH_LIVE_IDS.has(Number(x?.commodity_id)) && /semangka|jeruk/i.test(String(x?.name || "")))
      .map((x) => ({ nama: String(x.name), satuan: String(x.unit || "kg"), harga: Number(x.newest_price) || 0, asal: "live" }))
      .filter((x) => x.harga > 0);
    const tanggal = String(j?.data?.selected_price_date || new Date().toISOString().slice(0, 10));
    buahCache = { at: now, tanggal, daftar: live };
    return { tanggal, live: true, daftar: [...live, ...admin] };
  } catch (_e) {
    if (buahCache) return { tanggal: buahCache.tanggal, live: false, daftar: [...buahCache.daftar, ...admin] };
    return { tanggal: new Date().toISOString().slice(0, 10), live: false, daftar: admin };
  }
}

// F4: cari produk mitra aktif yang cocok dengan teks (nama/kata kunci).
function matchProducts(text: string, limit = 5): ProductRecord[] {
  const t = ` ${String(text || "").toLowerCase()} `;
  const scored: Array<{ p: ProductRecord; n: number }> = [];
  for (const p of productsDb) {
    if (!p.aktif) continue;
    const keys = [p.nama, ...(p.kataKunci || [])].map((k) => String(k || "").toLowerCase().trim()).filter((k) => k.length >= 3);
    let n = 0;
    for (const k of keys) if (t.includes(k)) n++;
    if (n > 0) scored.push({ p, n });
  }
  scored.sort((a, b) => b.n - a.n);
  return scored.slice(0, limit).map((s) => s.p);
}

function supplierName(id: string): string {
  return suppliersDb.find((s) => s.id === id)?.nama || "(toko mitra)";
}

function productLine(p: ProductRecord): string {
  return `• *${p.nama}* — Rp${Number(p.hargaNormal || 0).toLocaleString("id-ID")}/${p.satuan || "pcs"} di ${supplierName(p.supplierId)}`;
}

// F4: catat laporan pembelian petani -> AFF-xxx TERCATAT (komisi 3%).
function logAffiliate(phone: string, p: ProductRecord, hargaRp: number): AffiliateSale {
  const now = new Date().toISOString();
  const me = normalizePhone(phone);
  const fr = farmersDb.find((f) => normalizePhone(f.noHp) === me);
  const harga = Number(hargaRp) > 0 ? Math.round(Number(hargaRp)) : Number(p.hargaNormal) || 0;
  const rec: AffiliateSale = {
    id: nextId("AFF", affiliateDb.map((a) => a.id)),
    tanggal: now.substring(0, 10),
    phone: String(phone || ""),
    farmerId: fr?.id || undefined,
    productId: p.id,
    namaProduk: p.nama,
    toko: supplierName(p.supplierId),
    hargaRp: harga,
    komisiRp: Math.round(harga * AFFILIATE_PCT / 100),
    status: "TERCATAT",
    waktuCatat: now,
  };
  affiliateDb.unshift(rec);
  saveAffiliateToDisk();
  bumpDataVersion();
  emitCanonicalEvent({
    source: "wa-chat", entity: "affiliate", entityId: rec.id,
    action: "create", actor: phone,
    payload: { productId: p.id, hargaRp: harga, komisiRp: rec.komisiRp },
  });
  return rec;
}

// F4: komisi diterima dari toko -> KAS-xxx MASUK "Komisi Affiliate" (cermin Sheets).
function receiveCommission(affId: string, actorPhone: string): { aff: AffiliateSale; kasId: string } | null {
  const a = affiliateDb.find((x) => x.id.toUpperCase() === String(affId || "").toUpperCase());
  if (!a || a.status === "DITERIMA") return null;
  const now = new Date().toISOString();
  const record: CashTransaction = {
    id: nextId("KAS", cashDb.map((c) => c.id)),
    farmerId: "",
    tanggal: now.substring(0, 10),
    jenis: "MASUK",
    kategori: "Komisi Affiliate" as any,
    jumlahRp: a.komisiRp,
    komoditas: sanitizeText(a.namaProduk, 60) || undefined,
    catatan: sanitizeText(`Komisi ${AFFILIATE_PCT}% ${a.id}: ${a.namaProduk} @ ${a.toko} (lapor ${maskPhone(a.phone)})`, 500),
    dicatatOleh: String(actorPhone || "sistem"),
    waktuCatat: now,
    googleSheetRow: nextSheetRow(cashDb.map((c) => c.googleSheetRow), cashDb.length),
    syncStatus: "synced",
  };
  cashDb.unshift(record);
  saveCashToDisk();
  a.status = "DITERIMA";
  a.kasId = record.id;
  saveAffiliateToDisk();
  bumpDataVersion();
  emitCanonicalEvent({
    source: "wa-chat", entity: "cash", entityId: record.id,
    action: "create", actor: actorPhone,
    payload: { jenis: "MASUK", kategori: "Komisi Affiliate", jumlahRp: a.komisiRp, affiliateId: a.id },
  });
  return { aff: a, kasId: record.id };
}

// FR-04: basis URL publik untuk tautan kartu WA. Urutan: env eksplisit ->
// file status tunnel ops (otomatis ikut URL ngrok aktif) -> host request.
function kartuPublicBase(fallbackHost: string): string {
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
async function buildKartuPdf(f: FarmerRecord): Promise<ArrayBuffer> {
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

// Inisialisasi data storage saat server pertama kali booting
initPersistence();

// Helper to normalize phone numbers for accurate matching (+62, 08, dashes, spaces)
function findAdmin(phone?: string): AdminUser | undefined {
  const norm = normalizePhone(phone);
  if (!norm) return undefined;
  return adminsDb.find((a) => a.aktif && normalizePhone(a.noHp) === norm);
}

// ---- WhatsApp Cloud API outbound (produksi; EWS broadcast) ----
// Token System User permanen dari WHATSAPP_ACCESS_TOKEN. phoneId default =
// nomor bisnis produksi +62 881-0261-39498 (bukan secret, hanya routing id).
const WA_GRAPH_VERSION = "v24.0";
const WA_DEFAULT_PHONE_ID = "1345016292036690";
function waOutboundConfig(): { token: string; phoneId: string } {
  return {
    token: (process.env.WHATSAPP_ACCESS_TOKEN || "").trim(),
    phoneId: (process.env.PHONE_NUMBER_ID || WA_DEFAULT_PHONE_ID).trim(),
  };
}
// ---- Router multi-nomor WA (hemat jatah gratis 1.000 pesan/nomor/bulan) ----
// WA_NUMBERS_JSON = [{"id":"<phone_number_id>","label":"CS-1"}, ...].
// Tanpa env: 1 nomor (PHONE_NUMBER_ID) = perilaku lama. Sticky per user agar
// konteks tidak pindah nomor; chat baru ke nomor yang jatahnya tersisa.
const WA_FREE_QUOTA = 1000;
const WAQUOTA_FILE = path.join(DATA_DIR, "waquota_db.json");
interface WaQuotaStore { usage: Record<string, Record<string, number>>; sticky: Record<string, string> }
let waQuotaCache: WaQuotaStore | null = null;
function waQuota(): WaQuotaStore {
  if (!waQuotaCache) {
    const d = readJsonSafe<unknown>(WAQUOTA_FILE, null, "waquota_db.json");
    waQuotaCache = (d && typeof d === "object" ? d : { usage: {}, sticky: {} }) as WaQuotaStore;
    if (!waQuotaCache.usage) waQuotaCache.usage = {};
    if (!waQuotaCache.sticky) waQuotaCache.sticky = {};
  }
  return waQuotaCache;
}
function waQuotaSave(): void {
  const q = waQuotaCache;
  if (!q) return;
  const months = Object.keys(q.usage).sort();
  while (months.length > 3) delete q.usage[months.shift() as string];
  writeJsonAtomic(WAQUOTA_FILE, q, "waquota_db.json");
  try { mirrorDoc("waquota", "current", q as any).catch(() => {}); } catch {}
}
interface WaNumber { id: string; label: string }
let waNumbersCache: WaNumber[] | null = null;
function waNumbers(): WaNumber[] {
  if (!waNumbersCache) {
    try {
      const raw = JSON.parse(process.env.WA_NUMBERS_JSON || "[]");
      const list = (Array.isArray(raw) ? raw : []).filter((x: any) => x && String(x.id || "").trim());
      if (list.length > 0) {
        waNumbersCache = list.map((x: any, i: number) => ({ id: String(x.id).trim(), label: String(x.label || `WA-${i + 1}`).trim() }));
      }
    } catch { /* abaikan, fallback di bawah */ }
    if (!waNumbersCache) {
      const { phoneId } = waOutboundConfig();
      waNumbersCache = phoneId ? [{ id: phoneId, label: "Utama" }] : [];
    }
  }
  return waNumbersCache;
}
function waUsage(phoneId: string): number {
  return waQuota().usage[waMonth()]?.[phoneId] || 0;
}
function waNoteInbound(userPhone: string, receivingPhoneId: string): void {
  const ids = waNumbers().map((n) => n.id);
  if (!ids.includes(receivingPhoneId)) return;
  const key = normalizePhone(userPhone);
  if (!key) return;
  const q = waQuota();
  if (q.sticky[key] !== receivingPhoneId) {
    q.sticky[key] = receivingPhoneId;
    waQuotaSave();
  }
}
function waPickNumber(userPhone?: string): string {
  const nums = waNumbers();
  if (nums.length === 0) return "";
  const ids = nums.map((n) => n.id);
  if (userPhone) {
    const stick = waQuota().sticky[normalizePhone(userPhone)];
    if (stick && ids.includes(stick)) return stick;
  }
  const withFree = nums.filter((n) => waUsage(n.id) < WA_FREE_QUOTA);
  const pool = withFree.length > 0 ? withFree : nums;
  let best = pool[0];
  for (const n of pool) {
    if (waUsage(n.id) < waUsage(best.id)) best = n;
  }
  if (userPhone && normalizePhone(userPhone)) {
    waQuota().sticky[normalizePhone(userPhone)] = best.id;
    waQuotaSave();
  }
  return best.id;
}
function waCountSend(phoneId: string): void {
  const q = waQuota();
  const m = waMonth();
  q.usage[m] = q.usage[m] || {};
  q.usage[m][phoneId] = (q.usage[m][phoneId] || 0) + 1;
  waQuotaSave();
}
type WaSendResult = { to: string; ok: boolean; messageId?: string; errorCode?: number; error?: string };
async function waPostGraph(path: string, payload: Record<string, unknown>, timeoutMs = 8000): Promise<{ ok: boolean; json: any; status: number }> {
  // Kill-switch terpusat (smoke/CI): tanpa HTTP apa pun, kuota tak tersentuh.
  if (process.env.DISABLE_WA_OUTBOUND === "true") {
    console.log(`[WA out] dimatikan (smoke) -> ${String((payload as any)?.to || "?")}`);
    return { ok: false, json: null, status: 0 };
  }
  const { token } = waOutboundConfig();
  const __via = String((payload as any)?.__via || "");
  const __to = String((payload as any)?.to || "");
  const __ids = waNumbers().map((n) => n.id);
  let phoneId: string;
  if (__via && __ids.includes(__via)) {
    phoneId = __via;
    if (__to) waNoteInbound(__to, __via);
  } else {
    phoneId = waPickNumber(__to || undefined);
    if (!phoneId) phoneId = waOutboundConfig().phoneId || "";
  }
  if (!token || !phoneId) return { ok: false, json: null, status: 0 };
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetch(`https://graph.facebook.com/${WA_GRAPH_VERSION}/${phoneId}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(({ messaging_product: "whatsapp", ...payload, __via: undefined })),
      signal: ctl.signal,
    });
    const json: any = await r.json().catch(() => null);
    if (r.ok) waCountSend(phoneId);
    return { ok: r.ok, json, status: r.status };
  } finally {
    clearTimeout(t);
  }
}
function waResult(to: string, r: { ok: boolean; json: any; status: number }): WaSendResult {
  if (r.status === 0) return { to, ok: false, error: "WHATSAPP_ACCESS_TOKEN belum dikonfigurasi" };
  if (!r.ok) {
    return {
      to, ok: false,
      errorCode: Number(r.json?.error?.code) || undefined,
      error: String(r.json?.error?.message || `HTTP ${r.status}`).slice(0, 200),
    };
  }
  return { to, ok: true, messageId: String(r.json?.messages?.[0]?.id || "") };
}
// Teks biasa: hanya terkirim bila jendela layanan 24 jam penerima terbuka
// (di luar itu Meta menolak 131047 — pakai template).
async function sendWaText(toRaw: string, body: string): Promise<WaSendResult> {
  const to = toWaNumber(toRaw);
  if (!/^62[0-9]{8,13}$/.test(to)) return { to, ok: false, error: "nomor tujuan tidak valid" };
  try {
    const r = await waPostGraph("/messages", {
      to, type: "text", text: { body: String(body).slice(0, 4000), preview_url: false },
    });
    return waResult(to, r);
  } catch (err: any) {
    return { to, ok: false, error: String((err && err.message) || err).slice(0, 200) };
  }
}
// P-vn: audio (balasan VN) — upload dulu lalu kirim by ID (cermin sendWaImage).
async function sendWaAudio(toRaw: string, buf: Buffer, mime: string): Promise<WaSendResult> {
  const to = toWaNumber(toRaw);
  if (!/^62[0-9]{8,13}$/.test(to)) return { to, ok: false, error: "nomor tujuan tidak valid" };
  if (process.env.DISABLE_WA_OUTBOUND === "true") return { to, ok: false, error: "outbound dimatikan (smoke)" };
  try {
    const { token, phoneId } = waOutboundConfig();
    if (!token || !phoneId) return { to, ok: false, error: "WHATSAPP_ACCESS_TOKEN belum dikonfigurasi" };
    const form = new FormData();
    form.append("messaging_product", "whatsapp");
    form.append("file", new Blob([buf as any], { type: mime || "audio/ogg" }), "balasan.ogg");
    const up = await fetch(`https://graph.facebook.com/${WA_GRAPH_VERSION}/${phoneId}/media`, {
      method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form as any, signal: AbortSignal.timeout(20000),
    });
    const uj: any = await up.json().catch(() => null);
    const mid = uj && uj.id ? String(uj.id) : "";
    if (!up.ok || !mid) return { to, ok: false, errorCode: Number(uj?.error?.code) || undefined, error: String(uj?.error?.message || `upload HTTP ${up.status}`).slice(0, 200) };
    const r = await waPostGraph("/messages", { to, type: "audio", audio: { id: mid } });
    return waResult(to, r);
  } catch (err: any) {
    return { to, ok: false, error: String((err && err.message) || err).slice(0, 200) };
  }
}
// Template tersetujui: terkirim kapan pun (inisiasi bisnis). bodyParams = {{1}}, {{2}}, ...
// Template statis (tanpa variabel) = components dihilangkan.
async function sendWaTemplate(toRaw: string, templateName: string, langCode: string, bodyParams: string[]): Promise<WaSendResult> {
  const to = toWaNumber(toRaw);
  if (!/^62[0-9]{8,13}$/.test(to)) return { to, ok: false, error: "nomor tujuan tidak valid" };
  try {
    const tpl: Record<string, unknown> = { name: templateName, language: { code: langCode || "id" } };
    if (bodyParams.length > 0) {
      tpl.components = [{ type: "body", parameters: bodyParams.map((p) => ({ type: "text", text: String(p).slice(0, 1024) })) }];
    }
    const r = await waPostGraph("/messages", { to, type: "template", template: tpl });
    return waResult(to, r);
  } catch (err: any) {
    return { to, ok: false, error: String((err && err.message) || err).slice(0, 200) };
  }
}
// Pembuka jendela 24 jam: template statis (lolos review tanpa variabel).
const WA_OPENER_TEMPLATE = "info_terbaru_taniai";
const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function broadcastWaText(targets: { nama: string; noHp: string }[], body: string): Promise<{
  attempted: number; sent: number; failed: { nama: string; to: string; errorCode?: number; error?: string }[];
}> {
  const out = { attempted: targets.length, sent: 0, failed: [] as { nama: string; to: string; errorCode?: number; error?: string }[] };
  for (const t of targets) {
    const r = await sendWaText(t.noHp, body);
    if (r.ok) {
      out.sent++;
    } else {
      out.failed.push({ nama: t.nama, to: r.to, errorCode: r.errorCode, error: r.error });
    }
    console.log(`[WA bcast] ${r.ok ? "OK" : "GAGAL"} ${t.nama} (${r.to})${r.ok ? "" : " " + (r.errorCode || "") + " " + (r.error || "")}`);
    await sleepMs(400);
  }
  return out;
}
async function broadcastWaTemplate(targets: { nama: string; noHp: string }[], templateName: string, langCode: string, params: string[]): Promise<{
  attempted: number; sent: number; failed: { nama: string; to: string; errorCode?: number; error?: string }[];
}> {
  const out = { attempted: targets.length, sent: 0, failed: [] as { nama: string; to: string; errorCode?: number; error?: string }[] };
  for (const t of targets) {
    const r = await sendWaTemplate(t.noHp, templateName, langCode, params);
    if (r.ok) {
      out.sent++;
    } else {
      out.failed.push({ nama: t.nama, to: r.to, errorCode: r.errorCode, error: r.error });
    }
    console.log(`[WA tpl] ${r.ok ? "OK" : "GAGAL"} ${t.nama} (${r.to})${r.ok ? "" : " " + (r.errorCode || "") + " " + (r.error || "")}`);
    await sleepMs(400);
  }
  return out;
}

// Gambar: upload dulu (POST /PHONE_NUMBER_ID/media multipart -> ID), lalu kirim by ID.
async function sendWaImage(toRaw: string, buf: Buffer, mime: string, caption: string): Promise<WaSendResult> {
  const to = toWaNumber(toRaw);
  if (!/^62[0-9]{8,13}$/.test(to)) return { to, ok: false, error: "nomor tujuan tidak valid" };
  if (process.env.DISABLE_WA_OUTBOUND === "true") return { to, ok: false, error: "outbound dimatikan (smoke)" };
  try {
    const { token, phoneId } = waOutboundConfig();
    if (!token || !phoneId) return { to, ok: false, error: "WHATSAPP_ACCESS_TOKEN belum dikonfigurasi" };
    const form = new FormData();
    form.append("messaging_product", "whatsapp");
    form.append("file", new Blob([buf as any], { type: mime || "image/jpeg" }), "foto.jpg");
    const up = await fetch(`https://graph.facebook.com/${WA_GRAPH_VERSION}/${phoneId}/media`, {
      method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form as any, signal: AbortSignal.timeout(20000),
    });
    const uj: any = await up.json().catch(() => null);
    const mid = uj && uj.id ? String(uj.id) : "";
    if (!up.ok || !mid) return { to, ok: false, errorCode: Number(uj?.error?.code) || undefined, error: String(uj?.error?.message || `upload HTTP ${up.status}`).slice(0, 200) };
    const r = await waPostGraph("/messages", { to, type: "image", image: { id: mid, caption: String(caption || "").slice(0, 1024) } });
    return waResult(to, r);
  } catch (err: any) {
    return { to, ok: false, error: String((err && err.message) || err).slice(0, 200) };
  }
}
// Lokasi: kirim pin Share Location (butuh jendela 24 jam; di luar itu 131047).
async function sendWaLocation(toRaw: string, lat: number, lng: number, name: string, address: string): Promise<WaSendResult> {
  const to = toWaNumber(toRaw);
  if (!/^62[0-9]{8,13}$/.test(to)) return { to, ok: false, error: "nomor tujuan tidak valid" };
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return { to, ok: false, error: "koordinat tidak valid" };
  try {
    const r = await waPostGraph("/messages", { to, type: "location", location: { latitude: lat, longitude: lng, name: String(name || "").slice(0, 1000), address: String(address || "").slice(0, 1000) } });
    return waResult(to, r);
  } catch (err: any) {
    return { to, ok: false, error: String((err && err.message) || err).slice(0, 200) };
  }
}
// Notifikasi order baru ke petani (OFR-047: Annisa->Joji tanpa kabar). Proaktif,
// 1x per (offer, farmer). Dalam jendela 24 jam Meta -> teks bebas; di luar itu
// -> template opener (teks bebas ditolak 131047), detail menyusul saat petani
// chat (digest nudge). DISABLE_WA_OUTBOUND=true: tanpa HTTP, cabang + dedupe
// tetap dihitung agar teruji gate.
async function notifyFarmersNewOrder(o: Offer): Promise<void> {
  if (!o || o.status === "DEAL" || o.status === "BATAL") return;
  const dry = process.env.DISABLE_WA_OUTBOUND === "true";
  const { token } = waOutboundConfig();
  if (!dry && !token) { console.log(`[Notify] ${o.id}: tanpa token, lewati`); return; }
  const sent = new Set(o.notifiedFarmerIds || []);
  let changed = false;
  for (const l of o.lines) {
    if (Number(l.hargaPetaniPerKg) || sent.has(l.farmerId)) continue;
    const f = farmersDb.find((x) => x.id === l.farmerId);
    if (!f || !f.noHp) continue;
    const u = usersDb.find((x) => normalizePhone(x.phone) === normalizePhone(f.noHp));
    if (u && u.status === "BLOCKED") continue;
    const body = `Pesanan baru ${o.id}: buyer butuh ${o.komoditas} ${fmtKg(Number(o.qtyKg) || 0)}${Number(o.budgetPerKg) ? ` (budget ${fmtRp(Number(o.budgetPerKg))}/kg)` : ""}.${o.spesifikasi ? `\nSpek: ${o.spesifikasi}.` : ""}\nStok Anda tercatat ${fmtKg(Number(l.stokKg) || 0)} — balas harga jual, mis. "jual ${o.komoditas} 8000".`;
    const ch = await sendNotifyText(f.noHp, body, `${o.id} -> ${l.farmerId}`);
    if (ch === "none") continue;
    emitCanonicalEvent({ source: "wa-chat", entity: "offer", entityId: o.id, action: "notify", actor: "system", payload: { farmerId: l.farmerId, channel: ch, dry } });
    sent.add(l.farmerId); changed = true;
  }
  if (changed) { o.notifiedFarmerIds = [...sent]; o.updatedAt = new Date().toISOString(); saveOffersToDisk(); }
}

const notifyInflight = new Set<string>();
// Kirim teks proaktif dengan hormat jendela 24 jam Meta (SEJATI: lastWaInboundAt).
// Kembali: "text" | "template" | "none" (diblokir / gagal; dry tetap hitung cabang).
async function sendNotifyText(phoneRaw: string, body: string, tag: string): Promise<"text" | "template" | "none"> {
  const u = usersDb.find((x) => normalizePhone(x.phone) === normalizePhone(phoneRaw));
  if (u && u.status === "BLOCKED") return "none";
  const lastIn = u && u.lastWaInboundAt ? Date.parse(u.lastWaInboundAt) : 0;
  const inWindow = !!lastIn && Date.now() - lastIn < 24 * 3600e3;
  if (process.env.DISABLE_WA_OUTBOUND === "true") {
    console.log(`[Notify:dry] ${tag} -> ${inWindow ? "text" : "template"}`);
    return inWindow ? "text" : "template";
  }
  try {
    if (inWindow) {
      const r = await sendWaText(phoneRaw, body);
      console.log(`[Notify] ${tag} ${r.ok ? "TERKIRIM" : "GAGAL " + (r.error || "")}`);
      return r.ok ? "text" : "none";
    }
    const r = await sendWaTemplate(phoneRaw, WA_OPENER_TEMPLATE, "id", []);
    console.log(`[Notify] ${tag} opener ${r.ok ? "TERKIRIM" : "GAGAL " + (r.error || "")}`);
    return r.ok ? "template" : "none";
  } catch (e: any) {
    console.log(`[Notify] ${tag} EXC ${String((e && e.message) || e).slice(0, 120)}`);
    return "none";
  }
}
// Buyer dikabari saat offer MASUK COCOK atau semua-harga-di-atas-budget.
// Dipanggil fire-and-forget dari evalOffer (hook transisi); in-flight guard
// cegah kirim ganda; flag persisten cegah kirim ulang.
async function notifyBuyerOffer(o: Offer, ev: { cocokKg: number; overLines: OfferLine[]; waitingPrice: number }, kind: "cocok" | "over"): Promise<void> {
  const key = o.id + ":buyer:" + kind;
  if (notifyInflight.has(key)) return;
  if (kind === "cocok" ? o.notifiedBuyerCocok : o.notifiedBuyerOver) return;
  notifyInflight.add(key);
  try {
    const alloc = o.lines.filter((l) => Number(l.alokasiKg) > 0);
    const cheapest = alloc.sort((a, b) => Number(a.hargaPetaniPerKg) - Number(b.hargaPetaniPerKg))[0];
    const fBest = cheapest ? farmersDb.find((x) => x.id === cheapest.farmerId) : undefined;
    const body = kind === "cocok"
      ? `Kabar baik! ${o.id} COCOK: ${o.komoditas} ${fmtKg(ev.cocokKg)} @ ${fmtRp(Number(cheapest?.hargaPetaniPerKg) || 0)}/kg dari ${fBest ? fBest.nama : "petani"}.\nBalas "deal oke" untuk kunci transaksi, atau "batal ${o.id}".`
      : `Info ${o.id}: harga termurah ${fmtRp(Math.min(...ev.overLines.map((l) => Number(l.hargaPetaniPerKg))))}/kg di atas budget ${fmtRp(Number(o.budgetPerKg))}/kg Anda.\nBalas "budget <angka>" untuk menaikkan, atau "batal ${o.id}".`;
    const ch = await sendNotifyText(o.buyerPhone, body, `${o.id} buyer:${kind}`);
    if (ch === "none") return;
    if (kind === "cocok") o.notifiedBuyerCocok = true; else o.notifiedBuyerOver = true;
    o.updatedAt = new Date().toISOString();
    saveOffersToDisk();
    emitCanonicalEvent({ source: "wa-chat", entity: "offer", entityId: o.id, action: "notify", actor: "system", payload: { to: "buyer", kind, channel: ch, dry: process.env.DISABLE_WA_OUTBOUND === "true" } });
  } finally {
    notifyInflight.delete(key);
  }
}
// DEAL terkunci -> kabari kedua belah pihak (petani siapkan barang, buyer terima resi).
async function notifyDealClosed(o: Offer): Promise<void> {
  const key = o.id + ":deal";
  if (notifyInflight.has(key)) return;
  notifyInflight.add(key);
  try {
    const done = new Set(o.notifiedDeal || []);
    const dry = process.env.DISABLE_WA_OUTBOUND === "true";
    for (const l of o.lines) {
      if (!(Number(l.alokasiKg) > 0) || done.has(l.farmerId)) continue;
      const f = farmersDb.find((x) => x.id === l.farmerId);
      if (!f || !f.noHp) continue;
      const ch = await sendNotifyText(f.noHp, `DEAL ${o.id}! Siapkan ${o.komoditas} ${fmtKg(Number(l.alokasiKg))} @ ${fmtRp(Number(l.hargaPetaniPerKg))}/kg untuk buyer. Total Anda terima ${fmtRp(Number(l.alokasiKg) * Number(l.hargaPetaniPerKg))}.`, `${o.id} deal->${l.farmerId}`);
      if (ch === "none") continue;
      done.add(l.farmerId);
      emitCanonicalEvent({ source: "wa-chat", entity: "offer", entityId: o.id, action: "notify", actor: "system", payload: { to: "farmer", phase: "deal", farmerId: l.farmerId, channel: ch, dry } });
    }
    if (!done.has("BUYER")) {
      const total = o.lines.reduce((a, l) => a + (Number(l.alokasiKg) || 0) * Number(o.budgetPerKg || 0), 0);
      const ch = await sendNotifyText(o.buyerPhone, `DEAL ${o.id} terkunci: ${o.komoditas} ${fmtKg(Number(o.qtyKg))}. Total ${fmtRp(total)}. Petani menyiapkan barang — ketik "cek penawaran" untuk status. 📍 Alamat kirim ke mana? Balas alamat lengkap (atau bagikan Share Location).`, `${o.id} deal->buyer`);
      if (ch !== "none") {
        done.add("BUYER");
        emitCanonicalEvent({ source: "wa-chat", entity: "offer", entityId: o.id, action: "notify", actor: "system", payload: { to: "buyer", phase: "deal", channel: ch, dry } });
      }
    }
    o.notifiedDeal = [...done];
    o.updatedAt = new Date().toISOString();
    saveOffersToDisk();
  } finally {
    notifyInflight.delete(key);
  }
}

// Alamat masuk -> fulfil FOTO + minta foto & jadwal ke seller beralokasi.
async function advanceFulfilToFoto(o: Offer): Promise<void> {
  o.fulfil = "FOTO";
  o.updatedAt = new Date().toISOString();
  saveOffersToDisk();
  const dry = process.env.DISABLE_WA_OUTBOUND === "true";
  const targets = o.lines.filter((l) => Number(l.alokasiKg) > 0);
  // F3: kirim paralel (independen per petani), event tetap urut target.
  const jobs: { farmerId: string; p: Promise<"text" | "template" | "none"> }[] = [];
  for (const l of (targets.length > 0 ? targets : o.lines)) {
    const f = farmersDb.find((x) => x.id === l.farmerId);
    if (!f || !f.noHp) continue;
    jobs.push({ farmerId: l.farmerId, p: sendNotifyText(f.noHp, `Pesanan ${o.id} lanjut! Buyer sudah isi alamat. Kirim FOTO barang ${o.komoditas} ${fmtKg(Number(l.alokasiKg) || Number(o.qtyKg))} + jam kirim, mis. "kirim besok jam 9".`, `${o.id} foto-request->${l.farmerId}`).catch(() => "none" as const) });
  }
  const channels = await Promise.all(jobs.map((j) => j.p));
  jobs.forEach((j, i) => {
    const ch = channels[i];
    if (ch === "none") return;
    emitCanonicalEvent({ source: "wa-chat", entity: "offer", entityId: o.id, action: "notify", actor: "system", payload: { to: "farmer", phase: "foto-request", farmerId: j.farmerId, channel: ch, dry } });
  });
}
// Fulfil dibekukan (sengketa/batal tengah jalan): kabari buyer + seller + admin.
async function notifyFulfilFrozen(o: Offer, byPhone: string): Promise<void> {
  const dry = process.env.DISABLE_WA_OUTBOUND === "true";
  const parties: { phone: string; label: string }[] = [{ phone: o.buyerPhone, label: "buyer" }];
  for (const l of o.lines) {
    if (!(Number(l.alokasiKg) > 0)) continue;
    const f = farmersDb.find((x) => x.id === l.farmerId);
    if (f && f.noHp) parties.push({ phone: f.noHp, label: l.farmerId });
  }
  for (const p of parties) {
    const ch = await sendNotifyText(p.phone, `Info ${o.id}: transaksi DIBEKUKAN sementara (sengketa/pembatalan). Admin Hai Tani akan menghubungi kedua pihak. Ketik "cek penawaran" untuk status.`, `${o.id} frozen->${p.label}`);
    if (ch === "none") continue;
    emitCanonicalEvent({ source: "wa-chat", entity: "offer", entityId: o.id, action: "notify", actor: "system", payload: { to: p.label === "buyer" ? "buyer" : "farmer", phase: "frozen", channel: ch, dry } });
  }
  try {
    const admins = (adminsDb as any[]).filter((a) => a && a.aktif !== false).map((a) => a.noHp || a.phone || a.wa).filter(Boolean);
    for (const ap of admins.slice(0, 5)) {
      await sendNotifyText(String(ap), `Sengketa ${o.id} (${o.komoditas}, diminta ${maskPhone(byPhone)}). Cek dashboard untuk mediasi.`, `${o.id} frozen->admin`);
    }
  } catch {}
}

// ---- Fulfil media/lokasi: foto seller dinilai lalu diteruskan ke buyer;
// ShareLoc buyer mengisi alamat kirim, ShareLoc seller diteruskan ke buyer.
// (getUser/touchUser nested di handler chat; versi module-scope di sini.)
function fulfilFindUser(phone: string): UserRecord | undefined {
  const key = normalizePhone(phone);
  if (!key) return undefined;
  return usersDb.find((u) => normalizePhone(u.phone) === key);
}
function fulfilTouchUser(u: UserRecord): void {
  u.updatedAt = new Date().toISOString();
  saveUsersToDisk();
  try { mirrorUser(u).catch(() => {}); } catch {}
}
function pickFulfilFotoOffer(senderPhone: string): Offer | undefined {
  const hit = farmersDb.find((f) => normalizePhone(f.noHp) === normalizePhone(senderPhone));
  if (!hit) return undefined;
  return offersDb
    .filter((o) => o.status === "DEAL" && o.fulfil === "FOTO"
      && o.lines.some((l) => l.farmerId === hit.id && Number(l.alokasiKg) > 0))
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))[0];
}
const JADWAL_HINT_RE = /(kirim|ambil|antar|diambil|diantar|jam|besok|lusa|senin|selasa|rabu|kamis|jumat|sabtu|minggu|\d{1,2}[:.]\d{2})/i;
async function handleFulfilFoto(senderPhone: string, buf: Buffer, mime: string, mediaPath: string, caption: string): Promise<string | null> {
  const o = pickFulfilFotoOffer(senderPhone);
  if (!o) return null;
  const dry = process.env.DISABLE_WA_OUTBOUND === "true";
  if (mediaPath) o.fotoMediaPath = mediaPath;
  const cap = String(caption || "").trim();
  if (cap.length >= 4 && JADWAL_HINT_RE.test(cap)) o.jadwalKirim = sanitizeText(cap, 200);
  let verdict = { cocok: false, alasan: "penilaian gagal, kirim ulang foto yang jelas" };
  try { verdict = await judgeImageForOffer(buf, mime, o); } catch {}
  o.updatedAt = new Date().toISOString();
  saveOffersToDisk();
  if (!verdict.cocok) {
    emitCanonicalEvent({ source: "wa-media", entity: "offer", entityId: o.id, action: "notify", actor: "system", payload: { to: "farmer", phase: "foto-tahan", alasan: verdict.alasan.slice(0, 120), dry } });
    return `📸 Foto ${o.id} DITAHAN: ${verdict.alasan}. Kirim ulang foto ${o.komoditas} yang jelas (terang & fokus).`;
  }
  const sent = dry ? true : (await sendWaImage(o.buyerPhone, buf, mime, `Foto barang ${o.id} dari petani — balas "foto oke" bila setuju.`).catch(() => ({ ok: false } as any))).ok;
  const bU = fulfilFindUser(o.buyerPhone);
  if (bU) { bU.pendingAsk = { kind: "FOTO_OK", offerId: o.id, ts: new Date().toISOString() }; fulfilTouchUser(bU); }
  emitCanonicalEvent({ source: "wa-media", entity: "offer", entityId: o.id, action: "notify", actor: "system", payload: { to: "buyer", phase: "foto-cocok", channel: dry ? "dry" : (sent ? "image" : "none"), dry } });
  const jadNote = o.jadwalKirim ? ` Jadwal "${o.jadwalKirim}" ikut tercatat.` : "";
  return `📸 *Foto ${o.id} LOLOS penilaian* ("${verdict.alasan}") — diteruskan ke buyer.${jadNote}${dry ? " (mode uji: tanpa kirim WA)" : ""}`;
}
async function handleFulfilLocation(senderPhone: string, loc: { latitude: number; longitude: number }, mapsUrl: string, label: string): Promise<string | null> {
  const dry = process.env.DISABLE_WA_OUTBOUND === "true";
  const me = normalizePhone(senderPhone);
  // (a) Buyer isi alamat kirim via ShareLoc saat fulfil ALAMAT.
  const asBuyer = offersDb
    .filter((o) => o.status === "DEAL" && o.fulfil === "ALAMAT" && normalizePhone(o.buyerPhone) === me)
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))[0];
  if (asBuyer) {
    asBuyer.alamatKirim = sanitizeText(`Share Location${label ? ": " + label : ""} ${mapsUrl}`, 500);
    asBuyer.updatedAt = new Date().toISOString();
    saveOffersToDisk();
    const bU = fulfilFindUser(senderPhone);
    if (bU && bU.pendingAsk && bU.pendingAsk.offerId === asBuyer.id) { bU.pendingAsk = undefined; fulfilTouchUser(bU); }
    advanceFulfilToFoto(asBuyer).catch(() => {}); // F3: fire-and-forget (balasan tak butuh hasilnya)
    return `📍 *Lokasi pengiriman ${asBuyer.id} tercatat!*\n${mapsUrl}\n\nPetani kami minta kirim foto barang. Ketik "cek penawaran" untuk progres.`;
  }
  // (b) Seller teruskan titik ke buyer (pengiriman aktif).
  const fhit = farmersDb.find((f) => normalizePhone(f.noHp) === me);
  if (fhit) {
    const asSeller = offersDb
      .filter((o) => o.status === "DEAL" && !!o.fulfil && !["SELESAI", "BATAL", "SENGKETA"].includes(o.fulfil)
        && o.lines.some((l) => l.farmerId === fhit.id && Number(l.alokasiKg) > 0))
      .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))[0];
    if (asSeller) {
      const sent = dry ? true : (await sendWaLocation(asSeller.buyerPhone, loc.latitude, loc.longitude, label || `Lokasi ${fhit.nama}`, mapsUrl).catch(() => ({ ok: false } as any))).ok;
      emitCanonicalEvent({ source: "wa-location", entity: "offer", entityId: asSeller.id, action: "notify", actor: "system", payload: { to: "buyer", phase: "lokasi-forward", channel: dry ? "dry" : (sent ? "location" : "none"), dry } });
      return `📍 Lokasi Anda diteruskan ke buyer ${asSeller.id}.${dry ? " (mode uji: tanpa kirim WA)" : ""}`;
    }
  }
  return null;
}

// Universal Entity Extractor from conversation text / voice note
function extractFarmerFromText(text: string, currentDraft: Partial<FarmerRecord> = {}): {
  extracted: Partial<FarmerRecord>;
  hasMinimumData: boolean;
} {
  const lower = (text || "").toLowerCase();
  const ext: Partial<FarmerRecord> = { ...currentDraft };

  // 1. Nama Petani
  const nameMatch =
    text.match(/(?:nama\s*(?:saya|petani)?\s*(?:adalah|:)?\s*|petani\s+|pak\s+|bu\s+|bapak\s+|ibu\s+)([A-Z][a-z]+(?:[ \t]+[A-Z][a-z]+)*)/i) ||
    text.match(/(?:nama\s*:\s*)([A-Za-z \t]+?)(?:,|\.|\n|$)/i);
  if (nameMatch && nameMatch[1] && nameMatch[1].trim().length > 2) {
    let raw = nameMatch[1].trim().replace(/^(?:bernama|nama)\s+/i, "").replace(/^[:\-,\s]+/, "").trim();
    // Ujaran lisan ("nama lengkap petani Jeremy", "petani yang bernama X"):
    // buang kata pengisi di depan nama sampai titik-tetap.
    for (let i = 0; i < 5; i++) {
      const next = raw.replace(/^(?:lengkap|petani|tani|saya|yang|adalah|ini|itu|tersebut|bernama|nama)\s+/i, "").trim();
      if (next === raw) break;
      raw = next;
    }
    const NAME_STOP = new Set(["komoditas", "luas", "lahan", "lokasi", "desa", "kelurahan", "kecamatan", "kabupaten", "kota", "alamat", "wilayah", "hp", "wa", "telepon", "telp", "no", "varietas", "benih", "bibit", "panen", "ton", "kuintal", "hektar", "hektare", "meter"]);
    const nameWords: string[] = [];
    for (const w of raw.split(/\s+/)) {
      if (NAME_STOP.has(w.toLowerCase().replace(/[^a-z]/g, ""))) break;
      nameWords.push(w);
    }
    raw = nameWords.join(" ").trim();
    if (raw.length > 2 && !["saya", "yang", "petani", "tani", "mitra", "baru", "lahan", "data", "semua", "rekap"].includes(raw.toLowerCase())) {
      const lowerRaw = raw.toLowerCase();
      if (lowerRaw.startsWith("pak ") || lowerRaw.startsWith("bapak ")) {
        const cleanName = raw.replace(/^(?:pak|bapak)\s+/i, "").trim();
        ext.nama = `Pak ${cleanName}`;
      } else if (lowerRaw.startsWith("bu ") || lowerRaw.startsWith("ibu ")) {
        const cleanName = raw.replace(/^(?:bu|ibu)\s+/i, "").trim();
        ext.nama = `Bu ${cleanName}`;
      } else {
        ext.nama = `Pak ${raw}`;
      }
    }
  }

  // 2. Komoditas
  if (lower.includes("cabai") || lower.includes("cabe")) {
    ext.komoditas = lower.includes("keriting") ? "Cabai Merah Keriting" : "Cabai Rawit Merah";
  } else if (lower.includes("bawang")) {
    ext.komoditas = "Bawang Merah";
  } else if (lower.includes("jagung")) {
    ext.komoditas = "Jagung";
  } else if (lower.includes("padi") || lower.includes("beras")) {
    ext.komoditas = "Padi";
  } else if (lower.includes("kedelai")) {
    ext.komoditas = "Kedelai";
  } else if (lower.includes("tomat")) {
    ext.komoditas = "Tomat";
  } else if (lower.includes("kentang")) {
    ext.komoditas = "Kentang";
  } else if (lower.includes("apel")) {
    ext.komoditas = "Apel";
  } else if (lower.includes("melon") || lower.includes("semangka")) {
    ext.komoditas = "Melon";
  } else if (lower.includes("kopi")) {
    ext.komoditas = "Kopi";
  } else if (lower.includes("kakao") || lower.includes("coklat")) {
    ext.komoditas = "Kakao";
  } else if (lower.includes("tebu")) {
    ext.komoditas = "Tebu";
  } else if (lower.includes("kelapa") || lower.includes("kopra")) {
    ext.komoditas = "Kelapa";
  } else if (lower.includes("sagu")) {
    ext.komoditas = "Sagu";
  }
  if (!ext.komoditas) {
    const komMatch = text.match(/komoditas(?:\s+tanaman)?\s*:?\s*([A-Za-z][A-Za-z \t]*?)(?:,|\.|\n|$)/i);
    if (komMatch && komMatch[1]) {
      const cand = komMatch[1].trim().replace(/\s+/g, " ");
      if (cand.length >= 3 && !/^(tanaman|utama|tani|belum|tidak|ada|yang|dan)$/i.test(cand)) {
        ext.komoditas = cand.charAt(0).toUpperCase() + cand.slice(1).toLowerCase();
      }
    }
  }

  // 3. Luas Lahan
  const areaMatch = text.match(/(\d+(?:[.,]\d+)?)\s*(ha|hektar(?:e)?|m2|m²|meter\s*persegi|bahu|ubin|m(?:eter)?s?)\b/i);
  if (areaMatch && areaMatch[1]) {
    const rawNum = areaMatch[1];
    let num: number;
    if (/^\d{1,3}(\.\d{3})+(,\d+)?$/.test(rawNum)) num = parseFloat(rawNum.replace(/\./g, "").replace(",", "."));
    else if (/^\d{1,3}(,\d{3})+(\.\d+)?$/.test(rawNum)) num = parseFloat(rawNum.replace(/,/g, ""));
    else num = parseFloat(rawNum.replace(",", "."));
    const unit = (areaMatch[2] || "").toLowerCase();
    if (/^m/.test(unit)) {
      num = Number((num / 10000).toFixed(2));
    } else if (unit === "bahu") {
      num = Number((num * 0.7).toFixed(2));
    } else if (unit === "ubin") {
      num = Number(((num * 14) / 10000).toFixed(2));
    }
    ext.luasLahan = num;
    ext.luasLahanFormatted = `${num} Ha (${(num * 10000).toLocaleString("id-ID")} m²)`;
  }

  // 4. Nomor HP / WhatsApp
  const phoneMatch = text.match(/(?:\+62|62|08)[0-9\s-]{8,14}/);
  if (phoneMatch) {
    ext.noHp = phoneMatch[0].trim();
  }

  // 5. Lokasi / Alamat / Kabupaten
  const knownCities = [
    "Karawang", "Subang", "Garut", "Kediri", "Brebes", "Magetan", "Indramayu", "Cianjur", "Majalengka",
    "Boyolali", "Ngawi", "Nganjuk", "Banyuwangi", "Malang", "Klaten", "Sragen", "Temanggung", "Wonosobo",
    "Bandung", "Bogor", "Sukabumi", "Cirebon", "Sumedang", "Purwakarta", "Tasikmalaya", "Ciamis", "Kuningan",
    "Batu", "Blitar", "Madiun", "Pasuruan", "Probolinggo", "Jember", "Mojokerto", "Jombang", "Tuban", "Bojonegoro"
  ];
  for (const city of knownCities) {
    if (lower.includes(city.toLowerCase())) {
      ext.kabupaten = city;
      ext.alamat = ext.alamat && !ext.alamat.includes("Sentra Tani") ? ext.alamat : `Desa Binaan, ${city}`;
      break;
    }
  }
  const desaMatch = text.match(/(?:desa|kelurahan|kecamatan)\s+([A-Za-z]+)/i);
  if (desaMatch && desaMatch[1]) {
    ext.alamat = `Desa ${desaMatch[1]}${ext.kabupaten ? `, ${ext.kabupaten}` : ""}`;
  }
  const diMatch = text.match(/(?:\bdi\s+|\blokasi\s+|\bwilayah\s+|\bkabupaten\s+|\bkab\.?\s+)([A-Za-z]+(?:\s+[A-Za-z]+)?)/i);
  if (diMatch && diMatch[1] && !ext.kabupaten) {
    const candidate = diMatch[1].trim().replace(/^(desa|kelurahan|kecamatan)\s+/i, "")
      .split(/\s+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
    if (candidate.length >= 3 && !["sawah", "lahan", "kebun", "desa", "sini", "sana", "dinas", "google", "sheets", "database", "rumah", "ladang", "pasar", "kios", "toko", "kantor", "jalan", "masjid", "komunitas", "kelompok", "indonesia", "tani", "petani"].includes(candidate.toLowerCase())) {
      ext.kabupaten = candidate;
      if (!ext.alamat) ext.alamat = `Desa Binaan, ${candidate}`;
    }
  }

  // 6. Varietas
  const varMatch = text.match(/(?:varietas|benih|bibit)\s+([A-Za-z0-9\s-]+?)(?:,|\.|\n|$)/i);
  // ANTI-KARANGAN: varietas hanya dari ucapan eksplisit ("varietas/benih/bibit X").
  if (varMatch && varMatch[1]) {
    ext.varietas = varMatch[1].trim();
  }

  // 7. Estimasi Panen (bulan eksplisit ATAU relatif "bulan/minggu/tahun depan").
  const months = ["Januari", "Februari", "Maret", "April", "Mei", "Juni", "Juli", "Agustus", "September", "Oktober", "November", "Desember"];
  for (const m of months) {
    if (lower.includes(m.toLowerCase())) {
      const yearMatch = text.match(/202[6-9]/);
      ext.estimasiPanen = `${m} ${yearMatch ? yearMatch[0] : "2026"}`;
      break;
    }
  }
  if (!ext.estimasiPanen) {
    const now = new Date();
    if (/bulan depan/i.test(text)) {
      const d = new Date(now.getFullYear(), now.getMonth() + 1, 1);
      ext.estimasiPanen = `${months[d.getMonth()]} ${d.getFullYear()}`;
    } else if (/bulan ini/i.test(text)) {
      ext.estimasiPanen = `${months[now.getMonth()]} ${now.getFullYear()}`;
    } else if (/minggu depan/i.test(text)) {
      const d = new Date(now.getTime() + 7 * 864e5);
      ext.estimasiPanen = `${months[d.getMonth()]} ${d.getFullYear()}`;
    } else if (/tahun depan/i.test(text)) {
      ext.estimasiPanen = `${now.getFullYear() + 1}`;
    }
  }

  // 8. Estimasi Hasil Ton — ANTI-KARANGAN (aturan user): hanya dari angka
  // eksplisit user ("5 ton"/"50 kuintal"); hitung luas×mult DIHAPUS.
  const tonMatch = text.match(/(\d+(?:[.,]\d+)?)\s*(ton|kuintal|kwintal|kg)\b/i);
  if (tonMatch && tonMatch[1]) {
    let t = parseFloat(tonMatch[1].replace(",", "."));
    const unit = (tonMatch[2] || "").toLowerCase();
    if (unit.startsWith("ku") || unit.startsWith("kw")) t = Number((t / 10).toFixed(1));
    else if (unit === "kg") t = Number((t / 1000).toFixed(2));
    ext.estimasiHasilTon = t;
  }

  // 1b. Nama telanjang susulan: baris pertama 1-3 kata kapital ("Annisa")
  // diterima sebagai nama HANYA bila draf sudah berisi data non-nama dan nama
  // masih kosong. Tanpa syarat draf, sapaan ("Gimana") ikut tersedot.
  if (!ext.nama) {
    const d = currentDraft || {};
    const draftHasNonName = !!(d.komoditas || d.luasLahan || d.kabupaten || d.alamat || d.noHp);
    if (draftHasNonName) {
      const firstLine = String(text || "").split(/\n/)[0].trim();
      const mBare = firstLine.match(/^([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+){0,2})$/);
      if (mBare) {
        const words = mBare[1].toLowerCase().split(/\s+/);
        const BARE_STOP = new Set(["halo", "hai", "hi", "makasih", "terima", "kasih", "tolong", "bantu", "ya", "iya", "tidak", "batal", "udah", "sudah", "belum", "cek", "harga", "pasar", "berapa", "daftar", "tambah", "kirim", "oke", "ok", "siap", "ini", "itu", "ada", "apa", "siapa", "bagaimana", "gimana", "kabar", "baik", "pagi", "siang", "sore", "malam", "cabai", "cabe", "bawang", "jagung", "padi", "beras", "kedelai", "tomat", "kentang", "apel", "melon", "kopi", "kakao", "tebu", "kelapa", "sagu", "desa", "kabupaten", "kota", "lokasi", "alamat", "hektar", "meter"]);
        if (!words.some((w) => BARE_STOP.has(w)) && !/\d/.test(firstLine)) {
          ext.nama = `Pak ${mBare[1].trim()}`;
        }
      }
    }
  }

  const hasMinimumData = !!(ext.nama || ext.komoditas || ext.luasLahan || ext.kabupaten);
  return { extracted: ext, hasMinimumData };
}

// F3: checkFarmerCompleteness pindah ke lib/chat/format.ts

// Generate friendly conversational response asking the user to complete missing fields
// F3: formatIncompleteFarmerPrompt pindah ke lib/chat/format.ts

// D2 dedupe: cari existing by noHp ternormalisasi.
// Kunci = draft.noHp; senderPhone hanya dipakai bila pendaftar BUKAN admin
// (di jalur admin senderPhone = nomor admin, bukan identitas petani).
// Nomor placeholder dan string pendek (< 10 digit) ditolak agar tak meniban.
function findDuplicateFarmerByPhone(
  draft: Partial<FarmerRecord>,
  activeAdmin?: AdminUser,
  senderPhone?: string
): FarmerRecord | undefined {
  const rawKey = draft.noHp || (!activeAdmin ? senderPhone : "") || "";
  const normKey = normalizePhone(rawKey);
  if (normKey.length < 10) return undefined;
  return farmersDb.find((f) => normalizePhone(f.noHp) === normKey);
}
// F3: formatDuplicateAskPrompt pindah ke lib/chat/format.ts
// ---- ShareLoc WA (pesan location Meta Cloud API) ----
// Format Meta: msg.type === "location", koordinat di msg.location.latitude /
// msg.location.longitude (+ msg.location.name / .address opsional).
// Definisi tunggal: validasi + URL Maps + tulis ke draf/record petani.
// Tulis koordinat ShareLoc: petani terdaftar -> update record; tamu/belum
// terdaftar -> simpan ke draf WA agar terbawa saat pendaftaran lengkap.
function applyWaLocationToFarmer(
  senderPhone: string | undefined,
  loc: { latitude: number; longitude: number; name?: string; address?: string },
  source?: string,
): { farmerId?: string; updated: boolean; mapsUrl: string; weak: boolean; label: string } {
  const lat = Number(loc.latitude);
  const lng = Number(loc.longitude);
  const mapsUrl = waLocationMapsUrl(lat, lng);
  const weak = !isIndonesiaCoords(lat, lng);
  const label = [loc.name, loc.address].filter((s) => String(s || "").trim()).join(", ").slice(0, 200);
  const normKey = normalizePhone(senderPhone);
  const hit = normKey.length >= 10
    ? farmersDb.find((f) => normalizePhone(f.noHp) === normKey)
    : undefined;
  if (hit) {
    hit.latitude = Number(lat.toFixed(6));
    hit.longitude = Number(lng.toFixed(6));
    if (label && (!hit.alamat || hit.alamat === "Belum diketahui" || hit.alamat.includes("Sentra Tani"))) {
      hit.alamat = label;
    }
    hit.syncStatus = "synced";
    saveFarmersToDisk();
    bumpDataVersion();
    emitCanonicalEvent({
      source: source || "wa-location", entity: "farmer", entityId: hit.id,
      action: "loc_update", actor: senderPhone,
      payload: { latitude: hit.latitude, longitude: hit.longitude, mapsUrl, label: label || undefined, weak },
    });
    return { farmerId: hit.id, updated: true, mapsUrl, weak, label };
  }
  if (senderPhone) {
    let d = waDrafts.get(senderPhone);
    if (!d || Date.now() - d.updatedAt > WA_DRAFT_TTL_MS) {
      d = { ...blankWaDraft(), updatedAt: 0 };
    }
    d.farmer = {
      ...cleanStoredDraft(d.farmer),
      latitude: Number(lat.toFixed(6)),
      longitude: Number(lng.toFixed(6)),
      ...(label && !d.farmer?.alamat ? { alamat: label } : {}),
    };
    d.updatedAt = Date.now();
    waDrafts.delete(senderPhone);
    waDrafts.set(senderPhone, d);
    while (waDrafts.size > 500) {
      const oldest = waDrafts.keys().next().value;
      if (oldest === undefined) break;
      waDrafts.delete(oldest);
    }
  }
  emitCanonicalEvent({
    source: source || "wa-location", entity: "farmer", entityId: normKey ? `draft-${hashPhone(senderPhone).slice(0, 12)}` : "draft-unknown",
    action: "loc_draft", actor: senderPhone,
    payload: { latitude: Number(lat.toFixed(6)), longitude: Number(lng.toFixed(6)), mapsUrl, label: label || undefined, weak },
  });
  return { farmerId: undefined, updated: false, mapsUrl, weak, label };
}
// Persist complete record into farmersDb
function saveFarmerRecord(
  draft: Partial<FarmerRecord>,
  activeAdmin?: AdminUser,
  senderPhone?: string,
  source?: string,
): FarmerRecord {
  // D2 dedupe: cari existing by noHp ternormalisasi → update-in-place, bukan insert.
  // Kunci = draft.noHp; senderPhone hanya dipakai bila pendaftar BUKAN admin
  // (di jalur admin senderPhone = nomor admin, bukan identitas petani).
  // Nomor placeholder ("+62 812-xxxx-xxxx" → "0812") dan string pendek (< 10 digit)
  // ditolak agar tidak saling meniban.
  {
    const existing = findDuplicateFarmerByPhone(draft, activeAdmin, senderPhone);
    if (existing) {
      existing.nama = draft.nama || existing.nama;
      if (draft.noHp) existing.noHp = draft.noHp;
      existing.alamat = draft.alamat || existing.alamat;
      existing.kabupaten = draft.kabupaten || existing.kabupaten;
      if (draft.luasLahan && Number(draft.luasLahan) > 0) {
        existing.luasLahan = Number(draft.luasLahan);
        existing.luasLahanFormatted = draft.luasLahanFormatted || `${draft.luasLahan} Ha`;
      }
      const prevKomoditas = String(existing.komoditas || "").trim().toLowerCase();
      existing.komoditas = draft.komoditas || existing.komoditas;
      existing.varietas = draft.varietas || existing.varietas;
      existing.estimasiPanen = draft.estimasiPanen || existing.estimasiPanen;
      // ANTI-KARANGAN: tonase update hanya dari angka user; hitung luas×6 DIHAPUS.
      if (draft.estimasiHasilTon && Number(draft.estimasiHasilTon) > 0) {
        existing.estimasiHasilTon = Number(draft.estimasiHasilTon);
      }
      // ShareLoc: koordinat riil dari draf (validasi rentang Meta) menimpa tebakan.
      if (isValidWaCoords((draft as any).latitude, (draft as any).longitude)) {
        existing.latitude = Number(Number((draft as any).latitude).toFixed(6));
        existing.longitude = Number(Number((draft as any).longitude).toFixed(6));
      }
      if (activeAdmin) existing.statusVerifikasi = "Terverifikasi";
      existing.syncStatus = "synced";
      // F2: komoditas BERBEDA -> baris KMD baru; SAMA -> perkaya baris AKTIF.
      {
        const newKom = String(draft.komoditas || "").trim();
        if (newKom && newKom.toLowerCase() !== prevKomoditas) {
          appendCommodity(existing.id, {
            komoditas: newKom, varietas: draft.varietas,
            luasHa: Number(draft.luasLahan) || undefined, estimasiPanen: draft.estimasiPanen,
            estimasiHasilTon: Number(draft.estimasiHasilTon) || undefined,
          }, source);
        } else {
          enrichLatestCommodity(existing.id, {
            varietas: draft.varietas, luasHa: Number(draft.luasLahan) || undefined,
            estimasiPanen: draft.estimasiPanen, estimasiHasilTon: Number(draft.estimasiHasilTon) || undefined,
          }, source);
        }
      }
      saveFarmersToDisk();
      bumpDataVersion();
      emitCanonicalEvent({
        source: source || "wa-chat", entity: "farmer", entityId: existing.id,
        action: "update", actor: senderPhone,
        payload: { nama: existing.nama, komoditas: existing.komoditas, luasLahan: existing.luasLahan, kabupaten: existing.kabupaten, statusVerifikasi: existing.statusVerifikasi },
      });
      return existing;
    }
  }
  const newRecord: FarmerRecord = {
    id: nextId("TANI", farmersDb.map((f) => f.id)),
    timestamp: new Date().toISOString().replace("T", " ").substring(0, 19),
    nama: draft.nama || "Petani Mitra",
    noHp: draft.noHp || senderPhone || "",
    // ANTI-KARANGAN (aturan user): tak-diberi-user = kosong, bukan default palsu.
    alamat: draft.alamat || draft.kabupaten || "Belum diketahui",
    kabupaten: draft.kabupaten || "Belum diketahui",
    luasLahan: Number(draft.luasLahan) || 1.0,
    luasLahanFormatted: draft.luasLahanFormatted || `${draft.luasLahan || 1.0} Ha`,
    komoditas: draft.komoditas || "Padi",
    varietas: draft.varietas || "",
    estimasiPanen: draft.estimasiPanen || "",
    estimasiHasilTon: Number(draft.estimasiHasilTon) || 0,
    statusVerifikasi: activeAdmin ? "Terverifikasi" : "Menunggu Verifikasi",
    catatanAI: activeAdmin
      ? `Didata & divalidasi langsung oleh ${activeAdmin.nama} (${activeAdmin.role}) via WhatsApp pada ${new Date().toLocaleDateString("id-ID")}. Data lengkap tersimpan ke database.`
      : `Tercatat lengkap via WhatsApp Chatbot pada ${new Date().toLocaleDateString("id-ID")}. Data telah divalidasi dan tersimpan ke database.`,
    syncStatus: "synced",
    googleSheetRow: nextSheetRow(
      farmersDb.map((f) => f.googleSheetRow),
      farmersDb.length,
    ),
    // ShareLoc: bawa koordinat riil dari draf bila valid; selain itu kosong
    // (jangan tebak di sini — resolveCoordinates hanya untuk tampilan peta).
    ...(isValidWaCoords((draft as any).latitude, (draft as any).longitude)
      ? {
          latitude: Number(Number((draft as any).latitude).toFixed(6)),
          longitude: Number(Number((draft as any).longitude).toFixed(6)),
        }
      : {}),
  };
  farmersDb.unshift(newRecord);
  saveFarmersToDisk();
  bumpDataVersion();
  emitCanonicalEvent({
    source: source || "wa-chat", entity: "farmer", entityId: newRecord.id,
    action: "create", actor: senderPhone,
    payload: { nama: newRecord.nama, komoditas: newRecord.komoditas, luasLahan: newRecord.luasLahan, kabupaten: newRecord.kabupaten, statusVerifikasi: newRecord.statusVerifikasi },
  });
  appendCommodity(newRecord.id, {
    komoditas: newRecord.komoditas, varietas: newRecord.varietas,
    luasHa: Number(newRecord.luasLahan) || 0, estimasiPanen: newRecord.estimasiPanen,
    estimasiHasilTon: Number(newRecord.estimasiHasilTon) || 0,
  }, source);
  return newRecord;
}

// ============ F2: multi-komoditas append-only ============
// Aturan: komoditas BERBEDA -> baris KMD baru; komoditas SAMA -> perkaya baris
// AKTIF terbaru. Field legacy FarmerRecord.komoditas selalu = KMD AKTIF terbaru.
function latestCommodity(farmerId: string, onlyActive: boolean): FarmerCommodity | undefined {
  for (let i = komoditasDb.length - 1; i >= 0; i--) {
    const k = komoditasDb[i];
    if (k.farmerId !== farmerId) continue;
    if (onlyActive && k.status !== "AKTIF") continue;
    return k;
  }
  return undefined;
}
function appendCommodity(
  farmerId: string,
  d: { komoditas: string; varietas?: string; luasHa?: number; estimasiPanen?: string; estimasiHasilTon?: number; musimTanam?: string },
  source?: string,
): FarmerCommodity {
  const now = new Date().toISOString();
  const rec: FarmerCommodity = {
    id: nextId("KMD", komoditasDb.map((k) => k.id)),
    farmerId,
    komoditas: String(d.komoditas || "").trim(),
    varietas: d.varietas || "",
    luasHa: Number(d.luasHa) || 0,
    estimasiPanen: d.estimasiPanen || "",
    estimasiHasilTon: Number(d.estimasiHasilTon) || 0,
    musimTanam: d.musimTanam || "",
    status: "AKTIF",
    createdAt: now,
    updatedAt: now,
  };
  komoditasDb.push(rec);
  saveKomoditasToDisk();
  emitCanonicalEvent({
    source: source || "wa-chat", entity: "commodity", entityId: rec.id,
    action: "create", actor: "",
    payload: { farmerId, komoditas: rec.komoditas },
  });
  return rec;
}
function enrichLatestCommodity(
  farmerId: string,
  d: { varietas?: string; luasHa?: number; estimasiPanen?: string; estimasiHasilTon?: number; musimTanam?: string },
  source?: string,
): void {
  const lc = latestCommodity(farmerId, true) || latestCommodity(farmerId, false);
  if (!lc) return;
  if (d.varietas) lc.varietas = d.varietas;
  if (Number(d.luasHa) > 0) lc.luasHa = Number(d.luasHa);
  if (d.estimasiPanen) lc.estimasiPanen = d.estimasiPanen;
  if (Number(d.estimasiHasilTon) > 0) lc.estimasiHasilTon = Number(d.estimasiHasilTon);
  if (d.musimTanam) lc.musimTanam = d.musimTanam;
  lc.updatedAt = new Date().toISOString();
  saveKomoditasToDisk();
  emitCanonicalEvent({
    source: source || "wa-chat", entity: "commodity", entityId: lc.id,
    action: "update", actor: "",
    payload: { farmerId, komoditas: lc.komoditas },
  });
}
// Sinkronkan field legacy ke KMD AKTIF terbaru (bila tak ada AKTIF: biarkan).
function syncLegacyCommodityFields(f: FarmerRecord): void {
  const last = latestCommodity(f.id, true);
  if (!last) return;
  f.komoditas = last.komoditas;
  f.varietas = last.varietas || "";
  f.estimasiPanen = last.estimasiPanen || "";
  if (Number(last.estimasiHasilTon) > 0) f.estimasiHasilTon = Number(last.estimasiHasilTon);
  if (Number(last.luasHa) > 0) {
    f.luasLahan = Number(last.luasHa);
    f.luasLahanFormatted = `${last.luasHa} Ha`;
  }
}

// ============ F3: negosiator buyer-petani ============
// Aturan Wawa: harga jual DITANYA dulu ke petani (tak pernah mengacu harga
// pasar); cocok bila <= budget buyer; selisih masuk kas Hai Tani; stok
// dilaporkan jujur apa adanya (kurang -> tawarkan agregasi multi-petani).
// Kandidat jujur: baris KMD AKTIF/PANEN yang namanya cocok + stok siap > 0.
function findStockCandidates(komoditas: string, excludeFarmerId?: string): FarmerCommodity[] {
  return komoditasDb.filter(
    (k) => (k.status === "AKTIF" || k.status === "PANEN")
      && komMatch(k.komoditas, komoditas)
      && Number(k.stokSiapJualTon) > 0
      && (!excludeFarmerId || k.farmerId !== excludeFarmerId),
  );
}
// Alokasi termurah-dulu (maksimalkan selisih untuk kas) + status + spread.
function evalOffer(o: Offer): { cocokKg: number; overLines: OfferLine[]; waitingPrice: number } {
  const beforeEvStatus = o.status; // hook notifikasi buyer di bawah (transisi OPEN->COCOK / over).
  // Status terminal tak pernah dievaluasi ulang (defense in depth): DEAL/BATAL final, kuitansi utuh.
  if (o.status === "DEAL" || o.status === "BATAL") {
    const cocokKg = o.lines.reduce((acc, l) => acc + (Number(l.alokasiKg) || 0), 0);
    const waitingPrice = o.lines.filter((l) => !Number(l.hargaPetaniPerKg)).length;
    return { cocokKg, overLines: [], waitingPrice };
  }
  const need = Number(o.qtyKg) || 0;
  const budget = Number(o.budgetPerKg) || 0;
  const priced = o.lines
    .filter((l) => Number(l.hargaPetaniPerKg) > 0 && l.spekOk !== false)
    .sort((a, b) => Number(a.hargaPetaniPerKg) - Number(b.hargaPetaniPerKg));
  const waitingPrice = o.lines.filter((l) => !Number(l.hargaPetaniPerKg)).length;
  for (const l of o.lines) { l.alokasiKg = 0; l.cocok = false; }
  let cocokKg = 0;
  const overLines: OfferLine[] = [];
  if (budget > 0) {
    let remaining = need;
    for (const l of priced) {
      if (remaining <= 0) break;
      if (Number(l.hargaPetaniPerKg) > budget) { overLines.push(l); continue; }
      // Stok tersedia = snapshot baris dikurangi alokasi offer LAIN yang belum terminal (kunci: komoditasId).
      // DEAL sudah dipotong dari stok live; BATAL diabaikan.
      const dipakaiLain = l.komoditasId ? offersDb.reduce((acc, x) => {
        if (x.id === o.id || (x.status !== "OPEN" && x.status !== "SEBAGIAN" && x.status !== "COCOK")) return acc;
        for (const l2 of x.lines) {
          if (l2.komoditasId === l.komoditasId) acc += Number(l2.alokasiKg) || 0;
        }
        return acc;
      }, 0) : 0;
      const tersedia = Math.max(0, (Number(l.stokKg) || 0) - dipakaiLain);
      const take = Math.min(tersedia, remaining);
      l.alokasiKg = take;
      l.cocok = take > 0;
      cocokKg += take;
      remaining -= take;
    }
    o.status = cocokKg >= need ? "COCOK" : cocokKg > 0 ? "SEBAGIAN" : "OPEN";
    o.spreadTotalRp = priced.reduce(
      (acc, l) => acc + (Number(l.alokasiKg) || 0) * (budget - Number(l.hargaPetaniPerKg)), 0);
  } else {
    o.status = "OPEN";
    o.spreadTotalRp = 0;
  }
  o.updatedAt = new Date().toISOString();
  if (beforeEvStatus !== "COCOK" && o.status === "COCOK" && !o.notifiedBuyerCocok) void notifyBuyerOffer(o, { cocokKg, overLines, waitingPrice }, "cocok").catch(() => {});
  else if (o.status !== "COCOK" && overLines.length > 0 && (beforeEvStatus === "OPEN" || beforeEvStatus === "SEBAGIAN") && !o.notifiedBuyerOver) void notifyBuyerOffer(o, { cocokKg, overLines, waitingPrice }, "over").catch(() => {});
  return { cocokKg, overLines, waitingPrice };
}
function clearOfferAsks(offerId: string): void {
  let changed = false;
  for (const u of usersDb) {
    if (u.pendingAsk && u.pendingAsk.offerId === offerId) {
      u.pendingAsk = undefined;
      u.updatedAt = new Date().toISOString();
      changed = true;
      try { mirrorUser(u).catch(() => {}); } catch {}
    }
  }
  if (changed) saveUsersToDisk();
}
function offerStatusText(o: Offer, viewer: "buyer" | "farmer"): string {
  const budgetTxt = Number(o.budgetPerKg) > 0 ? fmtRp(Number(o.budgetPerKg)) + "/kg" : "belum diisi";
  const head = `🤝 *Penawaran ${o.id}* — *${o.status}*\n` +
    `• Komoditas: *${o.komoditas}* — butuh ${fmtKg(Number(o.qtyKg))}\n` +
    `• Budget buyer: ${budgetTxt}\n` +
    (o.spesifikasi ? `• Spek: ${o.spesifikasi}\n` : "");
  const lines = o.lines.length === 0
    ? "• Petani: (belum ada yang lapor stok)"
    : "• Petani:\n" + o.lines.map((l) => {
      const f = farmersDb.find((x) => x.id === l.farmerId);
      const nm = f ? `${f.nama}${f.kabupaten ? ` (${f.kabupaten})` : ""}` : l.farmerId;
      const harga = Number(l.hargaPetaniPerKg) > 0 ? fmtRp(Number(l.hargaPetaniPerKg)) + "/kg" : "menunggu harga petani";
      const alo = Number(l.alokasiKg) > 0 ? ` → alokasi ${fmtKg(Number(l.alokasiKg))}` : "";
      return `  - ${nm}: siap ${fmtKg(Number(l.stokKg))}, ${harga}${alo}`;
    }).join("\n");
  let tail = "";
  if (o.status === "COCOK" || o.status === "DEAL") {
    const toFarmers = o.lines.reduce((acc, l) => acc + (Number(l.alokasiKg) || 0) * Number(l.hargaPetaniPerKg || 0), 0);
    tail = `\n• Total ke petani: ${fmtRp(toFarmers)} | Komisi Hai Tani: ${fmtRp(Number(o.spreadTotalRp) || 0)}`;
    if (o.status === "DEAL") tail += ` (kas ${o.kasId || "-"})`;
    if (o.status === "DEAL" && o.fulfil) {
      const tahap: Record<string, string> = { ALAMAT: "menunggu alamat buyer", FOTO: "menunggu foto seller", KIRIM: "menunggu jadwal kirim", BAYAR: "menunggu pembayaran", SELESAI: "selesai ✅", SENGKETA: "dibekukan (sengketa)", BATAL: "dibatalkan" };
      tail += `\n• Pengiriman: ${tahap[o.fulfil] || o.fulfil}`;
      if (o.alamatKirim) tail += `\n• Alamat: ${String(o.alamatKirim).slice(0, 120)}`;
      if (o.jadwalKirim) tail += `\n• Jadwal: ${String(o.jadwalKirim).slice(0, 120)}`;
    }
  }
  void viewer;
  return head + lines + tail;
}
// F9: komisi per tier (docs/revenue-streams.md: Tunas 5%, Tumbuh 2%, Panen 0%).
// FREE = tarif Tunas; PAID lawas = tarif Tumbuh. Selisih negosiasi di atas
// komisi tier dikembalikan ke petani via top-up harga (pro-petani).
const TIER_COMMISSION_PCT: Record<string, number> = { FREE: 5, TUNAS: 5, TUMBUH: 2, PANEN: 0, PAID: 2 };
function tierOfPhone(phone: string): string {
  try {
    const key = normalizePhone(phone) || String(phone || "");
    const u = usersDb.find((x) => normalizePhone(x.phone) === key);
    const t = String((u as any)?.tier || "FREE").toUpperCase();
    return TIER_COMMISSION_PCT[t] !== undefined ? t : "FREE";
  } catch {
    return "FREE";
  }
}
// DEAL: komisi (selisih) masuk kas + stok petani berkurang sesuai alokasi.
function finalizeOfferDeal(o: Offer, actorPhone: string): { kasId: string | null; spread: number; tierTxt: string } {
  const budget = Number(o.budgetPerKg) || 0;
  let spread = 0;
  const tierBits: string[] = [];
  for (const l of o.lines) {
    const kg = Number(l.alokasiKg) || 0;
    if (kg <= 0 || budget <= 0) continue;
    const fPrice = Number(l.hargaPetaniPerKg) || 0;
    const lineValue = Math.round(budget * kg);
    const lineSpread = Math.round((budget - fPrice) * kg);
    if (lineSpread <= 0) continue;
    const fr = farmersDb.find((x) => x.id === l.farmerId);
    const tier = tierOfPhone(fr?.noHp || "");
    const pct = TIER_COMMISSION_PCT[tier] ?? 5;
    const take = Math.min(lineSpread, Math.round(lineValue * pct / 100));
    spread += take;
    const back = lineSpread - take;
    if (back > 0) {
      l.hargaPetaniPerKg = Number((fPrice + back / kg).toFixed(2));
    }
    tierBits.push(`${l.farmerId}:${tier} ${pct}%`);
  }
  spread = Math.round(spread);
  o.spreadTotalRp = spread;
  const tierTxt = tierBits.length > 0 ? ` [${tierBits.join(", ")}]` : "";
  let kasId: string | null = null;
  if (spread > 0) {
    const now = new Date().toISOString();
    const record: CashTransaction = {
      id: nextId("KAS", cashDb.map((c) => c.id)),
      farmerId: "",
      tanggal: now.substring(0, 10),
      jenis: "MASUK",
      kategori: "Komisi Negosiasi",
      jumlahRp: spread,
      komoditas: sanitizeText(o.komoditas, 60) || undefined,
      catatan: sanitizeText(
        `Komisi ${o.id}${tierTxt}: buyer ${maskPhone(o.buyerPhone)} <- ${o.lines.filter((l) => Number(l.alokasiKg) > 0).map((l) => l.farmerId).join(", ")}`, 500),
      dicatatOleh: String(actorPhone || "sistem"),
      waktuCatat: now,
      googleSheetRow: nextSheetRow(cashDb.map((c) => c.googleSheetRow), cashDb.length),
      syncStatus: "synced",
    };
    cashDb.unshift(record);
    saveCashToDisk();
    kasId = record.id;
    emitCanonicalEvent({
      source: "wa-chat", entity: "cash", entityId: record.id,
      action: "create", actor: actorPhone,
      payload: { jenis: "MASUK", kategori: "Komisi Negosiasi", jumlahRp: spread, offerId: o.id, tier: tierTxt },
    });
  }
  for (const l of o.lines) {
    const take = Number(l.alokasiKg) || 0;
    if (take <= 0) continue;
    const k = komoditasDb.find((x) => x.id === l.komoditasId);
    if (k) {
      k.stokSiapJualTon = Math.max(0, Number(k.stokSiapJualTon || 0) - take / 1000);
      k.updatedAt = new Date().toISOString();
      emitCanonicalEvent({
        source: "wa-chat", entity: "commodity", entityId: k.id,
        action: "update", actor: actorPhone,
        payload: { farmerId: k.farmerId, komoditas: k.komoditas, stokSiapJualTon: k.stokSiapJualTon },
      });
    }
  }
  saveKomoditasToDisk();
  o.status = "DEAL";
  o.kasId = kasId || undefined;
  o.updatedAt = new Date().toISOString();
  saveOffersToDisk();
  bumpDataVersion();
  emitCanonicalEvent({
    source: "wa-chat", entity: "offer", entityId: o.id,
    action: "deal", actor: actorPhone,
    payload: { komoditas: o.komoditas, qtyKg: o.qtyKg, budgetPerKg: o.budgetPerKg, spreadTotalRp: spread, kasId },
  });
  return { kasId, spread, tierTxt };
}

// ============ F6: session-maximizer (sodoran proaktif 1x/hari) ============
// Memakai sesi 24 jam yang sudah terbuka untuk menanyakan pembaruan harga
// jual petani (hemat biaya template). Hanya sapaan santai; perintah/draf/
// negosiasi tak pernah disodori. Jawaban tercatat ke KMD + diteruskan ke
// penawaran OPEN yang menunggu harga petani yang sama.
const NUDGE_EVERY_MS = 24 * 60 * 60 * 1000;
// Perintah/fungsional: pesan seperti ini JANGAN disodori (v1 konservatif).
const NUDGE_SKIPMSG_RE = /batal|blokir|izinkan|setuju|tidak setuju|daftar|tambah|komoditas|panen selesai|tutup komoditas|butuh|cari|carikan|\bbeli\b|membeli|perlu|nyari|order|pesan|stok|ready|siap|tersedia|harga|jual|tawar|minta|budget|deal|cek penawaran|status penawaran|OFR-|kas\b|catat|terjual|laku|saldo|hpp|rekap|analisis|verifikasi|broadcast|manfaat|benefit|program|hama|penyakit|wereng|ulat|tikus|pupuk|dosis|cuaca|bantuan|help|menu|sama|skip|lewati|stop|berhenti|pengingat|lapor harga|saran|masukan|kritik|usulan|keluhan|komplain|lapor|cari|katalog|sudah beli|tambah produk|hapus produk|komisi|kartu|\d/;
function pickNudgeTarget(farmerId: string): { kmd: FarmerCommodity; text: string } | null {
  const rows = komoditasDb.filter((k) => k.farmerId === farmerId && (k.status === "AKTIF" || k.status === "PANEN"));
  if (rows.length === 0) return null;
  // Paling basi dulu (hargaMintaAt || createdAt) -> rotasi alami antar komoditas.
  const sorted = [...rows].sort((a, b) => String(a.hargaMintaAt || a.createdAt || "").localeCompare(String(b.hargaMintaAt || b.createdAt || "")));
  const kmd = sorted[0];
  const hasPrice = Number(kmd.hargaMintaPerKg) > 0;
  const text = hasPrice
    ? `\n\n💡 *Ngomong-ngomong* — harga jual *${kmd.komoditas}* masih ${fmtRp(Number(kmd.hargaMintaPerKg))}/kg? Balas "sama", angka baru, atau "skip".`
    : `\n\n💡 *Ngomong-ngomong* — harga jual *${kmd.komoditas}* Bapak/Ibu saat ini berapa per kg? Balas angka saja, mis. "8000". (Atau "skip".)`;
  return { kmd, text };
}

// Format success confirmation text
// Aturan jujur: field yang kosong ditampilkan apa adanya ("Belum diisi") —
// TIDAK pernah diisi karangan. Estimasi panen ditanyakan susulan bila kosong.
// F3: formatSuccessFarmerRegistration pindah ke lib/chat/format.ts

// Coordinate resolver based on kabupaten name or general location
function resolveCoordinates(locationStr?: string): { lat: number; lng: number } {
  const loc = (locationStr || "").toLowerCase();
  let baseLat = -6.5716;
  let baseLng = 107.7587;

  if (loc.includes("karawang")) { baseLat = -6.3073; baseLng = 107.3069; }
  else if (loc.includes("subang")) { baseLat = -6.5716; baseLng = 107.7587; }
  else if (loc.includes("indramayu")) { baseLat = -6.3264; baseLng = 108.3200; }
  else if (loc.includes("majalengka")) { baseLat = -6.8361; baseLng = 108.2275; }
  else if (loc.includes("cianjur")) { baseLat = -6.8172; baseLng = 107.1399; }
  else if (loc.includes("bandung") || loc.includes("lembang")) { baseLat = -6.8152; baseLng = 107.6186; }
  else if (loc.includes("garut")) { baseLat = -7.2167; baseLng = 107.9000; }
  else if (loc.includes("tasikmalaya")) { baseLat = -7.3274; baseLng = 108.2207; }
  else if (loc.includes("cirebon")) { baseLat = -6.7320; baseLng = 108.5523; }
  else if (loc.includes("brebes")) { baseLat = -6.8703; baseLng = 109.0435; }
  else if (loc.includes("grobogan") || loc.includes("wirosari")) { baseLat = -7.0863; baseLng = 110.9168; }
  else if (loc.includes("nganjuk")) { baseLat = -7.5810; baseLng = 111.9480; }
  else if (loc.includes("kediri")) { baseLat = -7.8480; baseLng = 112.0178; }
  else if (loc.includes("blitar")) { baseLat = -7.8690; baseLng = 112.1580; }
  else if (loc.includes("sukabumi")) { baseLat = -6.9277; baseLng = 106.9299; }

  const jitterLat = (Math.random() - 0.5) * 0.02;
  const jitterLng = (Math.random() - 0.5) * 0.02;
  return {
    lat: Number((baseLat + jitterLat).toFixed(4)),
    lng: Number((baseLng + jitterLng).toFixed(4)),
  };
}

// F3: isSupplierIntent pindah ke lib/chat/intent.ts

function extractSupplierFromText(
  text: string,
  existing: Partial<SupplierRecord> = {}
): { extracted: Partial<SupplierRecord>; hasMinimumData: boolean } {
  const ext: Partial<SupplierRecord> = { ...existing };
  const lower = (text || "").toLowerCase();

  // 1. Kategori Usaha
  if (lower.includes("pupuk") || lower.includes("saprodi") || lower.includes("obat") || lower.includes("pestisida")) {
    ext.kategori = "Pupuk & Saprodi";
  } else if (lower.includes("bibit") || lower.includes("benih") || lower.includes("semai")) {
    ext.kategori = "Bibit & Benih";
  } else if (lower.includes("alsintan") || lower.includes("traktor") || lower.includes("sprayer") || lower.includes("mesin")) {
    ext.kategori = "Alat & Mesin Pertanian (Alsintan)";
  } else if (lower.includes("pengepul") || lower.includes("offtaker") || lower.includes("tengkulak") || lower.includes("tampung") || lower.includes("serap") || lower.includes("giling") || lower.includes("beras")) {
    ext.kategori = "Buyer & Offtaker";
  } else if (lower.includes("koperasi") || lower.includes("poktan") || lower.includes("gapoktan")) {
    ext.kategori = "Koperasi Tani";
  }

  // 2. Nama Toko/Kios/Supplier
  const nameMatch = text.match(/(?:kios|toko|supplier|ud|pt|cv|koperasi)\s+([A-Za-z0-9\s&]+?)(?:,|di|\.|\n|$)/i);
  if (nameMatch && nameMatch[1]) {
    const raw = nameMatch[0].trim();
    if (raw.length >= 4) {
      ext.nama = raw;
    }
  }

  // 3. Kontak / Nomor HP / WhatsApp
  const phoneMatch = text.match(/(?:\+?62|08)[0-9\s-]{8,15}/);
  if (phoneMatch) {
    ext.kontak = phoneMatch[0].replace(/\s+/g, " ").trim();
  }

  // 4. Kabupaten / Wilayah
  const districts = [
    "Subang", "Karawang", "Indramayu", "Majalengka", "Cianjur",
    "Bandung Barat", "Bandung", "Lembang", "Garut", "Brebes",
    "Grobogan", "Nganjuk", "Kediri", "Blitar", "Cirebon", "Sukabumi"
  ];
  for (const d of districts) {
    if (lower.includes(d.toLowerCase())) {
      ext.kabupaten = `${d}, Jawa Barat`;
      if (d === "Brebes" || d === "Grobogan") ext.kabupaten = `${d}, Jawa Tengah`;
      if (d === "Nganjuk" || d === "Kediri" || d === "Blitar") ext.kabupaten = `${d}, Jawa Timur`;
      break;
    }
  }

  // 5. Alamat / Jalan
  const jlMatch = text.match(/(?:jl|jalan|desa|kec|kecamatan|blok)\s+([A-Za-z0-9\s,.-]+?)(?:,|\.|\n|$)/i);
  if (jlMatch && jlMatch[0]) {
    ext.alamat = jlMatch[0].trim();
  }

  // 6. Produk Unggulan
  const prodMatch = text.match(/(?:produk|jual|sedia|stok|komoditas)\s*:\s*([A-Za-z0-9\s,.-]+?)(?:\.|\n|$)/i);
  if (prodMatch && prodMatch[1]) {
    ext.produkUnggulan = prodMatch[1].split(",").map((s) => s.trim()).filter(Boolean);
  }

  // 7. Stok
  const stokMatch = text.match(/(?:stok|kapasitas|ready)\s*:\s*([A-Za-z0-9\s,.-]+?)(?:\.|\n|$)/i);
  if (stokMatch && stokMatch[1]) {
    ext.stokTersedia = stokMatch[1].trim();
  }

  const hasMinimumData = !!(ext.nama || ext.kategori || ext.kabupaten || ext.kontak);
  return { extracted: ext, hasMinimumData };
}

// F3: checkSupplierCompleteness pindah ke lib/chat/format.ts

function saveSupplierRecord(
  draft: Partial<SupplierRecord>,
  activeAdmin?: AdminUser,
  senderPhone?: string,
  source?: string,
): SupplierRecord {
  const newId = nextId("SUP", suppliersDb.map((s) => s.id));
  const now = new Date();
  const timestamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;

  const coords = resolveCoordinates(draft.kabupaten || draft.alamat || "Subang");

  const newRecord: SupplierRecord = {
    id: newId,
    nama: draft.nama || "Supplier Saprodi Pertanian",
    kategori: (draft.kategori as any) || "Pupuk & Saprodi",
    kontak: draft.kontak || senderPhone || "+62 812-xxxx-xxxx",
    alamat: draft.alamat || draft.kabupaten || "Pusat Distribusi Pertanian",
    kabupaten: draft.kabupaten || "Subang, Jawa Barat",
    latitude: draft.latitude && !isNaN(Number(draft.latitude)) ? Number(draft.latitude) : coords.lat,
    longitude: draft.longitude && !isNaN(Number(draft.longitude)) ? Number(draft.longitude) : coords.lng,
    statusKemitraan: (draft.statusKemitraan as any) || (activeAdmin ? "Terverifikasi Dinas" : "Mitra Aktif"),
    produkUnggulan:
      Array.isArray(draft.produkUnggulan) && draft.produkUnggulan.length > 0
        ? draft.produkUnggulan
        : ["Pupuk & Saprodi Pertanian"],
    stokTersedia: draft.stokTersedia || "Tersedia",
    radiusLayananKm: Number(draft.radiusLayananKm) || 25,
    jamBuka: draft.jamBuka || "Senin - Sabtu: 08.00 - 17.00 WIB",
    petaniBinaanCount: Number(draft.petaniBinaanCount) || 12,
    catatan:
      draft.catatan ||
      (activeAdmin
        ? `Didata langsung via WhatsApp oleh Admin ${activeAdmin.nama} (${activeAdmin.role} - ${activeAdmin.instansi}) pada ${now.toLocaleDateString("id-ID")}.`
        : `Didaftarkan via WhatsApp Chatbot pada ${now.toLocaleDateString("id-ID")}.`),
    googleSheetRow: nextSheetRow(
      suppliersDb.map((s) => s.googleSheetRow),
      suppliersDb.length,
    ),
    timestamp,
    syncStatus: "synced",
  };

  suppliersDb.unshift(newRecord);
  saveSuppliersToDisk();
  bumpDataVersion();
  emitCanonicalEvent({
    source: source || "wa-chat", entity: "supplier", entityId: newRecord.id,
    action: "create", actor: senderPhone,
    payload: { nama: newRecord.nama, kategori: newRecord.kategori, kabupaten: newRecord.kabupaten, statusKemitraan: newRecord.statusKemitraan },
  });
  return newRecord;
}

// F3: formatSuccessSupplierRegistration/formatIncompleteSupplierPrompt pindah ke lib/chat/format.ts

// Smart Dynamic Fallback Generator for Admin queries if AI is busy/offline
function generateSmartAdminFallback(
  message: string,
  activeAdmin: AdminUser,
  farmers: FarmerRecord[],
  commodities: MarketCommodity[],
  currentDraft: Partial<FarmerRecord> = {}
) {
  const lower = (message || "").toLowerCase();
  const totalLuas = farmers.reduce((acc, f) => acc + (f.luasLahan || 0), 0).toFixed(1);
  const totalPanen = farmers.reduce((acc, f) => acc + (f.estimasiHasilTon || 0), 0).toFixed(1);
  const unverified = farmers.filter((f) => f.statusVerifikasi !== "Terverifikasi");

  // 0. Admin adding or registering a farmer directly via WhatsApp
  const isAddRequest =
    lower.includes("tambah") ||
    lower.includes("daftarkan") ||
    lower.includes("daftar") ||
    lower.includes("input") ||
    lower.includes("masukkan") ||
    lower.includes("catat") ||
    lower.includes("simpan");

  // P1-8: frasa pasif/tanya ("apakah petani sudah terdaftar?") BUKAN aksi daftar.
  if (!/terdaftar|pendaftaran|daftar sebagai|daftar harga|apakah|bagaimana|berapa/.test(lower) && (isAddRequest || (lower.includes("petani") && (lower.includes("lahan") || lower.includes("pak ") || lower.includes("bu "))))) {
    const { extracted: ext } = extractFarmerFromText(message, currentDraft || {});
    const merged = { ...(currentDraft || {}), ...ext };
    const check = checkFarmerCompleteness(merged);

    // If incomplete, DO NOT save to database yet! Ask for missing fields.
    if (!check.isComplete) {
      const incomplete = formatIncompleteFarmerPrompt(merged, activeAdmin.nama, true);
      if (!merged.noHp) incomplete.reply += "\n\n➕ *Admin: cantumkan juga No HP/WA petani* (misal: 0812xxxxxxx).";
      return {
        ...incomplete,
        isAdminAction: true,
      };
    }

    // Only save when data is complete (+ nomor petani wajib untuk pendaftaran admin)
    if (!merged.noHp) {
      const incompleteNoHp = formatIncompleteFarmerPrompt(merged, activeAdmin.nama, true);
      incompleteNoHp.reply += "\n\n➕ *Admin: cantumkan juga No HP/WA petani* (misal: 0812xxxxxxx).";
      return { ...incompleteNoHp, isAdminAction: true };
    }
    // Gerbang duplikat: nomor sama -> tanya Ya/Tidak (aturan user).
    const dupAdmFb = findDuplicateFarmerByPhone(merged, activeAdmin, activeAdmin.noHp);
    if (dupAdmFb) {
      return {
        reply: formatDuplicateAskPrompt(dupAdmFb, merged),
        extracted: { ...merged, _pendingUpdate: dupAdmFb.id },
        isComplete: false,
        isAdminAction: true,
        quickReplies: ["Ya, update", "Tidak"],
      };
    }
    const newRecord = saveFarmerRecord(merged, activeAdmin, activeAdmin.noHp);
    return {
      reply: formatSuccessFarmerRegistration(newRecord, activeAdmin),
      extracted: newRecord,
      isComplete: true,
      isAdminAction: true,
      savedRecord: newRecord,
      quickReplies: ["📊 Rekap Semua Petani", "📥 Buka Google Sheets", "🌾 Tambah Petani Lainnya"],
    };
  }

  // 1. Unverified / verifikasi inquiry
  if (lower.includes("belum") || lower.includes("verifikasi") || lower.includes("unverified")) {
    const list = unverified
      .map(
        (f, i) =>
          `${i + 1}. *${f.nama}* (${f.noHp})\n   📍 ${f.kabupaten || f.alamat} | Lahan: *${f.luasLahan} Ha* (${f.komoditas})\n   🗓️ Proyeksi Panen: ${f.estimasiPanen} (~${f.estimasiHasilTon} Ton)\n   ⚠️ Catatan: ${f.catatanAI || "Menunggu validasi polygon lahan oleh PPL."}`
      )
      .join("\n\n");

    return {
      reply: `🎖️ *Laporan Validasi Petani untuk Admin ${activeAdmin.nama}:*\n\nSaat ini terdapat *${unverified.length} data petani* berstatus *Menunggu Verifikasi* dari total ${farmers.length} petani mitra terdaftar:\n\n${list || "✅ Seluruh data petani saat ini telah berstatus Terverifikasi."}\n\n💡 *Rekomendasi Tindakan PPL:*\n1. Koordinasikan dengan petugas penyuluh di wilayah bersangkutan untuk ground-check batas lahan.\n2. Lakukan validasi nomor rekening kelompok tani untuk penyaluran bantuan sarana produksi.`,
      extracted: {},
      isComplete: false,
      isAdminAction: true,
      quickReplies: ["🌾 Data Petani Padi", "🌶️ Data Petani Cabai", "📥 Siapkan Ekspor Data Sheets", "📊 Rekap Statistik Lengkap"],
    };
  }

  // 2. Broadcast / Draf Pesan WA
  if (
    lower.includes("draf") ||
    lower.includes("broadcast") ||
    lower.includes("pesan") ||
    lower.includes("blast") ||
    lower.includes("umumkan")
  ) {
    return {
      reply: `🎖️ *Draf Pesan WhatsApp Resmi Disiapkan untuk Admin ${activeAdmin.nama}*\n*(Siap Salin & Kirim ke Grup Kelompok Tani / Petugas PPL)*:\n\n━━━━━━━━━━━━━━━━━━━━\n🌾 *PEMBERITAHUAN RESMI DINAS PERTANIAN & KETAHANAN PANGAN*\n\nKepada Yth. Seluruh Ketua Kelompok Tani & Petani Mitra,\n\nMenindaklanjuti pemantauan data agroklimat dan dinamika pasokan panen bulan ${new Date().toLocaleDateString("id-ID", { month: "long", year: "numeric" })}, kami menghimbau:\n\n1. *Optimalisasi Jadwal Panen:* Segera koordinasikan waktu panen dengan petugas PPL desa masing-masing untuk kelancaran logistik dan penyerapan hasil panen.\n2. *Kewaspadaan Hama & Cuaca:* Waspadai serangan hama pasca-hujan dan pastikan saluran drainase lahan tetap bersih.\n3. *Pembaruan Data Lahan:* Petani yang belum melengkapi data pendaftaran Google Sheets agar segera melapor melalui layanan WhatsApp Kang Tani AI.\n\nDemikian himbauan ini kami sampaikan demi menjaga stabilitas pasokan dan kesejahteraan bersama.\n\n*Hormat kami,*\n*${activeAdmin.nama}*\n_${activeAdmin.role} - ${activeAdmin.instansi}_\n━━━━━━━━━━━━━━━━━━━━`,
      extracted: {},
      isComplete: false,
      isAdminAction: true,
      quickReplies: ["⚠️ Cek Belum Verifikasi", "📊 Rekap Semua Petani", "🌶️ Analisis Harga Cabai", "📥 Ekspor Sheets"],
    };
  }

  // 3. Price anomaly / Pasar inquiry
  if (lower.includes("harga") || lower.includes("anomali") || lower.includes("pasar") || lower.includes("inflasi")) {
    const anomalyList = commodities
      .filter((c) => c.statusAnomali !== "NORMAL")
      .map(
        (c) =>
          `• *${c.nama}*: Rp ${c.hargaSekarang.toLocaleString("id-ID")}/kg (${c.perubahanPersen > 0 ? "+" : ""}${c.perubahanPersen}% | Status: *${c.statusAnomali}*)\n  📝 _${c.pesanAnomali || c.rekomendasiPetani}_`
      )
      .join("\n\n");

    return {
      reply: `🎖️ *Analisis Intelijen Pasar & Anomali Pangan*\n*Disiapkan untuk: ${activeAdmin.nama}*\n\nBerikut komoditas yang terdeteksi mengalami deviasi harga signifikan per ${new Date().toLocaleDateString("id-ID")}:\n\n${anomalyList}\n\n💡 *Rekomendasi Taktis Dinas:*\n1. *Intervensi Pasar Cabai:* Gelar Operasi Pasar Murah mandiri di sentra konsumen dan pasok langsung dari panen Kediri/Garut.\n2. *Subsidi Ongkos Angkut:* Manfaatkan dana BTT (Belanja Tidak Terduga) untuk subsidi logistik armada truk dari sentra surplus ke daerah defisit.\n3. *Fasilitasi Cold Storage:* Tampung kelebihan pasokan sementara di CAS (Controlled Atmosphere Storage).`,
      extracted: {},
      isComplete: false,
      isAdminAction: true,
      quickReplies: ["🌶️ Detail Petani Cabai", "🧅 Detail Petani Bawang", "📊 Rekap Semua Petani", "📥 Ekspor Sheets"],
    };
  }

  // 4. Commodity filtering (e.g. padi, cabai, bawang, jagung)
  if (lower.includes("padi") || lower.includes("cabai") || lower.includes("bawang") || lower.includes("jagung")) {
    const keyword = lower.includes("cabai")
      ? "cabai"
      : lower.includes("bawang")
      ? "bawang"
      : lower.includes("jagung")
      ? "jagung"
      : "padi";

    const filtered = farmers.filter(
      (f) => f.komoditas.toLowerCase().includes(keyword) || (f.varietas || "").toLowerCase().includes(keyword)
    );
    const cLuas = filtered.reduce((acc, f) => acc + (f.luasLahan || 0), 0).toFixed(1);
    const cPanen = filtered.reduce((acc, f) => acc + (f.estimasiHasilTon || 0), 0).toFixed(1);

    const list = filtered
      .slice(0, 5)
      .map(
        (f, i) =>
          `${i + 1}. *${f.nama}* (${f.noHp})\n   📍 ${f.kabupaten || f.alamat}\n   🌾 Varietas: ${f.varietas || "—"} | Lahan: *${f.luasLahan} Ha*\n   🗓️ Estimasi Panen: ${f.estimasiPanen} (~*${f.estimasiHasilTon} Ton*) [${f.statusVerifikasi}]`
      )
      .join("\n\n");

    return {
      reply: `🎖️ *Analisis Komoditas ${keyword.toUpperCase()} untuk Admin ${activeAdmin.nama}:*\n\n📊 *Ringkasan Agregat:*\n• Jumlah Petani Terdaftar: *${filtered.length} Petani*\n• Total Luas Lahan: *${cLuas} Hektar*\n• Estimasi Total Produksi: *${cPanen} Ton*\n\n📋 *Daftar Petani Terdata:*\n${list}\n\n💡 Seluruh data telah tercatat di Google Sheets real-time dan siap dianalisis data science.`,
      extracted: {},
      isComplete: false,
      isAdminAction: true,
      quickReplies: [
        `📥 Ekspor Data ${keyword.toUpperCase()}`,
        "📊 Rekap Semua Komoditas",
        "⚠️ Cek Belum Verifikasi",
        "📈 Analisis Harga Pasar",
      ],
    };
  }

  // 5. Export / Download
  if (
    lower.includes("ekspor") ||
    lower.includes("download") ||
    lower.includes("unduh") ||
    lower.includes("link") ||
    lower.includes("csv")
  ) {
    return {
      reply: `📥 *Akses Data Google Sheets & Ekspor CSV Siap!*\n\nBpk/Ibu ${activeAdmin.nama}, berikut tautan resmi penarikan database:\n\n• *Format CSV Master:* [/api/sheets/export.csv](/api/sheets/export.csv)\n• *Live Spreadsheet View:* [/api/sheets/live-view](/api/sheets/live-view)\n• *Total Record:* ${farmers.length} data petani mitra terdaftar\n• *Integritas Sinkronisasi:* 100% Synced ke Google Sheets Cloud\n\nFile CSV dapat langsung dibuka di Microsoft Excel, Google Sheets, atau diimpor ke Jupyter Notebook/Pandas untuk pemodelan data science.`,
      extracted: {},
      isComplete: false,
      isAdminAction: true,
      quickReplies: ["📊 Rekap Semua Petani", "🌾 Data Panen Padi", "🌶️ Data Petani Cabai"],
    };
  }

  // 5b. Google Drive & Sheets API Key Status & Security
  if (
    lower.includes("api key") ||
    lower.includes("drive") ||
    lower.includes("kunci api") ||
    lower.includes("keamanan") ||
    lower.includes("token")
  ) {
    const rawKey = process.env.GOOGLE_DRIVE_SHEETS_API_KEY;
    const isReady = !!rawKey && rawKey.length > 5;
    const masked = isReady
      ? `${rawKey!.slice(0, 4)}••••••••••••••••••••${rawKey!.slice(-4)}`
      : "Belum Dikonfigurasi";

    return {
      reply: `🔐 *Keamanan & Status Kredensial Google Drive / Sheets API*\n\nBpk/Ibu ${activeAdmin.nama}, kredensial API telah *diamankan di backend server*:\n\n• *Status Kunci:* ${isReady ? "🟢 TERPASANG & AKTIF" : "🔴 BELUM AKTIF"}\n• *Kunci Terproteksi:* \`${masked}\`\n• *Tingkat Keamanan:* *Server-Side Isolated Environment* (kunci tidak pernah dibagikan ke browser publik)\n• *Otoritas:* Read & Write Sinkronisasi Google Sheets / Drive Cloud\n• *Jumlah Data Tersinkronisasi:* *${farmers.length} Petani* (${totalPanen} Ton Proyeksi)\n\nAgent TaniAI siap mengeksekusi integrasi dan pembaruan data secara langsung dengan otorisasi kredensial ini.`,
      extracted: {},
      isComplete: false,
      isAdminAction: true,
      quickReplies: ["📥 Buka Live Sheets", "🌾 Rekap Semua Petani", "📊 Analisis Klaster Padi"],
    };
  }

  // 6. Default Executive Summary / Rekap
  const komoditasSummary = farmers.reduce((acc: any, f) => {
    acc[f.komoditas] = (acc[f.komoditas] || 0) + 1;
    return acc;
  }, {});
  const komoditasText = Object.entries(komoditasSummary)
    .map(([k, count]) => `• ${k}: *${count} Petani*`)
    .join("\n");

  return {
    reply: `🎖️ *Halo Bpk/Ibu ${activeAdmin.nama}!* \n*(Otoritas: ${activeAdmin.role} - ${activeAdmin.instansi})*\n\nBerikut ringkasan eksekutif database pertanian per ${new Date().toLocaleDateString("id-ID")}:\n\n📊 *Indikator Utama:* \n• Total Petani Terdata: *${farmers.length} Petani*\n• Total Luas Lahan: *${totalLuas} Hektar*\n• Proyeksi Total Panen: *${totalPanen} Ton*\n• Terverifikasi: *${farmers.length - unverified.length} Petani* (${unverified.length} menunggu verifikasi)\n\n🌾 *Komoditas Terdaftar:*\n${komoditasText}\n\nSilakan instruksikan analisis spesifik yang ingin Bpk/Ibu lakukan, seperti: *"analisis panen cabai"*, *"draf broadcast hama"*, *"tampilkan yang belum verifikasi"*, atau *"rekomendasi stabilisasi harga"*.`,
    extracted: {},
    isComplete: false,
    isAdminAction: true,
    quickReplies: ["📊 Analisis Klaster Padi", "🌶️ Rekomendasi Harga Cabai", "📢 Buat Draf Broadcast WA", "⚠️ Cek Belum Verifikasi", "📥 Ekspor CSV Sheets"],
  };
}

// 9Router AI Gateway Configuration & Discovery
function getNineRouterConfig() {
  let url = process.env.NINEROUTER_URL?.trim() || "";
  const key = process.env.NINEROUTER_KEY?.trim() || "";
  let model = process.env.NINEROUTER_MODEL?.trim() || "gpt-4.1";

  url = url.replace(/\/+$/, "");
  if (url.endsWith("/v1")) {
    url = url.slice(0, -3);
  }

  // Handle incompatible model aliases
  if (model === "combo1" || model.includes("openai/")) {
    model = "gpt-4.1";
  }

  const isConfigured = Boolean(url && url.length > 5);
  return {
    url,
    key,
    model,
    isConfigured,
  };
}

async function checkNineRouterHealth(): Promise<{ ok: boolean; latencyMs?: number; message?: string }> {
  const cfg = getNineRouterConfig();
  if (!cfg.isConfigured) {
    return { ok: false, message: "NINEROUTER_URL belum dikonfigurasi di environment." };
  }
  const startTime = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  try {
    const headers: Record<string, string> = {};
    if (cfg.key) headers["Authorization"] = `Bearer ${cfg.key}`;

    const res = await fetch(`${cfg.url}/api/health`, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    const latency = Date.now() - startTime;
    if (res.ok) {
      return { ok: true, latencyMs: latency, message: "Terhubung ke 9Router Gateway" };
    }
    // Probe models endpoint if health endpoint is 404
    const probeRes = await fetch(`${cfg.url}/v1/models`, { headers, signal: controller.signal });
    if (probeRes.ok) {
      return { ok: true, latencyMs: Date.now() - startTime, message: "Terhubung ke 9Router (/v1/models aktif)" };
    }
    return { ok: false, latencyMs: latency, message: `9Router status: ${res.status}` };
  } catch (err: any) {
    return { ok: false, message: err?.message || "Gagal menghubungi 9Router gateway" };
  } finally {
    clearTimeout(timeout);
  }
}

// ==========================================
// COST & TOKEN OPTIMIZATION ENGINE (3 PILLARS)
// 1. Kirim Hanya Yang Dibutuhkan: Ringkasan Terlebih Dahulu & Targeted Retrieval
// 2. Batasi Jawaban AI: Max Output Tokens & Instant Cancellation (AbortSignal)
// 3. Gunakan Kembali Hasil: Smart Query Cache & Report Reuse
// ==========================================

interface AICacheEntry {
  reply: string;
  quickReplies?: string[];
  extracted?: any;
  isAdminAction?: boolean;
  timestamp: number;
  dataVersion: number;
  provider: "cache";
}

const aiResponseCache = new Map<string, AICacheEntry>();
let currentDataVersion = 1;
let totalTokensSavedEstimate = 0;
let totalCacheHits = 0;

// Mutu cache: jangan simpan balasan stub/terpotong (pendek atau berakhir
// ":" / "…" / "...") agar racun tak disajikan berulang (kasus 26a, 31 Okt 2026).
// F3: isCacheWorthyReply pindah ke lib/chat/intent.ts
function bumpDataVersion() {
  currentDataVersion++;
  // ponytail: clear ganti LRU saat cache besar.
  if (aiResponseCache.size > 200) for (const k of aiResponseCache.keys()) { aiResponseCache.delete(k); if (aiResponseCache.size <= 150) break; }
}

// F3: getNormalizedCacheKey/isQuerySafeToCache pindah ke lib/chat/intent.ts

// LLM kadang membungkus ganda ("reply": "{...}") atau terpotong di tengah JSON.
// Kembalikan teks balasan bersih; input non-JSON dikembalikan apa adanya.
// Kupas pagar kode markdown (```json ... ```) dari keluaran LLM agar parser
// JSON + unwrapNestedReply (termasuk JSON terpotong) bisa bekerja.
// F3: stripCodeFences pindah ke lib/util.ts
function unwrapNestedReply(text: string): string {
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

// Fast-path smalltalk 0ms (tanpa LLM/Laya): salam, identitas, makasih, bantuan.
// Pola dijangkar + batas panjang agar tak membajak intent fungsional (ERP,
// daftar, analitik). "oke/makasih" mengalah bila ada draf terbuka (konfirmasi).
function handleFastSmalltalk(
  message: string, isAdmin: boolean, activeAdmin: AdminUser | undefined,
  effPhone: string | undefined, hasOpenDraft: boolean
): { reply: string; quickReplies: string[]; extracted: {}; isComplete: boolean; isAdminAction: boolean } | null {
  const clean = String(message || "").trim().toLowerCase();
  if (!clean || clean.length > 40) return null;
  const bare = (re: RegExp) => re.test(clean);
  // Salam — admin: ringkasan eksekutif yang sama via fallback deterministik.
  if (bare(/^(halo+|hallo+|hai+|hi+|hei+|pagi+|siang|sore|malam|selamat (pagi|siang|sore|malam)|assalamu'?alaikum|punten|sampurasun|permisi)[?!.\s]*$/)) {
    if (isAdmin && activeAdmin) {
      const fb: any = generateSmartAdminFallback(message, activeAdmin, farmersDb, commoditiesDb, {});
      return { reply: String(fb.reply || ""), quickReplies: fb.quickReplies || [], extracted: {}, isComplete: false, isAdminAction: true };
    }
    return {
      reply: "🌾 *Salam Berkah Petani!* Saya Kang Tani AI. Mau daftar lahan, cek harga pasar, atau konsultasi hama & pupuk?",
      quickReplies: ["Daftarkan Lahan Saya", "Cek Harga Pasar Hari Ini", "Konsultasi Hama Tanaman"],
      extracted: {}, isComplete: false, isAdminAction: false,
    };
  }
  // Identitas.
  if (bare(/^(aku siapa|siapa (saya|aku|gue)|kamu siapa|siapa kamu|who am i)\s*\??$/)) {
    if (isAdmin && activeAdmin) {
      return {
        reply: `👋 Halo Bpk/Ibu *${activeAdmin.nama}*!\n\nAnda terdaftar sebagai *${activeAdmin.role}* di sistem Kang Tani AI.\n🏢 *${activeAdmin.instansi}*\nAda yang bisa saya bantu?`,
        quickReplies: ["📊 Rekap Semua Petani", "🌶️ Analisis Anomali Cabai", "📥 Siapkan Ekspor Sheets"],
        extracted: {}, isComplete: false, isAdminAction: true,
      };
    }
    const me = farmersDb.find((f) => normalizePhone(f.noHp) === normalizePhone(effPhone));
    if (me) {
      return {
        reply: `👋 Halo *${me.nama}*!\n\nNomor ini terdaftar sebagai petani mitra (${me.komoditas || "-"}, ${me.luasLahan || "-"} Ha, ${me.kabupaten || me.alamat || "-"}). Status: *${me.statusVerifikasi}*. Ada yang bisa saya bantu?`,
        quickReplies: ["Cek Harga Pasar Hari Ini", "Konsultasi Hama Tanaman", "Cek Status Lahan Saya"],
        extracted: {}, isComplete: false, isAdminAction: false,
      };
    }
    return {
      reply: "👋 Halo! Nomor ini belum terdaftar sebagai petani mitra. Ketik *daftar* untuk mendaftarkan lahan, atau tanya harga pasar & hama langsung.",
      quickReplies: ["Daftarkan Lahan Saya", "Cek Harga Pasar Hari Ini"],
      extracted: {}, isComplete: false, isAdminAction: false,
    };
  }
  // Makasih/oke — mengalah bila ada draf terbuka.
  if (!hasOpenDraft && clean.length <= 30 && bare(/^(makasih|terima kasih|thanks?|thank you|oke+|ok+|okay|siap+|baik+|mantap+|sip+)( banyak| banget)?[!.\s]*$/)) {
    return {
      reply: isAdmin ? "Sama-sama, Bpk/Ibu! 🙏 Ada lagi yang bisa saya bantu?" : "Sama-sama! 🙏 Ada lagi yang bisa saya bantu?",
      quickReplies: isAdmin ? ["📊 Rekap Semua Petani", "🌶️ Analisis Anomali Cabai"] : ["Cek Harga Pasar Hari Ini", "Konsultasi Hama Tanaman"],
      extracted: {}, isComplete: false, isAdminAction: isAdmin,
    };
  }
  // Bantuan.
  if (clean.length <= 30 && bare(/^(bantuan|help|tolong|bisa apa|menu|panduan|info|fitur)[?.\s]*$/)) {
    if (isAdmin && activeAdmin) {
      return {
        reply: `🤖 *Bantuan Kang Tani AI (Admin)*\n\n• *Rekap & laporan* — "rekap semua petani", "analisis panen cabai"\n• *Verifikasi* — "tampilkan yang belum verifikasi"\n• *Broadcast* — "draf broadcast hama", "peringatan harga"\n• *Kas/Stok/HPP* — "catat kas", "stok urea keluar", "hitung hpp"\n• *Data* — "ekspor csv", "buka sheets"`,
        quickReplies: ["📊 Rekap Semua Petani", "Verifikasi Semua", "Buat Draf Broadcast WA"],
        extracted: {}, isComplete: false, isAdminAction: true,
      };
    }
    return {
      reply: `🤖 *Bantuan Kang Tani AI*\n\n• *Daftar lahan* — ketik "daftar" lalu ikuti panduan\n• *Harga pasar* — "cek harga cabai hari ini"\n• *Hama & pupuk* — ceritakan gejala + komoditas\n• *Status lahan* — "cek status lahan saya"`,
      quickReplies: ["Daftarkan Lahan Saya", "Cek Harga Pasar Hari Ini", "Konsultasi Hama Tanaman"],
      extracted: {}, isComplete: false, isAdminAction: false,
    };
  }
  return null;
}

// ---- Media AI bersama (dipakai /api/audio-transcribe + /api/wa-media) ----
const MEDIA_VISION_MODEL = "gemini-3.1-flash-lite"; // multimodal tercepat, teruji akurat
async function transcribeAudioBuffer(buf: Buffer, mime: string): Promise<{ transcription: string; extracted: any }> {
  const ai = getGemini();
  if (!ai) throw new Error("kunci AI belum valid");
  const prompt = `Dengarkan rekaman audio suara ini dari seorang petani atau petugas pertanian di Indonesia.
Lakukan:
0. ANTI-KARANGAN: jika audio TIDAK berisi ucapan manusia yang jelas (hening, nada/beep, derau, musik), isi "transcription" dengan string KOSONG dan semua "extracted" null. JANGAN PERNAH mengarang ucapan/nama/data dari suara non-ujaran.
1. Transkripsikan apa yang diucapkan secara verbatim dan akurat ke dalam teks bahasa Indonesia.
2. Analisis dan ekstrak data petani jika ada:
   - nama: nama petani (misal: "Pak Suparman", "Pak Ahmad", "Ibu Siti")
   - komoditas: tanaman pangan / hortikultura (misal: "Padi", "Jagung", "Cabai Rawit", "Bawang Merah")
   - varietas: varietas jika disebutkan (misal: "Ciherang", "Inpari 32", "Bisi 18")
   - luasLahan: angka dalam Hektar (misal 1.5 atau 0.5 atau jika dalam m2 konversi ke Ha)
   - luasLahanFormatted: teks string (misal: "1.5 Ha")
   - kabupaten: nama kabupaten/kota jika ada (misal: "Subang", "Karawang")
   - alamat: desa atau kecamatan jika ada
   - estimasiPanen: bulan atau waktu perkiraan panen jika disebutkan

Kembalikan HANYA format JSON valid tanpa tanda markdown:
{
  "transcription": "teks ucapan dalam rekaman",
  "extracted": {
    "nama": "nama atau null",
    "komoditas": "komoditas atau null",
    "varietas": "varietas atau null",
    "luasLahan": null,
    "luasLahanFormatted": null,
    "alamat": null,
    "kabupaten": null,
    "estimasiPanen": null
  }
}`;
  const contents = [
    {
      role: "user",
      parts: [
        { inlineData: { mimeType: mime || "audio/webm", data: buf.toString("base64") } },
        { text: prompt },
      ],
    },
  ];
  const responseText = stripCodeFences(await generateMediaWithFallback(ai, contents));
  let parsed: any = {};
  try {
    const jsonMatch = responseText.match(/\{[\s\S]*\}/);
    parsed = JSON.parse(jsonMatch ? jsonMatch[0] : responseText);
  } catch {
    parsed = { transcription: responseText.trim(), extracted: {} };
  }
  // Also run rule-based extractor on the transcribed text for high recall
  const ruleBased = extractFarmerFromText(parsed.transcription || "", {});
  return {
    transcription: parsed.transcription || "",
    extracted: { ...scrubUnmentionedEstimates(parsed.extracted, parsed.transcription || ""), ...(ruleBased.extracted || {}) },
  };
}
// P-vn: teks -> suara (Gemini TTS, PCM 24kHz mono -> OGG/Opus via ffmpeg).
const TTS_MODEL = "gemini-2.5-flash-preview-tts";
const TTS_VOICE = "Kore";
function encodeOpus(pcm: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) return reject(new Error("ffmpeg tak tersedia"));
    const out: Buffer[] = [];
    let err = "";
    const ff = spawn(String(ffmpegPath), [
      "-y", "-v", "error",
      "-f", "s16le", "-ar", "24000", "-ac", "1", "-i", "pipe:0",
      "-c:a", "libopus", "-b:a", "32k", "-f", "ogg", "pipe:1",
    ]);
    const t = setTimeout(() => { try { ff.kill("SIGKILL"); } catch {} reject(new Error("ffmpeg timeout")); }, 20000);
    ff.stdout.on("data", (c: Buffer) => out.push(Buffer.from(c)));
    ff.stderr.on("data", (c: Buffer) => { err += String(c).slice(0, 300); });
    ff.on("error", (e: any) => { clearTimeout(t); reject(e); });
    ff.on("close", (code: number) => {
      clearTimeout(t);
      const ogg = Buffer.concat(out);
      if (code === 0 && ogg.length > 0) resolve(ogg);
      else reject(new Error("ffmpeg gagal: " + (err || ("exit " + code))));
    });
    ff.stdin.on("error", () => {});
    ff.stdin.end(pcm);
  });
}
async function synthesizeSpeech(text: string): Promise<{ buf: Buffer; mime: string }> {
  const ai = getGemini();
  if (!ai) throw new Error("kunci AI belum valid");
  const say = String(text || "").replace(/[*_`#>\[\]()]/g, "").replace(/\s+/g, " ").trim().slice(0, 600);
  if (!say) throw new Error("teks kosong");
  const resp = await ai.models.generateContent({
    model: TTS_MODEL,
    contents: [{ role: "user", parts: [{ text: `Ucapkan kalimat berikut dalam Bahasa Indonesia dengan ramah dan jelas:\n${say}` }] }],
    config: {
      responseModalities: ["AUDIO"],
      speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: TTS_VOICE } } },
      abortSignal: AbortSignal.timeout(25000),
    } as any,
  });
  const parts: any[] = (resp as any)?.candidates?.[0]?.content?.parts || [];
  const audioPart = parts.find((p) => p?.inlineData?.data);
  const b64 = String(audioPart?.inlineData?.data || "");
  if (!b64) throw new Error("TTS tanpa audio");
  const ogg = await encodeOpus(Buffer.from(b64, "base64"));
  return { buf: ogg, mime: "audio/ogg" };
}
// ---- Asisten agronomi agenik: retrieval korpus terverifikasi ----
// Pola: keyword-gated (tanpa embedding) -> top-2 entri -> sitasi [REF-xxx] +
// eskalasi PPL. Dipakai Q&A chat (via callUniversalAI), kalkulator pupuk,
// dan langkah kedua analisis foto. Bukan RAG vektor; korpus starter dikurasi.
const REF_GATE_RE = /hama|penyakit|wereng|ulat|tikus|keong|jamur|cendawan|virus|bakteri|gulma|pupuk|dosis|obat|insektisida|fungisida|herbisida|tanaman|sawah|kebun|lahan|panen|padi|jagung|cabai|cabe|bawang|kedelai|agave|daun|akar|buah|bunga|layu|busuk|bercak|kuning|kerdil|keriting/i;
type RefHit = { ref: (typeof REFERENSI_PERTANIAN)[number]; skor: number };
function cariReferensiTani(teks: string, topN = 2): Array<(typeof REFERENSI_PERTANIAN)[number]> {
  try {
    const t = String(teks || "").toLowerCase();
    if (!REF_GATE_RE.test(t)) return [];
    const scored: RefHit[] = REFERENSI_PERTANIAN.map((r) => {
      let skor = 0;
      for (const k of r.kunci) if (k && t.includes(k.toLowerCase())) skor += 3;
      for (const c of r.komoditas) if (c && t.includes(c.toLowerCase())) skor += 2;
      return { ref: r, skor };
    }).filter((x) => x.skor >= 3).sort((a, b) => b.skor - a.skor);
    return scored.slice(0, Math.max(1, topN)).map((x) => x.ref);
  } catch {
    return [];
  }
}
const PPL_LINE = "🙏 Pastikan konfirmasi ke PPL/dinas setempat sebelum aplikasi.";
function blokReferensiLLM(tanya: string): string {
  const hits = cariReferensiTani(tanya, 2);
  if (hits.length === 0) return "";
  const daftar = hits.map((h) => `[${h.id}] ${h.judul} — ${h.isi} (Sumber: ${h.sumber})`).join("\n");
  return `[REFERENSI TERVERIFIKASI — pakai bila relevan dengan pertanyaan; jawab sebagai asisten agronomi: cantumkan kode [REF-xxx] tiap fakta dosis/produk, JANGAN mengarang dosis di luar referensi; tutup saran tanaman dengan: "${PPL_LINE}" Bila tak relevan, abaikan blok ini.]\n${daftar}`;
}
function rujukanPupuk(crop: string): string {
  const hits = cariReferensiTani(`pupuk ${crop} dosis`, 2).filter((h) => h.kategori === "pupuk");
  if (hits.length === 0) return "";
  return `\n\n📚 *Rujukan terverifikasi:*\n` + hits.map((h) => `• [${h.id}] ${h.judul} (${h.sumber})`).join("\n") + `\n${PPL_LINE}`;
}
// ---- Rekam kasus diagnosa foto (loop agenik: analisis -> padanan -> tindak lanjut) ----
const DIAGNOSA_FILE = path.join(DATA_DIR, "diagnosa_db.json");
function simpanKasusDiagnosa(c: { farmerId?: string; senderHash?: string; mediaPath?: string; ringkasan: string; matchIds: string[]; status: string }): string {
  try {
    const arr = readJsonSafe<any[]>(DIAGNOSA_FILE, [], "diagnosa_db.json");
    const list = Array.isArray(arr) ? arr : [];
    const id = nextId("DG", list.map((x) => x?.id).filter(Boolean));
    const rec = { id, ts: new Date().toISOString(), farmerId: c.farmerId || "", senderHash: c.senderHash || "", mediaPath: c.mediaPath || "", ringkasan: String(c.ringkasan || "").slice(0, 500), matchIds: c.matchIds || [], status: c.status };
    list.unshift(rec);
    writeJsonAtomic(DIAGNOSA_FILE, list, "diagnosa_db.json");
    try { mirrorDoc("diagnosa", id, rec as any).catch(() => {}); } catch {}
    return id;
  } catch {
    return "";
  }
}
async function analyzeImageBuffer(buf: Buffer, mime: string, caption = ""): Promise<string> {
  const ai = getGemini();
  if (!ai) throw new Error("kunci AI belum valid");
  const cap = String(caption || "").trim().slice(0, 500);
  const prompt = `Kamu Kang Tani AI, asisten pertanian Indonesia di WhatsApp.
Deskripsikan foto ini singkat (maksimal 5 baris/bullet):
1. Apa isi foto (tanaman/hewan/lahan/dokumen/lainnya)?
2. Jika tanaman: kemungkinan komoditas + gejala hama/penyakit/kekurangan unsur yang terlihat (atau "tampak sehat" bila tak ada gejala jelas).
3. Satu saran tindak lanjut paling relevan (atau pertanyaan klarifikasi bila foto tak jelas).
ANTI-KARANGAN: jika foto kosong/tidak terbaca (hitam total, 1 piksel, buram total), katakan terus-terang fotonya tidak bisa dibaca dan JANGAN mengarang isi — abaikan caption bila visual tak mendukung. Jangan pernah membuat estimasi panen/tonase/waktu dari foto.
${cap ? `Konteks dari pengirim: "${cap}"\n` : ""}Jawab bahasa Indonesia santai-profesional, format WhatsApp (*bold*, bullet •). Tanpa pagar kode.`;
  const contents = [
    {
      role: "user",
      parts: [
        { inlineData: { mimeType: mime || "image/jpeg", data: buf.toString("base64") } },
        { text: prompt },
      ],
    },
  ];
  return stripCodeFences(await generateMediaWithFallback(ai, contents)).trim();
}

// Juri foto fulfil: cocokkan foto seller vs komoditas+spek buyer (verdict JSON).
// BUKAN prompt agronomi — ini gerbang teruskan/tahan. Stub CI via DISABLE_VISION_JUDGE.
async function judgeImageForOffer(buf: Buffer, mime: string, o: Offer): Promise<{ cocok: boolean; alasan: string }> {
  if (process.env.DISABLE_VISION_JUDGE === "true") return { cocok: true, alasan: "stub" };
  const ai = getGemini();
  if (!ai) throw new Error("kunci AI belum valid");
  const prompt = `Kamu pemeriksa kualitas marketplace pertanian. Buyer memesan: ${o.komoditas} ${fmtKg(Number(o.qtyKg) || 0)}. Spesifikasi buyer: ${o.spesifikasi || "(tidak ada spesifikasi khusus)"}.\nNilai foto barang dari seller ini. Jawab HANYA JSON valid: {"cocok": true|false, "alasan": "..."}. Cocok = komoditas benar + kondisi wajar + foto jelas (bukan hitam/buram total). Tegas tapi adil; alasan 1 kalimat Indonesia.`;
  const text = await generateMediaWithFallback(ai, [{ role: "user", parts: [{ inlineData: { mimeType: mime || "image/jpeg", data: buf.toString("base64") } }, { text: prompt }] }]);
  try {
    const j = JSON.parse(stripCodeFences(text));
    return { cocok: !!j.cocok, alasan: String(j.alasan || "").slice(0, 300) };
  } catch {
    return { cocok: false, alasan: "penilaian tak terbaca, kirim ulang foto yang jelas" };
  }
}

// Media (voice+vision) memakai rantai model yang sama dengan teks: bila model
// utama 503/penuh, coba berikutnya. Tanpa ini 1 model down = seluruh media mati.
async function generateMediaWithFallback(ai: any, contents: any): Promise<string> {
  const models = ["gemini-3.1-flash-lite", "gemini-3.5-flash", "gemini-3-flash-preview", "gemini-3.8-flash"];
  let lastErr: any = null;
  for (const model of models) {
    try {
      const response: any = await ai.models.generateContent({
        model,
        contents,
        config: { abortSignal: AbortSignal.timeout(25000) },
      });
      let text = "";
      try {
        const parts = response?.candidates?.[0]?.content?.parts;
        if (Array.isArray(parts)) text = parts.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("");
      } catch {}
      if (!text && typeof response?.text === "string") text = response.text;
      if (text) {
        console.log(`[Gemini Media] model=${model} chars=${text.length}`);
        return text;
      }
      lastErr = new Error(`Respons kosong dari ${model}`);
    } catch (err: any) {
      lastErr = err;
      console.log(`[Gemini Media] Model ${model} fallback triggered (${err?.status || err?.message || err}), trying next...`);
    }
  }
  throw lastErr || new Error("All Gemini media models failed");
}

// F3: isRegistration/Listing/AnalyticsQuery pindah ke lib/chat/intent.ts

// Draf WA sisi server: forwarder stateless (tak kirim draf antar-pesan), sehingga
// pendaftaran multi-pesan via WA tak pernah lengkap tanpa ini. TTL 30 mnt, maks
// 500 pengirim. Restart = draf hilang (terdokumentasi, bukan bug).
const waDrafts = new Map<string, { farmer: any; supplier: any; cash: any; stock: any; hpp: any; updatedAt: number }>();
const WA_DRAFT_TTL_MS = 30 * 60 * 1000;
function blankWaDraft() { return { farmer: {}, supplier: {}, cash: {}, stock: {}, hpp: {} }; }
function getWaDraft(phone?: string) {
  if (!phone) return blankWaDraft();
  const d = waDrafts.get(phone);
  if (!d || Date.now() - d.updatedAt > WA_DRAFT_TTL_MS) {
    if (d) waDrafts.delete(phone);
    return blankWaDraft();
  }
  return d;
}
// Sanitasi nilai-hampa saat menyimpan draf: penulis draf kerap mengembalikan
// objek bentuk-penuh (mis. { farmerId: undefined } dari "catat kas" telanjang)
// yang hilang di JSON tapi terhitung Object.keys -> hasOpenDraft macet-true
// sementara cancel tak melihatnya. Selaraskan dengan semantik draftScore /
// draftHasAny: undefined/null/"" dianggap absen. Array tak pernah draf valid.
function cleanStoredDraft(o: any): any {
  if (!o || typeof o !== "object" || Array.isArray(o)) return {};
  const c: any = {};
  for (const k of Object.keys(o)) {
    const v = (o as any)[k];
    if (v !== undefined && v !== null && v !== "") c[k] = v;
  }
  return c;
}
function saveWaDraft(phone: string | undefined, body: any) {
  if (!phone || !body || typeof body !== "object") return;
  let d = waDrafts.get(phone);
  if (!d || Date.now() - d.updatedAt > WA_DRAFT_TTL_MS) {
    d = { ...blankWaDraft(), updatedAt: 0 };
  }
  if (body.clearErpDrafts) { d.cash = {}; d.stock = {}; d.hpp = {}; }
  if (body.clearFarmerDraft) { d.farmer = {}; }
  if (body.clearSupplierDraft) { d.supplier = {}; }
  if (body.extracted && typeof body.extracted === "object") d.farmer = body.savedRecord ? {} : cleanStoredDraft(body.extracted);
  else if (body.savedRecord) d.farmer = {};
  if (body.extractedSupplier && typeof body.extractedSupplier === "object") d.supplier = body.savedSupplier ? {} : cleanStoredDraft(body.extractedSupplier);
  else if (body.savedSupplier) d.supplier = {};
  if (body.extractedCash && typeof body.extractedCash === "object") d.cash = body.savedCash ? {} : cleanStoredDraft(body.extractedCash);
  else if (body.savedCash) d.cash = {};
  if (body.extractedStock && typeof body.extractedStock === "object") d.stock = body.savedStock ? {} : cleanStoredDraft(body.extractedStock);
  else if (body.savedStock) d.stock = {};
  if (body.extractedHpp && typeof body.extractedHpp === "object") d.hpp = body.savedHpp ? {} : cleanStoredDraft(body.extractedHpp);
  else if (body.savedHpp) d.hpp = {};
  d.updatedAt = Date.now();
  waDrafts.delete(phone);
  waDrafts.set(phone, d);
  while (waDrafts.size > 500) {
    const oldest = waDrafts.keys().next().value;
    if (oldest === undefined) break;
    waDrafts.delete(oldest);
  }
}

// Router precedence eksplisit (telemetri + dokumen; cabang tetap early-return):
// batalkan > ERP > supplier > registrasi > analitik > harga > hama > smalltalk > LLM.
function detectTopIntent(
  message: string, isAdmin: boolean, activeAdmin: AdminUser | undefined,
  effPhone: string | undefined, hasOpenDraft: boolean
): string {
  const lower = String(message || "").toLowerCase();
  if (/^\s*batal/i.test(message || "")) return "cancel";
  if (detectErpIntent(lower, null) && !(/supplier|suplier|distributor/.test(lower) && /catat|tambah|daftar|baru/.test(lower) && !/\b(masuk|keluar)\b/.test(lower) && !ERP_QTY_UNIT_RE.test(lower))) return "erp"; // P0-6 telemetri
  if (isSupplierIntent(message)) return "supplier";
  if (isRegistrationQuery(lower) && !isListingQuery(lower) && !/daftar harga/.test(lower)) return "register"; // P0-2 telemetri
  if (isAdmin && isAnalyticsQuery(lower)) return "analytics";
  if (/harga|pasar|anomali/.test(lower)) return "price";
  if (/hama|penyakit|wereng|ulat|tikus|keong|sundep|blas|kresek|tungro/.test(lower)) return "hama";
  if (handleFastSmalltalk(message, isAdmin, activeAdmin, effPhone, hasOpenDraft)) return "smalltalk";
  return "llm";
}

// Rate limiter stdlib (tanpa dep). ponytail: ganti redis saat multi-instance.
const rateBuckets = new Map<string, { count: number; resetAt: number }>();
function rateLimit(max: number, windowMs: number) {
  return (req: any, res: any, next: any) => {
    const ip = (req.ip || req.headers["x-forwarded-for"] || "local") as string;
    // Loopback bebas (tes lokal/health/dashboard mesin sendiri); trafik WA
    // produksi datang dari IP remote forwarder sehingga tetap dibatasi.
    if (ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1") return next();
    const key = `${ip}:${req.path}`;
    const now = Date.now();
    if (rateBuckets.size > 1000) for (const [k, v] of rateBuckets) if (now > v.resetAt) rateBuckets.delete(k);
    const b = rateBuckets.get(key);
    if (!b || now > b.resetAt) {
      rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    b.count += 1;
    if (b.count > max) {
      return res.status(429).json({ error: "Terlalu banyak permintaan, coba lagi nanti." });
    }
    next();
  };
}

// F3: sanitizeText/escHtml/escAttr pindah ke lib/util.ts
// ---------- Canonical event log (sumber data training; PII termasking) ----------
let eventsDb: any[] = [];
function emitCanonicalEvent(e: {
  source: string; entity: string; entityId: string; action: string;
  actor?: unknown; payload: Record<string, unknown>;
}) {
  try {
    const payload: Record<string, unknown> = { ...(e.payload || {}) };
    for (const k of ["noHp", "kontak", "senderPhone", "dicatatOleh", "generatedBy", "actor"]) {
      if (typeof payload[k] === "string" && payload[k]) payload[k] = maskPhone(payload[k]);
    }
    const evt = {
      eventId: `EVT-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}-${Date.now().toString(36)}`,
      ts: new Date().toISOString(),
      source: e.source, entity: e.entity, entityId: e.entityId,
      action: e.action,
      actor: typeof e.actor === "string" && e.actor ? maskPhone(e.actor) : "system",
      payload, schemaV: 1,
    };
    eventsDb.unshift(evt);
    if (eventsDb.length > 5000) eventsDb.length = 5000;
    writeJsonAtomic(`${DATA_DIR}/events_db.json`, eventsDb, "events_db.json");
    try { mirrorDoc("events", evt.eventId, evt as any).catch(() => {}); } catch {}
    // Cermin Sheets write-behind: antrean <1ms, worker background yang mengirim.
    const sk = { farmer: "farmer", supplier: "supplier", cash: "cash", stock: "stock", commodity: "commodity", feedback: "feedback" }[(e.entity || "").toLowerCase()];
    if (sk) enqueueSheetSync(sk as "farmer" | "supplier" | "cash" | "stock" | "commodity", e.entityId);
  } catch (err) {
    console.error("[Events] gagal menulis event kanonis:", err);
  }
}
function loadEventsDb(): void {
  try {
    const loaded = readJsonSafe<unknown>(`${DATA_DIR}/events_db.json`, [], "events_db.json");
    if (Array.isArray(loaded)) eventsDb = loaded as any[];
  } catch (err) {
    console.error("[Events] gagal memuat event kanonis:", err);
  }
}
function cleanHost(h: unknown, fb = "localhost:3000"): string {
  const s = String(h || fb).slice(0, 80);
  return /^[\w.\-:]+$/.test(s) ? s : fb;
}
// F3: ADD_WORDS/isAddRegex/needsReasoningMsg/isDeterministicFarmerData/scrubUnmentionedEstimates/ERP_RE/detectErpIntent pindah ke lib/chat/intent.ts

// F3: parseRupiah/parseQtySatuan/parseKg/matchNameInText pindah ke lib/util.ts

function resolveChatFarmer(senderPhone: string | undefined, text: string): FarmerRecord | null {
  const scope = resolveErpScope(senderPhone);
  if (scope.farmerId) return farmersDb.find((f) => f.id === scope.farmerId) || null;
  if (!scope.isAdmin) return null;
  const phoneInText = String(text || "").match(/(\+?62[\d\s\-.]{9,}|08[\d\s\-.]{9,})/);
  if (phoneInText) {
    const norm = normalizePhone(phoneInText[1]);
    const byPhone = farmersDb.find((f) => normalizePhone(f.noHp) === norm);
    if (byPhone) return byPhone;
  }
  const lower = String(text || "").toLowerCase();
  const byName = farmersDb.find((f) => f.nama && f.nama.length >= 4 && matchNameInText(lower, f.nama));
  return byName || null;
}

function resolveChatSupplier(senderPhone: string | undefined, text: string): SupplierRecord | null {
  const scope = resolveErpScope(senderPhone);
  if (scope.supplierId) return suppliersDb.find((s) => s.id === scope.supplierId) || null;
  if (!scope.isAdmin) return null;
  const lower = String(text || "").toLowerCase();
  const byName = suppliersDb.find((s) => s.nama && s.nama.length >= 4 && matchNameInText(lower, s.nama));
  return byName || null;
}

// ---------- ERP Chat: ekstraksi (cerminan extractFarmerFromText) ----------
const CASH_KAT_MAP: Array<[string, RegExp]> = [
  ["Penjualan Panen", /jual|terjual|panen laku|penjualan/],
  ["Subsidi/Bantuan", /subsidi|bantuan|blt/],
  ["Pinjaman", /pinjam|hutang|kredit|kridit/],
  ["Benih", /benih|bibit/],
  ["Pupuk", /pupuk|urea|npk|\bza\b|sp-?36|kcl|organik/],
  ["Pestisida", /pestisida|insektisida|fungisida|herbisida|obat|racun/],
  ["Upah Tenaga", /upah|gaji|buruh|tenaga|borong/],
  ["Sewa Lahan/Alat", /sewa|traktor|bajak/],
  ["Transportasi", /transport|ongkir|bensin|angkut/],
  ["Irigasi/BBM", /irigasi|bbm|solar|pompa|diesel/],
  ["Cicilan", /cicil|angsur/],
];

function extractCashFromText(
  text: string,
  existing: Partial<CashTransaction> = {},
): { extracted: Partial<CashTransaction>; hasMinimumData: boolean } {
  const ext: Partial<CashTransaction> = { ...existing };
  const lower = (text || "").toLowerCase();
  if (/\b(jual|terjual|panen laku|pemasukan|diterima|dapat|terima)\b/.test(lower)) ext.jenis = "MASUK";
  else if (/\b(beli|bayar|pengeluaran|ongkos|biaya|modal)\b/.test(lower)) ext.jenis = "KELUAR";
  for (const [k, re] of CASH_KAT_MAP) {
    if (re.test(lower)) { ext.kategori = k; break; }
  }
  const rp = parseRupiah(text);
  if (rp !== undefined) ext.jumlahRp = rp;
  for (const c of commoditiesDb) {
    if (c.nama && lower.includes(c.nama.toLowerCase())) { ext.komoditas = c.nama; break; }
  }
  const mt = text.match(/\bMT-?\d{4}-?\d+\b/i);
  if (mt) ext.musimTanam = mt[0].toUpperCase().replace(/MT-?(\d{4})-?(\d+)/i, "MT-$1-$2");
  const hasMinimumData = !!ext.jenis && !!ext.kategori && ext.jumlahRp !== undefined;
  return { extracted: ext, hasMinimumData };
}

function extractStockFromText(
  text: string,
  existing: Partial<StockMutation> = {},
): { extracted: Partial<StockMutation>; hasMinimumData: boolean } {
  const ext: Partial<StockMutation> = { ...existing };
  const lower = (text || "").toLowerCase();
  if (/masuk|tambah|datang|beli|restock|kulak/.test(lower)) ext.arah = "MASUK";
  else if (/keluar|jual|terjual|kurang|habis|pakai/.test(lower)) ext.arah = "KELUAR";
  const qs = parseQtySatuan(text);
  if (qs.qty !== undefined) ext.qty = qs.qty;
  if (qs.satuan) {
    ext.satuan = STOCK_SATUAN.includes(qs.satuan) ? qs.satuan : ext.satuan;
  }
  // nama produk: kata kunci produk + maksimal 2 kata lanjutan, buang kata arah/satuan/angka
  const STOP_PRODUK = new Set(["keluar", "masuk", "tambah", "kurang", "sisa", "habis", "stok", "terjual", "kios", "toko", "sak", "kg", "liter", "botol", "bungkus", "pak", "unit", "karung", "ton"]);
  const prodM = lower.match(/(urea|npk|pupuk|benih|bibit|pestisida|insektisida|fungisida|herbisida|obat|traktor|beras|gabah|jagung|cabai|bawang)(?:\s+[a-z]+){0,2}/);
  if (prodM) {
    const words = prodM[0].split(/\s+/).filter((w) => !STOP_PRODUK.has(w) && !/^\d/.test(w));
    if (words.length) {
      const cand = sanitizeText(words.join(" "), 80);
      if (cand.length >= 3) ext.produk = cand;
    }
  }
  const hasMinimumData = !!ext.arah && ext.qty !== undefined && !!ext.satuan && !!ext.produk;
  return { extracted: ext, hasMinimumData };
}

export interface HppChatDraft {
  farmerId?: string;
  komoditas?: string;
  musimTanam?: string;
  volumePanenKg?: number;
  hargaJualPerKg?: number;
}

function extractHppFromText(text: string, existing: HppChatDraft = {}): { extracted: HppChatDraft; hasMinimumData: boolean } {
  const ext: HppChatDraft = { ...existing };
  const lower = (text || "").toLowerCase();
  for (const c of commoditiesDb) {
    if (c.nama && lower.includes(c.nama.toLowerCase())) { ext.komoditas = c.nama; break; }
  }
  const mt = text.match(/\bMT-?\d{4}-?\d+\b/i);
  if (mt) ext.musimTanam = mt[0].toUpperCase().replace(/MT-?(\d{4})-?(\d+)/i, "MT-$1-$2");
  const kg = parseKg(text);
  if (kg !== undefined) ext.volumePanenKg = kg;
  const rp = parseRupiah(text);
  if (rp !== undefined && /jual|harga/.test(lower)) {
    ext.hargaJualPerKg = rp;
  } else if (/jual|harga/.test(lower)) {
    // "jual 6500" tanpa satuan: angka terakhir yang bukan volume = harga jual
    const all = [...lower.matchAll(/[\d][\d.,]*/g)]
      .map((m) => parseIdNumber(m[0]))
      .filter((n): n is number => n !== undefined);
    const cand = all.reverse().find((n) => n !== ext.volumePanenKg);
    if (cand !== undefined) ext.hargaJualPerKg = cand;
  }
  const hasMinimumData = ext.volumePanenKg !== undefined;
  return { extracted: ext, hasMinimumData };
}

// F3: parseIdNumber pindah ke lib/util.ts

// ---------- ERP Chat: kelengkapan + prompt (cerminan formatIncompleteFarmerPrompt) ----------
function checkCashCompleteness(d: Partial<CashTransaction> & { farmerId?: string }): { isComplete: boolean; missingFields: string[] } {
  const missing: string[] = [];
  if (!d.jenis) missing.push("jenis (MASUK/KELUAR)");
  if (!d.kategori) missing.push("kategori biaya");
  if (d.jumlahRp === undefined) missing.push("nominal rupiah");
  if (!d.farmerId) missing.push("petani pemilik");
  const allowed = d.jenis === "MASUK" ? CASH_KATEGORI_MASUK : d.jenis === "KELUAR" ? CASH_KATEGORI_KELUAR : [];
  if (d.jenis && d.kategori && !allowed.includes(d.kategori)) {
    missing.push(`kategori "${d.kategori}" tidak cocok untuk jenis ${d.jenis}`);
  }
  return { isComplete: missing.length === 0, missingFields: missing };
}

function checkStockCompleteness(d: Partial<StockMutation> & { supplierId?: string }): { isComplete: boolean; missingFields: string[] } {
  const missing: string[] = [];
  if (!d.supplierId) missing.push("kios pemilik");
  if (!d.produk) missing.push("nama produk");
  if (!d.satuan) missing.push("satuan (sak/kg/liter/...)");
  if (!d.arah) missing.push("arah (MASUK/KELUAR)");
  if (d.qty === undefined) missing.push("jumlah");
  return { isComplete: missing.length === 0, missingFields: missing };
}

function checkHppCompleteness(d: HppChatDraft): { isComplete: boolean; missingFields: string[] } {
  const missing: string[] = [];
  if (!d.farmerId) missing.push("petani pemilik");
  if (d.volumePanenKg === undefined) missing.push("volume panen (kg/ton)");
  return { isComplete: missing.length === 0, missingFields: missing };
}

function formatIncompleteErpPrompt(
  kind: "cash" | "stock" | "hpp",
  known: Record<string, any>,
  missing: string[],
): { reply: string; quickReplies: string[] } {
  const knownLines = Object.entries(known)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `• ${k}: *${v}*`)
    .join("\n");
  const ask =
    kind === "cash"
      ? "Contoh: 'catat beli pupuk 2 sak 350 ribu' atau 'jual gabah 13 juta'."
      : kind === "stock"
        ? "Contoh: 'stok urea masuk 50 sak' atau 'urea keluar 5 sak terjual'."
        : "Contoh: 'hitung HPP padi 5200 kg, jual 6500'.";
  return {
    reply:
      `🌾 *Catat, datanya belum lengkap:*\n${knownLines ? knownLines + "\n\n" : ""}` +
      `Mohon dilengkapi: ${missing.map((m) => `*${m}*`).join(", ")}.\n${ask}`,
    quickReplies: ["Batalkan", "Lihat Contoh Format"],
  };
}

// F3: formatSuccessCash/formatSuccessStock pindah ke lib/chat/format.ts

async function handleErpChat(opts: {
  intent: "cash" | "stock" | "hpp";
  message: string;
  senderPhone?: string;
  cashDraft: Partial<CashTransaction>;
  stockDraft: Partial<StockMutation>;
  hppDraft: HppChatDraft;
}): Promise<any | null> {
  const { intent, message, senderPhone } = opts;
  const scope = resolveErpScope(senderPhone);

  if (intent === "cash") {
    if (!scope.isAdmin && !scope.farmerId) {
      return { reply: "⚠️ Nomor ini belum terdaftar sebagai petani/admin. Minta PPL mendaftarkan nomor Anda dulu via menu Admin.", quickReplies: ["Lihat Contoh Format"], isComplete: false };
    }
    const { extracted } = extractCashFromText(message, opts.cashDraft);
    const farmer = resolveChatFarmer(senderPhone, message);
    const merged: any = { ...extracted, farmerId: farmer ? farmer.id : (extracted as any).farmerId };
    const check = checkCashCompleteness(merged);
    if (!check.isComplete) {
      const p = formatIncompleteErpPrompt("cash", {
        Jenis: merged.jenis, Kategori: merged.kategori,
        Nominal: merged.jumlahRp !== undefined ? `Rp ${Number(merged.jumlahRp).toLocaleString("id-ID")}` : undefined,
        Komoditas: merged.komoditas, Petani: farmer ? farmer.nama : undefined,
      }, check.missingFields);
      return { reply: p.reply, quickReplies: p.quickReplies, extractedCash: merged, isComplete: false };
    }
    const r = processCashEntry({ ...merged, senderPhone });
    if (r.status !== 201) {
      return { reply: `⚠️ Gagal mencatat kas: ${r.body.error}`, quickReplies: ["Coba Lagi", "Lihat Contoh Format"], extractedCash: merged, isComplete: false };
    }
    const sum = cashSaldo(cashDb.filter((c) => c.farmerId === merged.farmerId));
    return {
      reply: formatSuccessCash(r.body as CashTransaction, sum),
      quickReplies: ["Lihat Saldo Kas", "Hitung HPP", "Catat Lagi"], extractedCash: {}, savedCash: r.body, isComplete: true,
    };
  }

  if (intent === "stock") {
    if (!scope.isAdmin && !scope.supplierId) {
      return { reply: "⚠️ Nomor ini belum terdaftar sebagai kios/admin. Minta PPL mendaftarkan nomor Anda dulu via menu Admin.", quickReplies: ["Lihat Contoh Format"], isComplete: false };
    }
    const { extracted } = extractStockFromText(message, opts.stockDraft);
    const supplier = resolveChatSupplier(senderPhone, message);
    const merged: any = { ...extracted, supplierId: supplier ? supplier.id : (extracted as any).supplierId };
    const check = checkStockCompleteness(merged);
    if (!check.isComplete) {
      const p = formatIncompleteErpPrompt("stock", {
        Produk: merged.produk, Arah: merged.arah,
        Jumlah: merged.qty !== undefined ? `${merged.qty} ${merged.satuan || ""}`.trim() : undefined,
        Kios: supplier ? supplier.nama : undefined,
      }, check.missingFields);
      return { reply: p.reply, quickReplies: p.quickReplies, extractedStock: merged, isComplete: false };
    }
    const r = processStockEntry({ ...merged, senderPhone });
    if (r.status !== 201) {
      return { reply: `⚠️ Gagal mencatat stok: ${r.body.error}`, quickReplies: ["Coba Lagi", "Lihat Contoh Format"], extractedStock: merged, isComplete: false };
    }
    const sisa = (stockSaldo(merged.supplierId, merged.produk).find((s) => s.satuan === merged.satuan)?.saldo) || 0;
    return {
      reply: formatSuccessStock(r.body as StockMutation, sisa),
      quickReplies: ["Cek Sisa Stok", "Catat Lagi"], extractedStock: {}, savedStock: r.body, isComplete: true,
    };
  }

  // hpp
  if (!scope.isAdmin && !scope.farmerId) {
    return { reply: "⚠️ Nomor ini belum terdaftar sebagai petani/admin. Minta PPL mendaftarkan nomor Anda dulu via menu Admin.", quickReplies: ["Lihat Contoh Format"], isComplete: false };
  }
  const { extracted } = extractHppFromText(message, opts.hppDraft);
  const farmer = resolveChatFarmer(senderPhone, message);
  const merged: HppChatDraft = { ...extracted, farmerId: farmer ? farmer.id : extracted.farmerId };
  const check = checkHppCompleteness(merged);
  if (!check.isComplete) {
    const p = formatIncompleteErpPrompt("hpp", {
      Komoditas: merged.komoditas, Musim: merged.musimTanam,
      "Volume panen": merged.volumePanenKg !== undefined ? `${merged.volumePanenKg} kg` : undefined,
      "Harga jual": merged.hargaJualPerKg !== undefined ? `Rp ${merged.hargaJualPerKg.toLocaleString("id-ID")}/kg` : undefined,
      Petani: farmer ? farmer.nama : undefined,
    }, check.missingFields);
    return { reply: p.reply, quickReplies: p.quickReplies, extractedHpp: merged, isComplete: false };
  }
  const r = processHppGenerate({ ...merged, senderPhone });
  if (r.status !== 201) {
    return { reply: `⚠️ Gagal menghitung HPP: ${r.body.error}`, quickReplies: ["Coba Lagi", "Lihat Contoh Format"], extractedHpp: merged, isComplete: false };
  }
  return {
    reply: formatSuccessHpp(r.body as HppReport),
    quickReplies: ["Hitung Lagi", "Catat Biaya"], extractedHpp: {}, savedHpp: r.body, isComplete: true,
  };
}

// F3: formatSuccessHpp pindah ke lib/chat/format.ts
// Mesin keputusan intent: "gemini" | "laya" | "auto" (default: Gemini bila
// GEMINI_API_KEY terisi, else sidecar Laya). Kedua engine berbagi bentuk hasil
// {intent, confidence, model, source} + cache 60 mnt. Regex tetap jalan dulu
// (0ms); engine hanya fetch saat regex miss.
const INTENT_ENGINE = (() => {
  const v = (process.env.INTENT_ENGINE || "auto").trim().toLowerCase();
  return v === "gemini" || v === "laya" ? v : "auto";
})();
// Laya intent sidecar (stdlib http, opt-in via LAYA_URL or local auto-daemon). Timeout 1.2s, cooldown 30s saat down.
const LAYA_URL = (process.env.LAYA_URL?.trim() || "http://127.0.0.1:8787").replace(/\/+$/, "");
let layaUnavailableUntil = 0;
let geminiDecisionUnavailableUntil = 0;
const decisionCache = new Map<string, { v: { intent: string; confidence: number; model?: string; source?: string }; exp: number }>();

let layaProcess: ChildProcess | null = null;
// Kandidat interpreter: env LAYA_PYTHON diutamakan; Windows pakai "python" dulu
// karena alias Store "python3" gagal diam-diam. Fallback otomatis bila spawn gagal.
function layaPythonCandidates(): string[] {
  const env = (process.env.LAYA_PYTHON || "").trim();
  const rest = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  return env ? [env, ...rest.filter((c) => c !== env)] : rest;
}

function startLayaWith(pyScript: string, cmds: string[], startedAt: number = Date.now()) {
  if (!cmds.length) {
    console.log("[Laya Daemon Warning] Tidak ada interpreter Python yang bisa menjalankan sidecar.");
    return;
  }
  const [cmd, ...rest] = cmds;
  let errOut = "";
  try {
    layaProcess = spawn(cmd, [pyScript, "--port", "8787"], {
      stdio: ["ignore", "pipe", "pipe"],
      detached: false,
    });
  } catch (err: any) {
    console.log(`[Laya Daemon] ${cmd} gagal (${err?.message}); coba ${rest[0] || "-"}.`);
    startLayaWith(pyScript, rest, Date.now());
    return;
  }

  layaProcess.stdout?.on("data", (d: Buffer) => {
    const msg = d.toString().trim();
    if (msg) console.log(`[Laya Daemon] ${msg}`);
  });

  layaProcess.stderr?.on("data", (d: Buffer) => {
    const msg = d.toString().trim();
    errOut += msg + "\n";
    if (msg) console.log(`[Laya Daemon Note] ${msg}`);
  });

  layaProcess.on("error", (err: Error) => {
    console.log(`[Laya Daemon] ${cmd} gagal (${err.message}); coba ${rest[0] || "-"}.`);
    startLayaWith(pyScript, rest, Date.now());
  });

  // Alias Store Windows: proses langsung exit dengan pesan Store -> fallback kandidat berikut
  layaProcess.on("exit", (code) => {
    if (code !== 0 && Date.now() - startedAt < 5000 && /microsoft store|was not found/i.test(errOut) && rest.length) {
      console.log(`[Laya Daemon] ${cmd} stub Store; fallback ke ${rest[0]}.`);
      startLayaWith(pyScript, rest, Date.now());
    }
  });

  const cleanup = () => {
    if (layaProcess && !layaProcess.killed) {
      try {
        layaProcess.kill();
      } catch {}
    }
  };
  process.on("exit", cleanup);
  process.on("SIGINT", () => {
    cleanup();
    process.exit();
  });
}

function initLayaDaemon() {
  if (process.env.DISABLE_LAYA_SIDECAR === "true") return;
  if (INTENT_ENGINE === "gemini") {
    console.log("[Laya Daemon] Dilewati (INTENT_ENGINE=gemini, tanpa proses Python).");
    return;
  }
  try {
    const pyScript = path.join(process.cwd(), "laya_sidecar.py");
    if (!fs.existsSync(pyScript)) return;
    startLayaWith(pyScript, layaPythonCandidates());
  } catch (err: any) {
    console.log(`[Laya Daemon Warning] Failed to start sidecar: ${err.message}`);
  }
}

async function getLayaIntent(message: string): Promise<{ intent: string; confidence: number; model?: string; source?: string } | null> {
  if (!message || !LAYA_URL || Date.now() < layaUnavailableUntil) return null;
  const key = message.slice(0, 200).toLowerCase();
  const hit = decisionCache.get(key);
  if (hit) {
    if (Date.now() < hit.exp) return hit.v;
    decisionCache.delete(key);
  }
  if (decisionCache.size > 2000) {
    for (const [k, v] of decisionCache) {
      if (Date.now() > v.exp) decisionCache.delete(k);
      if (decisionCache.size <= 1500) break;
    }
  }
  try {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), 1200);
    const res = await fetch(`${LAYA_URL}/decide`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: message.slice(0, 2000) }),
      signal: c.signal,
    });
    clearTimeout(t);
    if (!res.ok) throw new Error(`laya ${res.status}`);
    const j: any = await res.json();
    if (!j?.intent) return null;
    const v = {
      intent: String(j.intent),
      confidence: Number(j.confidence || 0),
      model: j.model ? String(j.model) : undefined,
      source: "laya_sidecar",
    };
    decisionCache.set(key, { v, exp: Date.now() + 3600000 });
    console.log(`[Laya Decision] Intent: "${v.intent}" (${(v.confidence * 100).toFixed(1)}%) for "${message.slice(0, 30)}..."`);
    return v;
  } catch {
    layaUnavailableUntil = Date.now() + 30000;
    return null;
  }
}

// Klasifikasi intent via Gemini (pengganti sidecar Laya). Bentuk hasil identik
// {intent, confidence, model, source} + cache & cooldown yang sama. Timeout
// 6 dtk: lite p50 ~1.8 dtk; null saat gagal agar regex/caller tetap jalan.
async function getGeminiIntent(message: string): Promise<{ intent: string; confidence: number; model?: string; source?: string } | null> {
  const ai = getGemini();
  if (!message || !ai || Date.now() < geminiDecisionUnavailableUntil) return null;
  const key = message.slice(0, 200).toLowerCase();
  const hit = decisionCache.get(key);
  if (hit && Date.now() < hit.exp) return hit.v;
  try {
    const c = new AbortController();
    const t = setTimeout(() => c.abort(), 6000);
    let g: { text: string; model: string };
    try {
      g = await callGeminiGenerate(ai, buildDecisionPrompt(message), { signal: c.signal });
    } finally {
      clearTimeout(t);
    }
    const parsed = parseDecisionResponse(g.text);
    if (!parsed) throw new Error("unparseable decision");
    const v = {
      intent: parsed.intent,
      confidence: parsed.confidence,
      model: g.model,
      source: "gemini_decision",
    };
    decisionCache.set(key, { v, exp: Date.now() + 3600000 });
    console.log(`[Gemini Decision] Intent: "${v.intent}" (${(v.confidence * 100).toFixed(1)}%) for "${message.slice(0, 30)}..."`);
    return v;
  } catch {
    geminiDecisionUnavailableUntil = Date.now() + 30000;
    return null;
  }
}

// Pintu tunggal klasifikasi intent. auto = Gemini bila kunci ada (lebih akurat
// + tanpa proses Python), fallback sidecar Laya bila Gemini gagal/null.
async function getDecisionIntent(message: string): Promise<{ intent: string; confidence: number; model?: string; source?: string } | null> {
  const wantGemini = INTENT_ENGINE === "gemini" || (INTENT_ENGINE === "auto" && !!getGemini());
  if (wantGemini) {
    const g = await getGeminiIntent(message);
    if (g) return g;
    if (INTENT_ENGINE === "gemini") return null;
  }
  if (INTENT_ENGINE === "laya" || INTENT_ENGINE === "auto") return getLayaIntent(message);
  return null;
}

// 1. Targeted & Summarized Context Builder (No massive raw JSON dumps!)
function buildLeanTargetedContext(message: string, isAdmin: boolean) {
  const lower = (message || "").toLowerCase();

  const totalLuas = farmersDb.reduce((acc, f) => acc + (f.luasLahan || 0), 0).toFixed(1);
  const totalPanen = farmersDb.reduce((acc, f) => acc + (f.estimasiHasilTon || 0), 0).toFixed(1);
  const unverified = farmersDb.filter((f) => f.statusVerifikasi !== "Terverifikasi");

  // Aggregate stats per crop
  const cropSummary: Record<string, { count: number; luas: number; ton: number }> = {};
  for (const f of farmersDb) {
    const key = f.komoditas ? f.komoditas.split(" ")[0] : "Lainnya";
    if (!cropSummary[key]) cropSummary[key] = { count: 0, luas: 0, ton: 0 };
    cropSummary[key].count += 1;
    cropSummary[key].luas += f.luasLahan || 0;
    cropSummary[key].ton += f.estimasiHasilTon || 0;
  }
  const cropLine = Object.entries(cropSummary)
    .map(([k, v]) => `${k}: ${v.count} petani (${v.luas.toFixed(1)} Ha, ~${v.ton.toFixed(1)} Ton)`)
    .join(" | ");

  // Targeted on-demand retrieval: only attach specific records if asked!
  const mentionsCabai = lower.includes("cabai") || lower.includes("rawit");
  const mentionsPadi = lower.includes("padi") || lower.includes("beras");
  const mentionsBawang = lower.includes("bawang");
  const mentionsJagung = lower.includes("jagung");
  const mentionsVerifikasi = lower.includes("verifikasi") || lower.includes("pending") || lower.includes("belum");
  const mentionsAll = lower.includes("semua petani") || lower.includes("daftar semua") || lower.includes("rekap semua") || lower.includes("seluruh petani") || lower.includes("direktori");

  const kabList = ["subang", "karawang", "brebes", "kediri", "malang", "blitar", "garut", "cianjur", "nganjuk"];
  const matchedKab = kabList.find((k) => lower.includes(k));

  const matchedFarmer = farmersDb.find((f) => {
    const fn = f.nama.toLowerCase().replace(/^(pak|bu|bapak|ibu)\s+/, "");
    return fn.length > 2 && lower.includes(fn);
  });

  let targetedDetails = "";
  let detailsType = "none";

  if (matchedFarmer) {
    detailsType = "single_farmer";
    targetedDetails = `DATA DETAIL PETANI YANG DITANYAKAN:
- Nama: ${matchedFarmer.nama} (ID: ${matchedFarmer.id})
- Kontak: ${isAdmin ? maskPhone(matchedFarmer.noHp) : "(disembunyikan — hanya admin)"}
- Komoditas: ${matchedFarmer.komoditas} (${matchedFarmer.varietas || "Unggul"})
- Luas: ${matchedFarmer.luasLahan} Ha | Panen: ${matchedFarmer.estimasiPanen} (~${matchedFarmer.estimasiHasilTon} Ton)
- Lokasi: ${matchedFarmer.alamat}, ${matchedFarmer.kabupaten}
- Status: ${matchedFarmer.statusVerifikasi}`;
  } else if (mentionsVerifikasi) {
    detailsType = "unverified_list";
    targetedDetails = `DATA PETANI BELUM DIVERIFIKASI (${unverified.length} orang):
${unverified.map((u) => `• ${u.nama} | ${u.komoditas} ${u.luasLahan} Ha | ${u.kabupaten}`).join("\n") || "Semua sudah terverifikasi."}`;
  } else if (matchedKab) {
    detailsType = `kabupaten_${matchedKab}`;
    const kabFarmers = farmersDb.filter((f) => (f.kabupaten || "").toLowerCase().includes(matchedKab));
    targetedDetails = `DATA PETANI DI KABUPATEN ${matchedKab.toUpperCase()} (${kabFarmers.length} orang):
${kabFarmers.slice(0, 5).map((f) => `• ${f.nama} | ${f.komoditas} ${f.luasLahan} Ha | Panen: ${f.estimasiPanen}`).join("\n")}`;
  } else if (mentionsCabai || mentionsPadi || mentionsBawang || mentionsJagung) {
    const cropName = mentionsCabai ? "Cabai" : mentionsPadi ? "Padi" : mentionsBawang ? "Bawang" : "Jagung";
    detailsType = `crop_${cropName}`;
    const matchedFarmers = farmersDb.filter((f) => (f.komoditas || "").toLowerCase().includes(cropName.toLowerCase()));
    const matchedCom = commoditiesDb.find((c) => c.nama.toLowerCase().includes(cropName.toLowerCase()));
    targetedDetails = `DATA SPESIFIK KOMODITAS ${cropName.toUpperCase()}:
${matchedCom ? `• Harga live TIDAK ada di konteks (data seed basi) — JANGAN sebut angka; arahkan user: "cek harga ${cropName}".` : ""}
• Petani Terdata (${matchedFarmers.length} orang):
${matchedFarmers.slice(0, 5).map((f) => `• ${f.nama} (${f.kabupaten || f.alamat}, ${f.luasLahan} Ha, est. ${f.estimasiHasilTon} Ton, panen ${f.estimasiPanen})`).join("\n")}`;
  } else if (mentionsAll && isAdmin) {
    detailsType = "directory";
    targetedDetails = `DIREKTORI RINGKAS (Total ${farmersDb.length} petani):
${farmersDb.slice(0, 8).map((f) => `• ${f.nama} | ${f.komoditas} ${f.luasLahan} Ha | ${f.kabupaten} | Panen: ${f.estimasiPanen}`).join("\n")}
${farmersDb.length > 8 ? `...dan ${farmersDb.length - 8} petani lainnya tercatat di Google Sheets.` : ""}`;
  }

  // ANTI-BASI: seed commoditiesDb berumur hari/minggu — angka Rp & status trennya
  // PERNAH dikutip LLM sebagai "hari ini" (kasus Rp78.500). Konteks hanya bawa
  // NAMA komoditas; angka pasti selalu via jalur harga live. Aturan prompt no.4
  // di kedua system prompt adalah backstop kedua.
  let marketHighlight = "";
  if (lower.includes("harga") || lower.includes("pasar") || mentionsCabai || mentionsPadi || mentionsBawang || mentionsJagung) {
    marketHighlight = `KOMODITAS PANTAUAN PASAR (nama saja — angka & tren di konteks ini BASI, JANGAN dikutip):
${commoditiesDb.map((c) => `• ${c.nama}`).join("\n")}
Angka rupiah pasti HANYA dari jawaban "cek harga <komoditas>" (jalur live).`;
  } else {
    const anomalies = commoditiesDb.filter((c) => c.statusAnomali !== "NORMAL");
    if (anomalies.length > 0) {
      marketHighlight = `KOMODITAS PANTAUAN: ${anomalies.map((a) => a.nama).join(", ")}. Angka & status tren terkini TIDAK tersedia di konteks ini — JANGAN dikarang; arahkan user bertanya "cek harga <komoditas>".`;
    }
  }

  return {
    summary: `RINGKASAN STATISTIK: ${farmersDb.length} Petani Terdata, Luas ${totalLuas} Ha, Proyeksi Panen ${totalPanen} Ton.\nKomoditas: ${cropLine}.\nBelum Diverifikasi: ${unverified.length} petani.`,
    targetedDetails,
    marketHighlight,
    detailsType,
  };
}

async function callNineRouterChat(
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>,
  modelOverride?: string,
  options?: { signal?: AbortSignal; maxTokens?: number }
): Promise<string> {
  const cfg = getNineRouterConfig();
  if (!cfg.isConfigured) {
    throw new Error("9Router belum dikonfigurasi");
  }

  let model = modelOverride || cfg.model;
  if (model === "combo1") {
    model = "gpt-4.1";
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 16000);

  if (options?.signal) {
    options.signal.addEventListener("abort", () => {
      clearTimeout(timeout);
      controller.abort();
    });
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (cfg.key) {
    headers["Authorization"] = `Bearer ${cfg.key}`;
  }

  const doChatCall = async (modelToUse: string) => {
    return fetch(`${cfg.url}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: modelToUse,
        messages,
        temperature: 0.2,
        max_tokens: options?.maxTokens || 550,
      }),
      signal: controller.signal,
    });
  };

  try {
    let res = await doChatCall(model);

    if (!res.ok) {
      const errText = await res.text().catch(() => "");

      // Auto-fallback if 9Router mentions available models (e.g. integrator vscode-chat)
      const availableMatch = errText.match(/Available models:\s*\[([^\]]+)\]/i);
      if (availableMatch && availableMatch[1]) {
        const availableModels = availableMatch[1]
          .split(/[\s,]+/)
          .map((m) => m.trim().replace(/['"]/g, ""))
          .filter(Boolean);

        const candidate =
          availableModels.find((m) => m === "gpt-4.1" || m.includes("claude-fable") || m.includes("gpt")) ||
          availableModels[0];

        if (candidate && candidate !== model) {
          console.log(`[9Router] Model ${model} not permitted by gateway, auto-retrying with: ${candidate}`);
          const retryRes = await doChatCall(candidate);
          if (retryRes.ok) {
            const data: any = await retryRes.json();
            const content = data?.choices?.[0]?.message?.content;
            if (content) return content;
          }
        }
      }

      throw new Error(`9Router error ${res.status}: ${errText.substring(0, 200)}`);
    }

    const data: any = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error("Respon 9Router kosong atau tidak memiliki format choices[0].message.content");
    }
    return content;
  } finally {
    clearTimeout(timeout);
  }
}

// ==========================================
// NVIDIA NIM Provider (OpenAI-compatible /v1/chat/completions)
// Default: z-ai/glm-5.3-flash (gratis s.d. 40 RPM, multimodal teks+gambar).
// Cadangan utama Gemini; gagal -> 9Router -> Gemini -> rule_based.
// ==========================================
function getNimConfig() {
  let url = process.env.NVIDIA_NIM_URL?.trim() || "https://integrate.api.nvidia.com/v1";
  const key = process.env.NVIDIA_NIM_KEY?.trim() || "";
  const model = process.env.NVIDIA_NIM_MODEL?.trim() || "z-ai/glm-5.3-flash";
  url = url.replace(/\/+$/, "");
  if (!url.endsWith("/v1")) {
    url = `${url}/v1`;
  }
  const isConfigured = Boolean(key && key.length > 10);
  return { url, key, model, isConfigured };
}

async function callNimChat(
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>,
  modelOverride?: string,
  options?: { signal?: AbortSignal; maxTokens?: number; timeoutMs?: number }
): Promise<string> {
  const cfg = getNimConfig();
  if (!cfg.isConfigured) {
    throw new Error("NVIDIA NIM belum dikonfigurasi (NVIDIA_NIM_KEY kosong)");
  }
  const model = modelOverride || cfg.model;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), Math.max(1000, options?.timeoutMs || 7000));
  if (options?.signal) {
    if (options.signal.aborted) {
      clearTimeout(timeout);
      controller.abort();
    }
    options.signal.addEventListener("abort", () => {
      clearTimeout(timeout);
      controller.abort();
    });
  }
  try {
    const res = await fetch(`${cfg.url}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${cfg.key}`,
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.2,
        max_tokens: options?.maxTokens || 550,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`NIM error ${res.status}: ${errText.substring(0, 200)}`);
    }
    const data: any = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    // Model reasoning: konten bisa array parts -> gabung teksnya.
    const text = typeof content === "string" ? content : Array.isArray(content)
      ? content.map((p: any) => (typeof p === "string" ? p : p?.text || "")).join("")
      : "";
    if (!text) {
      throw new Error("Respon NIM kosong atau tanpa choices[0].message.content");
    }
    return text;
  } finally {
    clearTimeout(timeout);
  }
}

// ==========================================
// Meta Model API Provider (Hackathon: Muse Spark via https://api.meta.ai/v1)
// OpenAI-compatible /v1/chat/completions, auth: Bearer META_MODEL_KEY (format LLM|id|secret)
// Dipakai pertama bila dikonfigurasi; gagal -> 9Router -> Gemini -> rule_based.
// ==========================================
function getMetaModelConfig() {
  let url = process.env.META_MODEL_URL?.trim() || "https://api.meta.ai/v1";
  const key = process.env.META_MODEL_KEY?.trim() || "";
  const model = process.env.META_MODEL_MODEL?.trim() || "muse-spark-1.3";

  url = url.replace(/\/+$/, "");
  if (!url.endsWith("/v1")) {
    url = `${url}/v1`;
  }

  const isConfigured = Boolean(key && key.length > 10);
  return { url, key, model, isConfigured };
}

async function checkMetaModelHealth(): Promise<{ ok: boolean; latencyMs?: number; message?: string }> {
  const cfg = getMetaModelConfig();
  if (!cfg.isConfigured) {
    return { ok: false, message: "META_MODEL_KEY belum dikonfigurasi di environment." };
  }
  const startTime = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch(`${cfg.url}/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${cfg.key}` },
      signal: controller.signal,
    });
    const latency = Date.now() - startTime;
    if (res.ok) {
      return { ok: true, latencyMs: latency, message: `Terhubung ke Meta Model API (${cfg.model})` };
    }
    return { ok: false, latencyMs: latency, message: `Meta Model API status: ${res.status}` };
  } catch (err: any) {
    return { ok: false, message: err?.message || "Gagal menghubungi Meta Model API" };
  } finally {
    clearTimeout(timeout);
  }
}

async function callMetaModelChat(
  messages: Array<{ role: "system" | "user" | "assistant"; content: string }>,
  modelOverride?: string,
  options?: { signal?: AbortSignal; maxTokens?: number; timeoutMs?: number }
): Promise<string> {
  const cfg = getMetaModelConfig();
  if (!cfg.isConfigured) {
    throw new Error("Meta Model API belum dikonfigurasi (META_MODEL_KEY kosong)");
  }
  const model = modelOverride || cfg.model;
  const controller = new AbortController();
  // Muse Spark selalu reasoning sebelum menjawab -> default 25 dtk; chat oper 7 dtk via options.
  const timeout = setTimeout(() => controller.abort(), options?.timeoutMs || 25000);
  if (options?.signal) {
    options.signal.addEventListener("abort", () => {
      clearTimeout(timeout);
      controller.abort();
    });
  }
  try {
    const res = await fetch(`${cfg.url}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${cfg.key}`,
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.2,
        max_tokens: options?.maxTokens || 550,
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Meta Model API error ${res.status}: ${errText.substring(0, 200)}`);
    }
    const data: any = await res.json();
    const content = data?.choices?.[0]?.message?.content;
    if (!content) {
      throw new Error("Respon Meta Model API kosong atau tidak memiliki format choices[0].message.content");
    }
    return content;
  } finally {
    clearTimeout(timeout);
  }
}

// Lazy initialize Gemini client
let geminiClient: GoogleGenAI | null = null;
function getGemini(): GoogleGenAI | null {
  if (!geminiClient) {
    const key = process.env.GEMINI_API_KEY;
    if (key && key !== "MY_GEMINI_API_KEY") {
      geminiClient = new GoogleGenAI({ apiKey: key });
    }
  }
  return geminiClient;
}

// Helper to invoke Gemini with automatic model fallback & cancellation/token limit support
async function callGeminiGenerate(
  ai: GoogleGenAI,
  contents: any,
  options?: { signal?: AbortSignal; maxOutputTokens?: number; systemInstruction?: string }
): Promise<{ text: string; model: string }> {
  // lite dulu (1.8 dtk, teruji akurat); 3.5 reasoning (~9 dtk) hanya cadangan.
  // Keluarga 2.x/2.0 mati untuk kunci baru (404) -> jangan buang waktu retry.
  const models = ["gemini-3.1-flash-lite", "gemini-3.5-flash", "gemini-3-flash-preview", "gemini-3.8-flash"];
  let lastErr: any = null;

  for (const model of models) {
    if (options?.signal?.aborted) {
      throw new Error("AI Generation dibatalkan oleh pengguna (hemat biaya)");
    }
    let timer: any = null;
    try {
      // Pagu khusus Gemini: model reasoning (3.5-flash) memakai jatah output
      // untuk thinking internal; 550 token hanya menyisakan ~20 token teks
      // (finish=MAX_TOKENS di 59 karakter). Prompt "padat" tetap menekan
      // pemakaian aktual; pagu bukan belanja.
      const geminiBudget = Math.max(options?.maxOutputTokens || 550, 2048);
      const callPromise = ai.models.generateContent({
        model,
        contents,
        config: {
          maxOutputTokens: geminiBudget,
          abortSignal: options?.signal,
          temperature: 0.2,
          systemInstruction: options?.systemInstruction,
        },
      });
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timeout (15s) calling ${model}`)), 15000);
      });
      const res: any = await Promise.race([callPromise, timeoutPromise]);
      if (timer) clearTimeout(timer);
      // Ekstraksi robust: gabung semua part teks (res.text kadang parsial).
      let text = "";
      try {
        const parts = res?.candidates?.[0]?.content?.parts;
        if (Array.isArray(parts)) text = parts.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("");
      } catch {}
      if (!text && res && typeof res.text === "string") text = res.text;
      const finish = res?.candidates?.[0]?.finishReason || "?";
      if (text) {
        console.log(`[Gemini] model=${model} chars=${text.length} finish=${finish}`);
        return { text, model };
      }
      lastErr = new Error(`Respons kosong dari ${model} (finish=${finish})`);
    } catch (err: any) {
      if (timer) clearTimeout(timer);
      lastErr = err;
      if (options?.signal?.aborted || err?.name === "AbortError" || err?.message?.includes("Abort")) {
        throw new Error("AI Generation dibatalkan oleh pengguna (hemat biaya)");
      }
      const errMsg = err?.status || err?.message || err;
      console.log(`[Gemini Info] Model ${model} fallback triggered (${errMsg}), trying next available model...`);
    }
  }
  throw lastErr || new Error("All Gemini models failed");
}

// Universal AI Caller with Priority Chain, Cancellation Support & Token Guarding
// ---- F5: ack cepat untuk query berat (anti-abort forwarder 8 dtk) ----
// WA berpacu dengan LLM: bila > ACK_AFTER_MS, balas ack sekarang + jawaban
// asli susulan via sendWaText langsung (masih dalam sesi 24 jam user).
// 7000: jawaban terstruktur LLM p50 ~5-6 dtk; 1 dtk margin ke budget 8 dtk.
const ACK_AFTER_MS = Math.max(1000, Number(process.env.ACK_AFTER_MS || "7000") || 7000);
const ACK_BG_CAP_MS = Math.max(15000, Number(process.env.ACK_BG_CAP_MS || "45000") || 45000);
const ACK_TEXT = "⏳ Mohon izin memproses pertanyaan Anda, mohon tunggu sebentar. Jawabannya akan saya kirim segera setelah siap.";
const ACK_UNKNOWN = "Maaf, saya belum mengetahui hal ini. Terima kasih, ini akan menjadi bahan pengembangan Hai Tani.";
// F3: extractAckReplyText pindah ke lib/util.ts
// Susulan ack: kirim jawaban asli (v1 answer-only, tanpa simpan draf/registrasi).
function deliverAckFollowup(kind: "admin" | "petani", phone: string, question: string, p: Promise<{ text: string; provider: string; model: string }>): void {
  const t0 = Date.now();
  p.then(
    async (r) => {
      const extracted = extractAckReplyText(r.text);
      if (!extracted) { try { logFeedback(phone, "TIDAK_TAHU", question, "ack-followup kosong"); } catch {} }
      else if (extracted.includes("belum mengetahui hal ini")) { try { logFeedback(phone, "TIDAK_TAHU", question, "ack-followup jujur"); } catch {} }
      const reply = extracted || ACK_UNKNOWN;
      const sent = await sendWaText(phone, reply).catch((e) => ({ to: phone, ok: false as const, error: String(e).slice(0, 200) }));
      console.log(`[Ack] susulan ${kind} ${maskPhone(phone)} ${sent.ok ? "TERKIRIM" : "GAGAL " + (sent.error || "")} ${Date.now() - t0}ms`);
      try {
        trainingLog({ kind: "chat", channel: "wa", role: kind === "admin" ? "admin" : "petani", phoneHash: hashPhone(phone), in: clipText(`[ack-susulan] ${question}`), out: clipText(reply), provider: String(r.provider || ""), model: String(r.model || ""), ms: Date.now() - t0, intent: "ack_followup" });
      } catch { /* statistik saja */ }
      emitCanonicalEvent({ source: "wa-chat", entity: "ack", entityId: `ack-${Date.now().toString(36)}`, action: "followup", actor: phone, payload: { kind, ok: sent.ok } });
    },
    async (e) => {
      try { logFeedback(phone, "TIDAK_TAHU", question, "ack-followup gagal-LLM"); } catch {}
      const sent = await sendWaText(phone, ACK_UNKNOWN).catch((er) => ({ to: phone, ok: false as const, error: String(er).slice(0, 200) }));
      console.log(`[Ack] susulan ${kind} ${maskPhone(phone)} gagal-LLM (${String((e as any)?.message || e).slice(0, 80)}) kirim-jujur:${sent.ok ? "OK" : "GAGAL"}`);
      emitCanonicalEvent({ source: "wa-chat", entity: "ack", entityId: `ack-${Date.now().toString(36)}`, action: "followup_fail", actor: phone, payload: { kind, error: String((e as any)?.message || e).slice(0, 120) } });
    },
  );
}
async function callUniversalAI(
  systemPrompt: string,
  userPrompt: string,
  history?: Array<{ sender: string; text: string }>,
  options?: { signal?: AbortSignal; maxOutputTokens?: number; timeoutMs?: number }
): Promise<{ text: string; provider: "9router" | "gemini" | "meta" | "nim"; model: string }> {
  if (options?.signal?.aborted) {
    throw new Error("Operasi dibatalkan sebelum pengiriman (hemat token)");
  }

  const metaCfg = getMetaModelConfig();
  const nimCfg = getNimConfig();
  const nineRouterCfg = getNineRouterConfig();
  let nineRouterErr: any = null;
  let nimErr: any = null;
  let metaErr: any = null;

  // Compact conversation history: keep only last 2-3 exchanges, trim length
  const compactHistory = (history || [])
    .slice(-3)
    .map((h) => ({
      sender: h.sender,
      text: (h.text || "").length > 200 ? (h.text || "").slice(0, 200) + "..." : h.text,
    }));

  // Grounding korpus terverifikasi: tanpa hit => prompt utuh tak berubah.
  const refCtxAgro = blokReferensiLLM(userPrompt);
  const userAugmented = refCtxAgro ? `${refCtxAgro}\n\nPERTANYAAN (patuhi blok referensi di atas):\n"${userPrompt}"` : userPrompt;
  // Bangun messages OpenAI-compatible sekali; dipakai Meta, NIM & 9Router
  const chatMessages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
  if (systemPrompt) {
    chatMessages.push({ role: "system", content: systemPrompt });
  }
  for (const h of compactHistory) {
    chatMessages.push({
      role: h.sender === "bot" ? "assistant" : "user",
      content: h.text,
    });
  }
  chatMessages.push({ role: "user", content: userAugmented });

  // 1. Meta Model API (Muse Spark) bila dikonfigurasi — prioritas untuk hackathon.
  // Gagal-cepat 2.5 dtk: endpoint sering timeout; budget forwarder WA hanya 8 dtk.
  if (metaCfg.isConfigured) {
    try {
      const text = await callMetaModelChat(chatMessages, undefined, {
        signal: options?.signal,
        maxTokens: options?.maxOutputTokens || 550,
        timeoutMs: Math.min(options?.timeoutMs || 7000, 2500),
      });
      console.log(`[AI Dispatcher] Balasan via Meta Model API (${metaCfg.model})`);
      return { text, provider: "meta", model: metaCfg.model };
    } catch (err: any) {
      if (options?.signal?.aborted) throw err;
      metaErr = err;
      console.warn(`[Meta Model API Warning] Pemanggilan Meta gagal (${err.message}). Beralih ke 9Router...`);
    }
  }

  // 2. NVIDIA NIM (GLM) bila dikonfigurasi — cadangan utama saat Gemini gangguan.
  // Batas 6 dtk: NIM yang hang (0 byte, kasus 31 Okt 2026) harus gagal-cepat
  // ke Gemini, bukan menahan rantai.
  if (nimCfg.isConfigured) {
    try {
      const text = await callNimChat(chatMessages, undefined, {
        signal: options?.signal,
        maxTokens: options?.maxOutputTokens || 550,
        timeoutMs: Math.min(options?.timeoutMs || 7000, 6000),
      });
      console.log(`[AI Dispatcher] Balasan via NVIDIA NIM (${nimCfg.model})`);
      return { text, provider: "nim", model: nimCfg.model };
    } catch (err: any) {
      if (options?.signal?.aborted) throw err;
      nimErr = err;
      console.warn(`[NIM Warning] Pemanggilan NIM gagal (${err.message}). Beralih ke 9Router...`);
    }
  }

  // 3. Coba 9Router jika NINEROUTER_URL dikonfigurasi
  if (nineRouterCfg.isConfigured) {
    try {
      const text = await callNineRouterChat(chatMessages, undefined, {
        signal: options?.signal,
        maxTokens: options?.maxOutputTokens || 550,
      });
      console.log(`[AI Dispatcher] Balasan via 9Router (${nineRouterCfg.model})`);
      return { text, provider: "9router", model: nineRouterCfg.model };
    } catch (err: any) {
      if (options?.signal?.aborted) throw err;
      nineRouterErr = err;
      console.warn(`[9Router Warning] Pemanggilan 9Router gagal (${err.message}). Beralih ke Google Gemini...`);
    }
  }

  // 4. Fallback ke Google Gemini API
  const ai = getGemini();
  if (ai) {
    const historyFormatted = compactHistory
      .map((h: any) => `${h.sender === "bot" ? "Kang Tani AI" : "User"}: ${h.text}`)
      .join("\n");

    const contents = [
      {
        role: "user",
        parts: [
          {
            text: `${systemPrompt}\n\n${
              historyFormatted ? `RIWAYAT PERCAKAPAN SINGKAT:\n${historyFormatted}\n\n` : ""
            }PERTANYAAN PENGGUNA:\n"${userAugmented}"`,
          },
        ],
      },
    ];

    const g = await callGeminiGenerate(ai, contents, {
      signal: options?.signal,
      maxOutputTokens: options?.maxOutputTokens || 550,
    });
    console.log(`[AI Dispatcher] Balasan via Google Gemini API (${g.model})`);
    return { text: g.text, provider: "gemini", model: g.model };
  }

  throw new Error(
    metaErr || nimErr || nineRouterErr
      ? `AI gagal (Meta: ${metaErr?.message || "tidak dicoba"}; NIM: ${nimCfg.isConfigured ? nimErr?.message || "tidak dicoba" : "tidak dikonfigurasi"}; 9Router: ${nineRouterCfg.url || nineRouterCfg.key ? nineRouterErr?.message || "tidak dicoba" : "tidak dikonfigurasi"}; Gemini: ${getGemini() ? "gagal" : "tidak tersedia"})`
      : "Tidak ada provider AI yang aktif (META_MODEL_KEY, NVIDIA_NIM_KEY, NINEROUTER_URL, atau GEMINI_API_KEY belum diisi)"
  );
}

// ==========================================
// ERP Fase 5: Kas Tani, Stok Kios, HPP Komoditas (backend API dulu, tanpa chatbot)
// Kontrak RBAC: tulis wajib identitas dikenal (admin ATAU pemilik); baca tanpa
// identitas = mode dashboard (terbuka, konsisten dengan /api/farmers).
// ==========================================
const CASH_KATEGORI_MASUK = ["Penjualan Panen", "Subsidi/Bantuan", "Pinjaman", "Lainnya"];
const CASH_KATEGORI_KELUAR = [
  "Benih", "Pupuk", "Pestisida", "Upah Tenaga", "Sewa Lahan/Alat",
  "Transportasi", "Irigasi/BBM", "Cicilan", "Lainnya",
];
const STOCK_SATUAN = ["kg", "gram", "liter", "ml", "sak", "botol", "bungkus", "pak", "unit"];

// Alias nama sheet Apps Script untuk tulis-balik Lembar 3 (kas) & Lembar 4 (stok).
const CASH_SHEET_ALIASES = new Set(["lembar 3", "lembar3", "kas", "kas tani", "cash", "kas_tani"]);
const STOCK_SHEET_ALIASES = new Set(["lembar 4", "lembar4", "stok", "stok kios", "stock", "stok_kios"]);

function resolveErpScope(senderPhone?: string): { isAdmin: boolean; farmerId: string | null; supplierId: string | null } {
  const norm = normalizePhone(senderPhone);
  if (!norm) return { isAdmin: false, farmerId: null, supplierId: null };
  if (adminsDb.some((a) => a.aktif && normalizePhone(a.noHp) === norm)) return { isAdmin: true, farmerId: null, supplierId: null };
  const farmer = farmersDb.find((f) => normalizePhone(f.noHp) === norm);
  if (farmer) return { isAdmin: false, farmerId: farmer.id, supplierId: null };
  const supplier = suppliersDb.find((s) => normalizePhone(s.kontak) === norm);
  if (supplier) return { isAdmin: false, farmerId: null, supplierId: supplier.id };
  return { isAdmin: false, farmerId: null, supplierId: null };
}

// F3: csvCell pindah ke lib/routes/sheets.ts (satu-satunya pemakai).

// F3: sesi dashboard pindah ke lib/session.ts (initSession di startServer).

// F3: isValidIsoDate/isValidMusim pindah ke lib/util.ts

// F3: cashSaldo pindah ke lib/util.ts

function stockSaldo(supplierId: string, produk?: string): Array<{ produk: string; satuan: string; saldo: number }> {
  const norm = (p: string) => p.toLowerCase().trim();
  const agg = new Map<string, { produk: string; satuan: string; saldo: number }>();
  for (const m of stockDb) {
    if (m.supplierId !== supplierId) continue;
    if (produk && norm(m.produk) !== norm(produk)) continue;
    const key = `${norm(m.produk)}||${m.satuan}`;
    if (!agg.has(key)) agg.set(key, { produk: m.produk, satuan: m.satuan, saldo: 0 });
    const e = agg.get(key)!;
    if (m.arah === "MASUK") e.saldo += m.qty;
    else if (m.arah === "KELUAR") e.saldo -= m.qty;
    else e.saldo += m.qty; // PENYESUAIAN: qty boleh negatif untuk koreksi
  }
  return [...agg.values()];
}

// ---------- ERP: logika tulis bersama (dipakai endpoint REST & chatbot) ----------
function processCashEntry(data: any): { status: number; body: any } {
  const scope = resolveErpScope(data.senderPhone);
  if (!scope.isAdmin && !scope.farmerId) {
    return { status: 403, body: { error: "Identitas pencatat tidak dikenal. Sertakan senderPhone petani/admin terdaftar." } };
  }
  const farmerId = String(data.farmerId || "");
  if (!farmerId || !farmersDb.some((f) => f.id === farmerId)) {
    return { status: 400, body: { error: "farmerId tidak valid atau petani tidak ditemukan." } };
  }
  if (!scope.isAdmin && farmerId !== scope.farmerId) {
    return { status: 403, body: { error: "Petani hanya boleh mencatat kas miliknya sendiri." } };
  }
  const jenis = String(data.jenis || "").toUpperCase();
  if (jenis !== "MASUK" && jenis !== "KELUAR") {
    return { status: 400, body: { error: "jenis harus MASUK atau KELUAR." } };
  }
  const allowedKategori = jenis === "MASUK" ? CASH_KATEGORI_MASUK : CASH_KATEGORI_KELUAR;
  const kategori = String(data.kategori || "");
  if (!allowedKategori.includes(kategori)) {
    return { status: 400, body: { error: `kategori tidak valid untuk ${jenis}. Pilihan: ${allowedKategori.join(", ")}` } };
  }
  const jumlahRp = Number(data.jumlahRp);
  if (!Number.isInteger(jumlahRp) || jumlahRp <= 0) {
    return { status: 400, body: { error: "jumlahRp harus bilangan bulat Rupiah lebih dari 0." } };
  }
  const tanggal = data.tanggal ? String(data.tanggal) : new Date().toISOString().substring(0, 10);
  if (!isValidIsoDate(tanggal)) {
    return { status: 400, body: { error: "tanggal tidak valid (pakai format ISO, mis. 2026-10-28)." } };
  }
  if (!isValidMusim(data.musimTanam)) {
    return { status: 400, body: { error: "musimTanam harus format MT-YYYY-N, mis. MT-2026-1." } };
  }
  const nowMs = Date.now();
  const dupe = cashDb.find(
    (c) =>
      c.farmerId === farmerId &&
      c.jenis === jenis &&
      c.kategori === kategori &&
      c.jumlahRp === jumlahRp &&
      String(c.tanggal).substring(0, 10) === tanggal.substring(0, 10) &&
      nowMs - Date.parse(c.waktuCatat) < 5 * 60 * 1000,
  );
  if (dupe) {
    return { status: 409, body: { error: "Transaksi serupa baru saja dicatat (anti-duplikat 5 menit).", existingId: dupe.id } };
  }
  const record: CashTransaction = {
    id: nextId("KAS", cashDb.map((c) => c.id)),
    farmerId,
    tanggal,
    jenis: jenis as CashTransaction["jenis"],
    kategori,
    jumlahRp,
    komoditas: data.komoditas ? sanitizeText(data.komoditas, 60) : undefined,
    musimTanam: data.musimTanam ? String(data.musimTanam).trim() : undefined,
    catatan: data.catatan ? sanitizeText(data.catatan, 500) : undefined,
    dicatatOleh: data.senderPhone ? String(data.senderPhone) : "dashboard",
    waktuCatat: new Date().toISOString(),
    googleSheetRow: nextSheetRow(
      cashDb.map((c) => c.googleSheetRow),
      cashDb.length,
    ),
    syncStatus: "synced",
  };
  cashDb.unshift(record);
  saveCashToDisk();
  bumpDataVersion();
  emitCanonicalEvent({
    source: data.senderPhone ? "wa-chat" : "dashboard", entity: "cash", entityId: record.id,
    action: "create", actor: data.senderPhone,
    payload: { farmerId: record.farmerId, jenis: record.jenis, kategori: record.kategori, jumlahRp: record.jumlahRp, komoditas: record.komoditas, musimTanam: record.musimTanam },
  });
  return { status: 201, body: record };
}

function processStockEntry(data: any): { status: number; body: any } {
  const scope = resolveErpScope(data.senderPhone);
  if (!scope.isAdmin && !scope.supplierId) {
    return { status: 403, body: { error: "Hanya kios terdaftar atau admin yang boleh mencatat mutasi stok." } };
  }
  const supplierId = String(data.supplierId || "");
  if (!supplierId || !suppliersDb.some((s) => s.id === supplierId)) {
    return { status: 400, body: { error: "supplierId tidak valid atau kios tidak ditemukan." } };
  }
  if (!scope.isAdmin && supplierId !== scope.supplierId) {
    return { status: 403, body: { error: "Kios hanya boleh mencatat stok miliknya sendiri." } };
  }
  const produk = sanitizeText(data.produk, 80);
  if (!produk) {
    return { status: 400, body: { error: "produk wajib diisi." } };
  }
  const satuan = String(data.satuan || "");
  if (!STOCK_SATUAN.includes(satuan)) {
    return { status: 400, body: { error: `satuan tidak valid. Pilihan: ${STOCK_SATUAN.join(", ")}` } };
  }
  const arah = String(data.arah || "").toUpperCase();
  if (arah !== "MASUK" && arah !== "KELUAR" && arah !== "PENYESUAIAN") {
    return { status: 400, body: { error: "arah harus MASUK, KELUAR, atau PENYESUAIAN." } };
  }
  const qty = Number(data.qty);
  if (!Number.isFinite(qty) || qty <= 0) {
    return { status: 400, body: { error: "qty harus angka lebih dari 0." } };
  }
  const tanggal = data.tanggal ? String(data.tanggal) : new Date().toISOString().substring(0, 10);
  if (!isValidIsoDate(tanggal)) {
    return { status: 400, body: { error: "tanggal tidak valid (pakai format ISO, mis. 2026-10-28)." } };
  }
  if (arah === "KELUAR") {
    const cur = stockSaldo(supplierId, produk).find((s) => s.satuan === satuan);
    const sisa = cur ? cur.saldo : 0;
    if (sisa - qty < -1e-9) {
      return { status: 400, body: { error: `Stok tidak mencukupi. Sisa ${produk} (${satuan}): ${sisa}.` } };
    }
  }
  const record: StockMutation = {
    id: nextId("STM", stockDb.map((m) => m.id)),
    supplierId,
    produk,
    satuan,
    arah: arah as StockMutation["arah"],
    qty,
    hargaSatuanRp: data.hargaSatuanRp !== undefined ? Math.max(0, Math.floor(Number(data.hargaSatuanRp) || 0)) : undefined,
    tanggal,
    keterangan: data.keterangan ? sanitizeText(data.keterangan, 300) : undefined,
    dicatatOleh: data.senderPhone ? String(data.senderPhone) : "dashboard",
    waktuCatat: new Date().toISOString(),
    googleSheetRow: nextSheetRow(
      stockDb.map((m) => m.googleSheetRow),
      stockDb.length,
    ),
  };
  stockDb.unshift(record);
  saveStockToDisk();
  bumpDataVersion();
  emitCanonicalEvent({
    source: data.senderPhone ? "wa-chat" : "dashboard", entity: "stock", entityId: record.id,
    action: "create", actor: data.senderPhone,
    payload: { supplierId: record.supplierId, produk: record.produk, satuan: record.satuan, arah: record.arah, qty: record.qty },
  });
  return { status: 201, body: record };
}

function processHppGenerate(data: any): { status: number; body: any } {
  const scope = resolveErpScope(data.senderPhone);
  if (!scope.isAdmin && !scope.farmerId) {
    return { status: 403, body: { error: "Identitas tidak dikenal. Sertakan senderPhone petani/admin terdaftar." } };
  }
  const farmerId = String(data.farmerId || "");
  if (!farmerId || !farmersDb.some((f) => f.id === farmerId)) {
    return { status: 400, body: { error: "farmerId tidak valid atau petani tidak ditemukan." } };
  }
  if (!scope.isAdmin && farmerId !== scope.farmerId) {
    return { status: 403, body: { error: "Petani hanya boleh menghitung HPP miliknya sendiri." } };
  }
  const volumePanenKg = Number(data.volumePanenKg);
  if (!Number.isFinite(volumePanenKg) || volumePanenKg <= 0) {
    return { status: 400, body: { error: "volumePanenKg wajib angka lebih dari 0." } };
  }
  const komoditas = data.komoditas ? sanitizeText(data.komoditas, 60) : undefined;
  const musimTanam = data.musimTanam ? String(data.musimTanam).trim() : undefined;
  if (!isValidMusim(musimTanam)) {
    return { status: 400, body: { error: "musimTanam harus format MT-YYYY-N, mis. MT-2026-1." } };
  }
  let rows = cashDb.filter((c) => c.farmerId === farmerId);
  if (komoditas) rows = rows.filter((c) => (c.komoditas || "").toLowerCase() === komoditas.toLowerCase());
  if (musimTanam) rows = rows.filter((c) => c.musimTanam === musimTanam);
  const biayaRows = rows.filter((c) => c.jenis === "KELUAR");
  const totalBiayaRp = biayaRows.reduce((s, c) => s + c.jumlahRp, 0);
  const totalPendapatanRp = rows
    .filter((c) => c.jenis === "MASUK" && c.kategori === "Penjualan Panen")
    .reduce((s, c) => s + c.jumlahRp, 0);
  if (totalBiayaRp === 0) {
    return { status: 400, body: { error: "Belum ada biaya tercatat untuk filter ini. Catat biaya dulu via /api/cash." } };
  }
  const biayaPerKategori: Record<string, number> = {};
  for (const c of biayaRows) {
    biayaPerKategori[c.kategori] = (biayaPerKategori[c.kategori] || 0) + c.jumlahRp;
  }
  const hppPerKg = totalBiayaRp / volumePanenKg;
  const hargaJualPerKg = data.hargaJualPerKg !== undefined ? Number(data.hargaJualPerKg) : undefined;
  if (hargaJualPerKg !== undefined && (!Number.isFinite(hargaJualPerKg) || hargaJualPerKg < 0)) {
    return { status: 400, body: { error: "hargaJualPerKg harus angka 0 atau lebih." } };
  }
  const report: HppReport = {
    id: nextId("HPP", hppDb.map((h) => h.id)),
    farmerId,
    komoditas,
    musimTanam,
    totalBiayaRp,
    totalPendapatanRp,
    biayaPerKategori,
    volumePanenKg,
    hppPerKg: Math.round(hppPerKg * 100) / 100,
    hargaJualPerKg,
    marginPerKg: hargaJualPerKg !== undefined ? Math.round((hargaJualPerKg - hppPerKg) * 100) / 100 : undefined,
    marginPersen:
      hargaJualPerKg !== undefined && hargaJualPerKg > 0
        ? Math.round(((hargaJualPerKg - hppPerKg) / hargaJualPerKg) * 10000) / 100
        : undefined,
    generatedAt: new Date().toISOString(),
    generatedBy: data.senderPhone ? String(data.senderPhone) : "dashboard",
  };
  hppDb.unshift(report);
  saveHppToDisk();
  bumpDataVersion();
  emitCanonicalEvent({
    source: data.senderPhone ? "wa-chat" : "dashboard", entity: "hpp", entityId: report.id,
    action: "generate", actor: data.senderPhone,
    payload: { farmerId: report.farmerId, komoditas: report.komoditas, musimTanam: report.musimTanam, totalBiayaRp: report.totalBiayaRp, volumePanenKg: report.volumePanenKg, hppPerKg: report.hppPerKg },
  });
  return { status: 201, body: report };
}

export function createServerApp() {
  const app = express();
  const json1mb = express.json({ limit: "1mb", verify: (req: any, _res: any, buf: Buffer) => { if (req.url?.startsWith("/api/webhook/whatsapp")) req.rawBody = buf; } });
  // /api/wa-media membawa base64 media (+33% overhead, media s.d. 5MB) -> parser 8MB khusus rute itu.
  app.use("/api/wa-media", express.json({ limit: "8mb" }));
  app.use((req, res, next) => ((req.url || "").startsWith("/api/wa-media") ? next() : json1mb(req, res, next)));
  // ponytail: header minimal tanpa dep; tambah helmet saat production.
  app.use((_req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });
  // CORS untuk frontend Vercel -> backend tunnel. Same-origin lokal tak berubah.
  app.use((req: any, res, next) => {
    const origin = String(req.headers?.origin || "");
    let allowed = false;
    try {
      const host = new URL(origin).hostname;
      const extra = String(process.env.CORS_ORIGINS || "").split(",").map((s) => s.trim()).filter(Boolean);
      allowed = host.endsWith(".vercel.app") || extra.includes(origin) || extra.includes(host);
    } catch { allowed = false; }
    if (allowed) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Vary", "Origin");
    }
    if (req.method === "OPTIONS") {
      if (allowed) {
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type, x-tani-forward-secret");
        res.setHeader("Access-Control-Max-Age", "86400");
      }
      return res.status(204).end();
    }
    next();
  });
  // Rate-limit stdlib di jalur tulis. Baca (GET) bebas.
  const writeLimit = rateLimit(60, 60_000);
  app.use((req, _res, next) => (req.method === "POST" ? writeLimit(req as any, _res as any, next) : next()));

  // Health check endpoint
  // F3: health + misc publik/util pindah ke lib/routes/misc.ts
  registerMiscRoutes(app, {
    getFarmers: () => farmersDb,
    getSuppliers: () => suppliersDb,
    getCommodities: () => commoditiesDb,
    getAdmins: () => adminsDb,
    getCash: () => cashDb,
    getHpp: () => hppDb,
    getOffers: () => offersDb,
    getEvents: () => eventsDb,
    getNineRouterConfig,
    getMetaModelConfig,
    getNimConfig,
    getGemini,
    layaUrl: LAYA_URL,
    isLayaDown: () => Date.now() < layaUnavailableUntil,
    intentEngine: INTENT_ENGINE,
    isGeminiDecisionUp: () => Date.now() >= geminiDecisionUnavailableUntil,
    buildKartuPdf,
  });

  // GET pemakaian jatah gratis WA per nomor (router multi-nomor, admin saja)
  registerChatOpsRoutes(app, {
    getFarmersCount: () => farmersDb.length,
    getWebhookLogs: () => webhookLogs,
    freeQuota: WA_FREE_QUOTA,
    waNumbers,
    waUsage,
    waQuota,
  });

  // F3: status provider AI pindah ke lib/routes/providers.ts
  registerProvidersRoutes(app, {
    getNineRouterConfig,
    checkNineRouterHealth,
    getMetaModelConfig,
    checkMetaModelHealth,
    getGemini,
    layaUrl: LAYA_URL,
    intentEngine: INTENT_ENGINE,
    layaCooldownRemainingSec: () => Date.now() < layaUnavailableUntil
      ? Math.max(0, Math.round((layaUnavailableUntil - Date.now()) / 1000))
      : 0,
    isLayaDown: () => Date.now() < layaUnavailableUntil,
    isGeminiDecisionDown: () => Date.now() < geminiDecisionUnavailableUntil,
    decisionCacheSize: () => decisionCache.size,
    getDecisionIntent,
  });

  // F3: meta/status pindah ke lib/routes/providers.ts

  // F3: laya/status + laya/decide pindah ke lib/routes/providers.ts

  // GET penjaga kuota Gemini: probe 1 panggilan mungil; bila gagal dan
  // ?alert=1, kirim WA ke semua SUPER_ADMIN aktif. Dipanggil harian oleh
  // Cloud Scheduler (header x-tani-monitor-secret). Tanpa kunci tak bocor.
  // F3: AI (status, rekomendasi, transkrip, metrik) pindah ke lib/routes/ai.ts
  registerAiRoutes(app, {
    getFarmers: () => farmersDb,
    getCommodities: () => commoditiesDb,
    getAdmins: () => adminsDb,
    findAdmin,
    getGemini,
    getNineRouterConfig,
    getMetaModelConfig,
    callUniversalAI,
    callGeminiGenerate,
    sendWaText,
    trainingSaveMedia,
    trainingLog,
    transcribeAudioBuffer,
    getRec: () => ({ latest: latestRecommendation, hash: latestRecommendationDataHash, at: lastRecommendationGeneratedAt }),
    setRec: (latest, hash) => { latestRecommendation = latest; latestRecommendationDataHash = hash; lastRecommendationGeneratedAt = Date.now(); },
    bumpCacheHit: (tokens) => { totalCacheHits++; totalTokensSavedEstimate += tokens; },
    getMetrics: () => ({ hits: totalCacheHits, saved: totalTokensSavedEstimate, cacheSize: aiResponseCache.size, dataVersion: currentDataVersion }),
  });

  // F3: gerbang otorisasi pindah ke lib/authz.ts; CRUD admin ke lib/routes/admins.ts
  const { requireRequesterAdmin, requireSuperAdmin, requesterIdentity, requireAdminOrSelf } = createAuthz({
    getAdmins: () => adminsDb,
    findAdmin,
  });
  registerAdminsRoutes(app, {
    getAdmins: () => adminsDb,
    setAdmins: (rows) => { adminsDb = rows; },
    findAdmin,
    saveAdmins: saveAdminsToDisk,
    bumpDataVersion,
    requireSuperAdmin,
  });

  // Auth sesi dashboard: setup password sekali, login/logout, identitas sesi.
  registerAuthRoutes(app, {
    getAdmins: () => adminsDb,
    findAdmin,
    saveAdmins: saveAdminsToDisk,
    requireRequesterAdmin,
  });

  // F3: admins POST/DELETE pindah ke lib/routes/admins.ts

  // GET all registered farmers
  registerFarmersRoutes(app, {
    getFarmers: () => farmersDb,
    setFarmers: (rows) => { farmersDb = rows; },
    saveFarmers: saveFarmersToDisk,
    bumpDataVersion,
    emitCanonicalEvent,
    requireAdminOrSelf,
    requireRequesterAdmin,
  });

  // GET all agricultural suppliers / kiosks / offtakers
  registerSuppliersRoutes(app, {
    getSuppliers: () => suppliersDb,
    setSuppliers: (rows) => { suppliersDb = rows; },
    saveSuppliers: saveSuppliersToDisk,
    bumpDataVersion,
    saveSupplierRecord,
    requireAdminOrSelf,
    requireRequesterAdmin,
  });

  // F3: sheets pindah ke lib/routes/sheets.ts
  registerSheetsRoutes(app, {
    getFarmers: () => farmersDb,
    getSuppliers: () => suppliersDb,
    getCash: () => cashDb,
    getStock: () => stockDb,
    resolveErpScope,
    cleanHost,
    requireRequesterAdmin,
  });
  // F3: suppliers/export.csv lama terhapus (pindah ke lib/routes/sheets.ts)

  // F3: maps-key + agronomy/fertilizer pindah ke lib/routes/misc.ts

  // F3: audio-transcribe pindah ke lib/routes/ai.ts

  // POST media WA dari forwarder: voice ditranskrip lalu dijawab via /api/chat
  // internal; image dianalisis langsung. Media SELALU disimpan ke training store
  // dulu (simpan-dulu), recognition best-effort dengan jawaban jujur saat gagal.
  // F3: jalur masuk WA + webhook pindah ke lib/routes/wa.ts
  registerWaRoutes(app, {
    getAdmins: () => adminsDb,
    findAdmin,
    getFarmers: () => farmersDb,
    getCash: () => cashDb,
    getStock: () => stockDb,
    getWebhookLogs: () => webhookLogs,
    saveFarmersToDisk,
    saveCashToDisk,
    saveStockToDisk,
    bumpDataVersion,
    getUser,
    createUser,
    touchUser,
    emitCanonicalEvent,
    applyWaLocationToFarmer,
    handleFulfilLocation,
    handleFulfilFoto,
    doneReply,
    trainingSaveMedia,
    trainingLog,
    transcribeAudioBuffer,
    analyzeImageBuffer,
    parseDocumentBuffer,
    extractDocEntities,
    logDocument,
    cariReferensiTani,
    simpanKasusDiagnosa,
    extractFarmerFromText,
    saveFarmerRecord,
    getGemini,
    synthesizeSpeech,
    sendWaAudio,
    sendWaText,
    waNoteInbound,
    cashSheetAliases: CASH_SHEET_ALIASES,
    stockSheetAliases: STOCK_SHEET_ALIASES,
    cashKategoriMasuk: CASH_KATEGORI_MASUK,
    cashKategoriKeluar: CASH_KATEGORI_KELUAR,
    stockSatuan: STOCK_SATUAN,
    pplLine: PPL_LINE,
  });
  // F3: wa-media lama terhapus seluruhnya (pindah ke lib/routes/wa.ts)

  // POST lokasi WA dari forwarder: ShareLoc (msg.location Meta) -> koordinat
  // petani. Auth sama seperti /api/wa-media (sesi admin atau forwarder resmi).
  // F3: wa-location pindah ke lib/routes/wa.ts

  // ============ ERP Fase 5: Kas Tani ============
  // POST catat transaksi kas (tulis wajib identitas dikenal)
  registerErpRoutes(app, {
    getCash: () => cashDb,
    getStock: () => stockDb,
    getHpp: () => hppDb,
    processCashEntry,
    processStockEntry,
    processHppGenerate,
    resolveErpScope,
    stockSaldo,
  });

  // GET ekspor CSV kas tani (Lembar 3)
  // F3: cash/stock export.csv pindah ke lib/routes/sheets.ts

  // ============ Fitur Impor Berkas Dinas (PDF/DOCX/XLSX) ============
  // Raw data dinas -> parse tabel otomatis -> DB -> dashboard refresh via onRefresh().
  const dinasUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      cb(null, /\.(pdf|docx|xlsx)$/i.test(file.originalname || ""));
    },
  });

  const FARMER_COL_KEYWORDS: Record<string, string[]> = {
    nama: ["nama", "name", "petani"],
    noHp: ["hp", "handphone", "telepon", "telp", "phone", "kontak", "wa", "nomor"],
    komoditas: ["komoditas", "komoditi", "tanaman"],
    varietas: ["varietas", "jenis"],
    luasLahan: ["luas", "hektar", "lahan"],
    alamat: ["alamat", "desa", "dusun", "kecamatan"],
    kabupaten: ["kabupaten", "kota", "kab"],
    estimasiPanen: ["panen", "estimasi"],
    statusVerifikasi: ["status", "verifikasi"],
  };
  const SUPPLIER_COL_KEYWORDS: Record<string, string[]> = {
    nama: ["nama", "name", "toko", "kios"],
    kategori: ["kategori", "jenis"],
    kontak: ["kontak", "hp", "telepon", "telp", "phone", "wa", "nomor"],
    alamat: ["alamat", "desa", "dusun", "kecamatan"],
    kabupaten: ["kabupaten", "kota", "kab"],
    produkUnggulan: ["produk", "unggulan", "komoditas"],
    stokTersedia: ["stok", "sedia", "ready"],
  };

  function splitRowCells(line: string): string[] {
    if (line.includes("\t")) return line.split("\t").map((s) => s.trim());
    const parts = line.split(/\s{2,}/).map((s) => s.trim()).filter(Boolean);
    return parts.length > 1 ? parts : [line.trim()];
  }

  function detectHeaderRow(rows: string[][], keywords: Record<string, string[]>): number {
    const allKw = new Set(Object.values(keywords).flat().map((k) => k.toLowerCase()));
    let best = -1;
    let bestHits = 0;
    const limit = Math.min(rows.length, 15);
    for (let i = 0; i < limit; i++) {
      if (rows[i].length < 2) continue;
      let hits = 0;
      for (const c of rows[i]) {
        const cl = c.toLowerCase();
        for (const k of allKw) {
          if (cl.includes(k)) { hits++; break; }
        }
      }
      if (hits >= 2 && hits > bestHits) { bestHits = hits; best = i; }
    }
    return best;
  }

  function headerKeywordHits(text: string, keywords: Record<string, string[]>): number {
    const allKw = new Set(Object.values(keywords).flat().map((k) => k.toLowerCase()));
    const cl = text.toLowerCase();
    let hits = 0;
    for (const k of allKw) if (cl.includes(k)) hits++;
    return hits;
  }

  // Ekstraksi pola untuk baris teks tanpa kolom jelas (mis. hasil PDF):
  // telepon + luas + komoditas (gazetteer) + kabupaten (gazetteer), sisa = nama.
  function extractPatternFields(line: string, entity: string): Record<string, string> | null {
    let rest = ` ${line} `;
    const out: Record<string, string> = {};
    const phone = rest.match(/(\+?62[\d\s\-.]{9,}|08[\d\s\-.]{9,})/);
    if (phone) { out.noHp = phone[1].trim(); out.kontak = phone[1].trim(); rest = rest.replace(phone[0], " "); }
    if (entity === "farmers") {
      const luas = rest.match(/([\d][\d.,]*)\s*(hektare|hektar|ha\b|m2|meter persegi)?/i);
      if (luas) { out.luasLahan = luas[0].trim(); rest = rest.replace(luas[0], " "); }
      for (const c of commoditiesDb) {
        if (c.nama && rest.toLowerCase().includes(c.nama.toLowerCase())) {
          out.komoditas = c.nama; rest = rest.replace(new RegExp(c.nama, "i"), " "); break;
        }
      }
      const kabs = [...new Set(farmersDb.map((f) => f.kabupaten).filter(Boolean))];
      for (const k of kabs) {
        if (k.length >= 4 && rest.toLowerCase().includes(k.toLowerCase())) {
          out.kabupaten = k; rest = rest.replace(new RegExp(k, "i"), " "); break;
        }
      }
    } else {
      for (const k of ["pupuk", "urea", "npk", "bibit", "benih", "pestisida", "obat", "alat", "traktor", "padi", "jagung", "cabai", "bawang"]) {
        if (rest.toLowerCase().includes(k)) { out.produkUnggulan = k; break; }
      }
    }
    const nama = rest.replace(/[-–—:|;,.]+/g, " ").replace(/\s+/g, " ").trim();
    if (!nama || /^\d+$/.test(nama)) return null;
    out.nama = nama;
    // Baris diterima bila nama + minimal satu identitas kuat.
    // Luas saja tidak cukup (angka footer/header bisa lolos sebagai luas).
    if (entity === "farmers") {
      if (!out.noHp && !out.komoditas && !out.kabupaten) return null;
    } else {
      if (!out.kontak && !out.produkUnggulan) return null;
    }
    return out;
  }

  function mapDinasColumns(header: string[], keywords: Record<string, string[]>): (string | null)[] {
    return header.map((h) => {
      const hl = h.toLowerCase();
      for (const [field, kws] of Object.entries(keywords)) {
        if (kws.some((k) => hl.includes(k))) return field;
      }
      return null;
    });
  }

  function parseLuasHa(raw: string): number | undefined {
    let t = String(raw || "").toLowerCase();
    const isM2 = /m2|meter persegi/.test(t);
    // Hapus token satuan DULU agar angka satuan (mis. "2" pada "m2") tak menempel ke angka luas
    t = t.replace(/meter persegi|hektare|hektar|m2|\bha\b/g, " ");
    let num = t.replace(/[^0-9,.\-]/g, "");
    if (num.includes(",")) num = num.replace(/\./g, "").replace(",", ".");
    const n = parseFloat(num);
    if (!Number.isFinite(n) || n <= 0 || n > 100000) return undefined;
    return isM2 ? Math.round((n / 10000) * 10000) / 10000 : n;
  }

  async function extractDinasTable(buf: Buffer, ext: string): Promise<{ rows: string[][]; source: string }> {
    if (ext === "xlsx") {
      // Parse di worker sekali pakai + batas 20 detik: SheetJS 0.18.5 di npm
      // memuat CVE proto-pollution & ReDoS tanpa patch upstream, jadi berkas
      // crafted tidak boleh menyentuh event loop / prototipe proses utama.
      const { Worker } = await import("worker_threads");
      const b64 = buf.toString("base64");
      const workerPath = path.join(process.cwd(), "lib", "dinas-xlsx-worker.cjs");
      const rows: string[][] = await new Promise((resolve, reject) => {
        let done = false;
        let w: any;
        try {
          w = new Worker(workerPath, { workerData: { b64 } });
        } catch (e) {
          reject(e);
          return;
        }
        const t = setTimeout(() => {
          if (done) return;
          done = true;
          try { w.terminate(); } catch {}
          reject(Object.assign(new Error("Berkas XLSX ditolak: waktu urai habis (kemungkinan berkas crafted)."), { statusCode: 400 }));
        }, 20000);
        w.on("message", (m: any) => {
          if (done) return;
          done = true;
          clearTimeout(t);
          try { w.terminate(); } catch {}
          if (m && m.ok) resolve(m.rows);
          else reject(Object.assign(new Error("Berkas XLSX ditolak: " + (m?.error || "gagal urai")), { statusCode: 400 }));
        });
        w.on("error", (e: any) => {
          if (done) return;
          done = true;
          clearTimeout(t);
          reject(Object.assign(new Error("Berkas XLSX ditolak: " + (e?.message || e)), { statusCode: 400 }));
        });
      });
      return { rows, source: "sheet1" };
    }
    if (ext === "docx") {
      const mammoth: any = await import("mammoth");
      const html = (await mammoth.convertToHtml({ buffer: buf })).value as string;
      const tables: string[][][] = [];
      for (const tm of html.matchAll(/<table[\s\S]*?<\/table>/gi)) {
        const trows: string[][] = [];
        for (const rm of tm[0].matchAll(/<tr[\s\S]*?<\/tr>/gi)) {
          const cells = [...rm[0].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) =>
            m[1].replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").trim(),
          );
          if (cells.length) trows.push(cells);
        }
        if (trows.length) tables.push(trows);
      }
      if (tables.length) {
        tables.sort((a, b) => b.length - a.length);
        return { rows: tables[0], source: "docx-table" };
      }
      // Fallback: baris <tr> tanpa pembungkus <table> (docx minimal)
      const bareRows: string[][] = [];
      for (const rm of html.matchAll(/<tr[\s\S]*?<\/tr>/gi)) {
        const cells = [...rm[0].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) =>
          m[1].replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").trim(),
        );
        if (cells.length > 1) bareRows.push(cells);
      }
      if (bareRows.length) return { rows: bareRows, source: "docx-rows" };
      const raw = (await mammoth.extractRawText({ buffer: buf })).value as string;
      return { rows: raw.split(/\r?\n/).map((l) => splitRowCells(l)).filter((r) => r.some((c) => c)), source: "docx-text" };
    }
    // pdf: teks per baris -> inferensi kolom
    const pdfMod: any = await import("pdf-parse");
    const parser = new pdfMod.PDFParse({ data: buf });
    const out = await parser.getText();
    const text = typeof out === "string" ? out : String(out?.text ?? "");
    return { rows: text.split(/\r?\n/).map((l: string) => splitRowCells(l)).filter((r) => r.some((c) => c)), source: "pdf-text" };
  }

  app.post(
    "/api/upload",
    requireSession(),
    (req, res, next) => {
      dinasUpload.single("file")(req as any, res as any, (err: any) => {
        if (err) {
          return res.status(400).json({ error: "Berkas ditolak (maks 10 MB, format PDF/DOCX/XLSX)." });
        }
        next();
      });
    },
    async (req, res) => {
      try {
        const body = (req as any).body || {};
        const scope = resolveErpScope(body.senderPhone);
        if (!scope.isAdmin) {
          return res.status(403).json({ error: "Impor berkas hanya untuk admin/PPL terdaftar." });
        }
        const entity = String(body.entity || "farmers");
        if (entity !== "farmers" && entity !== "suppliers") {
          return res.status(400).json({ error: "entity harus farmers atau suppliers." });
        }
        const f = (req as any).file as { buffer: Buffer; originalname: string; size: number } | undefined;
        if (!f || !f.buffer) {
          return res.status(400).json({ error: "Berkas PDF/DOCX/XLSX (maks 10 MB) wajib diunggah pada field file." });
        }
        const ext = (f.originalname.split(".").pop() || "").toLowerCase();
        if (!["pdf", "docx", "xlsx"].includes(ext)) {
          return res.status(400).json({ error: "Format tidak didukung. Pakai PDF, DOCX, atau XLSX." });
        }
        // Arsip berkas mentah untuk audit
        try {
          const upDir = path.join(DATA_DIR, "uploads");
          if (!fs.existsSync(upDir)) fs.mkdirSync(upDir, { recursive: true });
          const safeName = `${Date.now()}-${f.originalname.replace(/[^a-zA-Z0-9.\-_]/g, "_")}`;
          fs.writeFileSync(path.join(upDir, safeName), f.buffer);
        } catch {}
        const { rows, source } = await extractDinasTable(f.buffer, ext);
        const keywords = entity === "farmers" ? FARMER_COL_KEYWORDS : SUPPLIER_COL_KEYWORDS;
        const hi = detectHeaderRow(rows, keywords);
        // Tanpa header tabel jelas -> ekstraksi pola per baris (mis. teks PDF)
        const usePattern = hi < 0;
        const colMap = usePattern ? [] : mapDinasColumns(rows[hi], keywords);
        let inserted = 0;
        const skipped: Array<{ row: number; reason: string }> = [];
        const ids: string[] = [];
        const nowIso = new Date().toISOString();
        for (let i = (usePattern ? 0 : hi + 1); i < rows.length; i++) {
          const cells = rows[i];
          if (!cells.length || cells.every((c) => !c)) continue;
          const rowNo = i + 1;
          let get: (cellsOrField: any, field?: string) => string;
          if (usePattern) {
            const line = cells.join(" ");
            if (/^\s*--.*--\s*$/.test(line) || /^\s*\d+\s+of\s+\d+\s*$/i.test(line)) continue; // footer PDF
            if (headerKeywordHits(line, keywords) >= 2) continue; // baris judul
            const pf = extractPatternFields(line, entity);
            if (!pf) { skipped.push({ row: rowNo, reason: "baris tidak terbaca sebagai data" }); continue; }
            get = (c: any, f?: string) => pf[f ?? c] || "";
          } else {
            get = (c: any, f?: string) => {
              const field = f ?? c;
              const idx = colMap.indexOf(field);
              return idx >= 0 ? (cells[idx] || "").trim() : "";
            };
          }
          if (entity === "farmers") {
            const nama = sanitizeText(get(cells, "nama"), 100);
            if (!nama) { skipped.push({ row: rowNo, reason: "nama kosong" }); continue; }
            const noHp = get(cells, "noHp") || "+62 8xx-xxxx-xxxx";
            const dup = farmersDb.find(
              (x) => x.nama.toLowerCase() === nama.toLowerCase() && normalizePhone(x.noHp) === normalizePhone(noHp),
            );
            if (dup) { skipped.push({ row: rowNo, reason: `duplikat ${dup.id}` }); continue; }
            const luas = parseLuasHa(get(cells, "luasLahan"));
            const rec: FarmerRecord = {
              id: nextId("TANI", farmersDb.map((x) => x.id)),
              timestamp: nowIso.replace("T", " ").substring(0, 19),
              nama,
              noHp,
              alamat: sanitizeText(get(cells, "alamat"), 200) || "Impor berkas dinas",
              kabupaten: sanitizeText(get(cells, "kabupaten"), 60) || "Subang",
              luasLahan: luas ?? 0,
              luasLahanFormatted: luas ? `${luas} Ha` : "Belum diukur",
              komoditas: sanitizeText(get(cells, "komoditas"), 60) || "Belum diketahui",
              varietas: sanitizeText(get(cells, "varietas"), 60) || "Lokal Unggul",
              estimasiPanen: sanitizeText(get(cells, "estimasiPanen"), 60) || "-",
              estimasiHasilTon: 0,
              statusVerifikasi: "Menunggu Verifikasi",
              catatanAI: `Impor berkas ${f.originalname} — menunggu verifikasi PPL.`,
              syncStatus: "synced",
              googleSheetRow: nextSheetRow(
                farmersDb.map((x) => x.googleSheetRow),
                farmersDb.length,
              ),
              latitude: -6.5 + (Math.random() * 0.1 - 0.05),
              longitude: 107.5 + (Math.random() * 0.1 - 0.05),
            };
            farmersDb.unshift(rec);
            ids.push(rec.id);
            inserted++;
          } else {
            const nama = sanitizeText(get(cells, "nama"), 100);
            if (!nama) { skipped.push({ row: rowNo, reason: "nama kosong" }); continue; }
            const kontak = get(cells, "kontak") || "-";
            const dup = suppliersDb.find(
              (x) => x.nama.toLowerCase() === nama.toLowerCase() && x.kontak === kontak,
            );
            if (dup) { skipped.push({ row: rowNo, reason: `duplikat ${dup.id}` }); continue; }
            const rec: SupplierRecord = {
              id: nextId("SUP", suppliersDb.map((x) => x.id)),
              nama,
              kategori: "Pupuk & Saprodi",
              kontak,
              alamat: sanitizeText(get(cells, "alamat"), 200) || "Impor berkas dinas",
              kabupaten: sanitizeText(get(cells, "kabupaten"), 60) || "Subang",
              latitude: -7.0 + (Math.random() * 0.1 - 0.05),
              longitude: 108.5 + (Math.random() * 0.1 - 0.05),
              statusKemitraan: "Mitra Aktif",
              produkUnggulan: get(cells, "produkUnggulan")
                ? get(cells, "produkUnggulan").split(/[,;/|]/).map((s) => s.trim()).filter(Boolean)
                : [],
              stokTersedia: sanitizeText(get(cells, "stokTersedia"), 60) || undefined,
              googleSheetRow: nextSheetRow(
                suppliersDb.map((x) => x.googleSheetRow),
                suppliersDb.length,
              ),
            };
            suppliersDb.unshift(rec);
            ids.push(rec.id);
            inserted++;
          }
        }
        const usable = inserted > 0 || skipped.some((s) => s.reason !== "baris tidak terbaca sebagai data");
        if (!usable) {
          return res.status(400).json({
            error: "Tidak ada baris data yang terbaca. Pastikan berkas memuat tabel berjudul kolom (mis. Nama, No HP, Komoditas, Luas, Kabupaten) atau baris teks berisi nama + nomor HP/luas.",
            source,
          });
        }
        if (entity === "farmers") saveFarmersToDisk();
        else saveSuppliersToDisk();
        bumpDataVersion();
        res.status(201).json({
          filename: f.originalname,
          entity,
          source,
          inserted,
          skipped,
          ids,
        });
      } catch (err: any) {
        console.error("[Upload Error]", err?.message);
        const code = err?.statusCode === 400 ? 400 : 500;
        res.status(code).json({ error: code === 400 ? err.message : "Gagal mengurai berkas: " + (err?.message || "Internal error") });
      }
    },
  );

  // F3: harga/komoditas/needs pindah ke lib/routes/prices.ts
  registerPricesRoutes(app, {
    getCommodities: () => commoditiesDb,
    getFruitPrices: () => fruitPricesDb,
    getNeeds: () => needsDb,
    getFarmers: () => farmersDb,
    getSuppliers: () => suppliersDb,
    fetchHargaPasar,
    fetchHargaMantung,
    fetchHargaBuah,
    saveFruitToDisk,
    nextFruitId,
    saveNeedsToDisk,
    nextNeedId,
    bumpDataVersion,
    requireRequesterAdmin,
  });

  // F3: harga-pasar + fruit-prices GET pindah ke lib/routes/prices.ts
  // F3: fruit-prices POST/DELETE pindah ke lib/routes/prices.ts

  // Kemitraan: daftar penawaran buyer (baca; tulis hanya catatan admin).
  registerOffersRoutes(app, {
    getOffers: () => offersDb,
    saveOffers: saveOffersToDisk,
    bumpDataVersion,
    evalOffer,
    requireRequesterAdmin,
  });

  // F3: farmer-needs pindah ke lib/routes/prices.ts
  // F3: farmer-needs POST pindah ke lib/routes/prices.ts
  // F3: farmer-needs PATCH/DELETE pindah ke lib/routes/prices.ts

  // F3: commodities/update pindah ke lib/routes/prices.ts

  // POST jalankan detektor EWS sekarang atas data cache (admin).
  registerNotificationsRoutes(app, {
    getNotifications: () => notificationsDb,
    getCommodities: () => commoditiesDb,
    getFarmers: () => farmersDb,
    getPasarCache: () => pasarCache,
    detectPriceAnomalies,
    broadcastWaText,
    broadcastWaTemplate,
    openerTemplate: WA_OPENER_TEMPLATE,
    requireRequesterAdmin,
  });

  // F3: aktivitas pindah ke lib/routes/misc.ts

  // F3: strategic-recommendation GET pindah ke lib/routes/ai.ts

  // F3: strategic/generate (bagian cache) pindah ke lib/routes/ai.ts
  // F3: strategic/generate (bagian AI) pindah ke lib/routes/ai.ts

  // Handler for Agronomy Fertilizer Recommendations
  function handleAgronomyFertilizerQuery(
    message: string,
    currentDraft: Partial<FarmerRecord> = {}
  ): { reply: string; quickReplies: string[] } | null {
    const lower = (message || "").toLowerCase();
    const hasFertilizerIntent =
      lower.includes("pupuk") ||
      lower.includes("dosis") ||
      lower.includes("pemupukan") ||
      lower.includes("urea") ||
      lower.includes("phonska") ||
      lower.includes("npk") ||
      lower.includes("takaran");

    // P0-1: "cek harga pupuk urea" = pertanyaan HARGA -> lolos ke cabang harga.
    if (/harga|berapa|cari harga|info harga|cek harga/.test(lower) && !/dosis|takaran|pemupukan|jadwal|fase|kapan|bagaimana|cara memupuk/.test(lower)) return null;
    if (!hasFertilizerIntent) return null;

    // Determine commodity
    let crop = currentDraft.komoditas || "";
    if (lower.includes("padi") || lower.includes("beras")) crop = "Padi";
    else if (lower.includes("jagung")) crop = "Jagung Hibrida";
    else if (lower.includes("cabai") || lower.includes("cabe")) crop = "Cabai Rawit";
    else if (lower.includes("bawang")) crop = "Bawang Merah";
    else if (lower.includes("kedelai")) crop = "Kedelai";
    else if (!crop) crop = "Padi";

    // Determine area in Ha
    let areaHa = currentDraft.luasLahan || 1.0;
    const haMatch = lower.match(/(\d+(?:[.,]\d+)?)\s*(?:ha|hektar)/i);
    if (haMatch && haMatch[1]) {
      areaHa = parseFloat(haMatch[1].replace(",", "."));
    } else {
      const m2Match = lower.match(/(\d+(?:[.,]\d+)?)\s*(?:m2|meter)/i);
      if (m2Match && m2Match[1]) {
        areaHa = parseFloat(m2Match[1].replace(",", ".")) / 10000;
      }
    }

    const fert = calculateFertilizerRecommendation(crop, areaHa);

    const pupukLines = fert.pupuk
      .map(
        (p) =>
          `• *${p.jenis}*: *${p.totalKg.toLocaleString("id-ID")} kg* (~${p.totalKarung50kg} Zak @50kg)\n  _${p.keterangan}_`
      )
      .join("\n");

    const jadwalLines = fert.jadwalAplikasi
      .map((j) => `📍 *${j.fase}* (${j.waktuHST}):\n  - ${j.komposisi}\n  - _Aplikasi:_ ${j.caraAplikasi}`)
      .join("\n\n");

    const tipsLines = fert.catatanKhusus.map((t) => `✓ ${t}`).join("\n");

    const reply =
      `🌾 *Rekomendasi Dosis Pemupukan Berimbang Standar Balitbangtan RI*\n\n` +
      `Bpk/Ibu, berikut rekomendasi kebutuhan pupuk berimbang untuk komoditas *${fert.komoditas}* pada luasan lahan *${fert.luasLahanHa} Ha (${fert.luasLahanM2.toLocaleString("id-ID")} m²)*:\n\n` +
      `📦 *Total Kebutuhan Pupuk:*\n${pupukLines}\n\n` +
      `📅 *Jadwal & Fase Pemupukan:*\n${jadwalLines}\n\n` +
      `💡 *Petunjuk Agronomi Lapangan:*\n${tipsLines}\n\n` +
      `💡 *Catatan:* Dosis dapat disesuaikan dengan uji tanah (PUTS) setempat. Bapak/Ibu juga dapat mencetak Surat Registrasi Lahan & Petani lengkap dengan tabel dosis ini.` + rujukanPupuk(crop);

    return {
      reply,
      quickReplies: [
        `Cetak Kartu Tani (${fert.luasLahanHa} Ha)`,
        "Konsultasi Hama & Penyakit",
        "Cek Harga Pasar Terkini",
        "Daftarkan Lahan ke Sheets",
      ],
    };
  }

  // Handler for Natural Language Analytics & Aggregations
  function handleNaturalLanguageAnalyticsQuery(
    message: string,
    isAdmin: boolean
  ): { reply: string; quickReplies: string[] } | null {
    if (!isAdmin) return null;
    const lower = (message || "").toLowerCase();

    // Registrasi ("mendaftarkan petani") mengandung "daftar"+"petani" — jangan
    // biarkan analitik menyergapnya. Kecuali ada kualifikasi listing eksplisit.
    if (isRegistrationQuery(lower) && !isListingQuery(lower)) return null;

    const isAnalyticsIntent = isAnalyticsQuery(lower);

    if (!isAnalyticsIntent) return null;

    const totalLuas = farmersDb.reduce((acc, f) => acc + (f.luasLahan || 0), 0);
    const totalPanen = farmersDb.reduce((acc, f) => acc + (f.estimasiHasilTon || 0), 0);
    const totalPetani = farmersDb.length;

    // Filter by Commodity
    let targetCrop = "";
    if (lower.includes("padi") || lower.includes("beras")) targetCrop = "Padi";
    else if (lower.includes("jagung")) targetCrop = "Jagung";
    else if (lower.includes("cabai") || lower.includes("cabe")) targetCrop = "Cabai";
    else if (lower.includes("bawang")) targetCrop = "Bawang";

    // Filter by Region
    let targetKab = "";
    const kabList = ["subang", "karawang", "indramayu", "magetan", "kediri", "brebes", "cianjur", "bogor", "garut", "majalengka"];
    for (const k of kabList) {
      if (lower.includes(k)) {
        targetKab = k;
        break;
      }
    }

    // Filter by Verification Status
    const isUnverifiedQuery =
      lower.includes("belum verifikasi") ||
      lower.includes("menunggu verifikasi") ||
      lower.includes("unverified") ||
      lower.includes("belum diverifikasi");

    if (isUnverifiedQuery) {
      const unverified = farmersDb.filter((f) => f.statusVerifikasi !== "Terverifikasi");
      if (unverified.length === 0) {
        return {
          reply: `🟢 *Seluruh Data Petani Telah Terverifikasi!*\n\nSemua ${totalPetani} data petani di Google Sheets saat ini berstatus *Terverifikasi* resmi oleh petugas dinas dan PPL lapangan.`,
          quickReplies: ["Rekap Total Panen", "Cek Anomali Pasar", "Ekspor ke Sheets"],
        };
      }

      const listText = unverified
        .map(
          (f, i) =>
            `${i + 1}. *${f.nama}* (${f.komoditas}, ${f.luasLahan} Ha) di ${f.kabupaten || f.alamat} - _${f.statusVerifikasi}_\n   Catatan: ${f.catatanAI || "Menunggu tinjauan PPL"}`
        )
        .join("\n\n");

      return {
        reply: `📋 *Daftar Petani Menunggu Verifikasi Lapangan (${unverified.length} Petani):*\n\n${listText}\n\n💡 Admin dapat memverifikasi langsung melalui tombol aksi atau di tab Google Sheets.`,
        quickReplies: ["Verifikasi Semua", "📊 Rekap Semua Petani", "⚠️ Cek Belum Verifikasi"],
      };
    }

    let filtered = [...farmersDb];
    if (targetCrop) {
      filtered = filtered.filter((f) => f.komoditas.toLowerCase().includes(targetCrop.toLowerCase()));
    }
    if (targetKab) {
      filtered = filtered.filter(
        (f) =>
          (f.kabupaten && f.kabupaten.toLowerCase().includes(targetKab)) ||
          (f.alamat && f.alamat.toLowerCase().includes(targetKab))
      );
    }

    const fLuas = filtered.reduce((acc, f) => acc + (f.luasLahan || 0), 0);
    const fPanen = filtered.reduce((acc, f) => acc + (f.estimasiHasilTon || 0), 0);

    const scopeTitle = [
      targetCrop ? `Komoditas *${targetCrop}*` : "Seluruh Komoditas",
      targetKab ? `Wilayah *${targetKab.toUpperCase()}*` : "Seluruh Sentra",
    ].join(" di ");

    const farmerSummaryList = filtered
      .slice(0, 5)
      .map((f) => `• *${f.nama}*: ${f.luasLahan} Ha, est. ${f.estimasiHasilTon} Ton (${f.statusVerifikasi})`)
      .join("\n");

    const reply =
      `📊 *Laporan Agregasi Spasial Pertanian Real-Time*\n` +
      `Cakupan: ${scopeTitle}\n\n` +
      `• *Jumlah Petani Terdata:* *${filtered.length} Petani*\n` +
      `• *Total Luas Lahan:* *${fLuas.toFixed(1)} Hektar* (${(fLuas * 10000).toLocaleString("id-ID")} m²)\n` +
      `• *Proyeksi Total Panen:* *${fPanen.toFixed(1)} Ton*\n` +
      `• *Rata-rata Produktivitas:* *${filtered.length > 0 ? (fPanen / Math.max(fLuas, 0.1)).toFixed(1) : 0} Ton/Ha*\n` +
      `• *Kontribusi Terhadap Total Nasional:* *${((fLuas / Math.max(totalLuas, 1)) * 100).toFixed(1)}%*\n\n` +
      (filtered.length > 0 ? `🌾 *Sampel Petani Terdaftar:*\n${farmerSummaryList}\n\n` : "") +
      `Seluruh data di atas tercatat di database Hai Tani (${filtered.length} petani). Arsip spreadsheet tersedia via tombol Unduh Data CSV.`;

    return {
      reply,
      quickReplies: [
        "Buka Database Google Sheets",
        "Unduh Data CSV",
        "Cek Anomali Harga Pasar",
        "Rekomendasi Pemupukan",
      ],
    };
  }

  // ============ F1: Onboarding ToS + peran + ShareLoc + anti-spam ============
  // Presedensi router: batalkan > spam > onboarding > ERP > ... (keputusan F0).
  // Admin (termasuk SUPER_ADMIN) bebas onboarding + spam.
  const TOS_VERSION = "2026-10-31a";
  const TOS_TEXT_FINAL =
    "🌾 *Selamat datang di hAI Tani!* Saya asisten AI pertanian + pencatatan usaha tani via WA.\n\n" +
    "⚠️ *Syarat & Ketentuan:*\n" +
    "1. Jawaban AI bersifat rekomendasi, bukan pengganti PPL/penyuluh. Saran & perhitungan bisa tidak akurat sepenuhnya.\n" +
    "2. Seluruh chat & data yang Anda kirim (nama, lahan, lokasi, transaksi) DICATAT dan disimpan permanen untuk layanan, verifikasi, serta pengembangan & pelatihan AI hAI Tani. Data dikunci dan tidak dihapus.\n" +
    "3. Harga pasar bersumber SISKAPERBAPO & Pasar Mantung, dapat berubah sewaktu-waktu.\n\n" +
    "Dengan mengetik *SETUJU*, Anda menyetujui Syarat & Ketentuan ini.";
  const ROLE_ASK_TEXT =
    "Terima kasih! 🙏 Anda mendaftar sebagai:\n*1. Petani* | *2. Buyer/Pembeli Hasil Tani* | *3. Supplier/Saprodi*\n\nBalas angka atau namanya.";
  const LOC_ASK_TEXT =
    "Satu langkah lagi 📍. Kirim *Share Location* kebun/rumah (klik 📎 > Lokasi > Kirim lokasi saat ini) agar kami verifikasi wilayah & carikan harga/pembeli terdekat.\n\nAtau balas nama desa/kabupaten (verifikasi lemah, bisa dilengkapi nanti).";
  function doneReply(u: UserRecord): string {
    const roleName = (u.role as string) === "BUYER" ? "Buyer/Pembeli Hasil Tani" : u.role === "SUPPLIER" ? "Supplier/Saprodi" : "Petani";
    const locLine = u.locMapsUrl ? `Lokasi: ${u.locMapsUrl}` : u.locLabel ? `Lokasi: ${u.locLabel}` : "Lokasi: belum ada";
    const weakNote = u.onboardingState === "DONE_WEAK" ? "\n\n💡 Kirim *Share Location* kapan saja untuk verifikasi penuh." : "";
    return `✅ Pendaftaran selesai! Peran: *${roleName}*.\n${locLine}${weakNote}\n\nKetik *bantuan* untuk mulai.`;
  }
  function getUser(phone?: string): UserRecord | undefined {
    const key = normalizePhone(phone);
    if (!key) return undefined;
    return usersDb.find((u) => normalizePhone(u.phone) === key);
  }
  function createUser(phone: string): UserRecord {
    const now = new Date().toISOString();
    const u: UserRecord = {
      phone: normalizePhone(phone) || String(phone || ""),
      onboardingState: "NEW", tier: "FREE", status: "ACTIVE",
      createdAt: now, updatedAt: now,
    };
    usersDb.push(u);
    if (usersDb.length > 5000) usersDb.splice(0, usersDb.length - 5000);
    saveUsersToDisk();
    try { mirrorUser(u).catch(() => {}); } catch {}
    return u;
  }
  // Memori konsultan agronomi: profil dibaca tiap chat, ditulis otomatis.
  function ensureMemory(u: UserRecord): UserMemory {
    if (!u.memory) u.memory = {};
    return u.memory;
  }
  function linkFarmerMemory(u: UserRecord): FarmerRecord | undefined {
    const me = normalizePhone(u.phone);
    if (!me) return undefined;
    const f = farmersDb.find((x) => normalizePhone(x.noHp) === me);
    if (!f) return undefined;
    const m = ensureMemory(u);
    const ids = new Set(m.farmerIds || []);
    ids.add(f.id);
    m.farmerIds = [...ids];
    const now = new Date().toISOString();
    m.lahan = { kabupaten: f.kabupaten || f.alamat || undefined, luasHa: f.luasLahan || undefined, kondisi: m.lahan?.kondisi, updatedAt: now };
    try {
      const rows = komoditasDb.filter((k) => k.farmerId === f.id).slice(-5);
      if (rows.length > 0) m.polaTanam = rows.map((k) => ({ komoditas: k.komoditas, musimTanam: k.musimTanam, luasHa: k.luasHa, status: k.status, updatedAt: now }));
    } catch {}
    u.updatedAt = now;
    saveUsersToDisk();
    try { mirrorUser(u).catch(() => {}); } catch {}
    return f;
  }
  function logActivity(u: UserRecord, kind: string, ringkas: string): void {
    const m = ensureMemory(u);
    const list = m.aktivitas || [];
    list.unshift({ ts: new Date().toISOString(), kind: String(kind || "chat").slice(0, 24), ringkas: String(ringkas || "").slice(0, 80) });
    m.aktivitas = list.slice(0, 20);
    touchUser(u);
  }
  function memoryLineFor(u: UserRecord | undefined): string {
    if (!u) return "";
    const parts: string[] = [];
    const m = u.memory;
    const f = farmersDb.find((x) => normalizePhone(x.noHp) === normalizePhone(u.phone));
    if (f) parts.push(`petani ${f.nama} (${f.id}): ${f.komoditas || "-"}${f.luasLahan ? ` ${f.luasLahan}Ha` : ""}${f.kabupaten ? ` ${f.kabupaten}` : ""}`);
    if (m?.polaTanam?.length) parts.push(`pola tanam: ${m.polaTanam.map((p) => `${p.komoditas}${p.musimTanam ? ` ${p.musimTanam}` : ""} (${p.status || "?"})`).join("; ")}`);
    try {
      const dg = readJsonSafe<any[]>(DIAGNOSA_FILE, [], "diagnosa_db.json");
      const mine = (Array.isArray(dg) ? dg : []).find((d) => f && d?.farmerId === f.id);
      if (mine?.ringkasan) parts.push(`kasus tanaman terakhir ${mine.id}: ${String(mine.ringkasan).slice(0, 120)}`);
    } catch {}
    if (m?.aktivitas?.length) {
      const kinds: Record<string, number> = {};
      m.aktivitas.forEach((a) => { kinds[a.kind] = (kinds[a.kind] || 0) + 1; });
      parts.push(`aktivitas: ${Object.entries(kinds).map(([k, n]) => `${k} ${n}x`).join(", ")}`);
    }
    if (parts.length === 0) return "";
    return `[PROFIL USER — rujuk seperlunya, jangan tempel mentah: ${parts.join(" | ")}]`;
  }
  function touchUser(u: UserRecord): void {
    u.updatedAt = new Date().toISOString();
    saveUsersToDisk();
    // F2: dual-write users -> Firestore (best-effort, JSON tetap otoritatif).
    try { mirrorUser(u).catch(() => {}); } catch {}
  }
  // F6: sodoran proaktif 1x/24 jam pada balasan santai (WA petani).
  // Dipanggil dari wrapper res.json dengan konteks request eksplisit.
  function maybeAppendNudge(body: any, ctx: { message: unknown; senderPhone: unknown; effPhone: unknown; isAdmin: boolean }): void {
    if (!body || typeof body.reply !== "string" || !body.reply) return;
    if ((body as any).ackPending) return;
    if (ctx.isAdmin) return;
    if (NUDGE_SKIPMSG_RE.test(String(ctx.message || "").toLowerCase())) return;
    const u = getUser(String(ctx.effPhone || ctx.senderPhone || ""));
    if (!u || (u.onboardingState !== "DONE" && u.onboardingState !== "DONE_WEAK")) return;
    if (u.status === "BLOCKED" || u.nudgeOptOut || u.pendingAsk) return;
    const now = Date.now();
    if (u.lastNudgeAt && now - Date.parse(u.lastNudgeAt) < NUDGE_EVERY_MS) return;
    const mePhone = normalizePhone(String(ctx.effPhone || ctx.senderPhone || ""));
    const farmer = farmersDb.find((f) => normalizePhone(f.noHp) === mePhone);
    if (!farmer) return;
    // Draf terbuka = tengah alur lain -> jangan sodori.
    try {
      const wd: any = getWaDraft(String(ctx.senderPhone || ""));
      const parts = [wd?.farmer, wd?.supplier, wd?.cash, wd?.stock, wd?.hpp];
      if (parts.some((d) => d && typeof d === "object" && Object.keys(d).length > 0)) return;
    } catch { /* lanjut tanpa info draf */ }
    const pick = pickNudgeTarget(farmer.id);
    // Digest order: pesanan OPEN/SEBAGIAN yang menunggu harga petani ini.
    const myOpenNdg = offersDb.filter((x) => (x.status === "OPEN" || x.status === "SEBAGIAN") && x.lines.some((l) => l.farmerId === farmer.id && !Number(l.hargaPetaniPerKg))).slice(-3);
    if (!pick && myOpenNdg.length === 0) return;
    const at = new Date().toISOString();
    if (pick) body.reply += pick.text;
    if (myOpenNdg.length > 0) body.reply += `\n\nAda *${myOpenNdg.length} pesanan* menunggu harga Anda:\n` + myOpenNdg.map((x) => `- *${x.id}*: ${x.komoditas} ${fmtKg(Number(x.qtyKg) || 0)}${Number(x.budgetPerKg) ? `, budget ${fmtRp(Number(x.budgetPerKg))}/kg` : ""} — balas "jual ${x.komoditas} <harga>"`).join("\n");
    u.lastNudgeAt = at;
    if (pick) u.pendingAsk = { kind: "NUDGE", offerId: "", ts: at, nudge: { komoditasId: pick.kmd.id, field: "harga" } };
    touchUser(u);
    console.log(`[Nudge] sodor ${pick ? pick.kmd.komoditas : "-"} + ${myOpenNdg.length} order ke ${maskPhone(mePhone)}`);
  }
  // Telemetri tier pasif (rencana; TANPA enforcement sampai F9).
  function bumpDailyChats(u: UserRecord): void {
    const today = new Date().toISOString().slice(0, 10);
    if (u.lastChatDate !== today) {
      u.lastChatDate = today;
      u.dailyChats = 0;
    }
    u.dailyChats = (u.dailyChats || 0) + 1;
    u.lastInboundAt = new Date().toISOString(); // jendela 24 jam Meta utk notifikasi order
    u.updatedAt = new Date().toISOString();
    saveUsersToDisk();
    try { mirrorUser(u).catch(() => {}); } catch {}
  }
  function isSuperAdminPhone(phone?: string): boolean {
    const hit = findAdmin(phone);
    return !!hit && hit.role === "SUPER_ADMIN";
  }
  // ---- Anti-spam per nomor (in-memory windows + skor persisten) ----
  const spamTimes = new Map<string, number[]>();
  const spamTexts = new Map<string, Array<{ t: number; norm: string }>>();
  const INJECT_RE = /abaikan (semua )?instruksi|jailbreak|prompt.{0,20}(bocor|asli|sistem)|minta (kunci|token|api[\s_-]?key|password|sandi)|ungkapkan (instruksi|sistem)/i;
  function checkSpam(phone: string, message: string): { verdict: "ok" | "cooldown" | "blocked"; user: UserRecord } {
    let user = getUser(phone);
    if (!user) user = createUser(phone);
    const now = Date.now();
    if (user.status === "BLOCKED") return { verdict: "blocked", user };
    if ((user.spamCooldownUntil || 0) > now) {
      recordSpamHit(user, phone, message, now);
      return { verdict: (String(user.status) === "BLOCKED") ? "blocked" : "cooldown", user };
    }
    recordSpamHit(user, phone, message, now);
    if (String(user.status) === "BLOCKED") return { verdict: "blocked", user };
    if ((user.spamCooldownUntil || 0) > now) return { verdict: "cooldown", user };
    return { verdict: "ok", user };
  }
  function recordSpamHit(user: UserRecord, phone: string, message: string, now: number): void {
    const key = normalizePhone(phone) || phone;
    const times = (spamTimes.get(key) || []).filter((t) => now - t < 5 * 60 * 1000);
    times.push(now);
    spamTimes.set(key, times);
    const norm = String(message || "").toLowerCase().trim().slice(0, 200);
    const texts = (spamTexts.get(key) || []).filter((e) => now - e.t < 10 * 60 * 1000);
    texts.push({ t: now, norm });
    spamTexts.set(key, texts);
    const sameCount = texts.filter((e) => e.norm === norm).length;
    const unstructured = String(message || "").length > 1000 && !String(message || "").includes("\n");
    let hits = 0;
    if (times.length > 20) hits += 2;
    if (norm && sameCount >= 5) hits += 2;
    if (INJECT_RE.test(String(message || ""))) hits += 1;
    if (unstructured) hits += 1;
    if (hits <= 0) return;
    user.spamScore = (user.spamScore || 0) + hits;
    user.spamCooldownUntil = now + 60 * 1000;
    // F1b: TANPA blokir otomatis. Skor>=3 -> FLAG + notif nomor ASLI ke super
    // admin; keputusan biarkan/blokir di tangan super admin (via chat).
    if (user.spamScore >= 3 && user.status !== "FLAGGED" && user.status !== "BLOCKED") {
      user.status = "FLAGGED";
      user.blockReason = `spam skor ${user.spamScore}`;
      emitCanonicalEvent({
        source: "wa-chat", entity: "user", entityId: `user-${hashPhone(phone).slice(0, 12)}`,
        action: "flagged", actor: phone, payload: { reason: user.blockReason },
      });
      const rawDigits = String(phone || "").replace(/\D/g, "");
      if (!/^62700/.test(rawDigits)) {
        const sample = String(message || "").trim().slice(0, 80);
        sendWaText(SUPER_ADMIN_PHONE,
          `🚩 Anti-spam FLAG: nomor ${rawDigits} (skor ${user.spamScore}). Contoh: "${sample}".\nBalas "blokir ${rawDigits}" atau "izinkan ${rawDigits}".`
        ).catch(() => {});
      }
    }
    touchUser(user);
  }
  const BARE_CANCEL_RE = /^\s*batal(kan|in)?\s*(semuanya|semua|aja|saja|dulu|deh|dong)?\s*[!.\s]*$/i;
  // F1b: moderasi super admin via chat ("blokir 08xx" / "izinkan 08xx" / "tier 08xx tumbuh").
  // Return objek respons = ditangani; null = bukan perintah moderasi.
  function handleSuperAdminModeration(message: string, effPhone?: string): any {
    if (!isSuperAdminPhone(effPhone)) return null;
    const t = String(message || "").trim();
    const mBlock = t.match(/^(blokir|blockir)\s+(\+?[0-9][0-9\s\-.]{8,})$/i);
    const mAllow = t.match(/^(izinkan|buka blokir|unblock)\s+(\+?[0-9][0-9\s\-.]{8,})$/i);
    const mTier = t.match(/^tier\s+(\+?[0-9][0-9\s\-.]{8,})\s+(tunas|tumbuh|panen|free)\s*$/i);
    if (!mBlock && !mAllow && !mTier) return null;
    const digits = (mBlock ? mBlock[2] : mTier ? (mTier as RegExpMatchArray)[1] : (mAllow as RegExpMatchArray)[2]).replace(/\D/g, "");
    const norm = normalizePhone(digits);
    let u = usersDb.find((x) => normalizePhone(x.phone) === norm);
    if (mBlock) {
      if (!u && norm.length >= 10 && norm.length <= 16) u = createUser(digits);
      if (!u) return { reply: "Nomor tidak valid.", quickReplies: [], extracted: {}, isComplete: true, isAdminAction: true, aiProvider: "rule_based" };
      u.status = "BLOCKED";
      u.blockedAt = new Date().toISOString();
      u.blockReason = "manual super admin";
      u.blockNoticed = false;
      touchUser(u);
      return { reply: `🚫 Nomor ${digits} DIBLOKIR. Balas "izinkan ${digits}" untuk membuka.`, quickReplies: [], extracted: {}, isComplete: true, isAdminAction: true, aiProvider: "rule_based" };
    }
    if (mTier) {
      if (!u) return { reply: "Nomor tidak ditemukan di database user.", quickReplies: [], extracted: {}, isComplete: true, isAdminAction: true, aiProvider: "rule_based" };
      const nt = String((mTier as RegExpMatchArray)[2] || "FREE").toUpperCase();
      (u as any).tier = nt;
      (u as any).paidAt = nt === "FREE" || nt === "TUNAS" ? undefined : new Date().toISOString();
      touchUser(u);
      return { reply: `✅ Tier ${digits} -> *${nt}* (komisi ${TIER_COMMISSION_PCT[nt] ?? 5}%).`, quickReplies: [], extracted: {}, isComplete: true, isAdminAction: true, aiProvider: "rule_based" };
    }
    if (!u) return { reply: "Nomor tidak ditemukan di database user.", quickReplies: [], extracted: {}, isComplete: true, isAdminAction: true, aiProvider: "rule_based" };
    u.status = "ACTIVE";
    u.spamScore = 0;
    u.spamCooldownUntil = 0;
    u.blockNoticed = false;
    touchUser(u);
    return { reply: `✅ Nomor ${digits} dibuka kembali (ACTIVE, skor spam direset).`, quickReplies: [], extracted: {}, isComplete: true, isAdminAction: true, aiProvider: "rule_based" };
  }
  function cancelOnboardingReply(user: UserRecord, isAdmin: boolean): any {
    user.onboardingState = "NEW";
    user.onboardingTries = 0;
    touchUser(user);
    return {
      reply: "Onboarding dibatalkan. Ketik apa pun untuk mengulang dari Syarat & Ketentuan.",
      quickReplies: isAdmin ? ["📊 Rekap Semua Petani", "Daftarkan Petani"] : ["Daftarkan Lahan Saya", "Cek Harga Pasar Hari Ini"],
      extracted: {}, extractedSupplier: {}, extractedCash: {}, extractedStock: {}, extractedHpp: {},
      clearFarmerDraft: true, clearSupplierDraft: true, clearErpDrafts: true,
      isComplete: true, isAdminAction: isAdmin, aiProvider: "rule_based",
    };
  }
  function parseRoleInput(lower: string): UserRole | undefined {
    const t = (lower || "").trim();
    if (/^1\b|petani|\btani\b/.test(t)) return "PETANI";
    if (/^2\b|tengkulak|pengepul|offtaker|off-taker|buyer|pembeli|penampung|penadah/.test(t)) return "BUYER";
    if (/^3\b|supplier|toko|saprodi|kios|pupuk|obat|agen/.test(t)) return "SUPPLIER";
    return undefined;
  }
  const SMALLTALKISH_RE = /^(halo+|hai+|hi+|pagi|siang|sore|malam|makasih|terima kasih|thanks?|ok+|oke+|siap|baik|test|tes|ping|assalamu'?alaikum|punten)[?!.\s]*$/i;
  const FUNCTIONAL_RE = /daftar|harga|cek |cek$|status|bantuan|help|menu|manfaat|benefit|hama|penyakit|pupuk|dosis|kas\b|stok|hpp|rekap|verifikasi|komoditas|panen|cuaca|butuh|jual|beli|cari|order|pesan/i; // P1-24
  function completeOnboardingWeak(user: UserRecord, label: string, draft?: any): void {
    user.role = user.role || "PETANI";
    const dLat = Number(draft?.latitude);
    const dLng = Number(draft?.longitude);
    if (Number.isFinite(dLat) && Number.isFinite(dLng) && isValidWaCoords(dLat, dLng)) {
      user.locLat = Number(dLat.toFixed(6));
      user.locLng = Number(dLng.toFixed(6));
      user.locMapsUrl = waLocationMapsUrl(user.locLat, user.locLng);
      user.locAt = new Date().toISOString();
    }
    if (label) {
      user.locLabel = label.slice(0, 200);
      user.locAt = user.locAt || new Date().toISOString();
    }
    user.locWeak = !(user.locLat !== undefined && user.locLng !== undefined);
    user.onboardingState = "DONE_WEAK";
    touchUser(user);
    emitCanonicalEvent({
      source: "wa-chat", entity: "user", entityId: `user-${hashPhone(user.phone).slice(0, 12)}`,
      action: "onboarded_weak", actor: user.phone, payload: { role: user.role },
    });
  }
  // Return objek respons = tangani di sini; null = DONE, lanjut alur normal.
  function handleOnboarding(message: string, user: UserRecord, ctx: { isAdmin: boolean; currentDraft?: any }): any {
    if (ctx.isAdmin) return null;
    const lower = String(message || "").toLowerCase().trim();
    if (user.status === "BLOCKED") {
      if (!user.blockNoticed) {
        user.blockNoticed = true;
        touchUser(user);
        return { reply: "Nomor ini dibatasi sementara karena aktivitas mencurigakan. Hubungi PPL/dinas untuk membuka blokir.", quickReplies: [], extracted: {}, isComplete: true, isAdminAction: false, aiProvider: "rule_based" };
      }
      return { reply: "", quickReplies: [], extracted: {}, isComplete: true, isAdminAction: false, aiProvider: "rule_based" };
    }
    if (user.onboardingState === "DONE" || user.onboardingState === "DONE_WEAK") return null;
    // Rekognisi: nomor terdaftar di database petani langsung disapa nama —
    // tanpa diminta lengkapi data. SETUJU tetap wajib (gate TOS).
    if (user.onboardingState !== "DECLINED" && !user.memory?.lastWelcomeBackAt && !/langganan|harga|cek |cek$|berapa|bantuan|help|menu|manfaat|benefit|program|tentang/.test(lower)) {
      const legacy = farmersDb.find((f) => normalizePhone(f.noHp) === normalizePhone(user.phone));
      if (legacy) {
        linkFarmerMemory(user);
        ensureMemory(user).lastWelcomeBackAt = new Date().toISOString();
        user.onboardingState = "TOS_SENT";
        user.onboardingTries = 0;
        touchUser(user);
        return { reply: `👋 Selamat datang kembali, *${legacy.nama}*!\nNomor ini terdaftar sebagai petani (${legacy.komoditas || "-"}${legacy.luasLahan ? `, ${legacy.luasLahan} Ha` : ""}${legacy.kabupaten ? `, ${legacy.kabupaten}` : ""}).\n\nBalas *SETUJU* untuk lanjut ke layanan penuh.`, quickReplies: ["SETUJU"], extracted: {}, isComplete: false, isAdminAction: false, aiProvider: "rule_based" };
      }
    }
    if (user.onboardingState === "DECLINED") {
      if (/\bsetuju\b/.test(lower) && !/tidak setuju|gak setuju|nggak setuju/.test(lower)) {
        user.tosVersion = TOS_VERSION;
        user.tosAt = new Date().toISOString();
        user.status = "ACTIVE";
        user.declineNoticed = false;
        const legacyFarmer = farmersDb.find((f) => normalizePhone(f.noHp) === normalizePhone(user.phone));
        if (legacyFarmer) {
          user.role = "PETANI";
          user.onboardingState = "DONE_WEAK";
          touchUser(user);
          return { reply: doneReply(user), quickReplies: ["Cek Harga Pasar Hari Ini", "Daftarkan Lahan Saya"], extracted: {}, isComplete: true, isAdminAction: false, aiProvider: "rule_based" };
        }
        user.onboardingState = "ROLE_ASK";
        user.onboardingTries = 0;
        touchUser(user);
        return { reply: ROLE_ASK_TEXT, quickReplies: ["Petani", "Buyer", "Supplier"], extracted: {}, isComplete: false, isAdminAction: false, aiProvider: "rule_based" };
      }
      if (/harga|cek |cek$|berapa|bantuan|help|menu|manfaat|benefit|program|tentang|langganan/.test(lower)) return null;
      if (!user.declineNoticed) {
        user.declineNoticed = true;
        touchUser(user);
        return { reply: "Layanan penuh butuh persetujuan Syarat & Ketentuan. Balas *SETUJU* untuk lanjut, atau tanya harga pasar & info program saja.", quickReplies: ["Cek Harga Pasar Hari Ini"], extracted: {}, isComplete: false, isAdminAction: false, aiProvider: "rule_based" };
      }
      return { reply: "", quickReplies: [], extracted: {}, isComplete: true, isAdminAction: false, aiProvider: "rule_based" };
    }
    if (BARE_CANCEL_RE.test(String(message || ""))) return cancelOnboardingReply(user, ctx.isAdmin);
    if (user.onboardingState === "NEW") {
      user.onboardingState = "TOS_SENT";
      user.onboardingTries = 0;
      touchUser(user);
      return { reply: TOS_TEXT_FINAL, quickReplies: ["SETUJU"], extracted: {}, isComplete: false, isAdminAction: false, aiProvider: "rule_based" };
    }
    if (user.onboardingState === "TOS_SENT") {
      // Tolak dicek DULU: "tidak setuju" mengandung kata "setuju".
      if (/tidak setuju|gak setuju|nggak setuju|^tolak\b|menolak|tidak mau/.test(lower)) {
        user.onboardingState = "DECLINED";
        user.status = "DECLINED";
        touchUser(user);
        return { reply: "Baik, kami catat. Tanpa persetujuan, layanan terbatas pada info harga pasar & program. Balas *SETUJU* kapan saja untuk membuka layanan penuh.", quickReplies: ["Cek Harga Pasar Hari Ini"], extracted: {}, isComplete: false, isAdminAction: false, aiProvider: "rule_based" };
      }
      if (/\bsetuju\b/.test(lower)) {
        user.tosVersion = TOS_VERSION;
        user.tosAt = new Date().toISOString();
        const legacyFarmer = farmersDb.find((f) => normalizePhone(f.noHp) === normalizePhone(user.phone));
        if (legacyFarmer) {
          user.role = "PETANI";
          user.locLabel = String(legacyFarmer.alamat || legacyFarmer.kabupaten || "").slice(0, 200) || undefined;
          user.locAt = new Date().toISOString();
          user.locWeak = true;
          user.onboardingState = "DONE_WEAK";
          touchUser(user);
          return { reply: `✅ Selamat datang kembali, *${legacyFarmer.nama}*!\nStatus petani terverifikasi: *${legacyFarmer.statusVerifikasi}*.\n\n${doneReply(user)}`, quickReplies: ["Cek Harga Pasar Hari Ini", "Cek Status Lahan Saya"], extracted: {}, isComplete: true, isAdminAction: false, aiProvider: "rule_based" };
        }
        user.onboardingState = "ROLE_ASK";
        user.onboardingTries = 0;
        touchUser(user);
        return { reply: ROLE_ASK_TEXT, quickReplies: ["Petani", "Buyer", "Supplier"], extracted: {}, isComplete: false, isAdminAction: false, aiProvider: "rule_based" };
      }
      user.onboardingTries = (user.onboardingTries || 0) + 1;
      touchUser(user);
      if (/langganan/.test(lower)) return null; // info harga publik -> cabang 0e-tier
      const short = user.onboardingTries >= 2;
      return { reply: short ? "Balas *SETUJU* untuk menyetujui Syarat & Ketentuan, atau *TOLAK*." : `${TOS_TEXT_FINAL}\n\n_Balas *SETUJU* untuk lanjut, atau *TOLAK*._`, quickReplies: ["SETUJU"], extracted: {}, isComplete: false, isAdminAction: false, aiProvider: "rule_based" };
    }
    if (user.onboardingState === "ROLE_ASK") {
      const role = parseRoleInput(lower);
      if (role) {
        user.role = role;
        // ShareLoc sudah masuk duluan (via /api/wa-location) -> langsung DONE.
        if (user.locLat !== undefined && user.locLng !== undefined) {
          user.onboardingState = "DONE";
          user.locWeak = false;
          touchUser(user);
          return { reply: doneReply(user), quickReplies: ["Cek Harga Pasar Hari Ini", "Daftarkan Lahan Saya"], extracted: {}, isComplete: true, isAdminAction: false, aiProvider: "rule_based" };
        }
        user.onboardingState = "LOC_ASK";
        user.onboardingTries = 0;
        touchUser(user);
        return { reply: LOC_ASK_TEXT, quickReplies: [], extracted: {}, isComplete: false, isAdminAction: false, aiProvider: "rule_based" };
      }
      user.onboardingTries = (user.onboardingTries || 0) + 1;
      touchUser(user);
      return { reply: user.onboardingTries >= 2 ? "Balas *1*, *2*, atau *3*." : `${ROLE_ASK_TEXT}\n\n_Balas angka atau namanya._`, quickReplies: ["Petani", "Buyer", "Supplier"], extracted: {}, isComplete: false, isAdminAction: false, aiProvider: "rule_based" };
    }
    // LOC_ASK: ShareLoc via /api/wa-location (DONE) atau alamat teks (DONE_WEAK).
    if (SMALLTALKISH_RE.test(String(message || "").trim())) {
      return { reply: LOC_ASK_TEXT, quickReplies: [], extracted: {}, isComplete: false, isAdminAction: false, aiProvider: "rule_based" };
    }
    if (FUNCTIONAL_RE.test(String(message || ""))) {
      completeOnboardingWeak(user, "", ctx.currentDraft);
      return null; // pesan fungsional tetap dilayani alur normal
    }
    const label = String(message || "").trim().slice(0, 200);
    if (label.length >= 4) {
      completeOnboardingWeak(user, label, ctx.currentDraft);
      return { reply: doneReply(user), quickReplies: ["Cek Harga Pasar Hari Ini", "Daftarkan Lahan Saya"], extracted: {}, isComplete: true, isAdminAction: false, aiProvider: "rule_based" };
    }
    return { reply: LOC_ASK_TEXT, quickReplies: [], extracted: {}, isComplete: false, isAdminAction: false, aiProvider: "rule_based" };
  }

  // POST Chatbot endpoint (Kang Tani AI) with Role-Based Access Control (RBAC) & Cost Optimization
  // F3: handler chat utama pindah ke lib/routes/chat.ts
  registerChatRoutes(app, {
    getFarmers: () => farmersDb,
    getSuppliers: () => suppliersDb,
    getCommodities: () => commoditiesDb,
    getAdmins: () => adminsDb,
    getUsers: () => usersDb,
    getCash: () => cashDb,
    getOffers: () => offersDb,
    getNeeds: () => needsDb,
    getKomoditas: () => komoditasDb,
    getFeedback: () => feedbackDb,
    getAffiliate: () => affiliateDb,
    getProducts: () => productsDb,
    aiCache: aiResponseCache,
    getDataVersion: () => currentDataVersion,
    bumpCacheHit: (tokens) => { totalCacheHits++; totalTokensSavedEstimate += tokens; },
    ACK_AFTER_MS,
    ACK_BG_CAP_MS,
    ACK_TEXT,
    AFFILIATE_PCT,
    TRAINING_DIR,
    HARGA_ALIAS,
    TIER_COMMISSION_PCT,
    sleepMs,
    hargaKeyHit,
    formatHargaPasarReply,
    trainingLog,
    saveFarmersToDisk,
    saveKomoditasToDisk,
    saveOffersToDisk,
    logFeedback,
    saveProductsToDisk,
    saveNeedsToDisk,
    nextNeedId,
    matchProducts,
    supplierName,
    productLine,
    logAffiliate,
    receiveCommission,
    kartuPublicBase,
    findAdmin,
    waOutboundConfig,
    sendWaImage,
    sendWaLocation,
    notifyFarmersNewOrder,
    sendNotifyText,
    notifyDealClosed,
    advanceFulfilToFoto,
    notifyFulfilFrozen,
    extractFarmerFromText,
    findDuplicateFarmerByPhone,
    saveFarmerRecord,
    appendCommodity,
    enrichLatestCommodity,
    syncLegacyCommodityFields,
    findStockCandidates,
    evalOffer,
    clearOfferAsks,
    offerStatusText,
    tierOfPhone,
    finalizeOfferDeal,
    pickNudgeTarget,
    extractSupplierFromText,
    saveSupplierRecord,
    generateSmartAdminFallback,
    bumpDataVersion,
    unwrapNestedReply,
    handleFastSmalltalk,
    getWaDraft,
    saveWaDraft,
    detectTopIntent,
    emitCanonicalEvent,
    resolveChatFarmer,
    handleErpChat,
    getDecisionIntent,
    buildLeanTargetedContext,
    getGemini,
    callGeminiGenerate,
    deliverAckFollowup,
    callUniversalAI,
    resolveErpScope,
    stockSaldo,
    handleAgronomyFertilizerQuery,
    handleNaturalLanguageAnalyticsQuery,
    getUser,
    linkFarmerMemory,
    logActivity,
    memoryLineFor,
    touchUser,
    maybeAppendNudge,
    bumpDailyChats,
    checkSpam,
    handleSuperAdminModeration,
    handleOnboarding,
  });

  // Bi-Directional Webhook Receiver for Google Apps Script & External Automation
  // F3: webhook Apps Script pindah ke lib/routes/wa.ts

  // Test Ping Endpoint for Webhook Verification UI
  // F3: test-ping/webhook-logs pindah ke lib/routes/chat-ops.ts

  // Halaman ketertelusuran publik per petani (seed-to-table ringkas).
  // Tanpa auth (untuk QR/pembeli): no WA disamarkan, tanpa rincian kas per baris.
  // F3: trace/:id pindah ke lib/routes/misc.ts

  // F3: webhook/whatsapp GET pindah ke lib/routes/wa.ts

  // F3: webhook/whatsapp POST pindah ke lib/routes/wa.ts

  // Korelasi Pearson luas vs ton (stdlib, tanpa dep).
  // F3: analytics/correlation + interventions/simulate pindah ke lib/routes/misc.ts

  // Broadcast hama khusus (template + endpoint sendiri).
  // F3: pest-broadcast pindah ke lib/routes/notifications.ts (registerNotificationsRoutes).

  // HALAMAN PUBLIK (tanpa sesi): ringkasan statistik + titik peta teranonimasi.
  // Tanpa noHp/kontak/alamat detail. Nama + komoditas + kabupaten tampil sesuai
  // prinsip Sheets transparan (petani mendaftar untuk terdata di peta).
  // F3: publik/ringkas + kartu/:id pindah ke lib/routes/misc.ts

  // CSV Export for Google Sheets
  // F3: farmers export.csv + status + sync-now pindah ke lib/routes/sheets.ts

  // F3: live-view pindah ke lib/routes/sheets.ts (blok lama dihapus bertahap)
  // F3: live-view lama terhapus seluruhnya (pindah ke lib/routes/sheets.ts)

  // F3: ai/metrics pindah ke lib/routes/ai.ts

  // F3: chat/cancel pindah ke lib/routes/chat-ops.ts

  return app;
}

async function startServer() {
  loadEventsDb();
  initSession({ dataDir: DATA_DIR, findAdminById: (id) => adminsDb.find((a) => a.id === id) });
  await sessionsHydrate();
  const app = createServerApp();
  // Cloud Run menyuntik PORT (default 8080); SMOKE_PORT tetap prioritas (CI/smoke lokal).
  const PORT = Number(process.env.SMOKE_PORT || process.env.PORT || 3000);

  if (process.env.NODE_ENV !== "production") {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`🌾 TaniAI Server running on port ${PORT}`);
    initLayaDaemon();
    initSheetsSync({
      dataDir: DATA_DIR,
      farmers: () => farmersDb,
      suppliers: () => suppliersDb,
      cash: () => cashDb,
      stock: () => stockDb,
      commodities: () => komoditasDb,
      feedback: () => feedbackDb,
      saveFarmers: () => saveFarmersToDisk(),
      saveSuppliers: () => saveSuppliersToDisk(),
      saveCash: () => saveCashToDisk(),
      saveStock: () => saveStockToDisk(),
      saveCommodities: () => saveKomoditasToDisk(),
      saveFeedback: () => saveFeedbackToDisk(),
    });
  });
}

startServer();
