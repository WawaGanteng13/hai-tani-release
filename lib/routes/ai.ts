// F3: route AI (status, metrik, rekomendasi strategis, transkrip suara).
// Pola domain: registerXxxRoutes(app, deps) dengan dependensi eksplisit
// (tanpa akses global server.ts). State AI mutable diakses via aiState.
import type { AdminUser, FarmerRecord, MarketCommodity, StrategicRecommendation } from "../../src/types";
import { INITIAL_STRATEGIC_RECOMMENDATION } from "../../src/data/mockData";
import { checkFarmerCompleteness } from "../chat/format";
import { readSessionAsync, requireSession } from "../session";
import { clipText, hashPhone, normalizePhone } from "../util";

export interface AiRecState {
  latest: StrategicRecommendation;
  hash: string;
  at: number;
}

export interface AiDeps {
  getFarmers: () => FarmerRecord[];
  getCommodities: () => MarketCommodity[];
  getAdmins: () => AdminUser[];
  findAdmin: (phone?: string) => AdminUser | undefined;
  getGemini: () => any;
  getNineRouterConfig: () => { isConfigured: boolean; model: string };
  getMetaModelConfig: () => { isConfigured: boolean; model: string };
  callUniversalAI: (system: string, prompt: string, images?: any, opts?: any) => Promise<{ text: string; model?: string }>;
  callGeminiGenerate: (ai: any, prompt: string, opts?: any) => Promise<{ model: string }>;
  sendWaText: (to: string, body: string) => Promise<any>;
  trainingSaveMedia: (kind: "voice" | "image" | "document", buf: Buffer, mime: string) => string;
  trainingLog: (entry: Record<string, unknown>) => void;
  transcribeAudioBuffer: (buf: Buffer, mime: string) => Promise<{ transcription: string; extracted: any }>;
  getRec: () => AiRecState;
  setRec: (latest: StrategicRecommendation, hash: string) => void;
  bumpCacheHit: (tokensSaved: number) => void;
  getMetrics: () => { hits: number; saved: number; cacheSize: number; dataVersion: number };
}

