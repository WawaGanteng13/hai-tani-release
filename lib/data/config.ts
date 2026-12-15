// F3: konstanta konfigurasi statis (angka/nama model/template). Murni, tanpa env.
export const AFFILIATE_PCT = 3;

export const TIER_COMMISSION_PCT: Record<string, number> = { FREE: 5, TUNAS: 5, TUMBUH: 2, PANEN: 0, PAID: 2 };

export const NUDGE_EVERY_MS = 24 * 60 * 60 * 1000;

export const WA_DRAFT_TTL_MS = 30 * 60 * 1000;

export const WA_GRAPH_VERSION = "v24.0";

export const WA_DEFAULT_PHONE_ID = "1345016292036690";

export const WA_FREE_QUOTA = 1000;

export const WA_OPENER_TEMPLATE = "info_terbaru_taniai";

export const MEDIA_VISION_MODEL = "gemini-3.1-flash-lite"; // multimodal tercepat, teruji akurat

export const TTS_MODEL = "gemini-2.5-flash-preview-tts";

export const TTS_VOICE = "Kore";

export const PPL_LINE = "🙏 Pastikan konfirmasi ke PPL/dinas setempat sebelum aplikasi.";

export const ACK_TEXT = "⏳ Mohon izin memproses pertanyaan Anda, mohon tunggu sebentar. Jawabannya akan saya kirim segera setelah siap.";

export const CASH_KATEGORI_MASUK = ["Penjualan Panen", "Subsidi/Bantuan", "Pinjaman", "Lainnya"];

export const CASH_KATEGORI_KELUAR = [
  "Benih", "Pupuk", "Pestisida", "Upah Tenaga", "Sewa Lahan/Alat",
  "Transportasi", "Irigasi/BBM", "Cicilan", "Lainnya",
];

export const STOCK_SATUAN = ["kg", "gram", "liter", "ml", "sak", "botol", "bungkus", "pak", "unit"];
