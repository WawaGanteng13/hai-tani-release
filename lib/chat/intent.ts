// F3: deteksi intent chat murni (regex/aturan, tanpa state global).
export const ADD_WORDS = ["tambah", "daftarkan", "daftar", "input", "masukkan", "catat", "simpan"];

export const PILOT_MARKETS: Array<{ keys: string[]; display: string }> = [
  { keys: ["mantung", "pujon"], display: "Pasar Mantung" },
  { keys: ["karangploso", "karang ploso"], display: "Pasar Karang Ploso" },
  { keys: ["songgoriti"], display: "Pasar Songgoriti" },
  { keys: ["gentengan"], display: "Pasar Gentengan" },
  { keys: ["pesanggrahan"], display: "Pasar Pesanggrahan" },
  { keys: ["dinoyo"], display: "Pasar Dinoyo" },
  { keys: ["blimbing"], display: "Pasar Blimbing" },
  { keys: ["tawangmangu"], display: "Pasar Tawangmangu" },
  { keys: ["ororodowo", "oro-oro dowo", "oro oro dowo"], display: "Pasar Oro-oro Dowo" },
  { keys: ["klojen"], display: "Pasar Klojen" },
];

export const ERP_CASH_RE = /catat|biaya|pengeluaran|pemasukan|terjual|ongkos|\bbayar\b|\bkas\b|buku kas|modal tanam|jual gabah|panen laku|uang (masuk|keluar)|\brp\b|rupiah/;
export const ERP_STOCK_RE = /stok (masuk|keluar|habis)|sisa stok|tambah stok|kurang stok|stok opname|barang (masuk|keluar)(?! kota| ke | dikirim| ekspedisi)|sisa barang|persediaan/; // P1-11
export const ERP_HPP_RE = /\bhpp\b|biaya pokok|biaya per kilo|margin|untung per kilo|impas|\bbep\b|break even|modal per kilo/;
export const ERP_QTY_UNIT_RE = /([\d][\d.,]*)\s*(sak|kg|liter|botol|bungkus|pak|unit|karung|ton)\b/;

export function isSupplierIntent(text: string): boolean {
  // P1-5/P1-6: tanya harga/rekomendasi & kalimat demand BUKAN pendaftaran.
  if (/harga|berapa|mana (yang|yg) bagus|apakah|bagaimana|gimana|rekomendasi|bagus\?|murah\?|dimana|di mana|\b(butuh|cari|carikan|beli|membeli|perlu|butuhin|nyari|order|pesan)\b/.test((text || "").toLowerCase())) return false;
  const lower = (text || "").toLowerCase();
  return (
    lower.includes("toko pupuk") || // P1-7: alias sejajar "kios pupuk".
    lower.includes("supplier") ||
    lower.includes("suplier") ||
    lower.includes("kios pupuk") ||
    lower.includes("toko saprodi") ||
    lower.includes("kios tani") ||
    lower.includes("toko tani") ||
    lower.includes("toko pertanian") ||
    lower.includes("agen pupuk") ||
    lower.includes("distributor benih") ||
    lower.includes("penyedia alsintan") ||
    lower.includes("offtaker") ||
    lower.includes("pengepul") ||
    lower.includes("tengkulak") ||
    lower.includes("pemasok") ||
    lower.includes("koperasi tani") ||
    lower.includes("penggilingan beras") ||
    lower.includes("toko benih") ||
    lower.includes("kios resmi")
  );
}

export function isCacheWorthyReply(reply: unknown): boolean {
  const t = String(reply || "").trim();
  if (t.length < 40) return false;
  return !/[:…]\s*$/.test(t) && !/\.\.\.\s*$/.test(t);
}

