// F3: handler chat utama (/api/chat). Pola domain: registerXxxRoutes(app,
// deps) dengan dependensi eksplisit (tanpa akses global server.ts).
import fs from "fs";
import path from "path";
import type {
  AdminUser, CashTransaction, FarmerCommodity, FarmerNeed, FarmerRecord, FeedbackKategori,
  MarketCommodity, NeedKategori, Offer, OfferLine, ProductKategori, ProductRecord,
  StockMutation, SupplierRecord, UserRecord,
} from "../../src/types";

interface HppChatDraft {
  farmerId?: string;
  komoditas?: string;
  musimTanam?: string;
  volumePanenKg?: number;
  hargaJualPerKg?: number;
}
import {
  cashSaldo, clipText, fmtKg, fmtRp, hashPhone, komMatch, maskPhone,
  normalizePhone, parseQtyKg, parseRpPerKg, sanitizeText, stripCodeFences,
} from "../util";
import { readSessionAsync } from "../session";
import {
  detectErpIntent, ERP_QTY_UNIT_RE, getNormalizedCacheKey, isAddRegex, isAnalyticsQuery,
  isCacheWorthyReply, isDeterministicFarmerData, isQuerySafeToCache, isSupplierIntent,
  needsReasoningMsg, scrubUnmentionedEstimates,
} from "../chat/intent";
import {
  checkFarmerCompleteness, checkSupplierCompleteness, formatDuplicateAskPrompt,
  formatIncompleteFarmerPrompt, formatIncompleteSupplierPrompt, formatSuccessFarmerRegistration,
  formatSuccessSupplierRegistration,
} from "../chat/format";
import { nextId } from "../next-id";
import { enqueueSheetSync } from "../sheets-sync";

export interface ChatDeps {
  getFarmers: () => FarmerRecord[];
  getSuppliers: () => SupplierRecord[];
  getCommodities: () => MarketCommodity[];
  getAdmins: () => AdminUser[];
  getUsers: () => UserRecord[];
  getCash: () => CashTransaction[];
  getOffers: () => Offer[];
  getNeeds: () => FarmerNeed[];
  getKomoditas: () => FarmerCommodity[];
  getFeedback: () => any[];
  getAffiliate: () => any[];
  getProducts: () => any[];
  aiCache: Map<string, any>;
  getDataVersion: () => number;
  bumpCacheHit: (tokensSaved: number) => void;
  ACK_AFTER_MS: number;
  ACK_BG_CAP_MS: number;
  ACK_TEXT: string;
  AFFILIATE_PCT: number;
  TRAINING_DIR: string;
  sleepMs: (ms: number) => Promise<any>;
  HARGA_ALIAS: Array<{ keys: string[]; match: string[] }>;
  TIER_COMMISSION_PCT: Record<string, number>;
  hargaKeyHit: (...args: any[]) => any;
  formatHargaPasarReply: (...args: any[]) => any;
  trainingLog: (...args: any[]) => any;
  saveFarmersToDisk: (...args: any[]) => any;
  saveKomoditasToDisk: (...args: any[]) => any;
  saveOffersToDisk: (...args: any[]) => any;
  logFeedback: (...args: any[]) => any;
  saveProductsToDisk: (...args: any[]) => any;
  saveNeedsToDisk: (...args: any[]) => any;
  nextNeedId: (...args: any[]) => any;
  matchProducts: (...args: any[]) => any;
  supplierName: (...args: any[]) => any;
  productLine: (...args: any[]) => any;
  logAffiliate: (...args: any[]) => any;
  receiveCommission: (...args: any[]) => any;
  kartuPublicBase: (...args: any[]) => any;
  findAdmin: (...args: any[]) => any;
  waOutboundConfig: (...args: any[]) => any;
  sendWaImage: (...args: any[]) => any;
  sendWaLocation: (...args: any[]) => any;
  notifyFarmersNewOrder: (...args: any[]) => any;
  sendNotifyText: (...args: any[]) => any;
  notifyDealClosed: (...args: any[]) => any;
  advanceFulfilToFoto: (...args: any[]) => any;
  notifyFulfilFrozen: (...args: any[]) => any;
  extractFarmerFromText: (...args: any[]) => any;
  findDuplicateFarmerByPhone: (...args: any[]) => any;
  saveFarmerRecord: (...args: any[]) => any;
  appendCommodity: (...args: any[]) => any;
  enrichLatestCommodity: (...args: any[]) => any;
  syncLegacyCommodityFields: (...args: any[]) => any;
  findStockCandidates: (...args: any[]) => any;
  evalOffer: (...args: any[]) => any;
  clearOfferAsks: (...args: any[]) => any;
  offerStatusText: (...args: any[]) => any;
  tierOfPhone: (...args: any[]) => any;
  finalizeOfferDeal: (...args: any[]) => any;
  pickNudgeTarget: (...args: any[]) => any;
  extractSupplierFromText: (...args: any[]) => any;
  saveSupplierRecord: (...args: any[]) => any;
  generateSmartAdminFallback: (...args: any[]) => any;
  bumpDataVersion: (...args: any[]) => any;
  unwrapNestedReply: (...args: any[]) => any;
  handleFastSmalltalk: (...args: any[]) => any;
  getWaDraft: (...args: any[]) => any;
  saveWaDraft: (...args: any[]) => any;
  detectTopIntent: (...args: any[]) => any;
  emitCanonicalEvent: (...args: any[]) => any;
  resolveChatFarmer: (...args: any[]) => any;
  handleErpChat: (...args: any[]) => any;
  getDecisionIntent: (...args: any[]) => any;
  buildLeanTargetedContext: (...args: any[]) => any;
  getGemini: (...args: any[]) => any;
  callGeminiGenerate: (...args: any[]) => any;
  deliverAckFollowup: (...args: any[]) => any;
  callUniversalAI: (...args: any[]) => any;
  resolveErpScope: (...args: any[]) => any;
  stockSaldo: (...args: any[]) => any;
  handleAgronomyFertilizerQuery: (...args: any[]) => any;
  handleNaturalLanguageAnalyticsQuery: (...args: any[]) => any;
  getUser: (...args: any[]) => any;
  linkFarmerMemory: (...args: any[]) => any;
  logActivity: (...args: any[]) => any;
  memoryLineFor: (...args: any[]) => any;
  touchUser: (...args: any[]) => any;
  maybeAppendNudge: (...args: any[]) => any;
  bumpDailyChats: (...args: any[]) => any;
  checkSpam: (...args: any[]) => any;
  handleSuperAdminModeration: (...args: any[]) => any;
  handleOnboarding: (...args: any[]) => any;
}

