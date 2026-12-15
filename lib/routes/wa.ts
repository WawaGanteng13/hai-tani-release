// F3: route jalur masuk WA + webhook Apps Script/Meta. Pola domain:
// registerXxxRoutes(app, deps) dengan dependensi eksplisit (tanpa akses
// global server.ts).
import crypto from "crypto";
import type {
  AdminUser, CashTransaction, FarmerRecord, StockMutation,
} from "../../src/types";
import { checkFarmerCompleteness } from "../chat/format";
import { readSessionAsync } from "../session";
import {
  clipText, hashPhone, isValidIsoDate, isValidMusim, isValidWaCoords,
  normalizePhone, sanitizeText,
} from "../util";
import { CASH_KATEGORI_KELUAR, CASH_KATEGORI_MASUK, STOCK_SATUAN } from "../data/config";

export interface WaDeps {
  getAdmins: () => AdminUser[];
  findAdmin: (phone?: string) => AdminUser | undefined;
  getFarmers: () => FarmerRecord[];
  getCash: () => CashTransaction[];
  getStock: () => StockMutation[];
  getWebhookLogs: () => any[];
  saveFarmersToDisk: () => void;
  saveCashToDisk: () => void;
  saveStockToDisk: () => void;
  bumpDataVersion: () => void;
  getUser: (phone: string) => any;
  createUser: (phone: string) => any;
  touchUser: (u: any) => void;
  emitCanonicalEvent: (e: any) => void;
  applyWaLocationToFarmer: (senderPhone: string, loc: any, source: string) => any;
  handleFulfilLocation: (sender: string, loc: any, mapsUrl: string, label: string) => Promise<any>;
  handleFulfilFoto: (sender: string, buf: Buffer, mime: string, mediaPath: string, caption: string) => Promise<any>;
  doneReply: (u: any) => string;
  trainingSaveMedia: (kind: "voice" | "image" | "document", buf: Buffer, mime: string) => string;
  trainingLog: (entry: Record<string, unknown>) => void;
  transcribeAudioBuffer: (buf: Buffer, mime: string) => Promise<{ transcription: string; extracted: any }>;
  analyzeImageBuffer: (buf: Buffer, mime: string, caption: string) => Promise<string>;
  parseDocumentBuffer: (buf: Buffer, mime: string, name: string) => Promise<{ text: string; tipe: string }>;
  extractDocEntities: (text: string) => any;
  logDocument: (sender: string, name: string, tipe: string, bytes: number, ent: any, media: string) => any;
  cariReferensiTani: (q: string, n: number) => any[];
  simpanKasusDiagnosa: (k: any) => string;
  extractFarmerFromText: (text: string, draft: any) => { extracted: any };
  saveFarmerRecord: (data: any, a?: any, b?: any, c?: any) => FarmerRecord;
  getGemini: () => unknown;
  synthesizeSpeech: (text: string) => Promise<{ buf: Buffer }>;
  sendWaAudio: (to: string, buf: Buffer, mime: string) => Promise<any>;
  sendWaText: (to: string, body: string) => Promise<any>;
  waNoteInbound: (from: string, recvId: string) => void;
  cashSheetAliases: Set<string>;
  stockSheetAliases: Set<string>;
  // F3: kategori/satuan ERP kini import langsung dari lib/data/config.ts
  pplLine: string;
}

async function waGate(req: any, res: any, next: any, deps: WaDeps): Promise<void> {
  const s = await readSessionAsync(req);
  const adm = s ? deps.getAdmins().find((a) => a.id === s.adminId && a.aktif) : undefined;
  (req as any).sessionAdmin = adm;
  const fs = (process.env.FORWARD_SECRET || "").trim();
  const fwdOk = !!fs && String(req.headers["x-tani-forward-secret"] || "") === fs;
  if (!adm && !fwdOk) {
    res.status(401).json({ error: "Butuh login admin atau forwarder resmi." });
    return;
  }
  next();
}

