// F3: persistensi JSON disk-backed + cermin Firestore + event kanonis.
// Dipindah verbatim dari server.ts; DB live tetap di server via getter.
import fs from "fs";
import path from "path";
import { nextId } from "../next-id";
import { enqueueSheetSync } from "../sheets-sync";
import { mirrorCollection, mirrorDoc, rowId } from "../store";
import { maskPhone, normalizePhone, sanitizeText } from "../util";
import type {
  AdminUser, AffiliateSale, CashTransaction, DocumentRecord, FarmerCommodity,
  FarmerNeed, FarmerRecord, FeedbackKategori, FeedbackRecord, FruitPrice,
  HppReport, ProductRecord, StockMutation, SupplierRecord, UserRecord, Offer,
} from "../../src/types";

export interface PersistDeps {
  dataDir: string;
  getFarmers: () => FarmerRecord[];
  getAdmins: () => AdminUser[];
  getSuppliers: () => SupplierRecord[];
  getCash: () => CashTransaction[];
  getStock: () => StockMutation[];
  getHpp: () => HppReport[];
  getUsers: () => UserRecord[];
  getKomoditas: () => FarmerCommodity[];
  getOffers: () => Offer[];
  getFeedback: () => FeedbackRecord[];
  getDocuments: () => DocumentRecord[];
  getProducts: () => ProductRecord[];
  getAffiliate: () => AffiliateSale[];
  getFruit: () => FruitPrice[];
  getNeeds: () => FarmerNeed[];
  getEvents: () => any[];
  setEvents: (arr: any[]) => void;
  bumpDataVersion: () => void;
}

