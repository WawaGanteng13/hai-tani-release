// F3: ekstraktor teks chat (petani/supplier/ERP) + cek kelengkapan ERP.
// Factory dengan dependensi eksplisit agar bisa diuji tanpa server.
import type {
  AdminUser, CashTransaction, FarmerRecord, MarketCommodity, StockMutation, SupplierRecord,
} from "../../src/types";
import { CASH_KATEGORI_KELUAR, CASH_KATEGORI_MASUK, STOCK_SATUAN } from "../data/config";
import { CASH_KAT_MAP } from "../data/patterns";
import {
  normalizePhone, parseIdNumber, parseKg, parseQtySatuan, parseRupiah, sanitizeText,
} from "../util";

export interface HppChatDraft {
  farmerId?: string;
  komoditas?: string;
  musimTanam?: string;
  volumePanenKg?: number;
  hargaJualPerKg?: number;
}

export interface ExtractDeps {
  getFarmers: () => FarmerRecord[];
  getCommodities: () => MarketCommodity[];
}

export function createExtractors(deps: ExtractDeps) {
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
  function findDuplicateFarmerByPhone(
    draft: Partial<FarmerRecord>,
    activeAdmin?: AdminUser,
    senderPhone?: string
  ): FarmerRecord | undefined {
    const rawKey = draft.noHp || (!activeAdmin ? senderPhone : "") || "";
    const normKey = normalizePhone(rawKey);
    if (normKey.length < 10) return undefined;
    return deps.getFarmers().find((f) => normalizePhone(f.noHp) === normKey);
  }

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
    for (const c of deps.getCommodities()) {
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

  function extractHppFromText(text: string, existing: HppChatDraft = {}): { extracted: HppChatDraft; hasMinimumData: boolean } {
    const ext: HppChatDraft = { ...existing };
    const lower = (text || "").toLowerCase();
    for (const c of deps.getCommodities()) {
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

  return {
    extractFarmerFromText, findDuplicateFarmerByPhone, extractSupplierFromText,
    extractCashFromText, extractStockFromText, extractHppFromText,
    checkCashCompleteness, checkStockCompleteness, checkHppCompleteness,
    formatIncompleteErpPrompt,
  };
}
