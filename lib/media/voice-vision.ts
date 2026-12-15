// F3: media AI — transkripsi VN, TTS balasan, analisis foto, juri foto fulfil.
// Dipindah verbatim dari server.ts; Gemini via deps agar satu factory AI.
import { spawn } from "child_process";
import path from "path";
import type { GoogleGenAI } from "@google/genai";
import ffmpegPath from "ffmpeg-static";
import { nextId } from "../next-id";
import { mirrorDoc } from "../store";
import { fmtKg, stripCodeFences } from "../util";
import { scrubUnmentionedEstimates } from "../chat/intent";
import { TTS_MODEL, TTS_VOICE } from "../data/config";
import type { Offer } from "../../src/types";

export interface MediaDeps {
  dataDir: string;
  readJsonSafe: <T>(file: string, fallback: T, label: string) => T;
  writeJsonAtomic: (file: string, data: unknown, label: string) => void;
  getGemini: () => GoogleGenAI | null;
  extractFarmerFromText: (text: string, ctx: any) => any;
}

export function createMedia(deps: MediaDeps) {
  const { dataDir, readJsonSafe, writeJsonAtomic, getGemini, extractFarmerFromText } = deps;
  const DIAGNOSA_FILE = path.join(dataDir, "diagnosa_db.json");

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
  // ---- Rekam kasus diagnosa foto (loop agenik: analisis -> padanan -> tindak lanjut) ----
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

  return {
    transcribeAudioBuffer, encodeOpus, synthesizeSpeech, simpanKasusDiagnosa,
    analyzeImageBuffer, judgeImageForOffer, generateMediaWithFallback,
    getDiagnosaFile: () => DIAGNOSA_FILE,
  };
}