export function createPersistence(deps: PersistDeps) {
  const { dataDir } = deps;
  const files = {
    farmers: path.join(dataDir, "farmers_db.json"),
    admins: path.join(dataDir, "admins_db.json"),
    suppliers: path.join(dataDir, "suppliers_db.json"),
    cash: path.join(dataDir, "cash_db.json"),
    stock: path.join(dataDir, "stock_db.json"),
    hpp: path.join(dataDir, "hpp_db.json"),
    users: path.join(dataDir, "users_db.json"),
    komoditas: path.join(dataDir, "komoditas_db.json"),
    offers: path.join(dataDir, "offers_db.json"),
    feedback: path.join(dataDir, "feedback_db.json"),
    feedbackCsv: path.join(dataDir, "feedback_db.csv"),
    documents: path.join(dataDir, "documents_db.json"),
    fruit: path.join(dataDir, "fruit_db.json"),
    needs: path.join(dataDir, "needs_db.json"),
    products: path.join(dataDir, "products_db.json"),
    affiliate: path.join(dataDir, "affiliate_db.json"),
    events: path.join(dataDir, "events_db.json"),
  };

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

  function writeJsonAtomic(file: string, data: unknown, label: string) {
    try {
      if (!fs.existsSync(dataDir)) {
        fs.mkdirSync(dataDir, { recursive: true });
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

  function saveFarmersToDisk() {
    writeJsonAtomic(files.farmers, deps.getFarmers(), "farmers_db.json");
    try { mirrorCollection("farmers", deps.getFarmers() as any, rowId).catch(() => {}); } catch {}
  }

  function saveAdminsToDisk() {
    writeJsonAtomic(files.admins, deps.getAdmins(), "admins_db.json");
    try { mirrorCollection("admins", deps.getAdmins() as any, rowId).catch(() => {}); } catch {}
  }

  function saveSuppliersToDisk() {
    writeJsonAtomic(files.suppliers, deps.getSuppliers(), "suppliers_db.json");
    try { mirrorCollection("suppliers", deps.getSuppliers() as any, rowId).catch(() => {}); } catch {}
  }

  function saveCashToDisk() {
    writeJsonAtomic(files.cash, deps.getCash(), "cash_db.json");
    try { mirrorCollection("cash", deps.getCash() as any, rowId).catch(() => {}); } catch {}
  }

  function saveStockToDisk() {
    writeJsonAtomic(files.stock, deps.getStock(), "stock_db.json");
    try { mirrorCollection("stock", deps.getStock() as any, rowId).catch(() => {}); } catch {}
  }

  function saveHppToDisk() {
    writeJsonAtomic(files.hpp, deps.getHpp(), "hpp_db.json");
    try { mirrorCollection("hpp", deps.getHpp() as any, rowId).catch(() => {}); } catch {}
  }

  function saveUsersToDisk() {
    writeJsonAtomic(files.users, deps.getUsers(), "users_db.json");
  }

  function saveKomoditasToDisk() {
    writeJsonAtomic(files.komoditas, deps.getKomoditas(), "komoditas_db.json");
    try { mirrorCollection("komoditas", deps.getKomoditas() as any, rowId).catch(() => {}); } catch {}
  }

  function saveOffersToDisk() {
    writeJsonAtomic(files.offers, deps.getOffers(), "offers_db.json");
    try { mirrorCollection("offers", deps.getOffers() as any, rowId).catch(() => {}); } catch {}
  }

  function saveFeedbackToDisk() {
    writeJsonAtomic(files.feedback, deps.getFeedback(), "feedback_db.json");
    try { mirrorCollection("feedback", deps.getFeedback() as any, rowId).catch(() => {}); } catch {};
    // CSV audit append-only (selalu tulis-ulang ringan: skala kecil).
    try {
      const q = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
      const lines = ["id,tanggal,nama,phone,kategori,pesan,konteks,status,waktuCatat",
        ...deps.getFeedback().map((f) => [f.id, f.tanggal, f.nama, f.phone, f.kategori, f.pesan, f.konteks, f.status, f.waktuCatat].map(q).join(","))];
      fs.writeFileSync(files.feedbackCsv, lines.join("\n") + "\n");
    } catch (err) { console.error("[Storage] Gagal tulis feedback_db.csv:", (err as any)?.message || err); }
  }

  // F7: catat saran/komplain/ketidaktahuan -> JSON + event (cermin Sheets otomatis).
  function logFeedback(phone: string, kategori: FeedbackKategori, pesan: string, konteks?: string): FeedbackRecord {
    const now = new Date().toISOString();
    const me = normalizePhone(phone);
    const fr = deps.getFarmers().find((f) => normalizePhone(f.noHp) === me);
    const rec: FeedbackRecord = {
      id: nextId("FDB", deps.getFeedback().map((f) => f.id)),
      tanggal: now.substring(0, 10),
      phone: String(phone || ""),
      nama: fr?.nama || undefined,
      kategori,
      pesan: sanitizeText(pesan, 500) || "(kosong)",
      konteks: konteks ? sanitizeText(konteks, 300) : undefined,
      status: "BARU",
      waktuCatat: now,
    };
    deps.getFeedback().unshift(rec);
    saveFeedbackToDisk();
    deps.bumpDataVersion();
    emitCanonicalEvent({
      source: "wa-chat", entity: "feedback", entityId: rec.id,
      action: "create", actor: phone,
      payload: { kategori, status: "BARU" },
    });
    return rec;
  }

  function saveDocumentsToDisk() {
    writeJsonAtomic(files.documents, deps.getDocuments(), "documents_db.json");
    try { mirrorCollection("documents", deps.getDocuments() as any, rowId).catch(() => {}); } catch {}
  }

  function saveProductsToDisk() {
    writeJsonAtomic(files.products, deps.getProducts(), "products_db.json");
    try { mirrorCollection("products", deps.getProducts() as any, rowId).catch(() => {}); } catch {}
  }

  function saveAffiliateToDisk() {
    writeJsonAtomic(files.affiliate, deps.getAffiliate(), "affiliate_db.json");
    try { mirrorCollection("affiliate", deps.getAffiliate() as any, rowId).catch(() => {}); } catch {}
  }

  function saveFruitToDisk() {
    writeJsonAtomic(files.fruit, deps.getFruit(), "fruit_db.json");
    try { mirrorCollection("fruit", deps.getFruit() as any, rowId).catch(() => {}); } catch {}
  }

  function nextFruitId(): string {
    let n = 0;
    for (const r of deps.getFruit()) {
      const m = /^BUH-(\d+)$/.exec(r.id || "");
      if (m) n = Math.max(n, Number(m[1]));
    }
    return `BUH-${String(n + 1).padStart(3, "0")}`;
  }

  function saveNeedsToDisk() {
    writeJsonAtomic(files.needs, deps.getNeeds(), "needs_db.json");
    try { mirrorCollection("needs", deps.getNeeds() as any, rowId).catch(() => {}); } catch {}
  }

  function nextNeedId(): string {
    let n = 0;
    for (const r of deps.getNeeds()) {
      const m = /^NDB-(\d+)$/.exec(r.id || "");
      if (m) n = Math.max(n, Number(m[1]));
    }
    return `NDB-${String(n + 1).padStart(3, "0")}`;
  }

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
      deps.getEvents().unshift(evt);
      if (deps.getEvents().length > 5000) deps.getEvents().length = 5000;
      writeJsonAtomic(files.events, deps.getEvents(), "events_db.json");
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
      const loaded = readJsonSafe<unknown>(files.events, [], "events_db.json");
      if (Array.isArray(loaded)) deps.setEvents(loaded as any[]);
    } catch (err) {
      console.error("[Events] gagal memuat event kanonis:", err);
    }
  }

  return {
    files, readJsonSafe, writeJsonAtomic,
    saveFarmersToDisk, saveAdminsToDisk, saveSuppliersToDisk, saveCashToDisk,
    saveStockToDisk, saveHppToDisk, saveUsersToDisk, saveKomoditasToDisk,
    saveOffersToDisk, saveFeedbackToDisk, logFeedback, saveDocumentsToDisk,
    saveProductsToDisk, saveAffiliateToDisk, saveFruitToDisk, nextFruitId,
    saveNeedsToDisk, nextNeedId, emitCanonicalEvent, loadEventsDb,
  };
}