export function registerChatRoutes(app: any, deps: ChatDeps): void {
  app.post("/api/chat", async (req, res) => {
    const raw = req.body || {};
    const message = sanitizeText(raw.message, 2000);
    const chatT0 = Date.now();
    let loggedIntent = "";
    let { history, currentDraft, currentSupplierDraft, currentCashDraft, currentStockDraft, currentHppDraft, senderPhone } = raw;
    const ai = deps.getGemini();

    // Gerbang ganda: sesi dashboard ATAU forwarder resmi. Self-assert mentah ditolak.
    const fwdSecret = (process.env.FORWARD_SECRET || "").trim();
    const fwdOk = !!fwdSecret && String(req.headers["x-tani-forward-secret"] || "") === fwdSecret;
    const sessAdm = await (async () => {
      const s = await readSessionAsync(req);
      return s ? deps.getAdmins().find((a) => a.id === s.adminId && a.aktif) : undefined;
    })();
    if (!sessAdm && !fwdOk) {
      console.log(`[Chat Gate] 401 non-sesi/non-forwarder (phone=${senderPhone || "?"} msg=${String(message || "").slice(0, 60)})`);
      return res.status(401).json({ reply: "Sesi dashboard berakhir atau pemanggil tak dikenal.", isComplete: true });
    }
    const effPhone = sessAdm ? sessAdm.noHp : senderPhone; // sesi: identitas = admin login

    const activeAdmin = deps.findAdmin(effPhone);
    const isAdmin = !!activeAdmin;

    // WA stateless: injeksikan draf server per pengirim + rekam draf balasan.
    // Dashboard (sesi) tak tersentuh: tetap draf sisi klien.
    if (!sessAdm && fwdOk) {
      const wd = deps.getWaDraft(senderPhone);
      if (!currentDraft) currentDraft = wd.farmer;
      if (!currentSupplierDraft) currentSupplierDraft = wd.supplier;
      if (!currentCashDraft) currentCashDraft = wd.cash;
      if (!currentStockDraft) currentStockDraft = wd.stock;
      if (!currentHppDraft) currentHppDraft = wd.hpp;
      const origJson = res.json.bind(res);
      res.json = ((body: any) => {
        try { deps.saveWaDraft(senderPhone, body); } catch {}
        try { deps.maybeAppendNudge(body, { message, senderPhone, effPhone, isAdmin }); } catch (err) { console.error("[Nudge] gagal:", (err as any)?.message || err); }
        try {
          // F7: jawaban jujur-tidak-tahu dari LLM -> log TIDAK_TAHU (sekali,
          // bukan dari cache).
          const ap = (body as any)?.aiProvider;
          if (typeof body?.reply === "string" && body.reply.includes("belum mengetahui hal ini") && ap !== "cache") {
            deps.logFeedback(String(senderPhone || ""), "TIDAK_TAHU", String(message || ""), `via-${ap || "llm"}`);
          }
        } catch (err) { console.error("[Feedback] autolog gagal:", (err as any)?.message || err); }
        try {
          // F4: tempel info toko mitra ke jawaban konsultasi obat/pupuk/saprodi
          // (LLM saja; rule_based/fast/ack/cache/analytics dilewati).
          const ap4 = (body as any)?.aiProvider;
          if (typeof body?.reply === "string" && !/toko mitra/i.test(body.reply)
            && ap4 !== "ack_pending" && ap4 !== "cache" && ap4 !== "fast_path"
            && ap4 !== "rule_based" && ap4 !== "analytics_engine"
            && /(obat|pupuk|hama|wereng|penyakit|fungisida|insektisida|herbisida|pestisida|saprodi)/i.test(String(message || ""))
            && /(apa|mana|bagus|rekomendasi|dosis|cocok|beli|harga|merek|merk|cari)/i.test(String(message || ""))) {
            const hits = deps.matchProducts(`${message} ${body.reply}`, 2);
            if (hits.length > 0) {
              body.reply += `\n\n🛒 *Tersedia di toko mitra:*\n${hits.map(deps.productLine).join("\n")}\nKetik *katalog* untuk semua produk, atau lapor: *sudah beli <nama>*.`;
            }
          }
        } catch (err) { console.error("[Affiliate] tempel gagal:", (err as any)?.message || err); }
        try {
          // Stempel jendela SEJATI sebelum respons: bait respons sudah di kernel
          // saat origJson kembali, jadi simpan sesudah-kirim berpacu dengan
          // klien yang membaca state tepat setelah respons (gate viawa-dicap).
          if ((raw as any).viaWa === true) {
            const mu0 = deps.getUser(String(senderPhone || ""));
            if (mu0) { mu0.lastWaInboundAt = new Date().toISOString(); deps.touchUser(mu0); }
          }
        } catch {}
        const out = origJson(body);
        try {
          const farmerHit = deps.getFarmers().find((f) => normalizePhone(f.noHp) === normalizePhone(senderPhone));
          deps.trainingLog({
            kind: "chat", channel: "wa",
            role: isAdmin ? "admin" : (farmerHit ? "petani" : "tamu"),
            phoneHash: hashPhone(senderPhone),
            in: clipText(message), out: clipText(body?.reply),
            provider: String(body?.aiProvider || ""), model: String(body?.aiModel || ""),
            ms: Date.now() - chatT0, intent: loggedIntent,
            ok: !body?.error, err: body?.error ? clipText(body.error, 200) : undefined,
          });
        } catch {}
        try {
          // Memori otomatis: tiap chat WA dicatat ke profil user + tautkan petani.
          const mu = deps.getUser(String(senderPhone || ""));
          if (mu) {
            deps.linkFarmerMemory(mu);
            deps.logActivity(mu, String(loggedIntent || (body as any)?.aiProvider || "chat"), String(message || ""));
            // Jendela Meta SEJATI: hanya inbound via WhatsApp (forwarder kirim viaWa).
            if ((raw as any).viaWa === true) {
              mu.lastWaInboundAt = new Date().toISOString();
              deps.touchUser(mu);
            }
          }
        } catch {}
        return out;
      }) as any;
    }

    // F1b: perintah moderasi super admin (pola ketat; non-perintah lolos).
    if (isAdmin) {
      const mod = deps.handleSuperAdminModeration(message, String(effPhone || senderPhone || ""));
      if (mod) return res.json(mod as any);
    }

    // F1: spam -> onboarding (admin bebas; identitas tak wajar dilewati = perilaku lama).
    const f1Key = normalizePhone(String(effPhone || senderPhone || ""));
    if (!isAdmin && f1Key.length >= 10 && f1Key.length <= 16) {
      const spam = deps.checkSpam(String(effPhone || senderPhone || ""), message);
      if (spam.verdict === "cooldown") {
        return res.json({
          reply: "⏳ Pelan-pelan ya Bpk/Ibu, kirim pesan lagi dalam semenit.",
          quickReplies: [], extracted: {}, isComplete: true, isAdminAction: false, aiProvider: "rule_based",
        } as any);
      }
      deps.bumpDailyChats(spam.user);
      const ob = deps.handleOnboarding(message, spam.user, { isAdmin, currentDraft });
      if (ob) return res.json(ob as any);
    }

    // P-koreksi: koreksi atas foto terakhir ("bukan X tapi Y") — sebelum
    // cabang lain agar tak dibajak ERP/komoditas. Draf terbuka & pendingAsk menang.
    {
      const corrUser = deps.getUser(String(effPhone || senderPhone || ""));
      const lp = corrUser?.lastPhoto;
      const corrMsg = String(message || "");
      const looksCorrection = /^\s*(bukan|ralat|koreksi|salah|r\.?alat)\b/i.test(corrMsg)
        || /maksud(nya|ku)|yang (benar|betul)|seharusnya|bukan\s+.+\s+tapi\s+/i.test(corrMsg);
      const hasOpenDraft = [currentDraft, currentSupplierDraft, currentCashDraft, currentStockDraft, currentHppDraft]
        .some((d: any) => d && typeof d === "object" && Object.keys(d).length > 0);
      if (lp && lp.analysis && Date.now() - (lp.ts || 0) < 15 * 60 * 1000
        && looksCorrection && !hasOpenDraft && !corrUser?.pendingAsk) {
        const m = corrMsg.match(/bukan\s+(.+?)\s+tapi\s+(.+)/i);
        const cleanCorr = (s: string) => s.trim().replace(/^[*"'“”']+|[*"'“”'.,!?]+$/g, "").slice(0, 60);
        if (m) {
          const ca = cleanCorr(m[1]);
          const cb = cleanCorr(m[2]);
          const caRe = new RegExp(ca.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
          if (ca.length >= 2 && cb.length >= 1 && caRe.test(lp.analysis)) {
            const fixed = lp.analysis.replace(new RegExp(ca.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), cb);
            lp.analysis = clipText(fixed, 1500);
            try { deps.touchUser(corrUser!); } catch {}
            return res.json({
              reply: `✅ Koreksi dicatat: *${cb}* (bukan ${ca}).\n\n${clipText(fixed, 1500)}`,
              quickReplies: [],
              isComplete: true,
              isAdminAction: false,
              aiProvider: "rule_based",
            } as any);
          }
        }
        // Tak terurai deterministik: LLM dengan konteks foto (atau jujur bila tanpa AI).
        if (ai) {
          try {
            const g = await deps.callGeminiGenerate(ai,
              `Konteks: pengguna baru saja menerima analisis foto berikut:\n"""${clipText(lp.analysis, 1200)}"""\n\nKoreksi pengguna: "${corrMsg.slice(0, 300)}"\n\nTerapkan koreksi ke analisis di atas lalu tampilkan kembali hasilnya ringkas dalam Bahasa Indonesia. Jangan bahas hal lain.`,
              { maxOutputTokens: 600 });
            const corrText = clipText(String(g.text || "").trim(), 1500);
            if (corrText) {
              lp.analysis = corrText;
              try { deps.touchUser(corrUser!); } catch {}
              return res.json({
                reply: `✅ Koreksi dicatat.\n\n${corrText}`,
                quickReplies: [],
                isComplete: true,
                isAdminAction: false,
                aiProvider: "gemini",
              } as any);
            }
          } catch {}
        }
        return res.json({
          reply: "Saya ingat foto terakhir, tapi kurang paham koreksinya. Tulis dengan format: *bukan <yang salah> tapi <yang benar>*.",
          quickReplies: [],
          isComplete: true,
          isAdminAction: false,
          aiProvider: "rule_based",
        } as any);
      }
    }

    // 0a-commodity (F2). Daftar milikku | tambah komoditas | panen selesai.
    // Ditempatkan awal agar tak disergap cabang pendaftaran/estimasi.
    {
      const lowerC = String(message || "").toLowerCase();
      const isList = /komoditas\s+(saya|ku|gue|kita)|daftar komoditas|list komoditas|komoditas milik|komoditasku/.test(lowerC);
      const mAdd = lowerC.match(/tambah\s+komoditas\s+(.+)/);
      const mClose = lowerC.match(/(panen selesai|tutup komoditas|selesai panen)\s+(.+)/);
      if (isList || mAdd || mClose) {
        const idAsk = String(message || "").match(/TANI-\d+/i);
        let farmer: FarmerRecord | undefined;
        if (isAdmin && idAsk) {
          farmer = deps.getFarmers().find((f) => f.id.toUpperCase() === idAsk[0].toUpperCase());
        } else if (!isAdmin || !idAsk) {
          farmer = deps.getFarmers().find((f) => normalizePhone(f.noHp) === normalizePhone(String(effPhone || senderPhone || "")));
        }
        const needReg = `ⓘ Nomor ini belum terdaftar sebagai petani. Daftarkan lahan dulu via "daftar".`;
        if (!farmer) {
          return res.json({
            reply: (isAdmin && !idAsk) ? `Sertakan ID petani, mis. "komoditas TANI-013".` : needReg,
            quickReplies: [], extracted: {}, isComplete: true, isAdminAction: !!isAdmin, aiProvider: "rule_based",
          } as any);
        }
        const rows = deps.getKomoditas().filter((k) => k.farmerId === farmer!.id);
        if (isList) {
          if (rows.length === 0) {
            return res.json({
              reply: `ⓘ *${farmer.nama}* belum punya riwayat komoditas. Tambah via "tambah komoditas <nama> <luas>".`,
              quickReplies: [], extracted: {}, isComplete: true, isAdminAction: !!isAdmin, aiProvider: "rule_based",
            } as any);
          }
          const lines = rows.map((k, i) => {
            const det: string[] = [];
            if (Number(k.luasHa) > 0) det.push(`${k.luasHa} Ha`);
            if (k.varietas) det.push(k.varietas);
            if (k.estimasiPanen) det.push(`panen ${k.estimasiPanen}`);
            if (Number(k.estimasiHasilTon) > 0) det.push(`~${k.estimasiHasilTon} ton`);
            if (Number(k.stokSiapJualTon) > 0) det.push(`stok ${fmtKg(Number(k.stokSiapJualTon) * 1000)}`);
            if (Number(k.hargaMintaPerKg) > 0) det.push(`minta ${fmtRp(Number(k.hargaMintaPerKg))}/kg`);
            return `${i + 1}. *${k.komoditas}* (${k.status})${det.length ? ` — ${det.join(", ")}` : ""} [\`${k.id}\`]`;
          });
          return res.json({
            reply: `🌾 *Komoditas ${farmer.nama}* (${farmer.id}):\n${lines.join("\n")}\n\nTambah: "tambah komoditas <nama> <luas>". Tutup musim: "panen selesai <nama>".`,
            quickReplies: [], extracted: {}, isComplete: true, isAdminAction: !!isAdmin, aiProvider: "rule_based",
          } as any);
        }
        if (mAdd) {
          const parsed = deps.extractFarmerFromText(mAdd[1] || "", {});
          let kom = String(parsed.extracted.komoditas || "").trim();
          if (!kom) {
            // Fallback: 1-3 kata alfa sisa setelah buang pola angka/satuan/bulan.
            const clean = String(mAdd[1] || "")
              .replace(/\d+(?:[.,]\d+)?\s*(ha|hektar|h\b|m2|m²|are|ru|ubin|ton|kg|kwintal|kuintal)/gi, " ")
              .replace(/varietas\s+[a-z0-9\- ]+/gi, " ")
              .replace(/hasil\s+\d+(?:[.,]\d+)?\s*\w*/gi, " ")
              .replace(/[^a-zA-Z ]/g, " ").replace(/\s+/g, " ").trim();
            const words = clean.split(" ").filter(Boolean);
            if (words.length >= 1 && words.length <= 3) kom = words.slice(0, 3).join(" ");
          }
          if (!kom) {
            return res.json({
              reply: `Komoditas apa yang ditambah? Contoh: "tambah komoditas jagung 0,5 ha".`,
              quickReplies: [], extracted: {}, isComplete: false, isAdminAction: !!isAdmin, aiProvider: "rule_based",
            } as any);
          }
          const rec = deps.appendCommodity(farmer.id, {
            komoditas: kom,
            varietas: parsed.extracted.varietas || "",
            luasHa: Number(parsed.extracted.luasLahan) || 0,
            estimasiPanen: parsed.extracted.estimasiPanen || "",
            estimasiHasilTon: Number(parsed.extracted.estimasiHasilTon) || 0,
          });
          deps.syncLegacyCommodityFields(farmer);
          deps.saveFarmersToDisk();
          const n = deps.getKomoditas().filter((k) => k.farmerId === farmer!.id).length;
          return res.json({
            reply: `✅ Komoditas *${rec.komoditas}* ditambahkan untuk *${farmer.nama}* (\`${rec.id}\`, AKTIF). Total ${n} komoditas.\nKetik "komoditas saya" untuk daftar.`,
            quickReplies: ["Komoditas Saya", "Cek Harga Pasar Hari Ini"], extracted: {}, isComplete: true, isAdminAction: !!isAdmin, aiProvider: "rule_based",
          } as any);
        }
        // mClose: tutup musim (SELESAI) berdasar nama (substring, terbaru menang).
        const want = String(mClose![2] || "").toLowerCase().trim();
        const cands = rows.filter((k) => k.status === "AKTIF" && k.komoditas.toLowerCase().includes(want));
        const target = cands[cands.length - 1];
        if (!target) {
          const aktif = rows.filter((k) => k.status === "AKTIF").map((k) => k.komoditas).join(", ") || "-";
          return res.json({
            reply: `ⓘ Tidak ada komoditas AKTIF bernama "${mClose![2].trim()}" untuk *${farmer.nama}*. Yang AKTIF: ${aktif}.`,
            quickReplies: [], extracted: {}, isComplete: true, isAdminAction: !!isAdmin, aiProvider: "rule_based",
          } as any);
        }
        target.status = "SELESAI";
        target.updatedAt = new Date().toISOString();
        deps.saveKomoditasToDisk();
        deps.emitCanonicalEvent({
          source: "wa-chat", entity: "commodity", entityId: target.id,
          action: "close", actor: senderPhone,
          payload: { farmerId: farmer.id, komoditas: target.komoditas },
        });
        deps.syncLegacyCommodityFields(farmer);
        deps.saveFarmersToDisk();
        return res.json({
          reply: `✅ Musim *${target.komoditas}* (\`${target.id}\`) ditandai SELESAI untuk *${farmer.nama}*. Sukses panennya! 🌾`,
          quickReplies: ["Komoditas Saya"], extracted: {}, isComplete: true, isAdminAction: !!isAdmin, aiProvider: "rule_based",
        } as any);
      }
    }

    // 0z. Fast-path smalltalk: 0ms, tanpa LLM/Laya (salam, identitas, makasih, bantuan).
    // P1-1/P1-25: jawaban deal ("oke"/"siap") milik pendingAsk, bukan smalltalk.
    const dealPendingP11 = ["KONFIRM_DEAL", "SPEK_OK"].includes(String(deps.getUsers().find((x) => { try { return normalizePhone(x.phone) === normalizePhone(effPhone || ""); } catch { return false; } })?.pendingAsk?.kind || ""));
    const hasOpenDraft = [currentDraft, currentCashDraft, currentStockDraft, currentHppDraft, currentSupplierDraft]
      .some((d) => d && typeof d === "object" && Object.keys(d).length > 0) || dealPendingP11;
    const topIntent = deps.detectTopIntent(message, isAdmin, activeAdmin, effPhone, hasOpenDraft);
    loggedIntent = topIntent;
    console.log(`[ChatRoute] intent=${topIntent} admin=${isAdmin} len=${String(message || "").length}`);
    const fast = deps.handleFastSmalltalk(message, isAdmin, activeAdmin, effPhone, hasOpenDraft);
    if (fast) return res.json({ ...fast, aiProvider: "fast_path" } as any);

    // Decision intent lazy: regex dulu (0ms), engine hanya saat regex miss.
    // Null saat engine mati -> regex tetap jalan.
    let _chatDecision: { intent: string; confidence: number } | null | undefined;
    const chatDecision = async () => {
      if (_chatDecision !== undefined) return _chatDecision;
      _chatDecision = await deps.getDecisionIntent(message);
      return _chatDecision;
    };

    // 0. Cancellation controller: stops AI generation immediately if client aborts or cancels
    const clientAbortController = new AbortController();
    let isClientAborted = false;
    res.on("close", () => {
      if (!res.writableEnded && (req.destroyed || req.socket?.destroyed)) {
        isClientAborted = true;
        clientAbortController.abort();
        console.log("[AI Cost Optimizer] 🛑 Koneksi dibatalkan/ditutup oleh klien -> eksekusi AI dihentikan segera demi menghemat token & biaya.");
      }
    });

    // 0a-cancel. Batalkan telanjang ("batalkan", "batalkan semuanya"): bersihkan
    // SEMUA draf (petani/supplier/kas/stok/HPP) sekaligus. Tanpa ini, cancel
    // per-tipe berhenti di tipe pertama dan sisa draf menahan smalltalk via
    // hasOpenDraft. Cancel bertipe ("batalkan kas") tetap ke cabang masing-masing.
    {
      const bareCancel = /^\s*batal(kan|in)?\s*(semuanya|semua|aja|saja|dulu|deh|dong)?\s*[!.\s]*$/i.test(message || "");
      if (bareCancel) {
        const cancelUser = deps.getUser(String(effPhone || senderPhone || ""));
        if (cancelUser?.pendingAsk) {
          cancelUser.pendingAsk = undefined;
          deps.touchUser(cancelUser);
        }
        return res.json({
          reply: hasOpenDraft
            ? "Baik, semua draf dibatalkan (pendaftaran petani/supplier/kas/stok/HPP). Ketik *daftar* atau *catat kas* kapan pun untuk memulai lagi."
            : "Tidak ada draf terbuka yang perlu dibatalkan. Ketik *bantuan* untuk melihat perintah yang tersedia.",
          quickReplies: isAdmin ? ["📊 Rekap Semua Petani", "Daftarkan Petani"] : ["Daftarkan Lahan Saya", "Cek Harga Pasar Hari Ini"],
          extracted: {}, extractedSupplier: {}, extractedCash: {}, extractedStock: {}, extractedHpp: {},
          clearFarmerDraft: true, clearSupplierDraft: true, clearErpDrafts: true,
          isComplete: true, isAdminAction: isAdmin, aiProvider: "rule_based",
        } as any);
      }
    }

    // 0b-negotiator (F3). Buyer butuh -> stok jujur -> tanya harga ke petani
    // -> cocok vs budget -> deal + komisi kas. SEBELUM cabang ERP/harga/
    // estimasi agar "stok X N kg" tak disergap estimasi panen/stok saprodi.
    // Prioritas: (1) jawaban pendingAsk, (2) cek/batal, (3) demand buyer,
    // (4) lapor stok petani, (5) harga jual petani, (6) budget, (7) deal.
    {
      const lowerN = String(message || "").toLowerCase();
      const mePhone = normalizePhone(String(effPhone || senderPhone || ""));
      const meFarmer = deps.getFarmers().find((f) => normalizePhone(f.noHp) === mePhone);
      // Admin lewat tanpa UserRecord (F1); negosiasi eksplisit tetap jalan.
      const negoUser: UserRecord | undefined = deps.getUser(mePhone);
      const clearAsk = () => {
        if (negoUser?.pendingAsk) {
          negoUser.pendingAsk = undefined;
          deps.touchUser(negoUser);
        }
      };
      const nogoReply = (reply: string, qr: string[] = []) => res.json({
        reply, quickReplies: qr, extracted: {}, isComplete: true,
        isAdminAction: !!isAdmin, aiProvider: "rule_based",
      } as any);
      const setAsk = (u: UserRecord, kind: "HARGA_JUAL" | "BUDGET" | "KONFIRM_DEAL" | "SPEK_OK" | "ALAMAT" | "FOTO_OK" | "JADWAL_KIRIM" | "BAYAR" | "TERIMA_UANG", offerId: string) => {
        u.pendingAsk = { kind, offerId, ts: new Date().toISOString() };
        deps.touchUser(u);
      };
      const myOpenOffer = (asBuyer: boolean): Offer | undefined => {
        const mine = deps.getOffers().filter((o) => o.status !== "DEAL" && o.status !== "BATAL"
          && (asBuyer ? normalizePhone(o.buyerPhone) === mePhone
            : !!meFarmer && o.lines.some((l) => l.farmerId === meFarmer!.id)));
        return mine[mine.length - 1];
      };
      const stockListText = (cands: FarmerCommodity[], kom: string, qty: number): string => {
        if (cands.length === 0) {
          return `Belum ada petani yang lapor stok *${kom}* ready. Permintaan dicatat — petani akan kami tanyai saat mereka lapor stok.`;
        }
        const total = cands.reduce((a, k) => a + Number(k.stokSiapJualTon || 0) * 1000, 0);
        const list = cands.slice(0, 10).map((k) => {
          const f = deps.getFarmers().find((x) => x.id === k.farmerId);
          return `• ${f ? f.nama : k.farmerId}: siap ${fmtKg(Number(k.stokSiapJualTon) * 1000)}`;
        }).join("\n");
        return `Stok ready saat ini (total ${fmtKg(total)}):\n${list}` +
          (total < qty ? `\n\n⚠️ Total stok (${fmtKg(total)}) kurang dari kebutuhan (${fmtKg(qty)}). Kami tanyakan harga ke petani — yang cocok kami agregasi.` : "");
      };
      const composeBuyerFit = (o: Offer, ev: { cocokKg: number; overLines: OfferLine[]; waitingPrice: number }): string => {
        const need = Number(o.qtyKg) || 0;
        if (o.status === "COCOK") {
          if (negoUser) setAsk(negoUser, "KONFIRM_DEAL", o.id);
          const alloc = o.lines.filter((l) => Number(l.alokasiKg) > 0).map((l) => {
            const f = deps.getFarmers().find((x) => x.id === l.farmerId);
            return `• ${f ? f.nama : l.farmerId}: ${fmtKg(Number(l.alokasiKg))} @ ${fmtRp(Number(l.hargaPetaniPerKg))}/kg`;
          }).join("\n");
          const toFarmers = o.lines.reduce((a, l) => a + (Number(l.alokasiKg) || 0) * Number(l.hargaPetaniPerKg || 0), 0);
          return `🤝 *COCOK! ${o.id}* — ${fmtKg(need)} ${o.komoditas} terpenuhi penuh:\n${alloc}\n\n` +
            `• Anda bayar: ${fmtRp(Number(o.budgetPerKg) * need)} (${fmtRp(Number(o.budgetPerKg))}/kg)\n` +
            `• Diterima petani: ${fmtRp(toFarmers)}\n` +
            `• *Komisi Hai Tani: ${fmtRp(Number(o.spreadTotalRp) || 0)}*\n\n` +
            `Balas *"deal oke"* untuk konfirmasi, atau *"batal ${o.id}"*.`;
        }
        if (o.status === "SEBAGIAN") {
          return `⚠️ *${o.id} SEBAGIAN*: baru ${fmtKg(ev.cocokKg)} dari ${fmtKg(need)} yang masuk budget ${fmtRp(Number(o.budgetPerKg))}/kg.\n` +
            `Ketik "cek penawaran" untuk rincian, tambah budget ("budget 9000"), atau tunggu petani lain.`;
        }
        let why = "";
        if (ev.overLines.length > 0) {
          why += ev.overLines.map((l) => {
            const f = deps.getFarmers().find((x) => x.id === l.farmerId);
            return `• ${f ? f.nama : l.farmerId} minta ${fmtRp(Number(l.hargaPetaniPerKg))}/kg — di atas budget ${fmtRp(Number(o.budgetPerKg))}/kg.`;
          }).join("\n") + "\n";
        }
        if (ev.waitingPrice > 0) why += `• ${ev.waitingPrice} petani belum pasang harga — menunggu.\n`;
        if (!why) why = "• Belum ada petani yang lapor stok.\n";
        return `📝 *${o.id}*: budget ${fmtRp(Number(o.budgetPerKg))}/kg tercatat, belum ada yang cocok.\n${why}Ketik "cek penawaran" kapan pun untuk update.`;
      };
      const farmerFitText = (o: Offer, fr: FarmerRecord): string => {
        const ln = o.lines.find((l) => l.farmerId === fr.id);
        const myP = Number(ln?.hargaPetaniPerKg) || 0;
        const b = Number(o.budgetPerKg) || 0;
        if (b > 0 && myP > 0 && myP <= b && Number(ln?.alokasiKg) > 0) {
          return `✅ Harga Anda ${fmtRp(myP)}/kg *MASUK* budget buyer (${fmtRp(b)}/kg) untuk *${o.id}*.\n` +
            `Alokasi dari stok Anda: ${fmtKg(Number(ln!.alokasiKg))}. Menunggu konfirmasi deal buyer — ketik "cek penawaran" untuk update.`;
        }
        if (b > 0 && myP > b) {
          return `✅ Harga Anda ${fmtRp(myP)}/kg tercatat untuk *${o.id}*, tapi di atas budget buyer (${fmtRp(b)}/kg).\n` +
            `Sudah kami teruskan — buyer boleh menaikkan budget. Ketik "cek penawaran" untuk update.`;
        }
        if (b > 0 && myP > 0 && myP <= b) {
          return `✅ Harga Anda ${fmtRp(myP)}/kg *MASUK* budget buyer (${fmtRp(b)}/kg) untuk *${o.id}*, tapi belum dapat alokasi (stok Anda habis atau kebutuhan sudah dipenuhi petani lain).\n` +
            `Ketik "cek penawaran" untuk update.`;
        }
        return `✅ Harga ${fmtRp(myP)}/kg tercatat untuk *${o.id}*.\n` +
          `Budget buyer belum ada — sudah kami mintakan. Ketik "cek penawaran" untuk update.`;
      };
      const doBudget = (o: Offer, price: number): string => {
        o.budgetPerKg = price;
        o.budgetAt = new Date().toISOString();
        o.notifiedBuyerOver = undefined; // budget baru -> over boleh dikabari lagi.
        const ev = deps.evalOffer(o);
        deps.saveOffersToDisk();
        deps.emitCanonicalEvent({
          source: "wa-chat", entity: "offer", entityId: o.id,
          action: "budget", actor: mePhone,
          payload: { budgetPerKg: price, status: o.status },
        });
        return composeBuyerFit(o, ev);
      };
      const doFarmerPrice = (o: Offer, price: number, spek?: boolean): string => {
        let line = o.lines.find((l) => l.farmerId === meFarmer!.id);
        if (!line) {
          const cand = deps.findStockCandidates(o.komoditas).find((k) => k.farmerId === meFarmer!.id);
          if (!cand) return `ⓘ Stok ${o.komoditas} Anda 0 — laporkan dulu via "stok ${o.komoditas} <qty>".`;
          line = { farmerId: meFarmer!.id, komoditasId: cand.id, stokKg: Math.round(Number(cand.stokSiapJualTon) * 1000) };
          o.lines.push(line);
        }
        line.hargaPetaniPerKg = price;
        line.hargaAt = new Date().toISOString();
        if (spek !== undefined) line.spekOk = spek;
        const krow = deps.getKomoditas().find((x) => x.id === line!.komoditasId);
        if (krow) {
          krow.hargaMintaPerKg = price;
          krow.hargaMintaAt = line.hargaAt;
          krow.updatedAt = line.hargaAt;
          deps.saveKomoditasToDisk();
        }
        deps.evalOffer(o);
        deps.saveOffersToDisk();
        deps.emitCanonicalEvent({
          source: "wa-chat", entity: "offer", entityId: o.id,
          action: "price", actor: mePhone,
          payload: { farmerId: meFarmer!.id, hargaPetaniPerKg: price, status: o.status },
        });
        return farmerFitText(o, meFarmer!);
      };
      const doDeal = (o: Offer): string => {
        // Validasi-ulang stok live sebelum DEAL: tolak dengan pesan jelas bila kurang (tanpa clamp diam-diam).
        const pakaiPerKmd = new Map<string, number>();
        for (const l of o.lines) {
          const kg = Number(l.alokasiKg) || 0;
          if (kg > 0 && l.komoditasId) pakaiPerKmd.set(l.komoditasId, (pakaiPerKmd.get(l.komoditasId) || 0) + kg);
        }
        const kurang: string[] = [];
        for (const [kmdId, pakai] of pakaiPerKmd) {
          const k = deps.getKomoditas().find((x) => x.id === kmdId);
          const liveKg = Math.round(Number(k?.stokSiapJualTon || 0) * 1000);
          if (liveKg < pakai) {
            const fn = deps.getFarmers().find((x) => x.id === (k ? k.farmerId : ""));
            kurang.push(`${fn ? fn.nama : kmdId}: butuh ${fmtKg(pakai)}, stok live tinggal ${fmtKg(liveKg)}`);
          }
        }
        if (kurang.length > 0) {
          return `*${o.id} belum bisa DEAL* - stok live berkurang sejak alokasi:\n${kurang.join("\n")}\n\nKetik "cek penawaran" untuk alokasi terbaru.`;
        }
        const { kasId, spread, tierTxt } = deps.finalizeOfferDeal(o, mePhone);
        void deps.notifyDealClosed(o).catch(() => {}); // kabari kedua belah pihak (async).
        deps.clearOfferAsks(o.id); // dulu, agar kickoff fulfil di bawah tak terhapus.
        // Fulfil kickoff: buyer ditanya alamat kirim (jawab langsung + pendingAsk).
        o.fulfil = "ALAMAT";
        o.updatedAt = new Date().toISOString();
        deps.saveOffersToDisk();
        const dealBuyerU = deps.getUser(o.buyerPhone);
        if (dealBuyerU) setAsk(dealBuyerU, "ALAMAT", o.id);
        
        const kasTxt = kasId ? ` Komisi ${fmtRp(spread)}${tierTxt} masuk kas Hai Tani (\`${kasId}\`).` : " Tanpa selisih komisi.";
        return `✅ *DEAL ${o.id}!* ${fmtKg(Number(o.qtyKg))} ${o.komoditas} — buyer ${fmtRp(Number(o.budgetPerKg))}/kg.${kasTxt}\n\n${deps.offerStatusText(o, "buyer")}\n\n📍 *Alamat kirim ke mana?* Balas alamat lengkap (atau bagikan Share Location).`;
      };

      // (0) F6-tarikan: admin reset + petani lapor/minta pengingat harga
      // (eksplisit, tanpa gerbang 24 jam). Sebelum blok pendingAsk.
      const mNudgeReset = String(message || "").match(/^\s*reset pengingat\s+(TANI-\d+)\s*$/i);
      if (mNudgeReset && isAdmin) {
        const fr = deps.getFarmers().find((f) => f.id.toUpperCase() === mNudgeReset[1].toUpperCase());
        const fu = fr ? deps.getUser(fr.noHp) : undefined;
        if (!fr || !fu) return nogoReply(`ⓘ Petani ${mNudgeReset[1].toUpperCase()} / nomornya tidak ditemukan.`);
        fu.lastNudgeAt = undefined;
        fu.nudgeOptOut = undefined;
        if (fu.pendingAsk?.kind === "NUDGE") fu.pendingAsk = undefined;
        deps.touchUser(fu);
        return nogoReply(`✅ Pengingat harga untuk *${fr.nama}* (${fr.id}) direset — sodoran berikutnya aktif lagi.`);
      }
      if (/^\s*(lapor harga|minta pengingat|aktifkan pengingat)\s*$/i.test(String(message || ""))) {
        if (!meFarmer) return nogoReply(`ⓘ Nomor ini belum terdaftar sebagai petani.`);
        if (/minta pengingat|aktifkan pengingat/i.test(String(message || "")) && negoUser) {
          negoUser.nudgeOptOut = undefined;
          deps.touchUser(negoUser);
        }
        if (negoUser?.pendingAsk && negoUser.pendingAsk.kind !== "NUDGE") {
          return nogoReply(`ⓘ Masih ada pertanyaan terbuka (${negoUser.pendingAsk.offerId || "negosiasi"}). Selesaikan atau "batalkan" dulu.`);
        }
        const pick = deps.pickNudgeTarget(meFarmer.id);
        if (!pick) return nogoReply(`ⓘ *${meFarmer.nama}* belum punya komoditas AKTIF.`);
        const at = new Date().toISOString();
        if (negoUser) {
          negoUser.pendingAsk = { kind: "NUDGE", offerId: "", ts: at, nudge: { komoditasId: pick.kmd.id, field: "harga" } };
          deps.touchUser(negoUser);
        }
        return nogoReply(pick.text.trimStart());
      }
      // F6: tangani jawaban sodoran. Return string = tangani; null = bukan
      // jawaban -> panggil-callback melepas & meloloskan sebagai obrolan biasa.
      const handleNudgeAnswer = (): string | null => {
        if (!meFarmer || !negoUser) return "ⓘ Nomor ini tidak terdaftar sebagai petani.";
        const t = lowerN.trim();
        if (/stop|berhenti|jangan tanya|jangan ganggu|brisik|berisik|ganggu/.test(t)) {
          negoUser.nudgeOptOut = true;
          clearAsk();
          deps.touchUser(negoUser);
          return "Siap, dimengerti. Saya tidak akan tanya-tanya proaktif lagi. 🙏\n(Ketik \"minta pengingat\" kapan pun bila berubah pikiran.)";
        }
        if (/^(skip|lewati|nanti|sudah|belum|tidak|gak|nggak)\b/.test(t) && !/\d/.test(t)) {
          clearAsk();
          return "Siap, lain kali saja. 👍";
        }
        const nx = negoUser?.pendingAsk?.nudge;
        const kmd = nx ? deps.getKomoditas().find((k) => k.id === nx.komoditasId) : undefined;
        if (!kmd) { clearAsk(); return null; }
        const saySama = /^(masih\s+)?sama(\s|$|[.,!])/.test(t);
        const price = saySama ? Number(kmd.hargaMintaPerKg) || 0 : parseRpPerKg(String(message || ""));
        if (price === undefined || !(price > 0)) {
          if (saySama) {
            return `ⓘ Belum ada harga *${kmd.komoditas}* yang tercatat — balas angkanya, mis. "8000".`;
          }
          return null;
        }
        const nowP = new Date().toISOString();
        kmd.hargaMintaPerKg = price;
        kmd.hargaMintaAt = nowP;
        kmd.updatedAt = nowP;
        deps.saveKomoditasToDisk();
        // Teruskan ke penawaran OPEN yang menunggu harga petani ini.
        const applied: string[] = [];
        for (const o of deps.getOffers()) {
          if (o.status !== "OPEN" && o.status !== "SEBAGIAN") continue;
          if (!komMatch(o.komoditas, kmd.komoditas)) continue;
          const ln = o.lines.find((l) => l.farmerId === meFarmer!.id && !Number(l.hargaPetaniPerKg));
          if (!ln) continue;
          ln.hargaPetaniPerKg = price;
          ln.hargaAt = nowP;
          deps.evalOffer(o);
          applied.push(o.id);
        }
        if (applied.length > 0) deps.saveOffersToDisk();
        clearAsk();
        const base = saySama
          ? `✅ Siap, harga *${kmd.komoditas}* tetap ${fmtRp(price)}/kg. Makasih update-nya! 🙏`
          : `✅ Makasih! Harga jual *${kmd.komoditas}* tercatat: ${fmtRp(price)}/kg.`;
        return applied.length > 0 ? `${base}\nDipakai juga untuk penawaran ${applied.join(", ")} yang menunggu.` : base;
      };
      // (1n) F6: jawaban sodoran lebih dulu (longgar — tak berpola dilepas).
      {
        const paN = negoUser?.pendingAsk;
        const msgN = String(message || "");
        // P0-5/P1-13: harga + awalan sopan ("tolong batal OFR-3") lolos pending.
        const EXN = /cek penawaran|status penawaran|info penawaran|penawaran saya|cek harga|info harga|daftar harga|berapa harga|harga .*berapa|^\s*batal\s+OFR|^\s*OFR-\d+\s*$|komoditas saya|kebutuhan saya|kebutuhanku|status kebutuhan|^\s*bantuan\s*$|(?:tolong|mohon|minta|coba|kak|min)\W+(batal OFR|bantuan|cek (harga|penawaran)|lihat (harga|penawaran)|status (penawaran|kebutuhan))/i;
        const STN = /\b(stok|ready|siap|tersedia)\b[^]*?\d+\s*(ton|kuintal|kwintal|kilogram|kg|kilo|sak|karung|bungkus|pak|botol|liter)\b/i; // P1-14
        const DMN = /\b(butuh|cari|carikan|beli|membeli|perlu|butuhin|nyari|order|pesan)\b[^]*?\d+\s*(ton|kuintal|kwintal|kilogram|kg|kilo)\b/i;
        if (paN && paN.kind === "NUDGE" && !EXN.test(msgN) && !STN.test(msgN) && !DMN.test(msgN)) {
          const nres = handleNudgeAnswer();
          if (nres) return nogoReply(nres);
          clearAsk();
        }
      }

      // (1) Jawaban pendingAsk. Perintah eksplisit (cek/batal/daftar/stok/
      // demand baru) lolos agar user tak terjebak tak bisa cek status atau
      // lapor stok saat menunggu (jebakan OFR basi, 31 Okt 2026).
      const pa = negoUser?.pendingAsk;
      // P0-5/P1-13: harga + awalan sopan ("tolong batal OFR-3") lolos pending.
      const EXPLICIT_RE = /cek penawaran|status penawaran|info penawaran|penawaran saya|cek harga|info harga|daftar harga|berapa harga|harga .*berapa|^\s*batal\s+OFR|^\s*OFR-\d+\s*$|komoditas saya|kebutuhan saya|kebutuhanku|status kebutuhan|^\s*bantuan\s*$|(?:tolong|mohon|minta|coba|kak|min)\W+(batal OFR|bantuan|cek (harga|penawaran)|lihat (harga|penawaran)|status (penawaran|kebutuhan))/i;
      const STOCKCMD_RE = /\b(stok|ready|siap|tersedia)\b[^]*?\d+\s*(ton|kuintal|kwintal|kilogram|kg|kilo|sak|karung|bungkus|pak|botol|liter)\b/i; // P1-14
      const DEMANDCMD_RE = /\b(butuh|cari|carikan|beli|membeli|perlu|butuhin|nyari|order|pesan)\b[^]*?\d+\s*(ton|kuintal|kwintal|kilogram|kg|kilo|sak|karung|bungkus|pak|botol|liter)\b/i;
      // P1-17: "spesifikasi: ..." & "ubah spek ..." lolos pending ke mSpek.
      const SPEKCMD_RE = /^\s*spek\b|^\s*spesifikasi\b|\bubah\s+spek/i;
      const msgStr = String(message || "");
      // (1f) Fulfil pasca-DEAL: ALAMAT/FOTO_OK/JADWAL_KIRIM/BAYAR/TERIMA_UANG.
      // Berdiri SEBELUM (1) karena (1) membuang ask offer-DEAL. Pesan fungsional
      // (demand/batal/status/lokasi/foto) + draf terbuka lolos.
      const paF = negoUser?.pendingAsk;
      const fulfilKinds = ["ALAMAT", "FOTO_OK", "JADWAL_KIRIM", "BAYAR", "TERIMA_UANG"];
      const isFuncF = EXPLICIT_RE.test(msgStr) || STOCKCMD_RE.test(msgStr) || DEMANDCMD_RE.test(msgStr) || SPEKCMD_RE.test(msgStr)
        || /^\s*(?:tolong|mohon|coba)?\s*batal\s+OFR/i.test(msgStr)
        || /^\s*(?:teruskan|kirim|forward)\s+(?:lokasi|location|share\s*loc|map|maps)\s+OFR-\d+/i.test(msgStr)
        || /^\s*minta foto/i.test(msgStr);
      if (paF && fulfilKinds.includes(paF.kind) && !hasOpenDraft && !isFuncF) {
        const oF = deps.getOffers().find((x) => x.id === paF.offerId && x.status !== "BATAL");
        if (!oF || oF.status !== "DEAL" || !oF.fulfil || ["SELESAI", "BATAL", "SENGKETA"].includes(oF.fulfil)) { clearAsk(); }
        else if (/^\s*batalkan/i.test(msgStr)) { clearAsk(); return nogoReply(`ⓘ Keluar dari isian ${oF.id}. Ketik "cek penawaran" kapan pun untuk lanjut.`, ["Cek Penawaran"]); }
        else if (paF.kind === "ALAMAT") {
          const addr = String(message || "").trim();
          if (addr.length >= 10) {
            oF.alamatKirim = sanitizeText(addr, 500);
            oF.updatedAt = new Date().toISOString();
            deps.saveOffersToDisk();
            clearAsk();
            deps.advanceFulfilToFoto(oF).catch(() => {}); // F3: fire-and-forget (balasan tak butuh hasilnya)
            return nogoReply(`📍 *Alamat tercatat untuk ${oF.id}.*\n${oF.alamatKirim}\n\nPetani kami minta kirim foto barang. Ketik "cek penawaran" untuk progres.`, ["Cek Penawaran"]);
          }
          return nogoReply(`📍 *Alamat kirim ke mana untuk ${oF.id}?* Balas alamat lengkap (atau bagikan Share Location). Ketik "batalkan" untuk keluar.`);
        } else if (paF.kind === "FOTO_OK") {
          const t = String(message || "");
          if (/tidak|jelek|buruk|kurang|tolak|ulang|bukan/i.test(t)) {
            const dry = process.env.DISABLE_WA_OUTBOUND === "true";
            for (const l of oF.lines) {
              if (!(Number(l.alokasiKg) > 0)) continue;
              const f = deps.getFarmers().find((x) => x.id === l.farmerId);
              if (!f || !f.noHp) continue;
              const ch = await deps.sendNotifyText(f.noHp, `Foto untuk ${oF.id} ditolak buyer ("${t.trim().slice(0, 120)}"). Kirim ulang foto ${oF.komoditas} yang lebih jelas.`, `${oF.id} foto-retake->${l.farmerId}`);
              if (ch !== "none") deps.emitCanonicalEvent({ source: "wa-chat", entity: "offer", entityId: oF.id, action: "notify", actor: "system", payload: { to: "farmer", phase: "foto-retake", farmerId: l.farmerId, channel: ch, dry } });
            }
            return nogoReply(`📸 Kami minta petani kirim ulang fotonya. Ketik "cek penawaran" untuk progres.`, ["Cek Penawaran"]);
          }
          if (/foto oke|foto ok|setuju|cocok|oke|ok\b|ya\b|bagus|mantap/i.test(t)) {
            oF.fulfil = "KIRIM";
            oF.updatedAt = new Date().toISOString();
            deps.saveOffersToDisk();
            clearAsk();
            const dry = process.env.DISABLE_WA_OUTBOUND === "true";
            for (const l of oF.lines) {
              if (!(Number(l.alokasiKg) > 0)) continue;
              const f = deps.getFarmers().find((x) => x.id === l.farmerId);
              if (!f || !f.noHp) continue;
              const fu = deps.getUsers().find((x) => normalizePhone(x.phone) === normalizePhone(f.noHp));
              if (fu) { fu.pendingAsk = { kind: "JADWAL_KIRIM", offerId: oF.id, ts: new Date().toISOString() }; deps.touchUser(fu); }
              const ch = await deps.sendNotifyText(f.noHp, `Foto ${oF.id} DISETUJUI buyer! Kapan barang dikirim? Balas jadwal, mis. "kirim besok jam 9" atau "ambil sendiri sabtu".`, `${oF.id} jadwal-request->${l.farmerId}`);
              if (ch !== "none") deps.emitCanonicalEvent({ source: "wa-chat", entity: "offer", entityId: oF.id, action: "notify", actor: "system", payload: { to: "farmer", phase: "jadwal-request", farmerId: l.farmerId, channel: ch, dry } });
            }
            return nogoReply(`✅ *Foto disetujui.* Menunggu jadwal kirim petani untuk ${oF.id}. Ketik "cek penawaran" untuk progres.`, ["Cek Penawaran"]);
          }
          return nogoReply(`📸 Foto barang ${oF.id} sudah kami teruskan. Ketik "minta foto" untuk melihat, lalu balas "foto oke" bila setuju (atau tulis alasan tolak).`, ["Cek Penawaran"]);
        } else if (paF.kind === "JADWAL_KIRIM") {
          const jad = String(message || "").trim();
          if (jad.length >= 4) {
            oF.jadwalKirim = sanitizeText(jad, 200);
            oF.fulfil = "BAYAR";
            oF.updatedAt = new Date().toISOString();
            deps.saveOffersToDisk();
            clearAsk();
            const bU = deps.getUser(oF.buyerPhone);
            if (bU) setAsk(bU, "BAYAR", oF.id);
            const ch = await deps.sendNotifyText(oF.buyerPhone, `Pengiriman ${oF.id}: *${oF.jadwalKirim}*. Total bayar ${fmtRp(Number(oF.qtyKg) * Number(oF.budgetPerKg || 0))}. Sudah bayar? Balas "sudah bayar".`, `${oF.id} bayar-request->buyer`);
            if (ch !== "none") deps.emitCanonicalEvent({ source: "wa-chat", entity: "offer", entityId: oF.id, action: "notify", actor: "system", payload: { to: "buyer", phase: "bayar-request", channel: ch, dry: process.env.DISABLE_WA_OUTBOUND === "true" } });
            return nogoReply(`🚚 *Jadwal tercatat untuk ${oF.id}:* ${oF.jadwalKirim}\n\nBuyer kami minta selesaikan pembayaran.`, ["Cek Penawaran"]);
          }
          return nogoReply(`🚚 *Kapan ${oF.id} dikirim?* Balas jadwal, mis. "kirim besok jam 9".`);
        } else if (paF.kind === "BAYAR") {
          const tB = String(message || "");
          if (/\bbelum\b/i.test(tB) && !/sudah|udah|lunas/i.test(tB)) return nogoReply(`💰 Baik, kabari bila sudah transfer untuk ${oF.id} ("sudah bayar").`);
          if (/sudah bayar|udah bayar|sudah transfer|udah transfer|lunas|dibayar|bayar/i.test(tB)) {
            for (const l of oF.lines) {
              if (!(Number(l.alokasiKg) > 0)) continue;
              const f = deps.getFarmers().find((x) => x.id === l.farmerId);
              if (!f || !f.noHp) continue;
              const fu = deps.getUsers().find((x) => normalizePhone(x.phone) === normalizePhone(f.noHp));
              if (fu) { fu.pendingAsk = { kind: "TERIMA_UANG", offerId: oF.id, ts: new Date().toISOString() }; deps.touchUser(fu); }
              const ch = await deps.sendNotifyText(f.noHp, `Buyer mengaku SUDAH BAYAR ${oF.id} (${fmtRp(Number(oF.qtyKg) * Number(oF.budgetPerKg || 0))}). Uang sudah masuk? Balas "uang masuk" atau "belum terima".`, `${oF.id} terima-request->${l.farmerId}`);
              if (ch !== "none") deps.emitCanonicalEvent({ source: "wa-chat", entity: "offer", entityId: oF.id, action: "notify", actor: "system", payload: { to: "farmer", phase: "terima-request", farmerId: l.farmerId, channel: ch, dry: process.env.DISABLE_WA_OUTBOUND === "true" } });
            }
            clearAsk();
            return nogoReply(`💰 *Diteruskan ke petani untuk konfirmasi.* ${oF.id} selesai setelah petani konfirmasi terima.`, ["Cek Penawaran"]);
          }
          return nogoReply(`💰 *Sudah bayar ${oF.id}?* Balas "sudah bayar" bila transfer lunas.`);
        } else if (paF.kind === "TERIMA_UANG") {
          const t = String(message || "");
          if (/\bbelum\b/i.test(t)) {
            oF.fulfil = "SENGKETA";
            oF.updatedAt = new Date().toISOString();
            deps.saveOffersToDisk();
            clearAsk();
            await deps.notifyFulfilFrozen(oF, mePhone).catch(() => {});
            return nogoReply(`ⓘ ${oF.id} dibekukan (sengketa). Admin kami hubungi. Terima kasih laporannya.`, ["Cek Penawaran"]);
          }
          if (/uang masuk|udah masuk|sudah terima|diterima|masuk|lunas|terima\b/i.test(t)) {
            oF.fulfil = "SELESAI";
            oF.selesaiAt = new Date().toISOString();
            oF.bayarAt = oF.bayarAt || oF.selesaiAt;
            oF.updatedAt = new Date().toISOString();
            deps.saveOffersToDisk();
            clearAsk();
            const dry = process.env.DISABLE_WA_OUTBOUND === "true";
            const chB = await deps.sendNotifyText(oF.buyerPhone, `Selesai! ${oF.id} LUNAS & lengkap. Terima kasih bertransaksi via Hai Tani.`, `${oF.id} selesai->buyer`);
            if (chB !== "none") deps.emitCanonicalEvent({ source: "wa-chat", entity: "offer", entityId: oF.id, action: "notify", actor: "system", payload: { to: "buyer", phase: "selesai", channel: chB, dry } });
            return nogoReply(`🎉 *${oF.id} SELESAI!* Pembayaran lunas, terima kasih. Sampai jumpa di panen berikutnya.`, ["Cek Penawaran"]);
          }
          return nogoReply(`💰 Uang ${oF.id} sudah masuk? Balas "uang masuk" atau "belum terima".`);
        }
      }
      if (pa && (pa.kind === "HARGA_JUAL" || pa.kind === "BUDGET" || pa.kind === "KONFIRM_DEAL" || pa.kind === "SPEK_OK") && !EXPLICIT_RE.test(msgStr) && !STOCKCMD_RE.test(msgStr) && !DEMANDCMD_RE.test(msgStr) && !SPEKCMD_RE.test(msgStr)) {
        const o = deps.getOffers().find((x) => x.id === pa.offerId && x.status !== "DEAL" && x.status !== "BATAL");
        if (!o) {
          clearAsk();
        } else if (pa.kind === "KONFIRM_DEAL") {
          if (/deal oke|oke deal|^\s*deal\s*$|^\s*oke\s*$/i.test(String(message || ""))) {
            if (o.status !== "COCOK") {
              return nogoReply(`ⓘ ${o.id} belum COCOK (status: ${o.status}). Ketik "cek penawaran" untuk update.`);
            }
            return nogoReply(doDeal(o), ["Cek Penawaran", "Cek Harga Pasar Hari Ini"]);
          }
          const raise = /budget/.test(lowerN) ? parseRpPerKg(String(message || "")) : undefined;
          if (raise !== undefined) {
            clearAsk();
            return nogoReply(doBudget(o, raise));
          }
          if (!/^\s*batal/i.test(String(message || ""))) {
            return nogoReply(`ⓘ Balas *"deal oke"* untuk konfirmasi ${o.id}, atau *"batal ${o.id}"* untuk membatalkan.`);
          }
        } else {
          const price = parseRpPerKg(String(message || ""));
          if (pa.kind === "SPEK_OK") {
            if (!meFarmer) { clearAsk(); return nogoReply(`ⓘ Nomor ini tidak terdaftar sebagai petani.`); }
            const t = lowerN;
            const sline = o.lines.find((l) => l.farmerId === meFarmer!.id);
            const wrapSpek = (ok: boolean, txt: string) => {
              if (sline) sline.spekOk = ok;
              deps.evalOffer(o);
              deps.saveOffersToDisk();
              clearAsk();
              deps.emitCanonicalEvent({
                source: "wa-chat", entity: "offer", entityId: o.id,
                action: "spek", actor: mePhone,
                payload: { farmerId: meFarmer!.id, spekOk: ok, status: o.status },
              });
              return nogoReply(txt);
            };
            if (/tidak|nggak|gak\b|tidak bisa|belum bisa/.test(t)) {
              return wrapSpek(false, `📝 Dicatat: stok Anda *tidak* memenuhi spek "${o.spesifikasi}" untuk *${o.id}*. Baris Anda dikeluarkan dari alokasi — penawaran lanjut dengan petani lain.`);
            }
            if (/sanggup|bisa|iya|\bya\b|^ok\b|siap/.test(t)) {
              return wrapSpek(true, `✅ Siap! Spek "${o.spesifikasi}" *sanggup* dipenuhi untuk *${o.id}*. ${Number(o.budgetPerKg) ? `Status: ${o.status}.` : "Menunggu budget buyer."} Ketik "cek penawaran" untuk update.`);
            }
            return nogoReply(`ⓘ Balas *"sanggup"* bila spek "${o.spesifikasi}" bisa dipenuhi, atau *"tidak"*.`);
          }
          if (price === undefined) {
            return nogoReply(pa.kind === "HARGA_JUAL"
              ? `ⓘ Balas angka harga saja, mis. "8000" atau "8,5rb per kg".`
              : `ⓘ Balas angka budget saja, mis. "8000" atau "8,5rb per kg".`);
          }
          clearAsk();
          if (pa.kind === "HARGA_JUAL") {
            if (!meFarmer) return nogoReply(`ⓘ Nomor ini tidak terdaftar sebagai petani.`);
            const ht = lowerN;
            let spek: boolean | undefined;
            if (o.spesifikasi) {
              if (/tidak|nggak|gak\b|tidak bisa/.test(ht)) spek = false;
              else if (/sanggup|bisa penuhi|^bisa\b|iya|\bya\b/.test(ht)) spek = true;
            }
            const resp = doFarmerPrice(o, price, spek);
            if (o.spesifikasi && spek === true) {
              return nogoReply(resp + `\n✅ Spek "${o.spesifikasi}" tercatat sanggup.`);
            }
            if (o.spesifikasi && spek === false) {
              return nogoReply(resp + `\n📝 Spek "${o.spesifikasi}" tercatat tidak dipenuhi — baris Anda keluar dari alokasi.`);
            }
            if (o.spesifikasi && spek === undefined && negoUser) {
              setAsk(negoUser, "SPEK_OK", o.id);
              return nogoReply(resp + `\n\n❓ Spek buyer: "${o.spesifikasi}". Balas *"sanggup"* atau *"tidak"*.`);
            }
            return nogoReply(resp);
          }
          return nogoReply(doBudget(o, price));
        }
      }

      // (2) Cek / batal penawaran.
      const mStatusId = lowerN.match(/\bOFR-(\d+)\b/i);
      if (/cek penawaran|status penawaran|info penawaran|penawaran saya/.test(lowerN)
        || (mStatusId && /status|cek|info/.test(lowerN)) || /^\s*OFR-\d+\s*$/i.test(String(message || ""))) {
        let o: Offer | undefined;
        if (mStatusId) o = deps.getOffers().find((x) => x.id.toUpperCase() === mStatusId[0].toUpperCase());
        if (!o) o = myOpenOffer(true) || myOpenOffer(false);
        if (!o) {
          const last = [...deps.getOffers()].reverse().find((x) => normalizePhone(x.buyerPhone) === mePhone
            || (!!meFarmer && x.lines.some((l) => l.farmerId === meFarmer!.id)));
          if (!last) {
            return nogoReply(`ⓘ Belum ada penawaran. Buyer: "butuh <komoditas> <qty>" (mis. "butuh kentang 2 ton").\nPetani: laporkan stok via "stok <komoditas> <qty>".`);
          }
          return nogoReply(deps.offerStatusText(last, normalizePhone(last.buyerPhone) === mePhone ? "buyer" : "farmer"));
        }
        return nogoReply(deps.offerStatusText(o, normalizePhone(o.buyerPhone) === mePhone ? "buyer" : "farmer"));
      }
      // P1-13: toleran awalan sopan ("tolong batal OFR-3").
      const mBatal = String(message || "").match(/^\s*(?:tolong|mohon|coba)?\s*batal\s+(OFR-\d+)\s*[?.]*$/i);
      if (mBatal) {
        const o = deps.getOffers().find((x) => x.id.toUpperCase() === mBatal[1].toUpperCase());
        if (!o) return nogoReply(`ⓘ ${mBatal[1].toUpperCase()} tidak ditemukan.`);
        const mine = normalizePhone(o.buyerPhone) === mePhone
          || (!!meFarmer && o.lines.some((l) => l.farmerId === meFarmer!.id)) || isAdmin;
        if (!mine) return nogoReply(`ⓘ Hanya buyer/petani terkait atau admin yang bisa membatalkan ${o.id}.`);
        if (o.status === "DEAL") return nogoReply(`ⓘ ${o.id} sudah DEAL — tak bisa dibatalkan via chat. Hubungi admin.`);
        o.status = "BATAL";
        o.updatedAt = new Date().toISOString();
        deps.saveOffersToDisk();
        deps.clearOfferAsks(o.id);
        deps.emitCanonicalEvent({
          source: "wa-chat", entity: "offer", entityId: o.id,
          action: "cancel", actor: mePhone, payload: { status: "BATAL" },
        });
        return nogoReply(`✅ ${o.id} dibatalkan.`);
      }

      // (2f) Fulfil: "minta foto [OFR-x]" + "teruskan/kirim/forward lokasi OFR-x".
      const mFoto = String(message || "").match(/^\s*minta\s+foto(?:\s+(OFR-\d+))?\s*[?.]*$/i);
      if (mFoto) {
        const oM = mFoto[1]
          ? deps.getOffers().find((x) => x.id.toUpperCase() === mFoto[1].toUpperCase())
          : deps.getOffers().filter((x) => x.status === "DEAL" && normalizePhone(x.buyerPhone) === mePhone && !!x.fotoMediaPath)
            .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))[0];
        if (!oM) return nogoReply(`ⓘ Tidak ada penawaran DEAL dengan foto barang.`);
        if (normalizePhone(oM.buyerPhone) !== mePhone && !isAdmin) return nogoReply(`ⓘ Hanya buyer ${oM.id} yang bisa melihat fotonya.`);
        if (!oM.fotoMediaPath) return nogoReply(`ⓘ ${oM.id} belum punya foto barang dari petani.`);
        if (process.env.DISABLE_WA_OUTBOUND === "true") return nogoReply(`📸 (mode uji) Foto ${oM.id} tersimpan di server. Di produksi foto dikirim ke WA Anda.`);
        try {
          const rel = String(oM.fotoMediaPath).replace(/\\/g, "/");
          if (!rel || rel.includes("..")) return nogoReply(`ⓘ Path foto ${oM.id} tidak valid.`);
          const bufM = fs.readFileSync(path.join(deps.TRAINING_DIR, rel));
          const mimeM = /\.png$/i.test(rel) ? "image/png" : /\.webp$/i.test(rel) ? "image/webp" : "image/jpeg";
          const rm = await deps.sendWaImage(mePhone, bufM, mimeM, `Foto barang ${oM.id}`);
          return nogoReply(rm.ok ? `📸 Foto ${oM.id} dikirim ke WA Anda.` : `ⓘ Gagal kirim foto ${oM.id}: ${(rm.error || "coba lagi").slice(0, 120)}.`);
        } catch {
          return nogoReply(`ⓘ File foto ${oM.id} tidak ditemukan di server.`);
        }
      }
      const mLocFwd = String(message || "").match(/^\s*(?:teruskan|kirim|forward)\s+(?:lokasi|location|share\s*loc|map|maps)\s+(OFR-\d+)\s*[?.]*$/i);
      if (mLocFwd) {
        const oL = deps.getOffers().find((x) => x.id.toUpperCase() === mLocFwd[1].toUpperCase());
        if (!oL) return nogoReply(`ⓘ ${mLocFwd[1].toUpperCase()} tidak ditemukan.`);
        if (oL.status !== "DEAL" || !oL.fulfil || ["SELESAI", "BATAL", "SENGKETA"].includes(oL.fulfil)) return nogoReply(`ⓘ ${oL.id} tidak dalam pengiriman aktif.`);
        const iamBuyerL = normalizePhone(oL.buyerPhone) === mePhone;
        const iamSellerL = !!meFarmer && oL.lines.some((l) => l.farmerId === meFarmer!.id && Number(l.alokasiKg) > 0);
        if (!iamBuyerL && !iamSellerL && !isAdmin) return nogoReply(`ⓘ Hanya pihak ${oL.id} yang bisa teruskan lokasi.`);
        const la = negoUser?.locLat, ln = negoUser?.locLng;
        if (!Number.isFinite(la) || !Number.isFinite(ln)) return nogoReply(`📍 Bagikan Share Location dulu (📎 > Lokasi > Kirim lokasi saat ini), lalu ulangi perintah ini.`);
        const dryL = process.env.DISABLE_WA_OUTBOUND === "true";
        const targets: { phone: string; label: string }[] = (iamBuyerL && !iamSellerL)
          ? oL.lines.filter((l) => Number(l.alokasiKg) > 0).map((l) => {
            const f = deps.getFarmers().find((x) => x.id === l.farmerId);
            return { phone: String(f?.noHp || ""), label: l.farmerId };
          }).filter((t) => !!t.phone)
          : [{ phone: oL.buyerPhone, label: "buyer" }];
        // F3: kirim paralel (independen per target), hitung + event tetap urut.
        const locOk: boolean[] = await Promise.all(targets.map((t) =>
          dryL ? Promise.resolve(true) : deps.sendWaLocation(t.phone, la as number, ln as number, `Lokasi untuk ${oL.id}`, "Diteruskan via Hai Tani").then((r) => !!r.ok).catch(() => false),
        ));
        let sentN = 0;
        for (let ti = 0; ti < targets.length; ti++) {
          if (!locOk[ti]) continue;
          sentN++;
          const t = targets[ti];
          deps.emitCanonicalEvent({ source: "wa-chat", entity: "offer", entityId: oL.id, action: "notify", actor: "system", payload: { to: t.label === "buyer" ? "buyer" : "farmer", phase: "lokasi-forward-cmd", channel: dryL ? "dry" : "location", dry: dryL } });
        }
        if (sentN === 0) return nogoReply(`ⓘ Lokasi ${oL.id} gagal diteruskan. Coba lagi.`);
        return nogoReply(`📍 Lokasi Anda diteruskan ke ${targets.map((t) => t.label).join(", ")} untuk ${oL.id}.${dryL ? " (mode uji: tanpa kirim WA)" : ""}`);
      }

      // (2b) Spek buyer ("spek OFR-003: ukuran besar" / "spek: ..."). "-" menghapus.
      // P1-17b: "spek" BUKAN prefix "spesifikasi" — dua alternatif eksplisit.
      const mSpek = String(message || "").match(/^\s*(?:spek|spesifikasi)\s*(?:(OFR-\d+)\s*:|:)?\s*(.+?)\s*$/i);
      if (mSpek && !/^\s*(?:spek|spesifikasi)\s*$/i.test(String(message || ""))) {
        const spekTxt = String(mSpek[2] || "").replace(/[\r\n"“”]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120);
        let oS: Offer | undefined;
        if (mSpek[1]) oS = deps.getOffers().find((x) => x.id.toUpperCase() === mSpek[1].toUpperCase());
        if (!oS) oS = myOpenOffer(true);
        if (!oS) return nogoReply(`ⓘ Tidak ada penawaran terbuka milik Anda. Buat dulu via "butuh <komoditas> <qty>".`);
        if (/^OFR-\d+$/i.test(spekTxt)) return nogoReply(`ⓘ Format: "spek ${oS.id}: <ukuran, potongan, kemasan>" atau "spek: <teks>". "-" menghapus.`);
        if (normalizePhone(oS.buyerPhone) !== mePhone && !isAdmin) return nogoReply(`ⓘ Hanya buyer ${oS.id} atau admin yang bisa ubah spek.`);
        if (oS.status === "DEAL" || oS.status === "BATAL") return nogoReply(`ⓘ ${oS.id} sudah ${oS.status} — spek tak bisa diubah.`);
        if (!spekTxt || spekTxt === "-") {
          oS.spesifikasi = undefined;
          for (const l of oS.lines) l.spekOk = undefined;
          deps.evalOffer(oS);
          deps.saveOffersToDisk();
          return nogoReply(`✅ Spek *${oS.id}* dihapus — semua baris kembali dinilai normal.`);
        }
        oS.spesifikasi = spekTxt;
        for (const l of oS.lines) l.spekOk = undefined;
        deps.evalOffer(oS);
        deps.saveOffersToDisk();
        deps.emitCanonicalEvent({
          source: "wa-chat", entity: "offer", entityId: oS.id,
          action: "spek", actor: mePhone,
          payload: { spesifikasi: spekTxt, status: oS.status },
        });
        return nogoReply(`✅ Spek *${oS.id}* dicatat: "${spekTxt}".\nPetani diminta verifikasi sanggup/tidak saat pasang harga.`);
      }

      // (2c) Harga telanjang petani ("50000", "setuju 50rb", "deal 45rb") utk
      // offer OPEN miliknya — tanpa pending, tanpa draf. Anti-nyasar: butuh
      // line BELUM-berharga + pola angka utuh + bukan-buyer-pending.
      const mBarePrice = !pa && !!meFarmer && !hasOpenDraft && String(message || "").match(/^\s*(?:setuju|oke|ok|deal|acc|saya terima|seharga|harganya|harga|jadi)?\s*([\d][\d.,]*)\s*(rb|ribu|juta|jt|k)?\s*(\/kg|per\s*kg|perkilo)?\s*[?.!]*$/i);
      if (mBarePrice) {
        const oP = [...deps.getOffers()].reverse().find((x) => (x.status === "OPEN" || x.status === "SEBAGIAN") && x.lines.some((l) => l.farmerId === meFarmer!.id && !Number(l.hargaPetaniPerKg)));
        if (oP) {
          const pv = parseRpPerKg(String(message || ""));
          if (pv !== undefined && pv > 0) {
            return nogoReply(doFarmerPrice(oP, pv), ["Cek Penawaran"]);
          }
        }
      }

      // (3) Demand buyer baru ("butuh kentang 2 ton"). Saprodi lolos ke ERP.
      const SAPRODI_RE = /urea|npk|pupuk|pestisida|herbisida|fungisida|insektisida|\bobat\b|benih|bibit|alsintan|traktor/;
      const mNeed = lowerN.match(/\b(butuh|cari|carikan|beli|membeli|perlu|butuhin|nyari|order|pesan)\b\s+(.+?)\s+(\d+(?:[.,]\d+)?\s*(?:ton|kuintal|kwintal|kilogram|kg|kilo))\b/i);
      // P1-18: dihitung di muka agar "komoditas semu" bisa mengalahkan if (blok inline: return null = hang!).
      const komNeedPre = String(mNeed?.[2] || "").replace(/\b(di|ke|dari|untuk|dong|ya|nih)\b/gi, " ").replace(/[^a-z\s]/gi, " ").replace(/\s+/g, " ").trim();
      // P1-2: gerakan/inventaris kios ("stok padi keluar 50 kg ... kios ...")
      // milik ERP-stok, bukan order. (4) punya guard sepadan; (3b)/(3d) butuh
      // verba demand sehingga tak terpicu frasa stok.
      if (mNeed && !/keluar|masuk|kios|toko|gudang/.test(lowerN) && !/^(info|harga|daftar|cara|tanya|berapa|list|katalog)\b/i.test(komNeedPre)) {
        const kom = komNeedPre;
        // P1-18: "perlu info harga 5 kg beras" — komoditas semu, bukan order.
        // (P1-18 dikecualikan pada kondisi if: return null di blok inline = hang.)
        const qty = parseQtyKg(mNeed[3] || "");
        const mSpekInline = String(message || "").match(/(?:spek|spesifikasi)\s*:\s*(.+?)\s*$/i);
        const spekBaru = mSpekInline
          ? String(mSpekInline[1] || "").replace(/[\r\n"“”]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 120)
          : "";
        if (kom.length >= 3 && qty !== undefined && !SAPRODI_RE.test(kom)) {
          const now = new Date().toISOString();
          const cands = deps.findStockCandidates(kom, meFarmer?.id);
          const reuse = deps.getOffers().find((x) => x.status !== "DEAL" && x.status !== "BATAL"
            && normalizePhone(x.buyerPhone) === mePhone && komMatch(x.komoditas, kom));
          if (reuse) {
            reuse.qtyKg = qty;
            if (spekBaru) {
              reuse.spesifikasi = spekBaru;
              for (const l of reuse.lines) l.spekOk = undefined;
            }
            for (const k of cands.slice(0, 10)) {
              const ln = reuse.lines.find((l) => l.farmerId === k.farmerId);
              if (ln) { ln.stokKg = Math.round(Number(k.stokSiapJualTon) * 1000); ln.komoditasId = k.id; if (!Number(ln.hargaPetaniPerKg) && Number(k.hargaMintaPerKg) > 0) { ln.hargaPetaniPerKg = Number(k.hargaMintaPerKg); ln.hargaAt = k.hargaMintaAt || new Date().toISOString(); } }
              else reuse.lines.push({ farmerId: k.farmerId, komoditasId: k.id, stokKg: Math.round(Number(k.stokSiapJualTon) * 1000), ...(Number(k.hargaMintaPerKg) > 0 ? { hargaPetaniPerKg: Number(k.hargaMintaPerKg), hargaAt: k.hargaMintaAt || new Date().toISOString() } : {}) });
            }
            const ev = deps.evalOffer(reuse);
            deps.saveOffersToDisk();
            await deps.notifyFarmersNewOrder(reuse).catch(() => {});
            if (!Number(reuse.budgetPerKg) && negoUser) setAsk(negoUser, "BUDGET", reuse.id);
            return nogoReply(`🤝 *${reuse.id} diperbarui:* butuh *${kom}* ${fmtKg(qty)}.\n\n${stockListText(cands, kom, qty)}\n\n` +
              (spekBaru ? `Spek: ${spekBaru}.\n\n` : "") +
              (Number(reuse.budgetPerKg) ? composeBuyerFit(reuse, ev) : `💰 *Budget Anda berapa per kg?* Balas mis. "budget 8000".`),
              ["Cek Penawaran"]);
          }
          const o: Offer = {
            id: nextId("OFR", deps.getOffers().map((x) => x.id)),
            buyerPhone: mePhone,
            komoditas: kom,
            qtyKg: qty,
            spesifikasi: spekBaru || undefined,
            status: "OPEN",
            lines: [],
            createdAt: now,
            updatedAt: now,
          };
          for (const k of cands.slice(0, 10)) {
            o.lines.push({ farmerId: k.farmerId, komoditasId: k.id, stokKg: Math.round(Number(k.stokSiapJualTon) * 1000), ...(Number(k.hargaMintaPerKg) > 0 ? { hargaPetaniPerKg: Number(k.hargaMintaPerKg), hargaAt: k.hargaMintaAt || new Date().toISOString() } : {}) });
          }
          deps.getOffers().push(o);
          deps.saveOffersToDisk();
          deps.emitCanonicalEvent({
            source: "wa-chat", entity: "offer", entityId: o.id,
            action: "create", actor: mePhone,
            payload: { komoditas: kom, qtyKg: qty, kandidat: o.lines.length, ...(spekBaru ? { spesifikasi: spekBaru } : {}) },
          });
          await deps.notifyFarmersNewOrder(o).catch(() => {});
          if (negoUser) setAsk(negoUser, "BUDGET", o.id);
          return nogoReply(
            `🤝 *Permintaan dicatat: ${o.id}*\nButuh *${kom}* ${fmtKg(qty)}.${spekBaru ? `\nSpek: ${spekBaru}.` : ""}\n\n${stockListText(cands, kom, qty)}\n\n💰 *Budget Anda berapa per kg?* Balas mis. "budget 8000".`,
            ["Cek Penawaran"]);
        }
      }

      // (3b) Demand saprodi dari chat ("butuh pupuk urea 2 sak"): siapa pun yang
      // chat mencari input dicatat sebagai kebutuhan (konteks buyer), bukan OFR.
      const mNeedInput = lowerN.match(/\b(butuh|cari|carikan|beli|membeli|perlu|butuhin|nyari|order|pesan)\b\s+(.+?)\s+(\d+(?:[.,]\d+)?\s*(?:sak|karung|bungkus|pak|botol|liter|kg|kilo|ton))\b/i);
      // P1-20: penanda harga ("seharga 300 ribu") = catatan harga, bukan kas.
      if (mNeedInput && !/sudah beli|\bkas\b|catat|keluar|masuk|bayar|utang|hutang|piutang/.test(lowerN)) {
        const itemRaw = String(mNeedInput[2] || "").replace(/\b(di|ke|dari|untuk|dong|ya|nih)\b/gi, " ").replace(/[^a-z\s]/gi, " ").replace(/\s+/g, " ").trim();
        const jumlahRaw = String(mNeedInput[3] || "").trim();
        const kat = /pupuk|urea|npk|phonska|\bza\b|sp-?36|kcl|dolomit|kompos/.test(itemRaw) ? "PUPUK"
          : /obat|hama|pestisida|herbisida|fungisida|insektisida|wereng|ulat/.test(itemRaw) ? "OBAT"
          : /benih|bibit|seed/.test(itemRaw) ? "BIBIT"
          : /alsintan|traktor|sprayer|cangkul/.test(itemRaw) ? "LAINNYA" : "";
        // P1-19: "butuh obat 2 botol untuk anak" = obat manusia, bukan saprodi.
        const isHumanMedP119 = kat === "OBAT" && /anak|bayi|balita|demam|batuk|pilek|flu|istri|suami|keluarga|orang tua/.test(lowerN);
        if (itemRaw.length >= 3 && kat && !isHumanMedP119) {
          if (!meFarmer) {
            return nogoReply(`📝 Untuk mencatat kebutuhan *${itemRaw}* (${kat}), nomor ini perlu terdaftar sebagai petani dulu. Ketik *daftar* — 1 menit saja.`);
          }
          const nowN = new Date().toISOString();
          const open = deps.getNeeds().find((x) => x.farmerId === meFarmer!.id && (x.status === "BARU" || x.status === "DIHUBUNGKAN") && x.item.toLowerCase() === itemRaw.toLowerCase());
          if (open) {
            open.jumlah = jumlahRaw;
            open.updatedAt = nowN;
            deps.saveNeedsToDisk();
            return nogoReply(`📝 *${open.id} diperbarui:* butuh *${open.item}* ${jumlahRaw} (${kat}). Status: ${open.status} — sedang kami carikan dari toko mitra.`);
          }
          const priceNote = (lowerN.match(/seharga[^.,;!?]{0,40}|\brp\s*[\d.,]+\s*(rb|ribu|juta|jt)?/i) || [""])[0].trim();
          const rec: FarmerNeed = { id: deps.nextNeedId(), farmerId: meFarmer!.id, kategori: kat as NeedKategori, item: itemRaw, jumlah: jumlahRaw, status: "BARU", catatan: priceNote ? sanitizeText(`info harga: ${priceNote}`, 300) : undefined, createdAt: nowN, updatedAt: nowN };
          deps.getNeeds().unshift(rec);
          deps.saveNeedsToDisk();
          return nogoReply(`📝 *Kebutuhan dicatat: ${rec.id}*\nButuh *${itemRaw}* ${jumlahRaw} (${kat}).\n\nKami carikan dari toko pertanian mitra terdekat — ketik "kebutuhan saya" untuk memantau status.`);
        }
      }

      // (3c) Status kebutuhan input ("kebutuhan saya").
      if (/^\s*(kebutuhan saya|kebutuhanku|status kebutuhan)\s*$/i.test(String(message || ""))) {
        if (!meFarmer) return nogoReply(`ⓘ Nomor ini belum terdaftar sebagai petani.`);
        const mine = deps.getNeeds().filter((x) => x.farmerId === meFarmer!.id).slice(0, 10);
        if (mine.length === 0) return nogoReply(`ⓘ Belum ada kebutuhan tercatat. Contoh: "butuh pupuk urea 2 sak".`);
        return nogoReply(`📝 *Kebutuhan Anda:*\n` + mine.map((x, i) => `${i + 1}. *${x.item}*${x.jumlah ? ` ${x.jumlah}` : ""} (${x.kategori}) — ${x.status} [\`${x.id}\`]`).join("\n"));
      }

      // (3d) Demand tanpa jumlah ("beli agave", "butuh kentang"): tanya balik
      // formatnya, jangan lempar ke LLM. Berlaku semua peran termasuk admin.
      // "cari <saprodi>" dibiarkan lolos ke pencarian katalog toko (0d).
      if (/^\s*(butuh|cari|carikan|beli|membeli|perlu|butuhin|nyari|order|pesan)\s*[?.]*$/i.test(lowerN)) {
        return nogoReply(`Mau beli/butuh apa, Bpk/Ibu? Sebutkan komoditas + jumlahnya.\n\n• Hasil panen: *"butuh kentang 2 ton"* (+ spek opsional: *"spek: daun lebar"*)\n• Saprodi: *"butuh pupuk urea 2 sak"*`, ["Cek Harga Pasar Hari Ini", "Bantuan"]);
      }
      const mWantNoQty = lowerN.match(/\b(butuh|cari|carikan|beli|membeli|perlu|butuhin|nyari|order|pesan)\b\s+(.+)/i);
      // P0-3/P1-29: kata-benda ("pesan saya belum dibaca", "perlu bantuan admin")
      // & frasa gerak ("perlu ke pasar bawa 2 karung") BUKAN niat beli. P1-20:
      // penanda harga (ribu/juta/rp) diizinkan sbg catatan harga, bukan kas.
      if (mWantNoQty && !/sudah beli|\bkas\b|catat|keluar|masuk|bayar|utang|hutang|piutang/.test(lowerN) && !/pesan saya|belum dibaca|bantuan|bantu\b|tolong|ke pasar|bawa\b|antar|kirim|pulang|pergi\b|stok|habis|kosong|kios|toko|tersedia|ready/.test(lowerN)) {
        const verbQ = String(mWantNoQty[1] || "").toLowerCase();
        const komQ = String(mWantNoQty[2] || "").replace(/\b(di|ke|dari|untuk|dong|ya|nih|tolong)\b/gi, " ").replace(/[^a-z\s]/gi, " ").replace(/\s+/g, " ").trim();
        const isSaprodiQ = SAPRODI_RE.test(komQ);
        if (/^(cari|carikan|nyari)$/.test(verbQ) && isSaprodiQ) {
          // Niat browse katalog -> lolos ke 0d-affiliate.
        // P1-18 (3d): "butuh info harga beras" — komoditas semu -> lolos ke harga.
        } else if (komQ.length >= 3 && !/^(info|harga|daftar|cara|tanya|berapa|list|katalog)\b/.test(komQ) && !(/\bobat\b|pestisida|herbisida|fungisida|insektisida/.test(komQ) && /anak|bayi|balita|demam|batuk|pilek|flu|istri|suami|keluarga/.test(komQ))) { // P1-19b
          // P1-16: "order gabah 50" — angka tanpa satuan -> tanya SATUAN saja.
          const bareDigits = String(mWantNoQty[2] || "").match(/\d+(?:[.,]\d+)?/);
          if (bareDigits) {
            return nogoReply(
              `Siap! *${komQ}* ${bareDigits[0]} — satuannya apa? Balas lengkap ya, mis. *"butuh ${komQ} ${bareDigits[0]} kg"* (atau sak/ton/liter).`,
              ["Cek Harga Pasar Hari Ini", "Bantuan"]);
          }
          return nogoReply(
            isSaprodiQ
              ? `Mau butuh *${komQ}* berapa banyak? Balas mis. *"butuh ${komQ} 2 sak"*.`
              : `Mau beli *${komQ}* berapa banyak? Balas mis. *"butuh ${komQ} 5 kg"* (tambah *"spek: ..."* bila ada syarat ukuran/potongan).`,
            ["Cek Harga Pasar Hari Ini", "Bantuan"]);
        }
      }

      // (4) Lapor stok petani ("stok kentang 1,3 ton"). Bukan KMD-nya -> lolos
      // ke ERP/estimasi. Nol eksplisit ("stok X 0 kg") = kosongkan stok.
      // P0-4/P1-28/P1-2: "ada beras 5 kg di rumah untuk makan", "siap antar 5 kg",
      // "stok keluar ... kios" BUKAN lapor stok jual -> lolos ke ERP/LLM.
      if (meFarmer && /\b(stok|ready|siap|tersedia|ada)\b/.test(lowerN) && !/untuk (makan|sendiri|keluarga)|di rumah|buat makan|stok habis|tidak ada|tak ada|nggak ada|gak ada|antar|kirim|diantar|dikirim|besok|lusa|keluar|masuk|kios|toko|gudang/i.test(lowerN)) {
        const mQty = lowerN.match(/(\d+(?:[.,]\d+)?)\s*(ton|kuintal|kwintal|kilogram|kg|kilo|sak|karung|liter|bungkus|pak|botol|t\b|kw\b)/i); // P1-14
        if (mQty) {
          const rawV = Number(mQty[1].replace(/\./g, "").replace(/,/g, "."));
          const uu = mQty[2].toLowerCase();
          const mult = (uu.startsWith("ton") || uu === "t") ? 1000 : (uu.startsWith("ku") || uu.startsWith("kw")) ? 100 : (uu === "sak" || uu === "karung") ? 50 : 1; // P1-14: 1 sak/karung = 50 kg.
          const qtyKg = Number.isFinite(rawV) && rawV >= 0 ? rawV * mult : NaN;
          const cleaned = lowerN
            .replace(/\b(stok|ready|siap|tersedia|ada|panen|hasil|jual|harga|rp|rupiah|per|kg|ton|kuintal|kwintal|kilo|sak|karung|liter|bungkus|pak|botol|dong|ya|nih)\b/gi, " ")
            .replace(/[\d.,]+\s*(rb|ribu)?/gi, " ")
            .replace(/[^a-z\s]/gi, " ").replace(/\s+/g, " ").trim();
          const rows = deps.getKomoditas().filter((k) => k.farmerId === meFarmer!.id && (k.status === "AKTIF" || k.status === "PANEN"));
          const target = [...rows].reverse().find((k) => komMatch(k.komoditas, cleaned));
          if (target && Number.isFinite(qtyKg)) {
            const nowS = new Date().toISOString();
            target.stokSiapJualTon = qtyKg / 1000;
            target.stokUpdatedAt = nowS;
            target.updatedAt = nowS;
            const inlinePrice = /(harga|jual|minta|tawar)/.test(lowerN) ? parseRpPerKg(String(message || "")) : undefined;
            if (inlinePrice !== undefined) {
              target.hargaMintaPerKg = inlinePrice;
              target.hargaMintaAt = nowS;
            }
            deps.saveKomoditasToDisk();
            deps.emitCanonicalEvent({
              source: "wa-chat", entity: "commodity", entityId: target.id,
              action: "update", actor: mePhone,
              payload: { farmerId: target.farmerId, komoditas: target.komoditas, stokSiapJualTon: target.stokSiapJualTon },
            });
            const opens = deps.getOffers().filter((o) => (o.status === "OPEN" || o.status === "SEBAGIAN") && komMatch(o.komoditas, target.komoditas));
            for (const o of opens) {
              let ln = o.lines.find((l) => l.farmerId === meFarmer!.id);
              if (!ln) {
                ln = { farmerId: meFarmer!.id, komoditasId: target.id, stokKg: Math.round(qtyKg), ...(Number(target.hargaMintaPerKg) > 0 ? { hargaPetaniPerKg: Number(target.hargaMintaPerKg), hargaAt: target.hargaMintaAt || new Date().toISOString() } : {}) };
                o.lines.push(ln);
              } else {
                ln.stokKg = Math.round(qtyKg);
                ln.komoditasId = target.id;
                if (!Number(ln.hargaPetaniPerKg) && Number(target.hargaMintaPerKg) > 0) { ln.hargaPetaniPerKg = Number(target.hargaMintaPerKg); ln.hargaAt = target.hargaMintaAt || new Date().toISOString(); }
              }
              if (inlinePrice !== undefined) {
                ln.hargaPetaniPerKg = inlinePrice;
                ln.hargaAt = nowS;
              }
              deps.evalOffer(o);
              o.updatedAt = nowS;
            }
            for (const o of opens) deps.evalOffer(o); // adopsi harga bisa langsung COCOK.
            if (opens.length > 0) deps.saveOffersToDisk();
            // Tanya harga untuk penawaran TERBARU yang belum berharga (basi diabaikan).
            const askPriceFor = inlinePrice === undefined
              ? [...opens].reverse().find((o) => {
                const ln = o.lines.find((l) => l.farmerId === meFarmer!.id);
                return ln && !Number(ln.hargaPetaniPerKg);
              })
              : undefined;
            if (askPriceFor && negoUser) setAsk(negoUser, "HARGA_JUAL", askPriceFor.id);
            let replyT = `✅ Stok *${target.komoditas}* tercatat: siap ${fmtKg(qtyKg)} (${target.id}).` + ((uu === "sak" || uu === "karung") ? ` (asumsi 1 ${uu} = 50 kg)` : "");
            if (opens.length > 0) {
              const o0 = opens[opens.length - 1];
              replyT += `\n\nAda buyer butuh ${fmtKg(Number(o0.qtyKg))} (${o0.id}).` +
                (inlinePrice !== undefined
                  ? ` Harga ${fmtRp(inlinePrice)}/kg tercatat — ${Number(o0.budgetPerKg) ? `status penawaran: ${o0.status}.` : "menunggu budget buyer."}`
                  : ` *Mau jual harga berapa per kg?*` + (o0.spesifikasi ? `\nSpek buyer: "${o0.spesifikasi}". Tambahkan "sanggup" bila bisa penuhi (cth. "8000 sanggup"), atau balas "tidak".` : ""));
            } else {
              replyT += `\n\nBelum ada buyer yang butuh — stok ini otomatis terlihat saat ada permintaan.`;
            }
            return nogoReply(replyT, ["Cek Penawaran"]);
          }
        }
      }

      // (5) Harga jual petani tanpa pending ("jual kentang 8000/kg"). Butuh
      // kata jual eksplisit + offer terbuka; catatan "terjual/laku" milik ERP.
      if (meFarmer && !isAdmin && /(jual|tawar|minta|lepas)/.test(lowerN) && !/terjual|laku|\bkas\b|catat|\bhpp\b|terima|transfer/.test(lowerN)) {
        const price = parseRpPerKg(String(message || ""));
        if (price !== undefined) {
          const o = myOpenOffer(false);
          if (o) {
            const t5 = lowerN;
            let spek5: boolean | undefined;
            if (o.spesifikasi) {
              if (/tidak|nggak|gak\b|tidak bisa/.test(t5)) spek5 = false;
              else if (/sanggup|bisa penuhi|^bisa\b|iya|\bya\b/.test(t5)) spek5 = true;
            }
            const resp5 = doFarmerPrice(o, price, spek5);
            if (o.spesifikasi && spek5 === undefined && negoUser) {
              setAsk(negoUser, "SPEK_OK", o.id);
              return nogoReply(resp5 + `\n\n❓ Spek buyer: "${o.spesifikasi}". Balas *"sanggup"* atau *"tidak"*.`);
            }
            return nogoReply(resp5);
          }
        }
      }

      // (6) Budget buyer ("budget 8000"). Tanpa offer terbuka -> lolos.
      {
        const oB = myOpenOffer(true);
        if (oB && /\bbudget\b/.test(lowerN)) {
          const price = parseRpPerKg(String(message || ""));
          if (price === undefined) return nogoReply(`ⓘ Budget berapa per kg? Balas mis. "budget 8000".`);
          clearAsk();
          return nogoReply(doBudget(oB, price));
        }
      }

      // (7) Konfirmasi deal eksplisit ("deal oke").
      if (/^\s*(deal oke|oke deal|deal|acc deal)\s*$/i.test(String(message || ""))) {
        const o = deps.getOffers().filter((x) => x.status === "COCOK" && normalizePhone(x.buyerPhone) === mePhone).pop();
        if (!o) return nogoReply(`ⓘ Tidak ada penawaran COCOK milik Anda. Ketik "cek penawaran".`);
        return nogoReply(doDeal(o), ["Cek Penawaran", "Cek Harga Pasar Hari Ini"]);
      }
    }

    // 0c-feedback (F7). Saran/komplain eksplisit ("saran: ...") + keluhan
    // implisit (kata komplain + rujukan bot) -> catat FDB + cermin Sheets.
    // SEBELUM cabang ERP/harga/estimasi/LLM. Admin: "lihat saran".
    {
      const msgF = String(message || "");
      const lowerF = msgF.toLowerCase();
      const mExp = msgF.match(/^\s*(saran|masukan|kritik|usulan|keluhan|komplain|lapor)\s*[:\s]+(.{3,500})\s*$/is);
      const mImpl = !mExp
        && /(kecewa|ngawur|bodoh|jelek|buruk|payah|lemot|lambat|error|gagal|tidak membantu|nggak membantu|ngga membantu|bohong|sesat|salah(?! ketik| sambung| nomor))\b/.test(lowerF)
        && /(kamu|kau|bot|ai\b|jawab|aplikasi|hai tani|kang tani|sistem)/.test(lowerF);
      if (mExp || mImpl) {
        const kat: FeedbackKategori = mExp && /keluhan|komplain|lapor/i.test(mExp[1]) ? "KOMPLAIN" : mExp ? "SARAN" : "KOMPLAIN";
        const pesan = mExp ? mExp[2] : msgF;
        const rec = deps.logFeedback(String(effPhone || senderPhone || ""), kat, pesan, "via-chat");
        return res.json({
          reply: kat === "KOMPLAIN"
            ? `🙏 Maaf atas ketidaknyamanannya. Keluhan Anda sudah saya catat (\`${rec.id}\`) untuk perbaikan Hai Tani.`
            : `🙏 Makasih sarannya! Sudah saya catat (\`${rec.id}\`) untuk pengembangan Hai Tani.`,
          quickReplies: isAdmin ? ["📊 Rekap Semua Petani", "Lihat Saran"] : ["Cek Harga Pasar Hari Ini", "Bantuan"],
          extracted: {}, isComplete: true, isAdminAction: !!isAdmin, aiProvider: "rule_based",
        } as any);
      }
      if (isAdmin && /^\s*lihat (saran|masukan|keluhan|komplain|feedback)\s*$/i.test(msgF)) {
        const rows = deps.getFeedback().slice(0, 5);
        if (rows.length === 0) {
          return res.json({
            reply: "📭 Belum ada saran/masukan yang tercatat.",
            quickReplies: ["📊 Rekap Semua Petani"], extracted: {},
            isComplete: true, isAdminAction: true, aiProvider: "rule_based",
          } as any);
        }
        const list = rows.map((f) => `• \`${f.id}\` [${f.kategori}] ${f.nama || maskPhone(f.phone)}: ${f.pesan.slice(0, 80)}`).join("\n");
        return res.json({
          reply: `📬 *Saran & Masukan terbaru:*\n${list}`,
          quickReplies: ["📊 Rekap Semua Petani"], extracted: {},
          isComplete: true, isAdminAction: true, aiProvider: "rule_based",
        } as any);
      }
    }

    // 0d-affiliate (F4). Katalog toko mitra + laporan pembelian (komisi 3%) +
    // admin produk. SEBELUM cabang ERP/harga/estimasi/LLM.
    {
      const msgD = String(message || "");
      const affReply = (reply: string, qr: string[]) => res.json({
        reply, quickReplies: qr, extracted: {},
        isComplete: true, isAdminAction: !!isAdmin, aiProvider: "rule_based",
      } as any);
      const mTambah = isAdmin && msgD.match(/^\s*tambah produk\s*:?\s*(.+)$/is);
      if (mTambah) {
        const parts = mTambah[1].split(";").map((s) => s.trim());
        if (parts.length < 3 || !parts[0] || !parts[1] || !parts[2]) {
          return affReply("📝 Format: *tambah produk: <nama> ; <harga> ; <toko> ; <katakunci koma, opsional>*\nContoh: tambah produk: Pupuk Urea 50kg ; 135000 ; Kios Tani Makmur ; urea, pupuk",
            ["Lihat Katalog", "📊 Rekap Semua Petani"]);
        }
        const harga = Number(parts[1].replace(/[^\d]/g, "")) || 0;
        if (harga <= 0) return affReply("⚠️ Harga harus angka > 0 (contoh: 135000).", ["Lihat Katalog"]);
        const tokoKey = parts[2].toLowerCase();
        const tokoHit = deps.getSuppliers().find((s) => s.nama.toLowerCase().includes(tokoKey) || tokoKey.includes(s.nama.toLowerCase()));
        if (!tokoHit) {
          const daftar = deps.getSuppliers().slice(0, 10).map((s) => s.nama).join(", ") || "(belum ada supplier)";
          return affReply(`⚠️ Toko "${parts[2]}" tidak ada di data supplier. Pilihan: ${daftar}`, ["Lihat Katalog"]);
        }
        const keys = (parts[3] || "").split(",").map((s) => s.trim().toLowerCase()).filter((s) => s.length >= 3);
        const namaL = parts[0].toLowerCase();
        const kat: ProductKategori = /obat|insektisida|fungisida|herbisida|pestisida/.test(namaL + " " + keys.join(" ")) ? "Obat"
          : /pupuk|urea|npk|kcl|phonska/.test(namaL + " " + keys.join(" ")) ? "Pupuk"
          : /bibit|benih/.test(namaL) ? "Benih"
          : /traktor|sprayer|pompa|cangkul|alat/.test(namaL) ? "Alat" : "Saprodi";
        const satuan = /liter|\bl\b/i.test(parts[0]) ? "liter" : /sak/i.test(parts[0]) ? "sak"
          : /botol/i.test(parts[0]) ? "botol" : /kg/i.test(parts[0]) ? "kg" : "pcs";
        const now = new Date().toISOString();
        const p: ProductRecord = {
          id: nextId("PRD", deps.getProducts().map((x) => x.id)),
          supplierId: tokoHit.id, nama: sanitizeText(parts[0], 120), kategori: kat,
          hargaNormal: harga, satuan, kataKunci: keys, aktif: true, waktuCatat: now,
        };
        deps.getProducts().unshift(p);
        deps.saveProductsToDisk();
        deps.bumpDataVersion();
        deps.emitCanonicalEvent({ source: "wa-chat", entity: "product", entityId: p.id, action: "create", actor: effPhone || senderPhone, payload: { supplierId: p.supplierId, hargaNormal: harga } });
        return affReply(`✅ Produk *${p.nama}* tercatat (\`${p.id}\`, ${kat}, Rp${harga.toLocaleString("id-ID")}/${satuan}, ${tokoHit.nama}).\nKomisi afiliasi ${deps.AFFILIATE_PCT}% berlaku tiap laporan pembelian.`,
          ["Lihat Katalog", "📊 Rekap Semua Petani"]);
      }
      const mHapus = isAdmin && msgD.match(/^\s*hapus produk\s+(PRD-\d+)\s*$/i);
      if (mHapus) {
        const p = deps.getProducts().find((x) => x.id.toUpperCase() === mHapus[1].toUpperCase());
        if (!p) return affReply(`⚠️ ${mHapus[1].toUpperCase()} tidak ada di katalog.`, ["Lihat Katalog"]);
        p.aktif = false;
        deps.saveProductsToDisk();
        deps.bumpDataVersion();
        return affReply(`🗑️ *${p.nama}* (\`${p.id}\`) dinonaktifkan dari katalog.`, ["Lihat Katalog"]);
      }
      const mKom = isAdmin && msgD.match(/^\s*komisi diterima\s+(AFF-\d+)\s*$/i);
      if (mKom) {
        const r = deps.receiveCommission(mKom[1].toUpperCase(), String(effPhone || senderPhone || ""));
        if (!r) return affReply(`⚠️ ${mKom[1].toUpperCase()} tidak ditemukan / sudah diterima.`, ["Lihat Katalog"]);
        return affReply(`✅ Komisi *Rp${r.aff.komisiRp.toLocaleString("id-ID")}* (${deps.AFFILIATE_PCT}% ${r.aff.id}) masuk kas \`${r.kasId}\` (Kategori: Komisi Affiliate).`,
          ["Lihat Katalog", "📊 Rekap Semua Petani"]);
      }
      if (isAdmin && /^\s*lihat katalog\s*$/i.test(msgD)) {
        const tertagih = deps.getAffiliate().filter((a) => a.status === "TERCATAT");
        const totKom = tertagih.reduce((n, a) => n + (Number(a.komisiRp) || 0), 0);
        const list = deps.getProducts().slice(0, 15).map((p) => `${p.aktif ? "•" : "○"} \`${p.id}\` ${p.nama} — Rp${Number(p.hargaNormal).toLocaleString("id-ID")} (${deps.supplierName(p.supplierId)})`).join("\n") || "(katalog kosong)";
        return affReply(`🛒 *Katalog toko mitra (${deps.getProducts().filter((p) => p.aktif).length} aktif):*\n${list}\n\n💰 Komisi tertagih: Rp${totKom.toLocaleString("id-ID")} (${tertagih.length} transaksi).`,
          ["📊 Rekap Semua Petani"]);
      }
      if (/^\s*katalog\s*$/i.test(msgD)) {
        const acts = deps.getProducts().filter((p) => p.aktif).slice(0, 10);
        if (acts.length === 0) return affReply("🛒 Katalog toko mitra masih kosong. Admin sedang menyiapkan daftar produk — tanya lagi kapan-kapan ya.", ["Cek Harga Pasar Hari Ini", "Bantuan"]);
        return affReply(`🛒 *Katalog toko mitra:*\n${acts.map(deps.productLine).join("\n")}\n\nLapor setelah beli: *sudah beli <nama produk>* — komisi rujukan tercatat untuk kas Hai Tani.`,
          ["Cek Harga Pasar Hari Ini", "Bantuan"]);
      }
      const mCari = msgD.match(/^\s*cari\s+(.{3,100})$/i);
      if (mCari) {
        const hits = deps.matchProducts(mCari[1], 5);
        if (hits.length === 0) return affReply(`🔍 Tidak ada produk "*${mCari[1].trim()}*" di katalog toko mitra. Ketik *katalog* untuk semua produk.`, ["Katalog", "Bantuan"]);
        return affReply(`🔍 *Hasil cari "${mCari[1].trim()}":*\n${hits.map(deps.productLine).join("\n")}\n\nLapor setelah beli: *sudah beli <nama produk>*.`,
          ["Katalog", "Bantuan"]);
      }
      const mBeli = msgD.match(/^\s*sudah beli\s+(.+)$/is);
      if (mBeli) {
        const teks = mBeli[1];
        const mRp = teks.match(/\brp\.?\s?([\d.]+)/i);
        const hargaLap = mRp ? Number(mRp[1].replace(/[^\d]/g, "")) || 0 : 0;
        const hits = deps.matchProducts(teks, 1);
        if (hits.length === 0) return affReply("⚠️ Produk tidak ada di katalog toko mitra. Ketik *katalog* untuk daftar persis, lalu lapor: *sudah beli <nama>*.", ["Katalog"]);
        const a = deps.logAffiliate(String(effPhone || senderPhone || ""), hits[0], hargaLap);
        return affReply(`🧾 Terima kasih laporannya! Tercatat \`${a.id}\`:\n• ${a.namaProduk} @ ${a.toko}\n• Harga: Rp${a.hargaRp.toLocaleString("id-ID")} → komisi ${deps.AFFILIATE_PCT}% = *Rp${a.komisiRp.toLocaleString("id-ID")}* untuk kas Hai Tani.\n\nSebutkan ke toko bahwa Bpk/Ibu dirujuk Hai Tani ya. 🙏`,
          ["Katalog", "Cek Harga Pasar Hari Ini"]);
      }
    }

    // 0e-kartu (FR-04). Kartu Tanda Registrasi PDF + QR: "kartu saya" (petani
    // terdaftar via no HP pengirim) atau "kartu TANI-016" (khusus admin).
    // SEBELUM cabang ERP/harga/estimasi/LLM.
    {
      const msgK = String(message || "");
      const kartuReply = (reply: string, qr: string[]) => res.json({
        reply, quickReplies: qr, extracted: {},
        isComplete: true, isAdminAction: !!isAdmin, aiProvider: "rule_based",
      } as any);
      const mKartuIdAny = msgK.match(/^\s*kartu\s+(TANI-\d+)\s*$/i);
      if (mKartuIdAny && !isAdmin) {
        return kartuReply("🔒 Melihat kartu petani lain khusus admin/petugas. Ketik *kartu saya* untuk kartu sendiri.", ["Bantuan"]);
      }
      if (mKartuIdAny && isAdmin) {
        const want = mKartuIdAny[1].toUpperCase();
        const f = deps.getFarmers().find((x) => x.id.toUpperCase() === want) || null;
        if (!f) return kartuReply(`⚠️ ${want} tidak ada di data petani.`, ["📊 Rekap Semua Petani"]);
        const base = deps.kartuPublicBase(String((req as any)?.get?.("host") || ""));
        return kartuReply(`🪪 *Kartu Tanda Registrasi ${f.id}*\n• ${f.nama}\n• ${f.komoditas} — ${f.luasLahanFormatted || f.luasLahan + " Ha"}\n• Status: ${f.statusVerifikasi}\n\nUnduh PDF + QR:\n${base}/api/kartu/${encodeURIComponent(f.id)}`,
          ["📊 Rekap Semua Petani"]);
      }
      if (/^\s*(kartu saya|kartu tani saya|cetak kartu)\s*$/i.test(msgK)) {
        const me = normalizePhone(String(effPhone || senderPhone || ""));
        const f = deps.getFarmers().find((x) => normalizePhone(x.noHp) === me) || null;
        // Kartu QR = manfaat tier Tumbuh+ (proposal revenue). FREE/Tunas
        // diarahkan ke info langganan; admin "kartu TANI-xxx" tak berubah.
        const tierK = f ? deps.tierOfPhone(f.noHp || "") : "FREE";
        if (f && tierK !== "TUMBUH" && tierK !== "PANEN" && tierK !== "PAID") {
          return kartuReply(`Kartu registrasi QR adalah manfaat tier *Tumbuh* ke atas.\n\nTier kamu saat ini: *${tierK}* (komisi ${deps.TIER_COMMISSION_PCT[tierK] ?? 5}%).\n\nKetik *langganan* untuk info tier & cara upgrade.`, ["Langganan", "Bantuan"]);
        }
        if (!f) return kartuReply("ℹ️ Nomor ini belum terdaftar sebagai petani. Ketik *daftar* untuk mendaftar, lalu kartu bisa dicetak.", ["Daftar", "Bantuan"]);
        const base = deps.kartuPublicBase(String((req as any)?.get?.("host") || ""));
        return kartuReply(`🪪 *Kartu Tanda Registrasi ${f.id}*\n• ${f.nama}\n• ${f.komoditas} — ${f.luasLahanFormatted || f.luasLahan + " Ha"}\n• Status: ${f.statusVerifikasi}\n\nUnduh PDF + QR:\n${base}/api/kartu/${encodeURIComponent(f.id)}`,
          ["Cek Harga Pasar Hari Ini", "Bantuan"]);
      }
    }

    // 0e-tier (F9). Info langganan + cara bayar: "langganan".
    // Dijangkar penuh agar tak membajak intent fungsional; lolos gate
    // onboarding (allowlist deps.handleOnboarding) agar info harga publik.
    {
      const msgL = String(message || "");
      if (/^\s*(mau\s+|daftar\s+|cara\s+|info\s+|biaya\s+|harga\s+)?langganan\s*\??\s*$/i.test(msgL)) {
        const meL = normalizePhone(String(effPhone || senderPhone || ""));
        const myTier = deps.tierOfPhone(meL);
        const myPct = deps.TIER_COMMISSION_PCT[myTier] ?? 5;
        return res.json({
          reply: `*Langganan Hai Tani*\n\nTier kamu saat ini: *${myTier}* (komisi ${myPct}%).\n\n- *Tunas* — Gratis. Komisi 5% per deal.\n- *Tumbuh* — Rp25rb/bln. Komisi 2% + kartu registrasi QR.\n- *Panen* — Rp75rb/bln. Komisi 0%.\n\n*Cara bayar:* transfer ke rekening Hai Tani (minta nomor rekening ke admin/PPL), lalu kirim bukti transfer di chat ini. Admin verifikasi & tier aktif maks. 1x24 jam.\n\nDasbor harga & peta publik tetap gratis tanpa login.`,
          quickReplies: ["Cek Harga Pasar Hari Ini", "Bantuan"],
          extracted: {}, isComplete: true, isAdminAction: false, aiProvider: "rule_based",
        } as any);
      }
    }

    // 0a-benefit. Pertanyaan manfaat/program ("apa benefit setelah terdaftar?",
    // "jelaskan program hai tani"): jawab deterministik dari daftar manfaat
    // resmi (terverifikasi sesuai kemampuan terkirim) — JANGAN templat draf.
    {
      const lowerB = (message || "").toLowerCase();
      const benefitWords = /\bmanfaat\b|\bbenefit\b|\bkeuntungan\b|\bkegunaan\b/.test(lowerB);
      const programWords = /\bprogram\b|\btentang\b|apa itu|itu apa/.test(lowerB);
      const taniWords = /tani|hai|kang|bot|aplikasi|daftar/.test(lowerB);
      const agroWords = /pupuk|hama|wereng|ulat|tikus|penyakit|dosis|tanaman|padi|cabai|bawang|jagung|sawah|lahan/.test(lowerB);
      const benefitHit = (benefitWords && !(agroWords && !taniWords)) || (programWords && taniWords);
      if (benefitHit) {
        const reply = isAdmin
          ? `🌾 *Hai Tani / Kang Tani AI untuk Dinas & PPL:*\n\n` +
            `• 📝 *Pendataan petani via WA* — admin daftarkan petani (teks/voice note), otomatis tersimpan & terverifikasi\n` +
            `• 💹 *Harga pasar LIVE 2 sumber (SISKAPERBAPO + Mantung)* — monitoring per-pasar & per-komoditas untuk stabilisasi\n` +
            `• 📊 *Rekap & agregasi real-time* — total petani, luas, proyeksi panen, sebaran komoditas\n` +
            `• ✅ *Verifikasi & anomali* — daftar belum verifikasi, deteksi anomali harga\n` +
            `• 📣 *Draf broadcast* — siapkan pesan hama/panen untuk petani\n` +
            `• 🧾 *Kas/stok/HPP kios* — catat kas, stok, hitung HPP via chat\n` +
            `• 🛡️ *Data jujur* — estimasi hanya dari petani, duplikat dicek via no HP\n` +
            `• 📥 *Ekspor data* — unduh CSV untuk arsip dinas`
          : `🌾 *Kenapa daftar di Hai Tani (Kang Tani AI)?*\n\n` +
            `• 📝 *Pendaftaran lahan mudah* — cukup chat/voice note/foto: nama, komoditas, luas, lokasi. Tercatat resmi & terverifikasi dinas\n` +
            `• 💹 *Harga pasar LIVE 2 sumber (SISKAPERBAPO Jatim per-pasar + Mantung Malang)* — bandingkan harga sebelum jual agar dapat harga terbaik dari buyer\n` +
            `• 🐛 *Konsultasi hama & penyakit* — sebutkan gejala, dapat saran penanganan\n` +
            `• 🧪 *Takaran pupuk tepat* — dosis urea/NPK per hektar sesuai komoditas\n` +
            `• 📊 *Status lahan tercatat* — data, luas & riwayat panen rapi dalam satu tempat\n` +
            `• 🛡️ *Data tidak dikarang* — yang kosong tetap kosong sampai Anda mengisi\n` +
            `• 🎙️ *Bisa teks, voice note, & foto* — kirim foto tanaman untuk dinilai kondisinya\n\n` +
            `Ketik *daftar* untuk mulai, atau *cek harga <komoditas>* untuk harga hari ini.`;
        return res.json({
          reply,
          quickReplies: isAdmin ? ["📊 Rekap Semua Petani", "Daftarkan Petani"] : ["Daftarkan Lahan Saya", "Cek Harga Pasar Hari Ini"],
          extracted: currentDraft || {}, isComplete: false, isAdminAction: isAdmin, aiProvider: "rule_based",
        } as any);
      }
    }

    // 0a-est. Susulan estimasi panen/hasil ("panen Desember 2026", "hasil 8 ton").
    // Aturan: estimasi HANYA dari user — perintah ini mengisi yang kosong kapan saja.
    {
      const regU = deps.extractFarmerFromText(message, {});
      const hasEst = !!(regU.extracted.estimasiPanen || regU.extracted.estimasiHasilTon);
      const hasOther = !!(regU.extracted.nama || regU.extracted.komoditas || regU.extracted.luasLahan || regU.extracted.kabupaten || regU.extracted.alamat || regU.extracted.noHp);
      const erpish = /stok|kios|gudang|jual|beli|\bkas\b|catat(?!\s+(hasil\s+)?panen)|hpp|tambah stok|kurang/.test((message || "").toLowerCase()); // P1-23
      if (hasEst && !hasOther && !erpish && /panen|hasil|ton|kuintal|kwintal|\bkg\b/.test((message || "").toLowerCase()) && !needsReasoningMsg(message)) {
        const idM = String(message || "").match(/TANI-\d+/i);
        const target = isAdmin && idM
          ? deps.getFarmers().find((f) => f.id.toUpperCase() === idM[0].toUpperCase())
          : deps.getFarmers().find((f) => normalizePhone(f.noHp) === normalizePhone(effPhone));
        if (!target) {
          return res.json({
            reply: isAdmin && !idM
              ? `Sebutkan ID petani-nya, mis. "update panen TANI-013 Desember 2026".`
              : "Nomor ini belum terdaftar sebagai petani. Ketik *daftar* untuk mendaftar dulu.",
            quickReplies: isAdmin ? ["📊 Rekap Semua Petani"] : ["Daftarkan Lahan Saya"],
            extracted: currentDraft || {}, isComplete: false, isAdminAction: isAdmin, aiProvider: "rule_based",
          } as any);
        }
        const before = `panen: ${target.estimasiPanen || "-"}, hasil: ${Number(target.estimasiHasilTon) > 0 ? target.estimasiHasilTon + " Ton" : "-"}`;
        if (regU.extracted.estimasiPanen) target.estimasiPanen = regU.extracted.estimasiPanen;
        if (regU.extracted.estimasiHasilTon) target.estimasiHasilTon = Number(regU.extracted.estimasiHasilTon);
        deps.saveFarmersToDisk();
        deps.bumpDataVersion();
        enqueueSheetSync("farmer", target.id);
        // F2: susulan estimasi juga memperkaya baris KMD AKTIF terbaru.
        deps.enrichLatestCommodity(target.id, {
          estimasiPanen: regU.extracted.estimasiPanen,
          estimasiHasilTon: Number(regU.extracted.estimasiHasilTon) || undefined,
        });
        const after = `panen: ${target.estimasiPanen || "-"}, hasil: ${Number(target.estimasiHasilTon) > 0 ? target.estimasiHasilTon + " Ton" : "-"}`;
        return res.json({
          reply: `✅ *Estimasi ${target.nama} (${target.id}) diperbarui.*\n• Sebelum: ${before}\n• Sesudah: ${after}`,
          quickReplies: isAdmin ? ["📊 Rekap Semua Petani"] : ["Cek Harga Pasar Hari Ini"],
          extracted: {}, isComplete: true, isAdminAction: isAdmin, aiProvider: "rule_based",
        } as any);
      }
    }

    // 0a-data. "Lihat Data Saya" (pengganti tombol "Buka Database Google Sheets"
    // yang tak punya handler dan memicu halusinasi LLM).
    if (/^📊?\s*lihat data saya\s*[!.\s]*$/i.test(message || "")) {
      if (isAdmin) {
        const total = deps.getFarmers().length;
        const luas = deps.getFarmers().reduce((s, f) => s + (Number(f.luasLahan) || 0), 0);
        const unver = deps.getFarmers().filter((f) => f.statusVerifikasi !== "Terverifikasi").length;
        return res.json({
          reply: `📊 *Rekap Database Petani*\n• Total: *${total} petani*\n• Luas: *${luas.toFixed(1)} Ha*\n• Belum verifikasi: *${unver} petani*\n\nKetik "rekap semua petani" untuk detail, atau buka tab Dashboard.`,
          quickReplies: ["📊 Rekap Semua Petani", "Daftarkan Petani"],
          extracted: {}, isComplete: false, isAdminAction: true, aiProvider: "rule_based",
        });
      }
      const me = deps.resolveChatFarmer(effPhone, message);
      if (!me) {
        return res.json({
          reply: "Nomor ini belum terdaftar sebagai petani. Ketik *daftar* untuk mendaftarkan lahan Anda.",
          quickReplies: ["Daftarkan Lahan Saya", "Cek Harga Pasar Hari Ini"],
          extracted: {}, isComplete: false, isAdminAction: false, aiProvider: "rule_based",
        });
      }
      return res.json({
        reply: `🌾 *Data ${me.nama}* (${me.id}):\n• Komoditas: ${me.komoditas}${me.varietas ? ` (${me.varietas})` : ""}\n• Luas: ${me.luasLahanFormatted}\n• Lokasi: ${me.kabupaten || me.alamat}\n• Panen: ${me.estimasiPanen || "Belum diisi"}${Number(me.estimasiHasilTon) > 0 ? ` (~${me.estimasiHasilTon} Ton)` : ""}\n• Verifikasi: ${me.statusVerifikasi}`,
        quickReplies: ["Cek Harga Pasar Hari Ini", "Konsultasi Hama Tanaman"],
        extracted: {}, isComplete: true, isAdminAction: false, aiProvider: "rule_based",
      });
    }

    // 0a0. ERP Kas/Stok/HPP intent (deterministik, semua provider AI). Regex dulu
    // (0ms), Laya saat regex miss, draf terbuka untuk jawaban lanjutan. Dieksekusi
    // via fungsi tulis bersama. Diprioritaskan sebelum supplier agar ujaran stok
    // ("urea keluar ... kios ...") tidak dimakan alur pendaftaran kios.
    {
      const erpLower = (message || "").toLowerCase();
      // P-rekap: ujaran ringkasan polos bukan niat tulis ERP — jangan tanya draf catat.
      if (/^\s*(rekap|ringkas|ringkasan|laporan|report)\s*[!.\s]*$/i.test(message || "")) {
        if (isAdmin) {
          const bare = deps.handleNaturalLanguageAnalyticsQuery(message, true);
          if (bare) {
            return res.json({
              reply: bare.reply,
              quickReplies: bare.quickReplies,
              isComplete: false,
              isAdminAction: true,
              aiProvider: "analytics_engine",
            });
          }
        }
        return res.json({
          reply: `📊 Mau rekap apa, Bpk/Ibu?\n• Kas — ketik *cek kas*\n• Stok kios — ketik *cek sisa stok*\n• Data lahan sendiri — ketik *lihat data saya*`,
          quickReplies: ["Cek Kas", "Cek Sisa Stok", "Lihat Data Saya"],
          isComplete: true,
          isAdminAction: false,
          aiProvider: "rule_based",
        } as any);
      }
      if (/contoh format/i.test(message || "")) {
        return res.json({
          reply: `📝 *Contoh Format Kas/Stok/HPP:*\n\n• Kas masuk: "kas masuk 500000 panen padi"\n• Kas keluar: "kas keluar 150000 beli urea"\n• Stok: "stok urea keluar 50 kg kios tani makmur"\n• HPP: "hitung hpp padi 2 hektar"\n• Saldo: "lihat saldo kas" / "cek sisa stok urea"`,
          quickReplies: ["Catat Kas", "Catat Stok", "Hitung HPP"],
          isComplete: true,
          aiProvider: "rule_based",
        });
      }
      const erpWriteWords = /catat|masuk|keluar|tambah|input|simpan|hitung|keluarkan|masukkan/;
      const erpReadCash = /saldo|cek kas|lihat kas|sisa kas|posisi kas|rekap kas|rekap keuangan/.test(erpLower) && !erpWriteWords.test(erpLower); // P1-22
      const erpReadStock = /sisa stok|cek stok|stok tersedia|stok saat ini|stok saya|lihat stok|stok berapa|berapa stok|posisi stok|rekap stok/.test(erpLower) && !erpWriteWords.test(erpLower); // P1-12
      if (erpReadCash || erpReadStock) {
        const erpScope = deps.resolveErpScope(effPhone);
        if (erpReadCash) {
          // P1-21: utang/piutang belum punya ledger terpisah — jangan sajikan saldo kas.
          if (/utang|hutang|piutang|pinjam/.test(erpLower)) {
            return res.json({
              reply: `💰 *Saldo utang/piutang belum tercatat terpisah.*\nKas hAI Tani saat ini mencatat arus masuk/keluar saja. Ketik *"cek kas"* untuk saldo kas.`,
              quickReplies: ["Lihat Saldo Kas", "Catat Kas"],
              isComplete: true,
              aiProvider: "rule_based",
            });
          }
          const rows = erpScope.isAdmin || !erpScope.farmerId ? deps.getCash() : deps.getCash().filter((c) => c.farmerId === erpScope.farmerId);
          const s = cashSaldo(rows);
          return res.json({
            reply: `💰 *Saldo Kas${erpScope.isAdmin ? " (Semua Petani)" : ""}: Rp ${s.saldo.toLocaleString("id-ID")}*\n• Masuk: Rp ${s.masuk.toLocaleString("id-ID")}\n• Keluar: Rp ${s.keluar.toLocaleString("id-ID")}`,
            quickReplies: ["Catat Kas", "Cek Sisa Stok", "Hitung HPP"],
            isComplete: true,
            aiProvider: "rule_based",
          });
        }
        if (erpScope.isAdmin) {
          const linesAdmin: string[] = [];
          for (const sp of deps.getSuppliers().slice(0, 8)) {
            for (const it of deps.stockSaldo(sp.id).filter((x) => x.saldo !== 0).slice(0, 3)) {
              linesAdmin.push(`• ${it.produk}: ${it.saldo} ${it.satuan} (${sp.nama})`);
              if (linesAdmin.length >= 8) break;
            }
            if (linesAdmin.length >= 8) break;
          }
          return res.json({
            reply: linesAdmin.length > 0 ? `📦 *Sisa Stok Kios:*\n${linesAdmin.join("\n")}` : `📦 Belum ada stok tercatat di kios mana pun.`,
            quickReplies: ["Catat Stok", "Lihat Saldo Kas"],
            isComplete: true,
            aiProvider: "rule_based",
          });
        }
        if (!erpScope.supplierId) {
          return res.json({
            reply: `📦 Stok tercatat per kios/supplier. Nomor ini belum terhubung ke data kios — hubungi admin atau sebutkan nama kiosnya.`,
            quickReplies: ["Catat Stok", "🏢 Tambah Supplier"],
            isComplete: true,
            aiProvider: "rule_based",
          });
        }
        const items = deps.stockSaldo(erpScope.supplierId).filter((x) => x.saldo !== 0);
        return res.json({
          reply: items.length > 0 ? `📦 *Sisa Stok:*\n${items.map((it) => `• ${it.produk}: ${it.saldo} ${it.satuan}`).join("\n")}` : `📦 Belum ada stok tercatat untuk kios Anda.`,
          quickReplies: ["Catat Stok", "Lihat Saldo Kas"],
          isComplete: true,
          aiProvider: "rule_based",
        });
      }
      // Lazy-benar: regex dulu (0ms); engine hanya saat regex miss.
      let erpIntent = detectErpIntent(erpLower, null);
      let decisionErp: { intent: string; confidence: number } | null | undefined = null;
      if (!erpIntent) {
        decisionErp = await chatDecision();
        erpIntent = detectErpIntent(erpLower, decisionErp);
      }
      const cashDraftIn = (currentCashDraft || {}) as Partial<CashTransaction>;
      const stockDraftIn = (currentStockDraft || {}) as Partial<StockMutation>;
      const hppDraftIn = (currentHppDraft || {}) as HppChatDraft;
      const draftScore = (d: any, keys: string[]) =>
        keys.filter((k) => d && d[k] !== undefined && d[k] !== null && d[k] !== "").length;
      const draftScores: Array<{ kind: "cash" | "stock" | "hpp"; n: number }> = [
        { kind: "cash" as "cash", n: draftScore(cashDraftIn, ["jenis", "kategori", "jumlahRp", "komoditas", "farmerId"]) },
        { kind: "stock" as "stock", n: draftScore(stockDraftIn, ["produk", "satuan", "arah", "qty", "supplierId"]) },
        { kind: "hpp" as "hpp", n: draftScore(hppDraftIn, ["komoditas", "musimTanam", "volumePanenKg", "hargaJualPerKg", "farmerId"]) },
      ].sort((a, b) => b.n - a.n);
      if (!erpIntent && draftScores[0].n > 0) {
        const otherIntent =
          (decisionErp && (decisionErp.confidence || 0) >= 0.5 &&
            ["daftar_lahan", "supplier", "cek_harga", "hama_pupuk"].includes(decisionErp.intent)) ||
          /daftar lahan|tambah (lahan|tani|kios|supplier)|supplier baru|berapa harga|harga .*(hari ini|sekarang|pasar)|cek harga|hama|penyakit|konsultasi|rekap|ringkas|ekspor|peta|webhook/.test(erpLower);
        if (!otherIntent) erpIntent = draftScores[0].kind;
      }
      // P0-6: "catat supplier baru Kios Tani ..." = pendaftaran -> lolos ke 0s.
      // Gerakan stok ("urea keluar 5 sak ... kios ...") tetap milik ERP.
      if (/supplier|suplier|distributor|agen\b/.test(erpLower) && /catat|tambah|daftar|baru|didaftar/.test(erpLower) && !/\b(masuk|keluar)\b/.test(erpLower) && !ERP_QTY_UNIT_RE.test(erpLower)) erpIntent = null;
      if (/^\s*batal/i.test(message || "") && (draftScores[0].n > 0 || erpIntent)) {
        return res.json({
          reply: "Baik, draf kas/stok/HPP dibatalkan. Silakan mulai lagi bila perlu.",
          quickReplies: ["Catat Kas", "Catat Stok", "Hitung HPP"],
          clearErpDrafts: true, isComplete: true, aiProvider: "rule_based",
        } as any);
      }
      if (erpIntent) {
        const erpRes = await deps.handleErpChat({
          intent: erpIntent,
          message,
          senderPhone: effPhone,
          cashDraft: cashDraftIn,
          stockDraft: stockDraftIn,
          hppDraft: hppDraftIn,
        });
        if (erpRes) return res.json({ ...erpRes, aiProvider: erpRes.aiProvider || "rule_based" } as any);
      }
    }

    // 0s. Agricultural Supplier Registration Flow (Chatbot & Database input)
    const hasSupplierDraft =
      currentSupplierDraft &&
      (currentSupplierDraft.nama ||
        currentSupplierDraft.kategori ||
        currentSupplierDraft.alamat ||
        currentSupplierDraft.kabupaten ||
        currentSupplierDraft.kontak);
    const isSupplierRegex = isSupplierIntent(message);
    let isSupplierMsg = isSupplierRegex;
    // Niat beli/butuh bukan pendaftaran supplier: jangan tanya engine agar verdict
    // "supplier" tak membajak demand buyer ("saya mau beli agave" -> draf supplier).
    if (!isSupplierMsg && !/\b(butuh|cari|carikan|beli|membeli|perlu|butuhin|nyari|order|pesan)\b/i.test(message || "")) {
      const l = await chatDecision();
      isSupplierMsg = l?.intent === "supplier" && (l?.confidence || 0) >= 0.5;
    }
    const lowerMsg = (message || "").toLowerCase();
    const isAddAction =
      lowerMsg.includes("tambah") ||
      lowerMsg.includes("daftarkan") ||
      lowerMsg.includes("daftar") ||
      lowerMsg.includes("input") ||
      lowerMsg.includes("masukkan") ||
      lowerMsg.includes("catat") ||
      lowerMsg.includes("simpan") ||
      lowerMsg.includes("kios") ||
      lowerMsg.includes("supplier");

    if (/^\s*batal/i.test(message || "") && ((currentSupplierDraft && Object.keys(currentSupplierDraft).length > 0) || isSupplierMsg)) {
      return res.json({
        reply: "Baik, draf pendaftaran supplier dibatalkan. Ketik *tambah supplier* kapan pun untuk memulai lagi.",
        quickReplies: ["🏢 Tambah Supplier", "📊 Rekap Semua Petani"],
        extractedSupplier: {}, isComplete: true, isAdminAction: isAdmin, clearSupplierDraft: true, aiProvider: "rule_based",
      } as any);
    }

    if (isSupplierMsg || (hasSupplierDraft && isAddAction)) {
      const reg = deps.extractSupplierFromText(message, currentSupplierDraft || {});
      const merged = { ...(currentSupplierDraft || {}), ...(reg.extracted || {}) };
      const check = checkSupplierCompleteness(merged);

      if (check.isComplete && (isAddAction || isSupplierMsg)) {
        const saved = deps.saveSupplierRecord(merged, activeAdmin, activeAdmin?.noHp || effPhone, "wa-chat");
        return res.json({
          reply: formatSuccessSupplierRegistration(saved, activeAdmin),
          quickReplies: [
            "🏢 Tambah Supplier Lain",
            "📊 Buka Database Sheets",
            "📍 Lihat di Peta GIS",
            "🌾 Daftarkan Lahan Petani",
          ],
          extractedSupplier: saved,
          savedSupplier: saved,
          entityType: "supplier",
          isComplete: true,
          isAdminAction: isAdmin,
          aiProvider: "rule_based",
        });
      } else {
        const inc = formatIncompleteSupplierPrompt(merged, activeAdmin?.nama, isAdmin);
        return res.json({
          reply: inc.reply,
          quickReplies: inc.quickReplies,
          extractedSupplier: merged,
          entityType: "supplier",
          isComplete: false,
          isAdminAction: isAdmin,
          aiProvider: "rule_based",
        });
      }
    }

    // 0a. Agronomy Fertilizer Calculator query intent (accessible for both Farmers and Admins)
    const fertFarmer = !isAdmin ? deps.getFarmers().find((f) => normalizePhone(f.noHp) === normalizePhone(String(effPhone || senderPhone || ""))) : undefined;
    const fertDraft = fertFarmer ? { komoditas: fertFarmer.komoditas, luasLahan: fertFarmer.luasLahan, ...(currentDraft || {}) } : (currentDraft || {});
    const fertResult = deps.handleAgronomyFertilizerQuery(message, fertDraft);
    if (fertResult) {
      const fertMem = fertFarmer ? `📌 Mengingat lahan Bpk/Ibu *${fertFarmer.nama}* (${fertFarmer.komoditas || "-"}${fertFarmer.luasLahan ? `, ${fertFarmer.luasLahan} Ha` : ""}${fertFarmer.kabupaten ? `, ${fertFarmer.kabupaten}` : ""}).\n\n` : "";
      return res.json({
        reply: fertMem + fertResult.reply,
        quickReplies: fertResult.quickReplies,
        extracted: currentDraft || {},
        isComplete: false,
        aiProvider: "agronomy_engine",
      });
    }

    // 0b. Natural Language Analytics Aggregation query (for admin)
    if (isAdmin) {
      const analyticsResult = deps.handleNaturalLanguageAnalyticsQuery(message, true);
      if (analyticsResult) {
        return res.json({
          reply: analyticsResult.reply,
          quickReplies: analyticsResult.quickReplies,
          extracted: currentDraft || {},
          isComplete: false,
          isAdminAction: true,
          aiProvider: "analytics_engine",
        });
      }
    }

    // 0d. Lanjutan draf pendaftaran: draf terbuka + tanpa intent fungsional baru
    // → gabung + prompt checklist (hemat LLM, anti-lupa antar-pesan WA).
    const draftHasAny = currentDraft && (
      currentDraft.nama || currentDraft.noHp || currentDraft.komoditas ||
      currentDraft.luasLahan || currentDraft.alamat || currentDraft.kabupaten
    );
    if (draftHasAny) {
      if (/^\s*batal/i.test(message || "")) {
        return res.json({
          reply: "Baik, draf pendaftaran petani dibatalkan. Ketik *daftar* kapan pun untuk memulai lagi.",
          quickReplies: isAdmin ? ["📊 Rekap Semua Petani", "Daftarkan Petani"] : ["Daftarkan Lahan Saya", "Cek Harga Pasar Hari Ini"],
          extracted: {}, isComplete: true, isAdminAction: isAdmin, clearFarmerDraft: true, aiProvider: "rule_based",
        } as any);
      }
      // Konfirmasi duplikat (aturan user): nomor sama -> tanya Ya/Tidak dulu.
      const pendingId = (currentDraft as any)?._pendingUpdate;
      if (pendingId) {
        const pendExisting = deps.getFarmers().find((f) => f.id === pendingId);
        const sayYes = /^\s*(ya|iya|iyaa+|y|oke|ok|okay|siap|setuju|update|baik|deal)\s*[!.\s]*$/i.test(message || "") || /^\s*ya,?\s*(update|perbarui|ganti)\b/i.test(message || "");
        const sayNo = /tidak|nggak|ngga|enggak|gak\b|jangan|tunda|nanti|ora\b|batal/i.test(message || "");
        if (sayYes && pendExisting) {
          const { _pendingUpdate, ...restPending } = currentDraft || {};
          const rec = deps.saveFarmerRecord(restPending, isAdmin ? activeAdmin : undefined, effPhone);
          return res.json({
            reply: formatSuccessFarmerRegistration(rec, isAdmin ? activeAdmin : undefined) + `\n\n_Data ${pendExisting.id} diperbarui sesuai jawaban._`,
            quickReplies: isAdmin ? ["📊 Rekap Semua Petani", "Daftarkan Petani"] : ["Cek Harga Pasar Hari Ini", "Daftarkan Lahan Lain"],
            extracted: {}, isComplete: true, savedRecord: rec, isAdminAction: isAdmin, clearFarmerDraft: true, aiProvider: "rule_based",
          } as any);
        }
        if (sayNo || !pendExisting) {
          return res.json({
            reply: pendExisting
              ? "Baik, data baru dibatalkan. Data lama tetap utuh.\n_Bila ini orang berbeda, daftarkan dengan nomor HP/WA yang berbeda._"
              : "Data acuan pembanding sudah tidak ada; draf dibatalkan. Ketik *daftar* untuk mengulang.",
            quickReplies: isAdmin ? ["📊 Rekap Semua Petani", "Daftarkan Petani"] : ["Daftarkan Lahan Saya", "Cek Harga Pasar Hari Ini"],
            extracted: {}, isComplete: true, isAdminAction: isAdmin, clearFarmerDraft: true, aiProvider: "rule_based",
          } as any);
        }
        return res.json({
          reply: formatDuplicateAskPrompt(pendExisting, currentDraft) + `\n\n_Balas Ya/Tidak._`,
          quickReplies: ["Ya, update", "Tidak"],
          extracted: currentDraft, isComplete: false, isAdminAction: isAdmin, aiProvider: "rule_based",
        } as any);
      }
      const lwr = (message || "").toLowerCase();
      const hasNewIntent =
        detectErpIntent(lwr, null) || isSupplierIntent(message) ||
        (isAdmin && isAnalyticsQuery(lwr)) ||
        /harga|pasar|anomali|hama|penyakit|wereng|ulat|tikus|keong|sundep|blas|kresek|tungro|pupuk|dosis|pemupukan|urea|phonska|npk|takaran/.test(lwr) ||
        !!deps.handleFastSmalltalk(message, isAdmin, activeAdmin, effPhone, true);
      if (!hasNewIntent) {
        const reg = deps.extractFarmerFromText(message, currentDraft || {});
        const merged = { ...(currentDraft || {}), ...(reg.extracted || {}) };
        const check = checkFarmerCompleteness(merged);
        const needFarmerPhone = isAdmin && !merged.noHp;
        if (check.isComplete && !needFarmerPhone) {
          const dup0d = deps.findDuplicateFarmerByPhone(merged, isAdmin ? activeAdmin : undefined, effPhone);
          if (dup0d) {
            return res.json({
              reply: formatDuplicateAskPrompt(dup0d, merged),
              quickReplies: ["Ya, update", "Tidak"],
              extracted: { ...merged, _pendingUpdate: dup0d.id }, isComplete: false, isAdminAction: isAdmin, aiProvider: "rule_based",
            } as any);
          }
          const rec = deps.saveFarmerRecord(merged, isAdmin ? activeAdmin : undefined, effPhone);
          return res.json({
            reply: formatSuccessFarmerRegistration(rec),
            extracted: rec, isComplete: true, savedRecord: rec, isAdminAction: isAdmin, aiProvider: "rule_based",
            quickReplies: isAdmin
              ? ["📊 Rekap Semua Petani", "Verifikasi Semua", "Daftarkan Lagi"]
              : ["Cek Harga Cabai Hari Ini", "Konsultasi Hama Tanaman", "Daftarkan Lahan Lain"],
          } as any);
        }
        const inc: any = formatIncompleteFarmerPrompt(merged, activeAdmin?.nama, isAdmin);
        if (needFarmerPhone) {
          inc.reply += "\n\n➕ *Admin: cantumkan juga No HP/WA petani* (misal: 0812xxxxxxx).";
        }
        return res.json({ ...inc, isAdminAction: isAdmin, aiProvider: "rule_based" } as any);
      }
    }

    // 0c. Smart Query Cache Lookup (Pillar 3: Reusing Existing Results)
    const cacheKey = getNormalizedCacheKey(isAdmin ? "admin" : "farmer", message);
    const isCacheable = isQuerySafeToCache(message);

    if (isCacheable && deps.aiCache.has(cacheKey)) {
      const cached = deps.aiCache.get(cacheKey)!;
      if (cached.dataVersion === deps.getDataVersion() && Date.now() - cached.timestamp < 7200000) {
        deps.bumpCacheHit(650);
        console.log(`[AI Cache Hit] ⚡ Menggunakan hasil cache untuk: "${(message || "").substring(0, 30)}..." (0 token digunakan, hemat biaya 100%).`);
        return res.json({
          reply: deps.unwrapNestedReply(cached.reply),
          quickReplies: cached.quickReplies,
          extracted: currentDraft || {},
          isComplete: false,
          isAdminAction: cached.isAdminAction,
          aiProvider: "cache",
          fromCache: true,
          cachedAt: new Date(cached.timestamp).toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" }),
          tokensUsed: 0,
        });
      }
    }

    // RULE-BASED SECURITY CHECK FOR NON-ADMIN NUMBERS
    if (!isAdmin) {
      const lower = (message || "").toLowerCase();
      const isAddAction =
        lower.includes("tambah") ||
        lower.includes("daftarkan") ||
        lower.includes("daftar") ||
        lower.includes("input") ||
        lower.includes("masukkan") ||
        lower.includes("catat") ||
        lower.includes("simpan");

      // Only check forbidden data-leak keywords if the user is NOT registering / adding data
      if (!isAddAction) {
        const forbiddenAdminKeywords = [
          "rekap semua",
          "rekap data",
          "semua data",
          "seluruh data",
          "minta semua",
          "minta data petani",
          "daftar semua petani",
          "seluruh petani",
          "semua petani",
          "nomor hp petani lain",
          "kontak semua petani",
          "telepon petani lain",
          "buka database dinas",
          "unduh semua data",
          "ekspor database",
          "download database",
        ];

        const isAttemptingAdminAction = forbiddenAdminKeywords.some((keyword) => lower.includes(keyword));

        if (isAttemptingAdminAction) {
          const maskedPhone = effPhone ? effPhone : "nomor Anda";
          return res.json({
            reply: `🔒 *Akses Dibatasi - Perlindungan Privasi Data Petani*\n\nMohon maaf Bpk/Ibu, nomor Anda (*${maskedPhone}*) terdeteksi sebagai *Petani Mitra* (bukan nomor admin resmi).\n\nDemi menjaga kerahasiaan data lahan dan kontak kelompok tani, fitur rekapitulasi database, daftar kontak petani lain, serta penarikan data administratif *hanya dapat diakses oleh Nomor Admin & Petugas PPL Terdaftar* (Dinas Ketahanan Pangan & Pertanian).\n\n💡 *Layanan WhatsApp yang dapat Bapak/Ibu nikmati:* \n1. 🌾 *Daftarkan Lahan Anda* (masuk otomatis ke database Google Sheets resmi)\n2. 📈 *Cek Harga Pasar Terkini* & anomali harga komoditas\n3. 💡 *Konsultasi Hama & Pemupukan*\n4. 📋 *Cek Status Pendaftaran Lahan Sendiri*`,
            extracted: currentDraft || {},
            isComplete: false,
            isRestricted: true,
            quickReplies: [
              "Daftarkan Lahan Saya",
              "Cek Harga Pasar Hari Ini",
              "Konsultasi Hama Tanaman",
              "Cek Anomali Harga Cabai",
            ],
          });
        }
      }
    }

    // IF SENDER IS ADMIN: Build Executive Agricultural Intelligence AI Assistant with Lean Targeted Context
    if (isAdmin) {
      // Harga pasar live LANGSUNG (sebelum AI): budget chat forwarder <=8 dtk,
      // percobaan AI yang gagal (Meta kosong -> 9Router -> fallback) menghabiskan
      // budget sehingga balasan WA tidak terkirim sama sekali.
      const lowerAdminMsgTop = (message || "").toLowerCase();
      const hasHargaWordTop = /harga|anomali|inflasi/.test(lowerAdminMsgTop);
      const hasPasarPriceTop =
        /pasar/.test(lowerAdminMsgTop) &&
        (/berapa/.test(lowerAdminMsgTop) || deps.HARGA_ALIAS.some((a) => a.keys.some((k) => deps.hargaKeyHit(lowerAdminMsgTop, k))));
      if (
        (hasHargaWordTop || hasPasarPriceTop) &&
        (!/daftar|tambah|input|catat|simpan|masukkan/.test(lowerAdminMsgTop) || /daftar harga/.test(lowerAdminMsgTop)) // P0-2
      ) {
        const liveReplyTop = await deps.formatHargaPasarReply(message);
        return res.json({
          reply: liveReplyTop,
          extracted: {},
          isComplete: false,
          isAdminAction: true,
          aiProvider: "rule_based",
          quickReplies: ["🌶️ Detail Petani Cabai", "🧅 Detail Petani Bawang", "📊 Rekap Semua Petani", "📥 Ekspor Sheets"],
        });
      }
      if (isAdmin && /verifikasi semua/i.test(message || "")) {
        const pending = deps.getFarmers().filter((f) => f.statusVerifikasi !== "Terverifikasi");
        for (const f of pending) f.statusVerifikasi = "Terverifikasi";
        if (pending.length > 0) deps.saveFarmersToDisk();
        return res.json({
          reply: pending.length === 0
            ? `🟢 Semua ${deps.getFarmers().length} petani sudah terverifikasi.`
            : `✅ *${pending.length} petani berhasil diverifikasi:*\n${pending.map((f) => `• ${f.nama} (${f.id})`).join("\n")}`,
          quickReplies: ["📊 Rekap Semua Petani", "⚠️ Cek Belum Verifikasi"],
          extracted: {}, isComplete: true, isAdminAction: true, aiProvider: "rule_based",
        });
      }
      const leanContext = deps.buildLeanTargetedContext(message, true);

      const adminSystemInstructions = `Anda adalah "Kang Tani AI - Executive Agricultural Intelligence Assistant", asisten AI resmi untuk dinas pertanian dan petugas PPL.

IDENTITAS ADMIN:
- Nama: ${activeAdmin.nama} (${activeAdmin.role}, ${activeAdmin.instansi})

${leanContext.summary}

${leanContext.targetedDetails ? `${leanContext.targetedDetails}\n` : ""}
${leanContext.marketHighlight ? `${leanContext.marketHighlight}\n` : ""}

BATASAN & ATURAN PANJANG JAWABAN (HEMAT TOKEN):
1. Jawab secara ringkas, to the point, padat informasi (maksimal 2-3 paragraf pendek atau poin WhatsApp).
2. Jika admin mencari petani atau komoditas tertentu, jelaskan data spesifik yang diminta tanpa membeberkan seluruh database.
3. Jika admin meminta draft pesan broadcast WhatsApp, berikan teks siap kirim yang bernas.
4. JANGAN sebut angka harga/Rp spesifik dari konteks (data pasar di konteks bisa basi); untuk info harga, arahkan admin bertanya "cek harga <komoditas>" agar diambil live dari SISKAPERBAPO.
5. Jika tidak mengetahui jawabannya, jawab jujur persis: "Maaf, saya belum mengetahui hal ini. Terima kasih, ini akan menjadi bahan pengembangan Hai Tani." — jangan mengarang.
6. Format output JSON WAJIB:
{
  "reply": "Pesan balasan profesional untuk Admin dalam format WhatsApp (*bold*, bullet points, emojis)",
  "quickReplies": ["3 tombol aksi cepat yang relevan"],
  "isAdminAction": true
}`;

      let aiResult: { text: string; provider: "9router" | "gemini" | "meta" | "nim"; model: string } | null = null;
      try {
        const regPre = deps.extractFarmerFromText(message, currentDraft || {});
        if (isDeterministicFarmerData(message, !!regPre.hasMinimumData)) {
          console.log("[Admin Chat] bypass LLM: data/pendaftaran petani -> deterministik.");
        } else if (!sessAdm && fwdOk && deps.waOutboundConfig().token) {
          // F5: WA berpacu — ack <8 dtk, jawaban asli susulan langsung.
          const p = deps.callUniversalAI(adminSystemInstructions, message, history, { maxOutputTokens: 550, timeoutMs: deps.ACK_BG_CAP_MS });
          // Deadline ack dihitung dari request masuk (chatT0), bukan dari titik
          // race — kerja pra-race (konteks/parsing) tak boleh mendorong ack
          // lewat budget 8dtk forwarder.
          const ackWaitMs = Math.max(500, deps.ACK_AFTER_MS - (Date.now() - chatT0));
          if (Date.now() - chatT0 > 1500) console.log(`[Ack] pra-race lambat ${Date.now() - chatT0}ms :: ${String(message || "").slice(0, 60)}`);
          const w = await Promise.race([
            p.then(
              (v) => ({ tag: "fast" as const, v }),
              (e) => ({ tag: "err" as const, e }),
            ),
            deps.sleepMs(ackWaitMs).then(() => ({ tag: "ack" as const })),
          ]);
          if (w.tag === "fast") {
            aiResult = w.v;
          } else if (w.tag === "ack") {
            console.log(`[Ack] admin ${maskPhone(effPhone || senderPhone)} >${deps.ACK_AFTER_MS}ms -> ack + susulan`);
            deps.emitCanonicalEvent({ source: "wa-chat", entity: "ack", entityId: `ack-${Date.now().toString(36)}`, action: "ack", actor: effPhone || senderPhone, payload: { kind: "admin" } });
            deps.deliverAckFollowup("admin", String(effPhone || senderPhone || ""), String(message || ""), p);
            return res.json({
              reply: deps.ACK_TEXT,
              quickReplies: ["📊 Rekapitulasi Lengkap", "Bantuan"],
              extracted: currentDraft || {},
              isComplete: true,
              isAdminAction: true,
              aiProvider: "ack_pending",
              ackPending: true,
            } as any);
          } else {
            throw w.e;
          }
        } else {
          aiResult = await deps.callUniversalAI(
            adminSystemInstructions,
            message,
            history,
            { signal: clientAbortController.signal, maxOutputTokens: 550, timeoutMs: 7000 }
          );
        }
      } catch (err: any) {
        if (isClientAborted || clientAbortController.signal.aborted) {
          console.log("[Admin Chat] AI dibatalkan oleh pengguna (hemat biaya).");
          if (!res.headersSent) {
            return res.status(499).json({ error: "Permintaan dibatalkan oleh pengguna (hemat token)." });
          }
          return;
        }
        console.log("[Admin Chat] AI provider error, using smart fallback:", err?.message);
      }

      if (aiResult) {
        try {
          const responseText = stripCodeFences(aiResult.text);
          let parsed: any;
          try {
            const jsonMatch = responseText.match(/\{[\s\S]*\}/);
            parsed = JSON.parse(jsonMatch ? jsonMatch[0] : responseText);
          } catch {
            parsed = {
              reply: responseText,
              quickReplies: ["📊 Rekapitulasi Lengkap", "🌶️ Analisis Harga Cabai", "📥 Unduh Spreadsheet"],
              isAdminAction: true,
            };
          }

          if (typeof parsed.reply === "string" && parsed.reply.trim().startsWith("{")) {
            try {
              const inner = JSON.parse(parsed.reply.trim());
              if (inner.reply) parsed = { ...parsed, ...inner };
            } catch {
              parsed.reply = deps.unwrapNestedReply(parsed.reply);
            }
          }
          if (typeof parsed.reply !== "string" || !parsed.reply.trim()) {
            throw new Error("LLM balasan kosong");
          }

          parsed.aiProvider = aiResult.provider;
          parsed.aiModel = aiResult.model;

          const lowerAdminMsg = (message || "").toLowerCase();
          const isAddRequest = isAddRegex(lowerAdminMsg);

          const reg = deps.extractFarmerFromText(message, currentDraft || {});
          const merged = { ...(currentDraft || {}), ...scrubUnmentionedEstimates(parsed.extracted, message), ...(reg.extracted || {}) };
          const check = checkFarmerCompleteness(merged);

          // Tolak isComplete palsu: klaim lengkap tanpa satu pun field terisi = abaikan.
          const mergedHasAnyField = !!(merged.nama || merged.noHp || merged.komoditas || merged.luasLahan || merged.alamat || merged.kabupaten);
          // Jaring pengaman: data petani yang lolos ke LLM (mis. dibalut pertanyaan)
          // tetap digabung ke draf; templat draf hanya dipaksa bila tak perlu nalar.
          const regHasAny = !!reg.hasMinimumData;
          const wantsReasoning = needsReasoningMsg(message);
          if ((isAddRequest || regHasAny) && !wantsReasoning || (parsed.isComplete && mergedHasAnyField)) {
            const needFarmerPhone = !merged.noHp;
            if (check.isComplete && !needFarmerPhone) {
              const dupAdmLlm = deps.findDuplicateFarmerByPhone(merged, activeAdmin, activeAdmin.noHp);
              if (dupAdmLlm) {
                parsed.reply = formatDuplicateAskPrompt(dupAdmLlm, merged);
                parsed.quickReplies = ["Ya, update", "Tidak"];
                parsed.extracted = { ...merged, _pendingUpdate: dupAdmLlm.id };
                parsed.isComplete = false;
                delete parsed.savedRecord;
              } else {
                const newRecord = deps.saveFarmerRecord(merged, activeAdmin, activeAdmin.noHp);
                parsed.savedRecord = newRecord;
                parsed.extracted = newRecord;
                parsed.isComplete = true;
                parsed.reply = formatSuccessFarmerRegistration(newRecord, activeAdmin);
              }
            } else {
              // INCOMPLETE: DO NOT save to database! Ask for missing fields politely
              const incomplete = formatIncompleteFarmerPrompt(merged, activeAdmin.nama, true);
              if (!merged.noHp) incomplete.reply += "\n\n➕ *Admin: cantumkan juga No HP/WA petani* (misal: 0812xxxxxxx).";
              parsed.reply = incomplete.reply;
              parsed.quickReplies = incomplete.quickReplies;
              parsed.extracted = merged;
              parsed.isComplete = false;
              delete parsed.savedRecord;
            }
          } else {
            // Data + pertanyaan: jawaban LLM dipertahankan, draf ditempel (tak disimpan).
            parsed.extracted = (isAddRequest || regHasAny) ? merged : {};
            parsed.isComplete = false;
          }

          parsed.isAdminAction = true;
          if (!parsed.quickReplies || !Array.isArray(parsed.quickReplies) || parsed.quickReplies.length === 0) {
            parsed.quickReplies = ["📊 Rekap Semua Petani", "🌶️ Analisis Anomali Cabai", "📥 Siapkan Ekspor Sheets"];
          }

          // Cache non-mutating AI reply for future reuse (Pillar 3)
          if (isCacheable && parsed?.reply && !parsed?.isComplete && isCacheWorthyReply(parsed.reply)) {
            deps.aiCache.set(cacheKey, {
              reply: parsed.reply,
              quickReplies: parsed.quickReplies,
              isAdminAction: true,
              timestamp: Date.now(),
              dataVersion: deps.getDataVersion(),
              provider: "cache",
            });
          }

          return res.json(parsed);
        } catch (err: any) {
          console.log("[Admin Chat] Parsing fallback triggered:", err?.message);
        }
      }

      // Smart Dynamic Fallback for Admin
      const smartFallback = deps.generateSmartAdminFallback(message, activeAdmin, deps.getFarmers(), deps.getCommodities(), currentDraft);
      return res.json({ ...smartFallback, aiProvider: "rule_based" });
    }

    // GENERAL CONVERSATION (Petani Biasa / Non-Admin) with Lean Targeted Context
    if (/status lahan( saya|ku)?\b/i.test(message || "") && !/daftar|tambah|input|catat|simpan/.test((message || "").toLowerCase())) {
      const me = deps.resolveChatFarmer(effPhone, message);
      if (!me) {
        return res.json({
          reply: `Nomor ini belum terdaftar sebagai petani. Ketik *daftar* untuk mendaftarkan lahan Anda.`,
          quickReplies: ["Daftarkan Lahan Saya", "Cek Harga Pasar Hari Ini"],
          extracted: {}, isComplete: false, isAdminAction: false, aiProvider: "rule_based",
        });
      }
      return res.json({
        reply: `🌾 *Status Lahan ${me.nama}* (${me.id}):\n• Komoditas: ${me.komoditas}\n• Luas: ${me.luasLahanFormatted}\n• Lokasi: ${me.kabupaten || me.alamat}\n• Verifikasi: ${me.statusVerifikasi}`,
        quickReplies: ["Cek Harga Pasar Hari Ini", "Konsultasi Hama Tanaman"],
        extracted: {}, isComplete: true, isAdminAction: false, aiProvider: "rule_based",
      });
    }
    const leanContext = deps.buildLeanTargetedContext(message, false);
    const decisionDetected = ai ? await chatDecision() : null; // rule path (ai null) tak butuh fetch engine

    const systemInstructions = `Anda adalah "Kang Tani AI", asisten digital cerdas, sopan, dan hangat di WhatsApp untuk petani Indonesia.

${decisionDetected && decisionDetected.confidence >= 0.5 ? `[KLASIFIKASI INTENT]: Maksud petani terdeteksi = "${decisionDetected.intent}" (Confidence: ${(decisionDetected.confidence * 100).toFixed(0)}%). Prioritaskan fokus pada topik ini.\n` : ""}${leanContext.summary}
${leanContext.targetedDetails ? `${leanContext.targetedDetails}\n` : ""}
${leanContext.marketHighlight ? `${leanContext.marketHighlight}\n` : ""}
${currentDraft && Object.keys(currentDraft).length > 0 ? `DRAFT DATA TERKUMPUL: ${JSON.stringify(currentDraft)}` : ""}

BATASAN & ATURAN PANJANG JAWABAN (HEMAT TOKEN):
1. Jawab ramah dan ringkas (maksimal 2 paragraf singkat WhatsApp; jawaban obat/hama memakai format aturan 5).
2. Langsung berikan solusi teknis tanpa bertele-tele.
3. Jika petani mendaftarkan lahan, gali data yang belum ada: Nama, No WA, Alamat, Luas Lahan (Ha), Komoditas, Estimasi Panen.
4. JANGAN sebut angka harga/Rp spesifik dari konteks (data pasar di konteks bisa basi); arahkan petani bertanya "cek harga <komoditas>" agar diambil live dari SISKAPERBAPO.
5. REKOMENDASI OBAT/HAMA (format wajib): bila menyarankan pestisida/obat, SELALU dahulukan ALASAN sebelum nama produk, dengan TIGA subjudul persis ini SEBAGAI TEKS BIASA di dalam field "reply" (satu pesan WhatsApp utuh — JANGAN sebagai field JSON terpisah, JANGAN berhenti setelah kalimat pembuka): *Diagnosis:* (gejala->penyebab singkat); *Kenapa obat ini?* (bahan aktif + cara kerja + dosis anjuran label + kenapa cocok untuk kasus spesifik ini); *Rekomendasi:* (nama produk + cara pakai singkat). JANGAN sebut/mengarahkan ke toko tertentu. Bila tidak yakin diagnosisnya, katakan terus terang dan minta foto gejala atau detail tambahan.
6. Jika tidak mengetahui jawabannya, jawab jujur persis: "Maaf, saya belum mengetahui hal ini. Terima kasih, ini akan menjadi bahan pengembangan Hai Tani." — jangan mengarang.
7. Format output JSON:
{
  "reply": "Pesan balasan ramah & padat gaya WhatsApp (*bold*, emoji)",
  "extracted": {
    "nama": "nama jika ada / null",
    "noHp": "nomor wa jika ada / null",
    "alamat": "desa & kecamatan jika ada / null",
    "kabupaten": "kabupaten jika ada / null",
    "luasLahan": 1.5,
    "luasLahanFormatted": "1.5 Ha",
    "komoditas": "komoditas jika ada / null",
    "varietas": "varietas jika ada / null",
    "estimasiPanen": "Bulan Tahun jika ada / null",
    "estimasiHasilTon": 9.5
  },
  "isComplete": true (hanya jika data pokok lengkap),
  "quickReplies": ["2-3 opsi cepat"]
}`;

    if (!ai) {
      // Intelligent rule-based fallback if API key is not yet set
      const lower = (message || "").toLowerCase();
      const regexAdd = isAddRegex(lower);
      // Lazy decision: hanya fetch saat regex miss (0ms saat regex hit).
      let decision: { intent: string; confidence: number } | null = null;
      if (!regexAdd) decision = await chatDecision();
      const isAddIntent = regexAdd || (decision?.intent === "daftar_lahan" && (decision?.confidence || 0) >= 0.5);
      const isPriceIntent =
        lower.includes("harga") ||
        lower.includes("pasar") ||
        lower.includes("anomali") ||
        (decision?.intent === "cek_harga" && (decision?.confidence || 0) >= 0.5);
      const isHamaIntent = decision?.intent === "hama_pupuk" && (decision?.confidence || 0) >= 0.5;

      const reg = deps.extractFarmerFromText(message, currentDraft || {});
      let extracted: Partial<FarmerRecord> = { ...(currentDraft || {}), ...reg.extracted };
      const check = checkFarmerCompleteness(extracted);

      // If user asks to add or provides farmer registration details
      if (isAddIntent) {
        if (check.isComplete) {
          const dupNai = deps.findDuplicateFarmerByPhone(extracted, undefined, effPhone);
          if (dupNai) {
            return res.json({
              reply: formatDuplicateAskPrompt(dupNai, extracted),
              quickReplies: ["Ya, update", "Tidak"],
              extracted: { ...extracted, _pendingUpdate: dupNai.id }, isComplete: false, isAdminAction: false, aiProvider: "rule_based",
            } as any);
          }
          const newRecord = deps.saveFarmerRecord(extracted, undefined, effPhone);
          return res.json({
            reply: formatSuccessFarmerRegistration(newRecord),
            extracted: newRecord,
            isComplete: true,
            savedRecord: newRecord,
            quickReplies: [
              "Cek Harga Cabai Hari Ini",
              "Konsultasi Hama Tanaman",
              "Buka Database Google Sheets",
              "Daftarkan Lahan Lain",
            ],
          });
        } else {
          // Data is not complete yet: DO NOT save to database! Prompt for missing fields.
          const incomplete = formatIncompleteFarmerPrompt(extracted, undefined, false);
          return res.json(incomplete);
        }
      }

      let replyText =
        "🌾 *Salam Berkah Petani!* Saya Kang Tani AI, asisten digital siap melayani konsultasi pertanian dan pendaftaran lahan ke Google Sheets. Boleh tahu nama Bapak/Ibu, luas lahan, dan komoditas apa yang sedang ditanam?";

      if (isPriceIntent) {
        replyText = await deps.formatHargaPasarReply(message);
      } else if (isHamaIntent) {
        replyText = `🌱 *Konsultasi Hama & Pupuk siap!* Ceritakan gejala di lahan (misal: daun menguning, wereng, ulat) + komoditas + luas lahan, nanti Kang Tani kasih takaran dan jadwal aplikasi.`;
      } else if (lower.includes("padi") || lower.includes("cabai") || lower.includes("bawang") || lower.includes("jagung")) {
        const crop = lower.includes("cabai")
          ? "Cabai Rawit Merah"
          : lower.includes("bawang")
          ? "Bawang Merah"
          : lower.includes("jagung")
          ? "Jagung"
          : "Padi";
        extracted.komoditas = crop;
        replyText = `Matur nuwun infonya Pak/Bu! Senang mendengar Bapak/Ibu menanam *${crop}*. Berapa luasan lahan yang ditanam saat ini (misal: 1 Ha atau 5.000 m²), dan di desa/kabupaten mana lokasinya?`;
      } else if (lower.includes("ha") || lower.includes("hektar") || lower.includes("m2") || lower.includes("meter")) {
        const num = parseFloat(lower.match(/\d+(\.\d+)?/)?.[0] || "1.0");
        extracted.luasLahan = num;
        extracted.luasLahanFormatted = `${num} Ha (${num * 10000} m²)`;
        extracted.estimasiHasilTon = Number((num * 6.5).toFixed(1));
        replyText = `Data luasan *${extracted.luasLahanFormatted}* sudah Kang Tani catat. Kapan estimasi panennya (misal: November 2026)? Dan atas nama siapa kami catatkan ke Google Sheets?`;
      } else if (lower.includes("nama") || lower.includes("saya pak") || lower.includes("saya bu")) {
        extracted.nama = message.replace(/(halo|nama saya|saya|pak|bu)/gi, "").trim() || "Pak Petani";
        replyText = `Salam kenal *${extracted.nama}*! Data sementara sudah dicatat. Komoditas apa yang ditanam dan berapa luasan lahannya agar dapat kami verifikasi ke Google Sheets?`;
      }

      return res.json({
        reply: replyText,
        extracted,
        isComplete: false,
        quickReplies: [
          "Cek Harga Cabai Hari Ini",
          "Daftarkan Luas Lahan",
          "Konsultasi Hama Tanaman",
          "Buka Database Google Sheets",
        ],
      });
    }

    // Harga pasar live LANGSUNG untuk petani (cermin admin): tanpa ini, query
    // harga jatuh ke LLM (~4-9 dtk) dan rawan diabort forwarder (kasus nyata:
    // "Cek harga pasar" -> 499, balasan WA tidak terkirim sama sekali).
    {
      const lowerFarmerMsgTop = (message || "").toLowerCase();
      const hasHargaWordTopF = /harga|anomali|inflasi/.test(lowerFarmerMsgTop);
      const hasPasarPriceTopF =
        /pasar/.test(lowerFarmerMsgTop) &&
        (/berapa/.test(lowerFarmerMsgTop) || deps.HARGA_ALIAS.some((a) => a.keys.some((k) => deps.hargaKeyHit(lowerFarmerMsgTop, k))));
      if (
        (hasHargaWordTopF || hasPasarPriceTopF) &&
        (!/daftar|tambah|input|catat|simpan|masukkan/.test(lowerFarmerMsgTop) || /daftar harga/.test(lowerFarmerMsgTop)) // P0-2
      ) {
        const liveReplyTopF = await deps.formatHargaPasarReply(message);
        return res.json({
          reply: liveReplyTopF,
          extracted: {},
          isComplete: false,
          isAdminAction: false,
          aiProvider: "rule_based",
          quickReplies: ["Cek Harga Cabai Hari Ini", "Konsultasi Hama Tanaman", "Daftarkan Lahan Saya"],
        });
      }
    }

    let aiResult: { text: string; provider: "9router" | "gemini" | "meta" | "nim"; model: string } | null = null;
    try {
      const regPreF = deps.extractFarmerFromText(message, currentDraft || {});
      if (isDeterministicFarmerData(message, !!regPreF.hasMinimumData)) {
        console.log("[Petani Chat] bypass LLM: data/pendaftaran petani -> deterministik.");
      } else if (!sessAdm && fwdOk && deps.waOutboundConfig().token) {
        // F5: WA berpacu — ack <8 dtk, jawaban asli susulan langsung.
        const memSysF = deps.memoryLineFor(deps.getUser(String(effPhone || senderPhone || "")));
        const p = deps.callUniversalAI(memSysF ? systemInstructions + "\n\n" + memSysF : systemInstructions, message, history, { maxOutputTokens: 550, timeoutMs: deps.ACK_BG_CAP_MS });
        // Deadline ack dari request masuk (lihat cabang admin).
        const ackWaitMs = Math.max(500, deps.ACK_AFTER_MS - (Date.now() - chatT0));
        if (Date.now() - chatT0 > 1500) console.log(`[Ack] pra-race lambat ${Date.now() - chatT0}ms :: ${String(message || "").slice(0, 60)}`);
        const w = await Promise.race([
          p.then(
            (v) => ({ tag: "fast" as const, v }),
            (e) => ({ tag: "err" as const, e }),
          ),
          deps.sleepMs(ackWaitMs).then(() => ({ tag: "ack" as const })),
        ]);
        if (w.tag === "fast") {
          aiResult = w.v;
        } else if (w.tag === "ack") {
          console.log(`[Ack] petani ${maskPhone(effPhone || senderPhone)} >${deps.ACK_AFTER_MS}ms -> ack + susulan`);
          deps.emitCanonicalEvent({ source: "wa-chat", entity: "ack", entityId: `ack-${Date.now().toString(36)}`, action: "ack", actor: effPhone || senderPhone, payload: { kind: "petani" } });
          deps.deliverAckFollowup("petani", String(effPhone || senderPhone || ""), String(message || ""), p);
          return res.json({
            reply: deps.ACK_TEXT,
            quickReplies: ["Cek Harga Pasar", "Bantuan"],
            extracted: currentDraft || {},
            isComplete: true,
            isAdminAction: false,
            aiProvider: "ack_pending",
            ackPending: true,
          } as any);
        } else {
          throw w.e;
        }
      } else {
        aiResult = await deps.callUniversalAI(
          systemInstructions,
          message,
          history,
          { signal: clientAbortController.signal, maxOutputTokens: 550, timeoutMs: 7000 }
        );
      }
    } catch (error: any) {
      if (isClientAborted || clientAbortController.signal.aborted) {
        console.log("[Petani Chat] AI dibatalkan oleh pengguna (hemat biaya).");
        if (!res.headersSent) {
          return res.status(499).json({ error: "Permintaan dibatalkan oleh pengguna (hemat token)." });
        }
        return;
      }
      console.log("[Chat Info] Universal AI error, serving rule-based fallback reply:", error?.message || "fallback");
    }

    if (aiResult) {
      try {
        const responseText = stripCodeFences(aiResult.text);
        let parsed: any;
        try {
          const jsonMatch = responseText.match(/\{[\s\S]*\}/);
          parsed = JSON.parse(jsonMatch ? jsonMatch[0] : responseText);
        } catch {
          parsed = {
            reply: responseText,
            extracted: {},
            isComplete: false,
            quickReplies: ["Daftarkan Lahan", "Cek Harga Pasar", "Konsultasi Pupuk"],
          };
        }

        // If reply is accidentally stringified JSON, unnest it
        if (typeof parsed.reply === "string" && parsed.reply.trim().startsWith("{")) {
          try {
            const inner = JSON.parse(parsed.reply.trim());
            if (inner.reply) {
              parsed = { ...parsed, ...inner };
            }
          } catch {
            parsed.reply = deps.unwrapNestedReply(parsed.reply);
          }
        }
        if (typeof parsed.reply !== "string" || !parsed.reply.trim()) {
          throw new Error("LLM balasan kosong");
        }

        parsed.aiProvider = aiResult.provider;
        parsed.aiModel = aiResult.model;

        // Merge extracted fields with regex extractor and previous draft
        const reg = deps.extractFarmerFromText(message, currentDraft || {});
        const merged = { ...(currentDraft || {}), ...scrubUnmentionedEstimates(parsed.extracted, message), ...(reg.extracted || {}) };
        parsed.extracted = merged;

        const lowerNonAdmin = (message || "").toLowerCase();
        const isAddRequest = isAddRegex(lowerNonAdmin);

        const check = checkFarmerCompleteness(merged);

        // Only save when ALL required fields are complete!
        // Tolak isComplete palsu: klaim lengkap tanpa satu pun field terisi = abaikan.
        const mergedHasAnyField = !!(merged.nama || merged.noHp || merged.komoditas || merged.luasLahan || merged.alamat || merged.kabupaten);
        // Cermin guard admin: pertanyaan ("manfaat setelah terdaftar?") menyimpan
        // jawaban LLM + draf; templat draf hanya dipaksa bila tak perlu nalar.
        const regHasAnyF = !!reg.hasMinimumData;
        const wantsReasoningF = needsReasoningMsg(message);
        if (((isAddRequest || regHasAnyF) && !wantsReasoningF) || (parsed.isComplete && mergedHasAnyField)) {
          if (check.isComplete) {
            const dupFmLlm = deps.findDuplicateFarmerByPhone(merged, undefined, effPhone);
            if (dupFmLlm) {
              parsed.reply = formatDuplicateAskPrompt(dupFmLlm, merged);
              parsed.quickReplies = ["Ya, update", "Tidak"];
              parsed.extracted = { ...merged, _pendingUpdate: dupFmLlm.id };
              parsed.isComplete = false;
              delete parsed.savedRecord;
            } else {
              const newRecord = deps.saveFarmerRecord(merged, undefined, effPhone);
              parsed.savedRecord = newRecord;
              parsed.extracted = newRecord;
              parsed.isComplete = true;
              parsed.reply = formatSuccessFarmerRegistration(newRecord);
            }
          } else {
            // INCOMPLETE DATA: DO NOT save to database yet! Prompt user to complete the missing fields.
            const incomplete = formatIncompleteFarmerPrompt(merged, undefined, false);
            parsed.reply = incomplete.reply;
            parsed.quickReplies = incomplete.quickReplies;
            parsed.extracted = merged;
            parsed.isComplete = false;
            delete parsed.savedRecord;
          }
        }

        // Cache non-mutating response for future query reuse (Pillar 3)
        if (isCacheable && parsed?.reply && !parsed?.isComplete && !parsed?.savedRecord && isCacheWorthyReply(parsed.reply)) {
          deps.aiCache.set(cacheKey, {
            reply: parsed.reply,
            quickReplies: parsed.quickReplies,
            isAdminAction: false,
            timestamp: Date.now(),
            dataVersion: deps.getDataVersion(),
            provider: "cache",
          });
        }

        return res.json(parsed);
      } catch (err: any) {
        console.log("[Chat Info] Error processing AI response, falling back to rule-based:", err?.message);
      }
    }

    // Rule-based fallback response
    console.log("[Chat Info] Serving rule-based fallback reply");
    const lower = (message || "").toLowerCase();
    const regexAdd = isAddRegex(lower);
    // Lazy decision: hanya fetch saat regex miss.
    let decisionFb: { intent: string; confidence: number } | null = null;
    if (!regexAdd) decisionFb = await chatDecision();
    const isAddRequest = regexAdd || (decisionFb?.intent === "daftar_lahan" && (decisionFb?.confidence || 0) >= 0.5);
    const isPriceFb =
      lower.includes("harga") ||
      lower.includes("pasar") ||
      (decisionFb?.intent === "cek_harga" && (decisionFb?.confidence || 0) >= 0.5);

    const reg = deps.extractFarmerFromText(message, currentDraft || {});
    const extracted: Partial<FarmerRecord> = { ...(currentDraft || {}), ...reg.extracted };
    const check = checkFarmerCompleteness(extracted);

    // Guard nalar + data-segar: sapaan/pertanyaan ("tolong bantu saya") tidak
    // dipaksa jadi templat draf; kelanjutan berdata ("2 hektar") tetap lolos
    // karena regFresh-nya berisi — bukan karena warisan draf.
    const regFreshFb = deps.extractFarmerFromText(message, {});
    if ((isAddRequest || regFreshFb.hasMinimumData) && !needsReasoningMsg(message)) {
      if (check.isComplete) {
        const dupFmFb = deps.findDuplicateFarmerByPhone(extracted, undefined, effPhone);
        if (dupFmFb) {
          return res.json({
            reply: formatDuplicateAskPrompt(dupFmFb, extracted),
            quickReplies: ["Ya, update", "Tidak"],
            extracted: { ...extracted, _pendingUpdate: dupFmFb.id }, isComplete: false, isAdminAction: false, aiProvider: "rule_based",
          } as any);
        }
        const newRecord = deps.saveFarmerRecord(extracted, undefined, effPhone);
        return res.json({
          reply: formatSuccessFarmerRegistration(newRecord),
          extracted: newRecord,
          isComplete: true,
          savedRecord: newRecord,
          aiProvider: "rule_based",
          quickReplies: [
            "Cek Harga Cabai Hari Ini",
            "Konsultasi Hama Tanaman",
            "Buka Database Google Sheets",
            "Daftarkan Lahan Lain",
          ],
        });
      } else {
        // INCOMPLETE: DO NOT save to database! Ask for missing fields
        const incomplete = formatIncompleteFarmerPrompt(extracted, undefined, false);
        return res.json({ ...incomplete, aiProvider: "rule_based" });
      }
    }

    // Rule-based fallback response
    let fallbackReply =
      "🌾 *Salam Berkah Petani!* Pesan Bapak/Ibu telah diterima Kang Tani AI. Boleh disampaikan nama lengkap, luas lahan, dan komoditas apa yang sedang ditanam agar kami catat ke Google Sheets?";

    if (isPriceFb) {
      fallbackReply = await deps.formatHargaPasarReply(message);
    } else if (lower.includes("padi") || lower.includes("cabai") || lower.includes("bawang") || lower.includes("jagung")) {
      const crop = lower.includes("cabai")
        ? "Cabai Rawit"
        : lower.includes("bawang")
        ? "Bawang Merah"
        : lower.includes("jagung")
        ? "Jagung Hibrida"
        : "Padi";
      extracted.komoditas = crop;
      fallbackReply = `Matur nuwun infonya Pak/Bu! Senang mendengar Bapak/Ibu menanam *${crop}*. Berapa luasan lahan yang ditanam dan di desa mana lokasinya agar langsung kami sinkronkan ke Google Sheets?`;
    } else if (lower.includes("ha") || lower.includes("hektar") || lower.includes("m2")) {
      const num = parseFloat(lower.match(/\d+(\.\d+)?/)?.[0] || "1.0");
      extracted.luasLahan = num;
      extracted.luasLahanFormatted = `${num} Ha`;
      // ANTI-KARANGAN: tonase tidak dihitung sendiri; tanya user bila perlu.
      fallbackReply = `Data luasan *${num} Hektar* berhasil dicatat. Atas nama Bapak/Ibu siapa pendaftaran lahan ini dicatatkan ke database?`;
    }

    res.json({
      reply: fallbackReply,
      extracted,
      isComplete: false,
      aiProvider: "rule_based",
      quickReplies: [
        "Daftarkan Lahan Baru",
        "Cek Harga Pasar Hari Ini",
        "Buka Database Google Sheets",
      ],
    });
  });
}
