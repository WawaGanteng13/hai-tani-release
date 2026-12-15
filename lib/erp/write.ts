// F3: ERP Fase 5 — RBAC scope + tulis kas/stok/HPP bersama (REST & chatbot).
// Kontrak RBAC: tulis wajib identitas dikenal (admin ATAU pemilik).
import { nextId } from "../next-id";
import { nextSheetRow } from "../sheet-row";
import { isValidIsoDate, isValidMusim, normalizePhone, sanitizeText } from "../util";
import {
  CASH_KATEGORI_KELUAR, CASH_KATEGORI_MASUK, STOCK_SATUAN,
} from "../data/config";
import type {
  AdminUser, CashTransaction, FarmerRecord, HppReport, StockMutation, SupplierRecord,
} from "../../src/types";

export interface ErpDeps {
  getAdmins: () => AdminUser[];
  getFarmers: () => FarmerRecord[];
  getSuppliers: () => SupplierRecord[];
  getCash: () => CashTransaction[];
  getStock: () => StockMutation[];
  getHpp: () => HppReport[];
  saveCashToDisk: () => void;
  saveStockToDisk: () => void;
  saveHppToDisk: () => void;
  bumpDataVersion: () => void;
  emitCanonicalEvent: (e: {
    source: string; entity: string; entityId: string; action: string;
    actor?: unknown; payload: Record<string, unknown>;
  }) => void;
}

export function createErp(deps: ErpDeps) {
  const {
    getAdmins, getFarmers, getSuppliers, getCash, getStock, getHpp,
    saveCashToDisk, saveStockToDisk, saveHppToDisk, bumpDataVersion, emitCanonicalEvent,
  } = deps;

  // Alias nama sheet Apps Script untuk tulis-balik Lembar 3 (kas) & Lembar 4 (stok).
  const CASH_SHEET_ALIASES = new Set(["lembar 3", "lembar3", "kas", "kas tani", "cash", "kas_tani"]);
  const STOCK_SHEET_ALIASES = new Set(["lembar 4", "lembar4", "stok", "stok kios", "stock", "stok_kios"]);

  function resolveErpScope(senderPhone?: string): { isAdmin: boolean; farmerId: string | null; supplierId: string | null } {
    const norm = normalizePhone(senderPhone);
    if (!norm) return { isAdmin: false, farmerId: null, supplierId: null };
    if (getAdmins().some((a) => a.aktif && normalizePhone(a.noHp) === norm)) return { isAdmin: true, farmerId: null, supplierId: null };
    const farmer = getFarmers().find((f) => normalizePhone(f.noHp) === norm);
    if (farmer) return { isAdmin: false, farmerId: farmer.id, supplierId: null };
    const supplier = getSuppliers().find((s) => normalizePhone(s.kontak) === norm);
    if (supplier) return { isAdmin: false, farmerId: null, supplierId: supplier.id };
    return { isAdmin: false, farmerId: null, supplierId: null };
  }

  function stockSaldo(supplierId: string, produk?: string): Array<{ produk: string; satuan: string; saldo: number }> {
    const norm = (p: string) => p.toLowerCase().trim();
    const agg = new Map<string, { produk: string; satuan: string; saldo: number }>();
    for (const m of getStock()) {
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
    if (!farmerId || !getFarmers().some((f) => f.id === farmerId)) {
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
    const dupe = getCash().find(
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
      id: nextId("KAS", getCash().map((c) => c.id)),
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
        getCash().map((c) => c.googleSheetRow),
        getCash().length,
      ),
      syncStatus: "synced",
    };
    getCash().unshift(record);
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
    if (!supplierId || !getSuppliers().some((s) => s.id === supplierId)) {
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
      id: nextId("STM", getStock().map((m) => m.id)),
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
        getStock().map((m) => m.googleSheetRow),
        getStock().length,
      ),
    };
    getStock().unshift(record);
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
    if (!farmerId || !getFarmers().some((f) => f.id === farmerId)) {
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
    let rows = getCash().filter((c) => c.farmerId === farmerId);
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
      id: nextId("HPP", getHpp().map((h) => h.id)),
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
    getHpp().unshift(report);
    saveHppToDisk();
    bumpDataVersion();
    emitCanonicalEvent({
      source: data.senderPhone ? "wa-chat" : "dashboard", entity: "hpp", entityId: report.id,
      action: "generate", actor: data.senderPhone,
      payload: { farmerId: report.farmerId, komoditas: report.komoditas, musimTanam: report.musimTanam, totalBiayaRp: report.totalBiayaRp, volumePanenKg: report.volumePanenKg, hppPerKg: report.hppPerKg },
    });
    return { status: 201, body: report };
  }

  return {
    CASH_SHEET_ALIASES, STOCK_SHEET_ALIASES, resolveErpScope, stockSaldo,
    processCashEntry, processStockEntry, processHppGenerate,
  };
}
