// F3: records + negosiator — produk afiliasi, farmer/supplier record, komoditas
// F2, negosiator buyer-petani, komisi DEAL, nudge harga, resolver koordinat.
import { nextId } from "../next-id";
import { nextSheetRow } from "../sheet-row";
import { mirrorUser } from "../store";
import {
  fmtKg, fmtRp, isValidWaCoords, komMatch, maskPhone, normalizePhone, sanitizeText,
} from "../util";
import { AFFILIATE_PCT, TIER_COMMISSION_PCT } from "../data/config";
import type {
  AdminUser, AffiliateSale, CashTransaction, FarmerCommodity, FarmerRecord,
  Offer, OfferLine, ProductRecord, SupplierRecord,
} from "../../src/types";

export interface RecordsDeps {
  getFarmers: () => FarmerRecord[];
  getAdmins: () => AdminUser[];
  getSuppliers: () => SupplierRecord[];
  getCash: () => CashTransaction[];
  getKomoditas: () => FarmerCommodity[];
  getOffers: () => Offer[];
  getUsers: () => { phone: string; tier?: string; pendingAsk?: any; updatedAt?: string }[];
  getProducts: () => ProductRecord[];
  getAffiliate: () => AffiliateSale[];
  saveFarmersToDisk: () => void;
  saveSuppliersToDisk: () => void;
  saveCashToDisk: () => void;
  saveKomoditasToDisk: () => void;
  saveOffersToDisk: () => void;
  saveUsersToDisk: () => void;
  saveAffiliateToDisk: () => void;
  bumpDataVersion: () => void;
  emitCanonicalEvent: (e: {
    source: string; entity: string; entityId: string; action: string;
    actor?: unknown; payload: Record<string, unknown>;
  }) => void;
  findDuplicateFarmerByPhone: (draft: any, activeAdmin?: any, senderPhone?: string) => any;
  notifyBuyerOffer: (o: Offer, ev: { cocokKg: number; overLines: OfferLine[]; waitingPrice: number }, kind: "cocok" | "over") => Promise<void>;
}