export function getNormalizedCacheKey(role: string, message: string): string {
  const clean = (message || "")
    .toLowerCase()
    .replace(/[^\w\s]/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return `${role}::${clean}`;
}

export function isQuerySafeToCache(message: string): boolean {
  const lower = (message || "").toLowerCase();
  // DO NOT cache user registration mutations or phone numbers
  const mutationKeywords = [
    "tambah", "daftarkan", "daftar", "input", "masukkan", "catat", "simpan",
    "nama saya", "lahan saya", "panen saya", "desa ", "kecamatan ", "08", "+62"
  ];
  return !mutationKeywords.some((k) => lower.includes(k));
}

export function isRegistrationQuery(lower: string): boolean {
  return /daft[a-z]*|tambah(kan)?|input|masukkan|catat|simpan/.test(lower || "");
}

export function isListingQuery(lower: string): boolean {
  return /semua|seluruh|\blist\b|tampilkan|lihat|yang belum|rekap|total|berapa|ringkas|analisis|laporan|agregat/.test(lower || "");
}

export function isAnalyticsQuery(lower: string): boolean {
  const t = lower || "";
  // P-rekap: "rekap" polos = minta ringkasan (semua pemanggil sudah gate admin).
  if (/^\s*(rekap|ringkas|ringkasan|laporan|report)\s*[!.\s]*$/.test(t)) return true;
  return (
    t.includes("berapa") || t.includes("total") || t.includes("rekap") ||
    t.includes("daftar") || t.includes("analisis") || t.includes("laporan") ||
    t.includes("agregat") || t.includes("ringkasan")
  ) && (
    t.includes("luas") || t.includes("panen") || t.includes("ton") ||
    t.includes("hektar") || t.includes("petani") || t.includes("lahan") ||
    t.includes("komoditas") || t.includes("verifikasi")
  );
}

export function isAddRegex(lower: string): boolean {
  const l = lower || "";
  // Frasa pasif/tanya BUKAN aksi daftar: "terdaftar?", "pendaftaran", "daftar sebagai apa".
  // ("mendaftarkan" tetap aksi: tidak mengandung penanda pasif.)
  // P0-2: "daftar harga" milik cabang harga, bukan aksi daftar.
  if (/terdaftar|pendaftaran|daftar sebagai|daftar harga/.test(l)) return false;
  for (const w of ADD_WORDS) if (l.includes(w)) return true;
  return false;
}

// Pertanyaan/permintaan yang butuh penalaran atau penjelasan (bukan aksi data
// murni): ditempuh LLM, bukan templat deterministik. Dipakai bersama bypass,
// guard templat-draf admin+petani, dan guard fallback.
// Catatan: "simpan" SENGAJA tidak ada di sini (itu aksi tulis data).
export function needsReasoningMsg(message: string): boolean {
  const lower = String(message || "").toLowerCase();
  if (lower.includes("?")) return true;
  return /analisis|rekomendasi|prediksi|kenapa|mengapa|bagaimana|\bkapan\b|apakah|jelaskan|bandingkan|\bapa\b|siapa|dimana|di mana|manfaat|benefit|keuntungan|kegunaan|tentang|program|tolong|bantu/.test(lower);
}

// Data/pendaftaran petani murni lebih cepat + tepat via jalur deterministik
// (<100ms) daripada LLM (~2-9 dtk). Pesan yang butuh penalaran (analisis,
// rekomendasi, tanya) tetap ke LLM; ekstraksi data ditempel terpisah.
export function isDeterministicFarmerData(message: string, regHasMin: boolean): boolean {
  const lower = String(message || "").toLowerCase();
  return (isAddRegex(lower) || regHasMin) && !needsReasoningMsg(message);
}

export function scrubUnmentionedEstimates(parsedExt: any, evidenceText: string): any {
  const ext = { ...(parsedExt || {}) };
  const lower = String(evidenceText || "").toLowerCase();
  const hasMonth = /januari|februari|maret|april|mei|juni|juli|agustus|september|oktober|november|desember|20\d\d|bulan\s+(depan|ini)|minggu\s+depan|tahun\s+depan/.test(lower);
  if (ext.estimasiPanen && !hasMonth) delete ext.estimasiPanen;
  const hasTon = /\d+(?:[.,]\d+)?\s*(?:ton|kuintal|kwintal|kg)\b/.test(lower);
  if (ext.estimasiHasilTon !== undefined && ext.estimasiHasilTon !== null && !hasTon) delete ext.estimasiHasilTon;
  // Lokasi/nama dari LLM wajib berjejak di teks (per token signifikan); jika
  // tidak, buang (anti-confabulation "Subang"). Komoditas/noHp dikecualikan
  // karena kanonisasi ("cabe"->"Cabai…") & format nomor yang sah.
  for (const k of ["kabupaten", "alamat", "nama"]) {
    const v = String((ext as any)[k] || "").trim();
    if (!v || v.toLowerCase() === "null") { delete (ext as any)[k]; continue; }
    const toks = v.toLowerCase().split(/[^a-z]+/).filter((t) => t.length > 3);
    if (toks.length > 0 && !toks.some((t) => lower.includes(t))) delete (ext as any)[k];
  }
  return ext;
}

export function detectPasar(lower: string): string | null {
  const m = lower.match(/(?:di\s+)?pasar\s+([a-z][a-z\s]{1,30}?)(?:\?|,|\.|$| dan | tapi | yang | untuk | berapa | harga | dong\b)/);
  if (m && m[1]) {
    const c = m[1].trim().replace(/\s+/g, " ");
    if (c.length >= 3 && !/^(hari ini|sekarang|tersebut|itu|ini|tani)$/.test(c)) return c;
  }
  const flat = (lower || "").toLowerCase();
  for (const pm of PILOT_MARKETS) {
    if (pm.keys.some((k) => flat.includes(k))) return pm.display;
  }
  return null;
}

export function detectErpIntent(
  lower: string,
  decision: { intent: string; confidence: number } | null | undefined,
): "cash" | "stock" | "hpp" | null {
  const t = lower || "";
  // HPP dicek dulu: "biaya per kilo" mengandung kata umum "biaya" milik kas
  if (ERP_HPP_RE.test(t)) return "hpp";
  // P1-9: stok menang atas kas — "catat stok urea masuk 5 sak" milik stok.
  if (ERP_CASH_RE.test(t) && !ERP_STOCK_RE.test(t) && !(/\b(masuk|keluar)\b/.test(t) && ERP_QTY_UNIT_RE.test(t))) return "cash";
  if (ERP_STOCK_RE.test(t)) return "stock";
  // "urea keluar 5 sak": kata masuk/keluar + qty+satuan, tanpa kata "stok"
  // (\bmasuk\b tidak match "masukkan" milik alur daftar lahan)
  if (/\b(masuk|keluar)\b/.test(t) && ERP_QTY_UNIT_RE.test(t)) return "stock";
  if (decision && (decision.confidence || 0) >= 0.5) {
    if (decision.intent === "catat_kas") return "cash";
    if (decision.intent === "catat_stok") return "stock";
    if (decision.intent === "hitung_hpp") return "hpp";
  }
  return null;
}