export function registerWaRoutes(app: any, deps: WaDeps): void {
  app.post("/api/wa-media", (req: any, res: any, next: any) => waGate(req, res, next, deps), async (req: any, res: any) => {
    const t0m = Date.now();
    try {
      const { kind, base64, mimeType, senderPhone, waId, caption, filename } = req.body || {};
      if (kind !== "voice" && kind !== "image" && kind !== "document") {
        return res.status(400).json({ error: "kind harus voice|image|document" });
      }
      if (!base64 || typeof base64 !== "string") {
        return res.status(400).json({ error: "base64 is required" });
      }
      const buf = Buffer.from(base64, "base64");
      if (buf.length === 0 || buf.length > 5 * 1024 * 1024) {
        return res.status(413).json({ error: "ukuran media 1B..5MB" });
      }
      const mediaPath = deps.trainingSaveMedia(kind, buf, mimeType || (kind === "image" ? "image/jpeg" : "audio/ogg"));
      const activeAdmin = deps.findAdmin(senderPhone);
      const farmerHit = deps.getFarmers().find((f) => normalizePhone(f.noHp) === normalizePhone(senderPhone));
      const mBase = {
        kind, channel: "wa",
        role: activeAdmin ? "admin" : (farmerHit ? "petani" : "tamu"),
        phoneHash: hashPhone(senderPhone),
        mime: String(mimeType || ""), bytes: buf.length, media: mediaPath,
        waId: String(waId || ""),
      };
      if (kind === "voice") {
        let tr: { transcription: string; extracted: any };
        try {
          tr = await deps.transcribeAudioBuffer(buf, mimeType || "audio/ogg");
        } catch (err: any) {
          deps.trainingLog({ ...mBase, transcript: "", ok: false, error: clipText(err?.message || "gagal", 200), ms: Date.now() - t0m });
          return res.json({
            ok: false, kind, transcription: "", savedMedia: mediaPath,
            reply: "🎙️ Voice note tersimpan. Transkripsi otomatis belum tersedia saat ini — silakan ketik pesan teks.",
            aiProvider: "rule_based", ms: Date.now() - t0m,
          });
        }
        const transcript = (tr.transcription || "").trim();
        if (!transcript) {
          deps.trainingLog({
            ...mBase, transcript: "",
            extractedKeys: Object.keys(tr.extracted || {}), ok: false, error: "transkripsi kosong", ms: Date.now() - t0m,
          });
          return res.json({
            ok: false, kind, transcription: "", savedMedia: mediaPath,
            reply: "🎙️ Voice note diterima tapi tidak terdengar jelas. Coba kirim ulang dengan suara lebih jelas, atau ketik pesan teks.",
            aiProvider: "rule_based", ms: Date.now() - t0m,
          });
        }
        deps.trainingLog({
          ...mBase, transcript: clipText(transcript),
          extractedKeys: Object.keys(tr.extracted || {}), ok: true, ms: Date.now() - t0m,
        });
        // Teruskan transkrip ke mesin chat via self-call (jawab seperti pesan teks).
        try {
          const port = String(process.env.PORT || "3000");
          const fs = (process.env.FORWARD_SECRET || "").trim();
          const cr = await fetch(`http://127.0.0.1:${port}/api/chat`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-tani-forward-secret": fs },
            body: JSON.stringify({ message: transcript.slice(0, 1000), senderPhone }),
            signal: AbortSignal.timeout(7000),
          });
          const cj: any = await cr.json().catch(() => null);
          const reply = String(cj?.reply || "").trim();
          if (reply) {
            // P-vn: VN dibalas VN — TTS + kirim asinkron dari backend (di luar
            // budget forwarder); forwarder melewati teks bila voiceReply async.
            // Balasan panjang (>600 char) tetap teks via forwarder seperti dulu.
            if (process.env.DISABLE_VOICE_REPLY !== "1" && reply.length <= 600 && deps.getGemini()) {
              const vnTo = String(senderPhone || "");
              const vnSay = reply;
              const vnBase = { ...mBase };
              (async () => {
                const t0vn = Date.now();
                try {
                  const { buf } = await deps.synthesizeSpeech(vnSay);
                  const s = await deps.sendWaAudio(vnTo, buf, "audio/ogg");
                  if (!s.ok) throw new Error(s.error || "kirim gagal");
                  deps.trainingLog({ ...vnBase, transcript: `VN terkirim (${buf.length}B)`, ok: true, ms: Date.now() - t0vn });
                } catch (err: any) {
                  console.error("[VN] fallback teks:", err?.message || err);
                  try { await deps.sendWaText(vnTo, vnSay); } catch {}
                  deps.trainingLog({ ...vnBase, transcript: "", ok: false, error: clipText("VN gagal: " + (err?.message || "gagal"), 200), ms: Date.now() - t0vn });
                }
              })().catch(() => {});
              return res.json({
                ok: true, kind, transcription: transcript, savedMedia: mediaPath,
                reply, voiceReply: "async", aiProvider: String(cj.aiProvider || "rule_based"), ms: Date.now() - t0m,
              });
            }
            return res.json({
              ok: true, kind, transcription: transcript, savedMedia: mediaPath,
              reply, aiProvider: String(cj.aiProvider || "rule_based"), ms: Date.now() - t0m,
            });
          }
          throw new Error("chat kosong");
        } catch {
          return res.json({
            ok: true, kind, transcription: transcript, savedMedia: mediaPath,
            reply: `🎙️ Transkrip: "${transcript.slice(0, 500)}"\n\nMaaf, layanan jawab sedang sibuk — coba kirim ulang sebagai teks.`,
            aiProvider: "rule_based", ms: Date.now() - t0m,
          });
        }
      }
      // F8: kind === "document" (nota/katalog/laporan PDF/DOCX/XLSX/CSV/TXT).
      if (kind === "document") {
        const namaFile = String(filename || "dokumen");
        let parsed: { text: string; tipe: string };
        try {
          parsed = await deps.parseDocumentBuffer(buf, String(mimeType || ""), namaFile);
        } catch (err: any) {
          const msg = String(err?.message || "");
          deps.trainingLog({ ...mBase, filename: namaFile.slice(0, 200), ok: false, error: clipText(msg || "gagal", 200), ms: Date.now() - t0m });
          return res.json({
            ok: false, kind, savedMedia: mediaPath,
            reply: /belum didukung/.test(msg)
              ? `📄 File *${namaFile.slice(0, 60)}* tersimpan, tapi formatnya belum saya dukung. Kirim sebagai PDF, DOCX, XLSX, CSV, atau TXT ya.`
              : `📄 File *${namaFile.slice(0, 60)}* tersimpan tapi tidak bisa dibaca (mungkin rusak/terproteksi). Coba kirim ulang.`,
            aiProvider: "rule_based", ms: Date.now() - t0m,
          });
        }
        const teks = (parsed.text || "").trim().slice(0, 50000);
        if (!teks) {
          deps.trainingLog({ ...mBase, filename: namaFile.slice(0, 200), tipe: parsed.tipe, ok: false, error: "teks kosong", ms: Date.now() - t0m });
          return res.json({
            ok: false, kind, savedMedia: mediaPath,
            reply: `📄 File *${namaFile.slice(0, 60)}* terbaca tapi kosong (mungkin hasil pindaian/foto). Coba kirim sebagai foto agar saya analisis visual.`,
            aiProvider: "rule_based", ms: Date.now() - t0m,
          });
        }
        const ent = deps.extractDocEntities(teks);
        const rec = deps.logDocument(String(senderPhone || ""), namaFile, parsed.tipe, buf.length, ent, mediaPath);
        deps.trainingLog({ ...mBase, filename: namaFile.slice(0, 200), tipe: parsed.tipe, docId: rec.id, entities: rec.ringkasan.slice(0, 500), ok: true, ms: Date.now() - t0m });
        const kb = buf.length >= 1024 ? `${(buf.length / 1024).toFixed(1)} KB` : `${buf.length} B`;
        const baris = [
          `📄 *Dokumen diterima:* ${namaFile.slice(0, 60)} (${parsed.tipe.toUpperCase()}, ${kb})`,
          ent.komoditas.length ? `• Komoditas: ${ent.komoditas.slice(0, 8).join(", ")}` : "",
          ent.harga.length ? `• Harga disebut: ${ent.harga.slice(0, 5).join(" • ")}` : "",
          ent.saprodi.length ? `• Saprodi/alat: ${ent.saprodi.slice(0, 8).join(", ")}` : "",
          ent.komoditas.length || ent.harga.length || ent.saprodi.length
            ? `Tersimpan sebagai \`${rec.id}\`. Mau saya carikan harga pasar atau buyer untuk komoditas ini?`
            : `Tidak menemukan info komoditas/harga di dalamnya, tapi tersimpan sebagai \`${rec.id}\`.`,
        ].filter(Boolean).join("\n");
        return res.json({
          ok: true, kind, docId: rec.id, tipe: parsed.tipe, entities: ent,
          savedMedia: mediaPath, reply: baris, aiProvider: "rule_based", ms: Date.now() - t0m,
        });
      }
      // kind === "image"
      // Fulfil dulu: foto seller untuk DEAL aktif -> dinilai, bukan diagnosa.
      const fulfilFotoReply = await deps.handleFulfilFoto(String(senderPhone || ""), buf, String(mimeType || "image/jpeg"), mediaPath, String(caption || "")).catch(() => null);
      if (fulfilFotoReply) {
        deps.trainingLog({ ...mBase, caption: String(caption || "").slice(0, 500), analysis: clipText(fulfilFotoReply), ok: true, ms: Date.now() - t0m });
        return res.json({ ok: true, kind, savedMedia: mediaPath, reply: fulfilFotoReply, aiProvider: "rule_based", ms: Date.now() - t0m });
      }
      let analysis = "";
      try {
        analysis = await deps.analyzeImageBuffer(buf, mimeType || "image/jpeg", String(caption || ""));
      } catch (err: any) {
        deps.trainingLog({ ...mBase, caption: String(caption || "").slice(0, 500), analysis: "", ok: false, error: clipText(err?.message || "gagal", 200), ms: Date.now() - t0m });
        return res.json({
          ok: false, kind, analysis: "", savedMedia: mediaPath,
          reply: "🖼️ Foto tersimpan. Analisis gambar belum tersedia saat ini — coba kirim ulang nanti.",
          aiProvider: "rule_based", ms: Date.now() - t0m,
        });
      }
      if (!analysis.trim()) analysis = "🖼️ Foto diterima tapi belum bisa dianalisis. Coba kirim foto yang lebih jelas.";
      // P-nota: foto dokumen (nota/struk) bukan kasus diagnosa hama — tanpa
      // embel-embel referensi gejala & tanpa simpan kasus DG.
      const docPhoto = /nota|struk|kwitansi|receipt|faktur|dokumen|tulisan tangan|screenshot|tangkapan layar/i.test(`${analysis} ${String(caption || "")}`);
      if (!docPhoto) {
        // Langkah 2-3 loop agenik: padanan referensi + simpan kasus (bukan one-shot).
        const diagHits = deps.cariReferensiTani(`${analysis} ${String(caption || "")}`, 1);
        const diagText = diagHits.length > 0
          ? `\n\n🔎 *Padanan referensi:* [${diagHits[0].id}] *${diagHits[0].judul}* — ${String(diagHits[0].isi).split(". ")[0]}.\n(Sumber: ${diagHits[0].sumber})\n${deps.pplLine}`
          : `\n\n❓ Belum ada padanan pasti di tabel referensi. Gejalanya di daun tua atau pucuk, dan sejak kapan muncul? Balas detailnya, saya cocokkan lagi.`;
        const diagId = deps.simpanKasusDiagnosa({
          farmerId: (typeof farmerHit !== "undefined" && farmerHit ? (farmerHit as any).id : "") || "",
          senderHash: hashPhone(String(senderPhone || "")),
          mediaPath, ringkasan: clipText(analysis, 500),
          matchIds: diagHits.map((d) => d.id),
          status: diagHits.length > 0 ? "cocok-referensi" : "butuh-info",
        });
        analysis = `${analysis}${diagText}${diagId ? `\n\n🗂️ Kasus tercatat sebagai \`${diagId}\`.` : ""}`;
      }
      // P-koreksi: ingat analisis ini agar koreksi susulan punya konteks.
      try {
        const uPh = String(senderPhone || "");
        const u0 = deps.getUser(uPh) || (normalizePhone(uPh) ? deps.createUser(uPh) : undefined);
        if (u0) {
          u0.lastPhoto = { analysis: clipText(analysis, 1500), caption: String(caption || "").slice(0, 200), ts: Date.now() };
          deps.touchUser(u0);
        }
      } catch {}
      deps.trainingLog({ ...mBase, caption: String(caption || "").slice(0, 500), analysis: clipText(analysis), ok: true, ms: Date.now() - t0m });
      return res.json({
        ok: true, kind, analysis, savedMedia: mediaPath,
        reply: analysis, aiProvider: "gemini", ms: Date.now() - t0m,
      });
    } catch (err: any) {
      console.error("[WA Media Error]", err?.message || err);
      return res.status(500).json({ error: "Gagal memproses media: " + (err?.message || "Internal error") });
    }
  });
  app.post("/api/wa-location", (req: any, res: any, next: any) => waGate(req, res, next, deps), async (req: any, res: any) => {
    const t0l = Date.now();
    try {
      const { latitude, longitude, name, address, senderPhone, waId } = req.body || {};
      if (!senderPhone || typeof senderPhone !== "string") {
        return res.status(400).json({ error: "senderPhone is required" });
      }
      if (!isValidWaCoords(latitude, longitude)) {
        return res.status(400).json({ error: "latitude -90..90, longitude -180..180, keduanya wajib angka valid" });
      }
      const loc = {
        latitude: Number(latitude),
        longitude: Number(longitude),
        name: sanitizeText(name, 200),
        address: sanitizeText(address, 500),
      };
      const r = deps.applyWaLocationToFarmer(senderPhone, loc, "wa-location");
      // F1: ShareLoc melengkapi onboarding (LOC_ASK -> DONE; pre-consent: simpan saja).
      let locJustDone = false;
      if (!deps.findAdmin(senderPhone)) {
        let u = deps.getUser(senderPhone);
        if (!u) u = deps.createUser(senderPhone);
        u.locLat = Number(loc.latitude.toFixed(6));
        u.locLng = Number(loc.longitude.toFixed(6));
        if (r.label) u.locLabel = r.label;
        u.locMapsUrl = r.mapsUrl;
        u.locAt = new Date().toISOString();
        u.locWeak = r.weak;
        if (u.onboardingState === "LOC_ASK") {
          u.onboardingState = "DONE";
          locJustDone = true;
          deps.emitCanonicalEvent({
            source: "wa-location", entity: "user", entityId: `user-${hashPhone(u.phone).slice(0, 12)}`,
            action: "onboarded", actor: senderPhone, payload: { role: u.role || "PETANI" },
          });
        }
        deps.touchUser(u);
      }
      const activeAdmin = deps.findAdmin(senderPhone);
      const farmerHit = deps.getFarmers().find((f) => normalizePhone(f.noHp) === normalizePhone(senderPhone));
      deps.trainingLog({
        kind: "location", channel: "wa",
        role: activeAdmin ? "admin" : (farmerHit ? "petani" : "tamu"),
        phoneHash: hashPhone(senderPhone),
        lat: Number(loc.latitude.toFixed(6)), lng: Number(loc.longitude.toFixed(6)),
        label: r.label || undefined, mapsUrl: r.mapsUrl, weak: r.weak,
        farmerId: r.farmerId || undefined, waId: String(waId || ""),
        ok: true, ms: Date.now() - t0l,
      });
      const weakNote = r.weak
        ? `\n\n⚠️ Titik terlihat di luar Indonesia — bila kurang tepat, balas dengan nama desa/kabupaten yang benar.`
        : "";
      // Fulfil: ShareLoc buyer mengisi alamat / seller meneruskan titik.
      const fulfilLocReply = await deps.handleFulfilLocation(String(senderPhone || ""), loc, r.mapsUrl, r.label || "").catch(() => null);
      let reply = fulfilLocReply || (r.updated
        ? `📍 *Lokasi diterima!* Koordinat lahan Anda kami perbarui ke ${r.mapsUrl}${r.label ? `\n📌 ${r.label}` : ""}${weakNote}\n\nKetik *bantuan* untuk lanjut.`
        : `📍 *Lokasi diterima!* Titik ${r.mapsUrl} tersimpan.${r.label ? `\n📌 ${r.label}` : ""}${weakNote}\n\nUntuk melengkapi pendaftaran, balas dengan: nama, komoditas, luas lahan, dan desa/kabupaten.`);
      if (locJustDone) {
        const du = deps.getUser(senderPhone);
        if (du) reply = `📍 *Lokasi diterima!* ${r.mapsUrl}${weakNote}\n\n${deps.doneReply(du)}`;
      }
      return res.json({
        ok: true, kind: "location", reply, aiProvider: "rule_based",
        mapsUrl: r.mapsUrl, latitude: Number(loc.latitude.toFixed(6)), longitude: Number(loc.longitude.toFixed(6)),
        weak: r.weak, farmerId: r.farmerId || null, ms: Date.now() - t0l,
      });
    } catch (err: any) {
      console.error("[WA Location Error]", err?.message || err);
      return res.status(500).json({ error: "Gagal memproses lokasi: " + (err?.message || "Internal error") });
    }
  });
  app.post("/api/webhook", (req: any, res: any) => {
    try {
      // Kunci jembatan Apps Script: bila APPS_SCRIPT_SECRET di-set, tolak
      // pemanggil tanpa secret agar sheet_edit tak bisa dipalsukan dari internet.
      const bridgeSecret = (process.env.APPS_SCRIPT_SECRET || "").trim();
      if (bridgeSecret) {
        const got = String(req.headers["x-apps-script-secret"] || (req.body || {}).appsScriptSecret || "");
        if (got !== bridgeSecret) {
          return res.status(403).json({ error: "Jembatan Apps Script butuh secret yang sah." });
        }
      }
      const payload = req.body || {};
      const timestamp = new Date().toISOString().replace("T", " ").substring(0, 19);

      // 1. Handling Google Apps Script onEdit Event
      if (payload.event === "sheet_edit") {
        const { row, col, value, sheetName } = payload;
        let detail = `Edit di ${sheetName || "Sheet1"} baris #${row}, kolom #${col}: "${value}"`;
        const sheetKey = String(sheetName || "").toLowerCase().trim();
        const isCashSheet = deps.cashSheetAliases.has(sheetKey);
        const isStockSheet = deps.stockSheetAliases.has(sheetKey);

        if (!isCashSheet && !isStockSheet && row >= 2 && row - 2 < deps.getFarmers().length) {
          const idx = row - 2;
          const farmer = deps.getFarmers()[idx];

          // Map column:
          // 3: Nama, 4: NoHp, 5: Alamat, 6: Kabupaten, 7: LuasLahan, 8: Komoditas, 9: Varietas, 10: EstimasiPanen, 11: EstimasiHasilTon, 12: StatusVerifikasi, 13: CatatanAI
          if (col === 3 && value) farmer.nama = String(value);
          else if (col === 4 && value) farmer.noHp = String(value);
          else if (col === 5 && value) farmer.alamat = String(value);
          else if (col === 6 && value) farmer.kabupaten = String(value);
          else if (col === 7 && value) {
            const num = parseFloat(value) || farmer.luasLahan;
            farmer.luasLahan = num;
            farmer.luasLahanFormatted = `${num} Ha`;
          } else if (col === 8 && value) farmer.komoditas = String(value);
          else if (col === 9 && value) farmer.varietas = String(value);
          else if (col === 10 && value) farmer.estimasiPanen = String(value);
          else if (col === 11 && value) farmer.estimasiHasilTon = parseFloat(value) || farmer.estimasiHasilTon;
          else if (col === 12 && value) {
            const str = String(value).trim().toLowerCase();
            if (str.includes("terverifikasi")) farmer.statusVerifikasi = "Terverifikasi";
            else if (str.includes("klarifikasi")) farmer.statusVerifikasi = "Perlu Klarifikasi";
            else farmer.statusVerifikasi = "Menunggu Verifikasi";
          }
          else if (col === 13 && value) farmer.catatanAI = String(value);

          deps.saveFarmersToDisk();
          detail += ` → Data petani ${farmer.nama} (${farmer.id}) berhasil diperbarui & disimpan ke disk`;
        }

        // Lembar 3 (kas tani). Kolom (1-based, selaras ekspor CSV):
        // 3: Tanggal, 4: Jenis, 5: Kategori, 6: Jumlah (Rp), 7: Komoditas, 8: Musim Tanam, 9: Catatan
        if (isCashSheet && row >= 2 && row - 2 < deps.getCash().length) {
          const rec = deps.getCash()[row - 2];
          const v = value === undefined || value === null ? "" : String(value);
          if (col === 3 && v && isValidIsoDate(v)) rec.tanggal = v;
          else if (col === 4 && (v.toUpperCase() === "MASUK" || v.toUpperCase() === "KELUAR")) {
            rec.jenis = v.toUpperCase() as CashTransaction["jenis"];
          } else if (col === 5 && v) {
            const allowed = rec.jenis === "MASUK" ? CASH_KATEGORI_MASUK : CASH_KATEGORI_KELUAR;
            if (allowed.includes(v)) rec.kategori = v;
          } else if (col === 6 && v) {
            const n = Number(v);
            if (Number.isInteger(n) && n > 0) rec.jumlahRp = n;
          } else if (col === 7) rec.komoditas = v ? sanitizeText(v, 60) : undefined;
          else if (col === 8 && (v === "" || isValidMusim(v))) rec.musimTanam = v || undefined;
          else if (col === 9) rec.catatan = v ? sanitizeText(v, 500) : undefined;
          deps.saveCashToDisk();
          deps.bumpDataVersion();
          detail += ` → Kas ${rec.id} (${rec.jenis} ${rec.jumlahRp}) diperbarui & disimpan ke disk`;
        }

        // Lembar 4 (stok kios). Kolom (1-based, selaras ekspor CSV):
        // 3: Produk, 4: Satuan, 5: Arah, 6: Qty, 7: Harga Satuan (Rp), 8: Tanggal, 9: Keterangan
        if (isStockSheet && row >= 2 && row - 2 < deps.getStock().length) {
          const rec = deps.getStock()[row - 2];
          const v = value === undefined || value === null ? "" : String(value);
          if (col === 3 && v) rec.produk = sanitizeText(v, 80);
          else if (col === 4 && v && STOCK_SATUAN.includes(v)) rec.satuan = v;
          else if (col === 5 && ["MASUK", "KELUAR", "PENYESUAIAN"].includes(v.toUpperCase())) {
            rec.arah = v.toUpperCase() as StockMutation["arah"];
          } else if (col === 6 && v) {
            const n = Number(v);
            if (Number.isFinite(n) && n > 0) rec.qty = n;
          } else if (col === 7 && v !== "") {
            const n = Math.floor(Number(v) || 0);
            if (n >= 0) (rec as any).hargaSatuanRp = n;
          } else if (col === 8 && v && isValidIsoDate(v)) rec.tanggal = v;
          else if (col === 9) (rec as any).keterangan = v ? sanitizeText(v, 300) : undefined;
          deps.saveStockToDisk();
          deps.bumpDataVersion();
          detail += ` → Stok ${rec.id} (${rec.produk} ${rec.qty}${rec.satuan}) diperbarui & disimpan ke disk`;
        }

        const logItem = {
          id: `wh-${Date.now()}`,
          timestamp,
          event: "sheet_edit",
          detail,
          status: "SUCCESS",
        };
        deps.getWebhookLogs().unshift(logItem);
        if (deps.getWebhookLogs().length > 50) deps.getWebhookLogs().pop();

        return res.json({
          success: true,
          message: "Sinkronisasi perubahan Google Sheets berhasil dicatat.",
          log: logItem,
        });
      }

      // 2. Generic or Manual Webhook Payload
      const logItem = {
        id: `wh-${Date.now()}`,
        timestamp,
        event: payload.event || "generic_payload",
        detail: typeof payload === "string" ? payload.substring(0, 120) : JSON.stringify(payload).substring(0, 120),
        status: "RECEIVED",
      };
      deps.getWebhookLogs().unshift(logItem);
      if (deps.getWebhookLogs().length > 50) deps.getWebhookLogs().pop();

      res.json({ success: true, message: "Webhook payload diterima", log: logItem });
    } catch (err: any) {
      console.error("[Webhook Error]", err);
      res.status(500).json({ error: "Gagal memproses webhook: " + err.message });
    }
  });
  // Webhook WhatsApp Verification (Meta Cloud API Standard)
  app.get("/api/webhook/whatsapp", (req: any, res: any) => {
    const mode = req.query["hub.mode"];
    const token = req.query["hub.verify_token"];
    const challenge = req.query["hub.challenge"];

    const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN || "tani_ai_webhook_verify_token";

    if (mode === "subscribe" && token === verifyToken) {
      console.log("WhatsApp Webhook verified successfully.");
      return res.status(200).type("text/plain").send(String(challenge ?? ""));
    }
    return res.status(403).send("Verification token mismatch");
  });

  // Webhook WhatsApp Message Receiver (Meta Cloud API)
  // Jika FORWARD_SECRET di-set, hanya forwarder resmi (header x-tani-forward-secret)
  // yang boleh POST — menutup injeksi petani palsu dari internet.
  app.post("/api/webhook/whatsapp", async (req: any, res: any) => {
    try {
      const forwardSecret = (process.env.FORWARD_SECRET || "").trim();
      if (forwardSecret) {
        const got = String(req.headers["x-tani-forward-secret"] || "");
        if (got !== forwardSecret) {
          return res.status(403).json({ error: "Webhook hanya menerima penerusan resmi." });
        }
      }
      const appSecret = (process.env.WHATSAPP_APP_SECRET || "").trim();
      const sig = String(req.headers["x-hub-signature-256"] || "");
      const remoteOk = !!forwardSecret && String(req.headers["x-tani-forward-secret"] || "") === forwardSecret;
      if (appSecret && !remoteOk) {
        try {
          const raw: Buffer | undefined = (req as any).rawBody;
          if (!raw || !raw.length) {
            return res.status(403).json({ error: "Verifikasi webhook gagal." });
          }
          const m = /^sha256=([a-f0-9]{64})$/i.exec(sig);
          if (!m) {
            return res.status(403).json({ error: "Tanda tangan webhook tidak valid." });
          }
          const expectedHex = crypto.createHmac("sha256", appSecret).update(raw).digest("hex");
          const a = Buffer.from(m[1].toLowerCase(), "hex");
          const b = Buffer.from(expectedHex, "hex");
          if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
            return res.status(403).json({ error: "Tanda tangan webhook tidak valid." });
          }
        } catch {
          return res.status(403).json({ error: "Verifikasi webhook gagal." });
        }
      } else if (!forwardSecret && !appSecret) {
        console.warn("[WA] webhook tanpa signature/secret — mode kompatibilitas prod (set FORWARD_SECRET/WHATSAPP_APP_SECRET untuk menutup).");
      }
      const body = req.body || {};
      const entry = body?.entry?.[0]?.changes?.[0]?.value;
      const msg = entry?.messages?.[0];
      const text = msg?.text?.body || msg?.button?.text || "";
      const from = msg?.from || "";
      // Router multi-nomor: ingat nomor WA mana yang menerima chat ini (sticky per user).
      try {
        const recvId: string = String(entry?.metadata?.phone_number_id || "");
        if (from && recvId) deps.waNoteInbound(String(from), recvId);
      } catch { /* sticky best-effort */ }
      // ShareLoc Meta: msg.type === "location" -> msg.location.{latitude,longitude,name,address}.
      const waLoc = msg?.type === "location" && msg?.location ? msg.location : null;
      const waLocValid = !!(waLoc && isValidWaCoords(waLoc.latitude, waLoc.longitude));
      if (msg && waLocValid) {
        const locDetail = `${Number(waLoc.latitude).toFixed(6)},${Number(waLoc.longitude).toFixed(6)}`
          + [waLoc.name, waLoc.address].filter((s: any) => String(s || "").trim()).map((s: any) => ` — ${String(s).slice(0, 100)}`).join("");
        deps.getWebhookLogs().unshift({
          id: `wa-loc-${msg.id || Date.now()}`,
          timestamp: new Date(Number(msg.timestamp || Date.now() / 1) * (msg.timestamp ? 1000 : 1)).toISOString(),
          event: `WA lokasi dari ${from}`,
          detail: locDetail.slice(0, 300),
          status: "RECEIVED",
        });
        if (deps.getWebhookLogs().length > 50) deps.getWebhookLogs().pop();
      }
      // Pesan masuk juga dicatat agar terlihat di GET /api/webhook/logs.
      if (msg && (text || from)) {
        deps.getWebhookLogs().unshift({
          id: `wa-in-${msg.id || Date.now()}`,
          timestamp: new Date(Number(msg.timestamp || Date.now() / 1) * (msg.timestamp ? 1000 : 1)).toISOString(),
          event: `WA masuk dari ${from}`,
          detail: (text || "(tanpa teks)").slice(0, 300),
          status: "RECEIVED",
        });
        if (deps.getWebhookLogs().length > 50) deps.getWebhookLogs().pop();
      }
      // Tanda terima Meta (sent/delivered/read/failed) — satu-satunya bukti
      // status kirim; bisa dibaca via GET /api/webhook/logs.
      const statuses = entry?.statuses || [];
      for (const st of statuses) {
        deps.getWebhookLogs().unshift({
          id: `wa-status-${st.id || Date.now()}`,
          timestamp: new Date(Number(st.timestamp || Date.now() / 1) * (st.timestamp ? 1000 : 1)).toISOString(),
          event: `WA ${st.status || "?"} -> ${st.recipient_id || "?"}`,
          detail: JSON.stringify(st).slice(0, 800),
          status: String(st.status || "unknown").toUpperCase(),
        });
        if (deps.getWebhookLogs().length > 50) deps.getWebhookLogs().pop();
        console.log(`[WA status] ${st.status} id=${st.id} to=${st.recipient_id} ${st.errors ? JSON.stringify(st.errors) : ""}`);
      }
      if (waLocValid) {
        // Idempoten dengan /api/wa-location (forwarder): tulis koordinat yang sama.
        const r = deps.applyWaLocationToFarmer(from, {
          latitude: Number(waLoc.latitude),
          longitude: Number(waLoc.longitude),
          name: sanitizeText(waLoc.name, 200),
          address: sanitizeText(waLoc.address, 500),
        }, "wa-webhook");
        console.log(`[WA] lokasi tersimpan dari ${from} -> ${r.mapsUrl}${r.farmerId ? ` (${r.farmerId})` : " (draf)"}`);
      }
      if (text) {
        const clean = sanitizeText(text, 2000);
        const { extracted } = deps.extractFarmerFromText(clean, {});
        const check = checkFarmerCompleteness({ ...extracted, noHp: from || extracted.noHp });
        if (check.isComplete) {
          const saved = deps.saveFarmerRecord({ ...extracted, noHp: from || extracted.noHp }, undefined, from, "wa-webhook");
          console.log(`[WA] petani tersimpan ${saved.id} dari ${from}`);
        } else {
          console.log(`[WA] draf masuk dari ${from}: ${check.missingFields.join(", ")}`);
        }
      } else if (!waLocValid) {
        console.log("Incoming WhatsApp Webhook event:", JSON.stringify(body).slice(0, 500));
      }
      res.status(200).send("EVENT_RECEIVED");
    } catch (err) {
      console.error("Webhook processing error:", err);
      res.status(500).send("INTERNAL_ERROR");
    }
  });
}