export function registerAiRoutes(app: any, deps: AiDeps): void {
  app.get("/api/ai-status", async (req: any, res: any) => {
    const mon = (process.env.MONITOR_SECRET || "").trim();
    if (!mon || String(req.headers["x-tani-monitor-secret"] || "") !== mon) {
      return res.status(401).json({ error: "Butuh monitor secret." });
    }
    const ai = deps.getGemini();
    let probe: { ok: boolean; model?: string; error?: string } = { ok: false, error: "tanpa kunci" };
    if (ai) {
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 20000);
      try {
        const g = await deps.callGeminiGenerate(ai, "jawab persis: OK", { signal: c.signal, maxOutputTokens: 16 });
        probe = { ok: true, model: g.model };
      } catch (e: any) {
        probe = { ok: false, error: String(e?.status || e?.message || e).slice(0, 120) };
      } finally {
        clearTimeout(t);
      }
    }
    let alertSent = false;
    if (!probe.ok && String(req.query.alert || "") === "1") {
      const targets = deps.getAdmins().filter((a) => a.aktif && a.role === "SUPER_ADMIN");
      for (const t of targets) {
        const s: any = await deps.sendWaText(t.noHp, `⚠️ *Hai Tani AI bermasalah*\nUji Gemini gagal (${probe.error}). Balasan cerdas + baca foto lumpuh sementara — cek kuota/billing kunci.`).catch(() => null);
        if (s && s.ok) alertSent = true;
      }
      console.log(`[AIWatch] probe GAGAL (${probe.error}) alert:${alertSent ? "TERKIRIM" : "GAGAL"}`);
    } else {
      console.log(`[AIWatch] probe ${probe.ok ? "OK " + probe.model : "GAGAL " + probe.error}`);
    }
    res.json({ ...probe, alertSent });
  });

  // GET strategic recommendations
  app.get("/api/strategic-recommendation", (_req: any, res: any) => {
    res.json(deps.getRec().latest);
  });

  // POST generate strategic recommendation via AI with smart caching
  app.post("/api/strategic-recommendation/generate", requireSession(), async (req: any, res: any) => {
    const nineCfg = deps.getNineRouterConfig();
    const ai = deps.getGemini();

    const farmers = deps.getFarmers();
    const commodities = deps.getCommodities();
    const totalLuasNum = farmers.reduce((acc, f) => acc + (f.luasLahan || 0), 0);
    const totalEstimasiPanenTon = farmers.reduce((acc, f) => acc + (f.estimasiHasilTon || 0), 0);
    const currentDataHash = `${farmers.length}_${totalLuasNum.toFixed(1)}_${totalEstimasiPanenTon.toFixed(1)}_${commodities.map((c) => `${c.id}:${c.hargaSekarang}`).join(",")}`;

    const forceRefresh = Boolean(req.body?.forceRefresh);
    const rec = deps.getRec();
    const isRecent = rec.latest && Date.now() - rec.at < 1800000;

    // Pillar 3: Reuse existing result if data hasn't changed! (Gunakan kembali hasil yang ada)
    if (!forceRefresh && rec.latest && rec.hash === currentDataHash && isRecent) {
      console.log("[AI Optimization] ⚡ Menggunakan hasil rekomendasi tersimpan (data belum berubah - hemat 100% token)");
      deps.bumpCacheHit(1200);
      return res.json({
        ...rec.latest,
        fromCache: true,
        cachedAt: new Date(rec.at).toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" }),
        cacheNotice: "Laporan dimuat dari cache tersimpan (data belum berubah - 0 token terpakai).",
      });
    }

    // Pillar 1: Lean Aggregated Summary (Send only necessary metrics, DO NOT dump raw farmer records!)
    const cropStats: Record<string, { count: number; luas: number; ton: number }> = {};
    for (const f of farmers) {
      const key = f.komoditas ? f.komoditas.split(" ")[0] : "Lainnya";
      if (!cropStats[key]) cropStats[key] = { count: 0, luas: 0, ton: 0 };
      cropStats[key].count++;
      cropStats[key].luas += f.luasLahan || 0;
      cropStats[key].ton += f.estimasiHasilTon || 0;
    }

    const leanSummaryContext = {
      totalPetani: farmers.length,
      totalLuasLahanHa: totalLuasNum.toFixed(1),
      totalEstimasiPanenTon: totalEstimasiPanenTon.toFixed(1),
      distribusiKomoditas: cropStats,
      anomaliPasar: commodities
        .filter((c) => c.statusAnomali !== "NORMAL")
        .map((c) => ({
          nama: c.nama,
          harga: c.hargaSekarang,
          perubahanPersen: c.perubahanPersen,
          status: c.statusAnomali,
        })),
    };

    if (!nineCfg.isConfigured && !ai) {
      // Fallback structured recommendation
      const fallback: StrategicRecommendation = {
        ...INITIAL_STRATEGIC_RECOMMENDATION,
        id: `strat-${Date.now()}`,
        tanggal: new Date().toLocaleDateString("id-ID", { day: "numeric", month: "long", year: "numeric" }),
        fromCache: false,
      };
      deps.setRec(fallback, currentDataHash);
      return res.json(fallback);
    }

    try {
      const prompt = `Anda adalah Senior Agricultural Data Scientist & Ahli Ekonomi Pertanian Indonesia.
Tugas Anda adalah menganalisis ringkasan data spasial komoditas berikut secara padat, tajam, dan efisien:

DATA AGREGAT PERTANIAN:
${JSON.stringify(leanSummaryContext, null, 2)}

Buatkan laporan rekomendasi strategis dalam format JSON dengan struktur:
{
  "judul": "Judul Laporan Strategis singkat & tajam",
  "urgensi": "Tinggi" | "Sedang" | "Rendah",
  "ringkasanEksekutif": "1 paragraf ringkasan eksekutif padat untuk pengambil kebijakan",
  "analisisOversupplyShortage": ["analisis poin 1", "analisis poin 2"],
  "rekomendasiAgronomi": ["rekomendasi poin 1", "rekomendasi poin 2"],
  "rekomendasiKebijakanHarga": ["kebijakan harga 1", "kebijakan harga 2"],
  "rekomendasiRantaiPasok": ["logistik/rantai pasok 1", "logistik/rantai pasok 2"],
  "dataScientistNotes": "Catatan singkat metodologi analitik"
}

ATURAN HEMAT BIAYA: Berikan respon HANYA dalam JSON valid, padat, dan tanpa uraian bertele-tele.`;

      const aiRes = await deps.callUniversalAI(
        "Anda adalah Senior Agricultural Data Scientist Indonesia. Berikan output analisis padat dan efisien.",
        prompt,
        undefined,
        { maxOutputTokens: 850 }
      );
      const responseText = aiRes.text;
      let parsed: any = {};
      try {
        const jsonMatch = responseText.match(/\{[\s\S]*\}/);
        parsed = JSON.parse(jsonMatch ? jsonMatch[0] : responseText);
      } catch (err) {
        console.warn("Could not parse JSON recommendation, using latest:", err);
        parsed = {};
      }

      const generated: StrategicRecommendation = {
        id: `strat-${Date.now()}`,
        tanggal: new Date().toLocaleDateString("id-ID", { day: "numeric", month: "long", year: "numeric" }),
        judul: parsed.judul || "Laporan Rekomendasi Strategis Pertanian",
        urgensi: parsed.urgensi || "Tinggi",
        ringkasanEksekutif: parsed.ringkasanEksekutif || "",
        analisisOversupplyShortage: parsed.analisisOversupplyShortage || [],
        rekomendasiAgronomi: parsed.rekomendasiAgronomi || [],
        rekomendasiKebijakanHarga: parsed.rekomendasiKebijakanHarga || [],
        rekomendasiRantaiPasok: parsed.rekomendasiRantaiPasok || [],
        dataScientistNotes: parsed.dataScientistNotes || "",
        fromCache: false,
        cachedAt: new Date().toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" }),
      };

      deps.setRec(generated, currentDataHash);
      res.json(generated);
    } catch (err: any) {
      console.error("Gemini strategic generation error:", err);
      res.json(deps.getRec().latest);
    }
  });

  // POST Audio Transcribe & Entity Extraction (Multimodal AI)
  app.post("/api/audio-transcribe", async (req: any, res: any, next: any) => {
    // Gerbang ganda: sesi dashboard ATAU forwarder resmi (voice WA masuk sini).
    const s = await readSessionAsync(req);
    const adm = s ? deps.getAdmins().find((a) => a.id === s.adminId && a.aktif) : undefined;
    (req as any).sessionAdmin = adm;
    const fs = (process.env.FORWARD_SECRET || "").trim();
    const fwdOk = !!fs && String(req.headers["x-tani-forward-secret"] || "") === fs;
    if (!adm && !fwdOk) return res.status(401).json({ error: "Butuh login admin atau forwarder resmi." });
    next();
  }, async (req: any, res: any) => {
    const t0voice = Date.now();
    try {
      const { audioBase64, mimeType, senderPhone } = req.body;
      if (!audioBase64) {
        return res.status(400).json({ error: "audioBase64 is required" });
      }
      const fs = (process.env.FORWARD_SECRET || "").trim();
      const viaFwd = !!fs && String(req.headers["x-tani-forward-secret"] || "") === fs;
      const cleanBase64 = String(audioBase64).replace(/^data:[^;]+;base64,/, "");
      const voiceBuf = Buffer.from(cleanBase64, "base64");
      const mediaPath = deps.trainingSaveMedia("voice", voiceBuf, mimeType || "audio/webm");

      const activeAdmin = deps.findAdmin(senderPhone);
      const farmerHit = deps.getFarmers().find((f) => normalizePhone(f.noHp) === normalizePhone(senderPhone));
      const voiceBase = {
        kind: "voice", channel: viaFwd ? "wa" : "dashboard",
        role: activeAdmin ? "admin" : (farmerHit ? "petani" : "tamu"),
        phoneHash: hashPhone(senderPhone),
        mime: String(mimeType || "audio/webm"), bytes: voiceBuf.length, media: mediaPath,
      };
      const ai = deps.getGemini();

      if (!ai) {
        // Tanpa kunci AI valid: jujur katakan tidak tersedia (jangan data palsu).
        deps.trainingLog({ ...voiceBase, transcript: "", ok: false, error: "kunci AI belum valid", ms: Date.now() - t0voice });
        return res.json({
          transcription: "",
          extracted: {},
          isComplete: false,
          isFallback: true,
          error: "Layanan transkripsi belum tersedia (kunci AI belum valid). Rekaman tidak diproses.",
        });
      }
      const tr = await deps.transcribeAudioBuffer(voiceBuf, mimeType || "audio/webm");
      const mergedExtracted = tr.extracted;
      const check = checkFarmerCompleteness(mergedExtracted);

      deps.trainingLog({
        ...voiceBase, transcript: clipText(tr.transcription || ""),
        extractedKeys: Object.keys(mergedExtracted || {}),
        ok: true, ms: Date.now() - t0voice,
      });
      res.json({
        transcription: tr.transcription || "Audio suara berhasil diproses.",
        extracted: mergedExtracted,
        isComplete: check.isComplete,
        missingFields: check.missingFields,
        isAdmin: !!activeAdmin,
      });
    } catch (err: any) {
      console.error("[Audio Transcribe Error]", err);
      try {
        deps.trainingLog({
          kind: "voice", channel: "unknown",
          phoneHash: hashPhone((req.body || {}).senderPhone),
          transcript: "", ok: false, error: clipText(err?.message || "Internal error", 200),
          ms: Date.now() - t0voice,
        });
      } catch {}
      res.status(500).json({
        error: "Gagal memproses audio suara: " + (err?.message || "Internal error"),
        transcription: "",
        extracted: {},
        isComplete: false,
      });
    }
  });

  // AI Cost Optimization & Metrics endpoint
  app.get("/api/ai/metrics", requireSession(), (_req: any, res: any) => {
    const m = deps.getMetrics();
    res.json({
      totalCacheHits: m.hits,
      totalTokensSavedEstimate: m.saved,
      cachedItemsCount: m.cacheSize,
      dataVersion: m.dataVersion,
      maxOutputTokensLimit: 550,
      activeProvider: deps.getMetaModelConfig().isConfigured ? "meta" : (deps.getNineRouterConfig().isConfigured ? "9router" : deps.getGemini() ? "gemini" : "offline_fallback"),
    });
  });
}