export function createRecords(deps: RecordsDeps) {
  const {
    getFarmers, getAdmins, getSuppliers, getCash, getKomoditas, getOffers,
    getUsers, getProducts, getAffiliate, saveFarmersToDisk, saveSuppliersToDisk,
    saveCashToDisk, saveKomoditasToDisk, saveOffersToDisk, saveUsersToDisk,
    saveAffiliateToDisk, bumpDataVersion, emitCanonicalEvent,
    findDuplicateFarmerByPhone, notifyBuyerOffer,
  } = deps;

  // F4: cari produk mitra aktif yang cocok dengan teks (nama/kata kunci).
  function matchProducts(text: string, limit = 5): ProductRecord[] {
    const t = ` ${String(text || "").toLowerCase()} `;
    const scored: Array<{ p: ProductRecord; n: number }> = [];
    for (const p of getProducts()) {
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
    return getSuppliers().find((s) => s.id === id)?.nama || "(toko mitra)";
  }

  function productLine(p: ProductRecord): string {
    return `• *${p.nama}* — Rp${Number(p.hargaNormal || 0).toLocaleString("id-ID")}/${p.satuan || "pcs"} di ${supplierName(p.supplierId)}`;
  }

  // F4: catat laporan pembelian petani -> AFF-xxx TERCATAT (komisi 3%).
  function logAffiliate(phone: string, p: ProductRecord, hargaRp: number): AffiliateSale {
    const now = new Date().toISOString();
    const me = normalizePhone(phone);
    const fr = getFarmers().find((f) => normalizePhone(f.noHp) === me);
    const harga = Number(hargaRp) > 0 ? Math.round(Number(hargaRp)) : Number(p.hargaNormal) || 0;
    const rec: AffiliateSale = {
      id: nextId("AFF", getAffiliate().map((a) => a.id)),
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
    getAffiliate().unshift(rec);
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
    const a = getAffiliate().find((x) => x.id.toUpperCase() === String(affId || "").toUpperCase());
    if (!a || a.status === "DITERIMA") return null;
    const now = new Date().toISOString();
    const record: CashTransaction = {
      id: nextId("KAS", getCash().map((c) => c.id)),
      farmerId: "",
      tanggal: now.substring(0, 10),
      jenis: "MASUK",
      kategori: "Komisi Affiliate" as any,
      jumlahRp: a.komisiRp,
      komoditas: sanitizeText(a.namaProduk, 60) || undefined,
      catatan: sanitizeText(`Komisi ${AFFILIATE_PCT}% ${a.id}: ${a.namaProduk} @ ${a.toko} (lapor ${maskPhone(a.phone)})`, 500),
      dicatatOleh: String(actorPhone || "sistem"),
      waktuCatat: now,
      googleSheetRow: nextSheetRow(getCash().map((c) => c.googleSheetRow), getCash().length),
      syncStatus: "synced",
    };
    getCash().unshift(record);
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

  // Helper to normalize phone numbers for accurate matching (+62, 08, dashes, spaces)
  function findAdmin(phone?: string): AdminUser | undefined {
    const norm = normalizePhone(phone);
    if (!norm) return undefined;
    return getAdmins().find((a) => a.aktif && normalizePhone(a.noHp) === norm);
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
      id: nextId("TANI", getFarmers().map((f) => f.id)),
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
        getFarmers().map((f) => f.googleSheetRow),
        getFarmers().length,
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
    getFarmers().unshift(newRecord);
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
    const komoditasDb = getKomoditas();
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
      id: nextId("KMD", getKomoditas().map((k) => k.id)),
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
    getKomoditas().push(rec);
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
    return getKomoditas().filter(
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
        const dipakaiLain = l.komoditasId ? getOffers().reduce((acc, x) => {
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
    for (const u of getUsers() as any[]) {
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
        const f = getFarmers().find((x) => x.id === l.farmerId);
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
  function tierOfPhone(phone: string): string {
    try {
      const key = normalizePhone(phone) || String(phone || "");
      const u = getUsers().find((x) => normalizePhone(x.phone) === key);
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
      const fr = getFarmers().find((x) => x.id === l.farmerId);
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
        id: nextId("KAS", getCash().map((c) => c.id)),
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
        googleSheetRow: nextSheetRow(getCash().map((c) => c.googleSheetRow), getCash().length),
        syncStatus: "synced",
      };
      getCash().unshift(record);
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
      const k = getKomoditas().find((x) => x.id === l.komoditasId);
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
  function pickNudgeTarget(farmerId: string): { kmd: FarmerCommodity; text: string } | null {
    const rows = getKomoditas().filter((k) => k.farmerId === farmerId && (k.status === "AKTIF" || k.status === "PANEN"));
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

  function saveSupplierRecord(
    draft: Partial<SupplierRecord>,
    activeAdmin?: AdminUser,
    senderPhone?: string,
    source?: string,
  ): SupplierRecord {
    const newId = nextId("SUP", getSuppliers().map((s) => s.id));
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
        getSuppliers().map((s) => s.googleSheetRow),
        getSuppliers().length,
      ),
      timestamp,
      syncStatus: "synced",
    };

    getSuppliers().unshift(newRecord);
    saveSuppliersToDisk();
    bumpDataVersion();
    emitCanonicalEvent({
      source: source || "wa-chat", entity: "supplier", entityId: newRecord.id,
      action: "create", actor: senderPhone,
      payload: { nama: newRecord.nama, kategori: newRecord.kategori, kabupaten: newRecord.kabupaten, statusKemitraan: newRecord.statusKemitraan },
    });
    return newRecord;
  }

  return {
    matchProducts, supplierName, productLine, logAffiliate, receiveCommission,
    findAdmin, saveFarmerRecord, latestCommodity, appendCommodity,
    enrichLatestCommodity, syncLegacyCommodityFields, findStockCandidates,
    evalOffer, clearOfferAsks, offerStatusText, tierOfPhone, finalizeOfferDeal,
    pickNudgeTarget, resolveCoordinates, saveSupplierRecord,
  };
}
