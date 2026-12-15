// F3: pola teks & kamus klasifikasi. Murni, tanpa env.
export const DOC_SAPRODI = ["pupuk", "urea", "npk", "phonska", "kcl", "tsp", "sp36", "za", "kompos",
  "pestisida", "insektisida", "fungisida", "herbisida", "bibit", "benih",
  "traktor", "sprayer", "pompa", "cangkul"];

export const JADWAL_HINT_RE = /(kirim|ambil|antar|diambil|diantar|jam|besok|lusa|senin|selasa|rabu|kamis|jumat|sabtu|minggu|\d{1,2}[:.]\d{2})/i;

export const NUDGE_SKIPMSG_RE = /batal|blokir|izinkan|setuju|tidak setuju|daftar|tambah|komoditas|panen selesai|tutup komoditas|butuh|cari|carikan|\bbeli\b|membeli|perlu|nyari|order|pesan|stok|ready|siap|tersedia|harga|jual|tawar|minta|budget|deal|cek penawaran|status penawaran|OFR-|kas\b|catat|terjual|laku|saldo|hpp|rekap|analisis|verifikasi|broadcast|manfaat|benefit|program|hama|penyakit|wereng|ulat|tikus|pupuk|dosis|cuaca|bantuan|help|menu|sama|skip|lewati|stop|berhenti|pengingat|lapor harga|saran|masukan|kritik|usulan|keluhan|komplain|lapor|cari|katalog|sudah beli|tambah produk|hapus produk|komisi|kartu|\d/;

export const REF_GATE_RE = /hama|penyakit|wereng|ulat|tikus|keong|jamur|cendawan|virus|bakteri|gulma|pupuk|dosis|obat|insektisida|fungisida|herbisida|tanaman|sawah|kebun|lahan|panen|padi|jagung|cabai|cabe|bawang|kedelai|agave|daun|akar|buah|bunga|layu|busuk|bercak|kuning|kerdil|keriting/i;

export const CASH_KAT_MAP: Array<[string, RegExp]> = [
  ["Penjualan Panen", /jual|terjual|panen laku|penjualan/],
  ["Subsidi/Bantuan", /subsidi|bantuan|blt/],
  ["Pinjaman", /pinjam|hutang|kredit|kridit/],
  ["Benih", /benih|bibit/],
  ["Pupuk", /pupuk|urea|npk|\bza\b|sp-?36|kcl|organik/],
  ["Pestisida", /pestisida|insektisida|fungisida|herbisida|obat|racun/],
  ["Upah Tenaga", /upah|gaji|buruh|tenaga|borong/],
  ["Sewa Lahan/Alat", /sewa|traktor|bajak/],
  ["Transportasi", /transport|ongkir|bensin|angkut/],
  ["Irigasi/BBM", /irigasi|bbm|solar|pompa|diesel/],
  ["Cicilan", /cicil|angsur/],
];
