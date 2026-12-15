// F3: format balasan chat petani/supplier/ERP (murni, tanpa state global).
import type {
  AdminUser, CashTransaction, FarmerRecord, HppReport, StockMutation, SupplierRecord,
} from "../../src/types";

export function checkFarmerCompleteness(record: Partial<FarmerRecord>): {
  isComplete: boolean;
  missingFields: string[];
  presentFields: string[];
} {
  const missing: string[] = [];
  const present: string[] = [];

  // 1. Nama Petani (must not be generic placeholders)
  const hasValidName =
    !!record.nama &&
    record.nama.trim().length >= 2 &&
    !["Pak", "Bu", "Bapak", "Ibu", "Petani", "Petani Terdaftar", "Mitra Tani", "Pak Petani", "Pak Mitra Tani"].includes(
      record.nama.trim()
    );
  if (hasValidName) {
    present.push(`Nama Petani: *${record.nama}*`);
  } else {
    missing.push("Nama Lengkap Petani");
  }

  // 2. Komoditas Tanaman
  const hasValidCrop = !!record.komoditas && record.komoditas.trim().length >= 2;
  if (hasValidCrop) {
    present.push(`Komoditas: *${record.komoditas}*${record.varietas ? ` (${record.varietas})` : ""}`);
  } else {
    missing.push("Komoditas Tanaman (misal: Padi, Cabai, Jagung, Bawang)");
  }

  // 3. Luas Lahan
  const hasValidArea = !!record.luasLahan && Number(record.luasLahan) > 0;
  if (hasValidArea) {
    present.push(`Luas Lahan: *${record.luasLahanFormatted || `${record.luasLahan} Ha`}*`);
  } else {
    missing.push("Luas Lahan (misal: 1.5 Ha atau 5.000 m²)");
  }

  // 4. Lokasi / Wilayah
  const hasValidLocation =
    (!!record.kabupaten && record.kabupaten.trim().length >= 3 && !record.kabupaten.includes("Sentra Tani")) ||
    (!!record.alamat && record.alamat.trim().length >= 3 && !record.alamat.includes("Sentra Tani"));
  if (hasValidLocation) {
    const loc = [record.alamat, record.kabupaten].filter(Boolean).join(", ");
    present.push(`Lokasi: *${loc}*`);
  } else {
    missing.push("Lokasi Wilayah (Desa atau Kabupaten)");
  }

  return {
    isComplete: missing.length === 0,
    missingFields: missing,
    presentFields: present,
  };
}

export function checkSupplierCompleteness(record: Partial<SupplierRecord>): {
  isComplete: boolean;
  missingFields: string[];
  presentFields: string[];
} {
  const missing: string[] = [];
  const present: string[] = [];

  const hasValidName =
    !!record.nama &&
    record.nama.trim().length >= 3 &&
    !["Supplier", "Toko", "Kios", "Mitra", "Toko Pertanian"].includes(record.nama.trim());
  if (hasValidName) {
    present.push(`Nama Toko/Kios: *${record.nama}*`);
  } else {
    missing.push("Nama Toko/Kios/Supplier");
  }

  const hasValidCategory = !!record.kategori && record.kategori.trim().length >= 3;
  if (hasValidCategory) {
    present.push(`Kategori Usaha: *${record.kategori}*`);
  } else {
    missing.push("Kategori Usaha (Pupuk & Saprodi / Bibit & Benih / Alsintan / Offtaker / Koperasi)");
  }

  const hasValidLocation =
    (!!record.kabupaten && record.kabupaten.trim().length >= 3) ||
    (!!record.alamat && record.alamat.trim().length >= 3);
  if (hasValidLocation) {
    const loc = [record.alamat, record.kabupaten].filter(Boolean).join(", ");
    present.push(`Lokasi: *${loc}*`);
  } else {
    missing.push("Lokasi / Wilayah (Kabupaten atau Alamat Toko)");
  }

  return {
    isComplete: missing.length === 0,
    missingFields: missing,
    presentFields: present,
  };
}

export function formatIncompleteFarmerPrompt(
  draft: Partial<FarmerRecord>,
  recipientName?: string,
  isAdmin: boolean = false
): {
  reply: string;
  quickReplies: string[];
  extracted: Partial<FarmerRecord>;
  isComplete: boolean;
} {
  const check = checkFarmerCompleteness(draft);

  const checklist = [
    `• Nama Petani: ${draft.nama ? `✅ *${draft.nama}*` : "❌ _Belum diisi_"}`,
    `• Komoditas: ${draft.komoditas ? `✅ *${draft.komoditas}*` : "❌ _Belum diisi_"}`,
    `• Luas Lahan: ${draft.luasLahan && Number(draft.luasLahan) > 0 ? `✅ *${draft.luasLahanFormatted || `${draft.luasLahan} Ha`}*` : "❌ _Belum diisi_"}`,
    `• Lokasi/Kabupaten: ${draft.kabupaten || draft.alamat ? `✅ *${draft.kabupaten || draft.alamat}*` : "❌ _Belum diisi_"}`,
  ].join("\n");

  // Gerbang-no-HP admin: daftar kosong bukan berarti lengkap — sebutkan No HP.
  const missingList = check.missingFields.length > 0
    ? check.missingFields.map((m, idx) => `${idx + 1}. *${m}*`).join("\n")
    : (isAdmin ? `1. *No HP/WA petani* (wajib agar bisa disimpan)` : "");
  const salutation = isAdmin && recipientName ? `Bpk/Ibu *${recipientName}*` : `Bapak/Ibu`;

  const reply =
    `📝 *Draf Data Petani Dicatat (Data Belum Lengkap)*\n\n` +
    `Terima kasih ${salutation}. Data sementara telah kami simpan di draf percakapan, namun *belum dimasukkan ke database* karena data belum lengkap:\n\n` +
    `${checklist}\n\n` +
    `⚠️ *Data yang masih harus dilengkapi:*\n${missingList}\n\n` +
    `💡 *Silakan ketik data kelanjutannya* (contoh: ketik nama, komoditas, luas lahan, atau kabupaten). Begitu seluruh data pokok di atas lengkap, sistem akan langsung memverifikasi dan menyimpannya ke database secara otomatis.`;

  const quickReplies: string[] = [];
  if (!draft.komoditas) quickReplies.push("Komoditas Cabai Rawit", "Komoditas Jagung Hibrida");
  if (!draft.luasLahan || Number(draft.luasLahan) <= 0) quickReplies.push("Luas Lahan 1.5 Ha", "Luas Lahan 5.000 m²");
  if (!draft.kabupaten && !draft.alamat) quickReplies.push("Lokasi di Kab. Subang", "Lokasi di Karawang");
  if (!draft.nama) quickReplies.push("Nama Petani: Pak Suparman");

  return {
    reply,
    quickReplies: quickReplies.slice(0, 4),
    extracted: draft,
    isComplete: false,
  };
}

// Aturan user: nama sama + nomor beda = orang beda (simpan baru); nomor sama
// = TANYA dulu (Ya/Tidak), jangan timpa diam-diam. Dipakai gerbang pra-simpan.
export function formatDuplicateAskPrompt(existing: FarmerRecord, draft: Partial<FarmerRecord>): string {
  const fmt = (f: any) => `*${f.nama || "-"}* — ${f.komoditas || "-"}, ${f.luasLahanFormatted || (f.luasLahan ? `${f.luasLahan} Ha` : "-")}, ${f.kabupaten || f.alamat || "-"}`;
  return (
    `⚠️ *Nomor WA ini sudah terdaftar!*\n\n` +
    `• Terdaftar: ${fmt(existing)} (${existing.id})\n` +
    `• Data baru: ${fmt(draft)}\n\n` +
    `Apakah ingin *MEMPERBARUI* data lama dengan data baru?\n` +
    `Balas *Ya* untuk update, atau *Tidak* untuk membatalkan.\n` +
    `_Bila ini orang berbeda, daftarkan dengan nomor HP/WA yang berbeda._`
  );
}

export function formatSuccessFarmerRegistration(newRecord: FarmerRecord, activeAdmin?: AdminUser): string {
  const varTxt = newRecord.varietas ? ` (${newRecord.varietas})` : "";
  const locTxt = `${newRecord.alamat}${newRecord.kabupaten && newRecord.kabupaten !== "Belum diketahui" && newRecord.alamat !== newRecord.kabupaten ? ` (${newRecord.kabupaten})` : ""}`;
  const tonTxt = Number(newRecord.estimasiHasilTon) > 0 ? ` (~*${newRecord.estimasiHasilTon} Ton*)` : "";
  const panenTxt = `${newRecord.estimasiPanen || "Belum diisi"}${tonTxt}`;
  const panenAsk = !newRecord.estimasiPanen
    ? `\n💡 *Info panen belum ada:* boleh dilengkapi kapan saja — ketik mis. "panen Desember 2026" atau "hasil 8 ton".\n`
    : "";
  if (activeAdmin) {
    return (
      `✅ *Data Petani Lengkap & Berhasil Ditambahkan ke Database!*\n\n` +
      `Bpk/Ibu *${activeAdmin.nama}*, seluruh data pokok telah lengkap dan telah tersimpan di database:\n\n` +
      `• *ID Registrasi:* \`${newRecord.id}\`\n` +
      `• *Nama Petani:* *${newRecord.nama}*\n` +
      `• *Komoditas:* *${newRecord.komoditas}*${varTxt}\n` +
      `• *Luas Lahan:* *${newRecord.luasLahanFormatted}*\n` +
      `• *Lokasi:* ${locTxt}\n` +
      `• *Estimasi Panen:* ${panenTxt}\n` +
      panenAsk +
      `• *Status Verifikasi:* 🟢 *${newRecord.statusVerifikasi}* (Otoritas ${activeAdmin.role})\n\n` +
      `Data telah otomatis tersimpan dan dapat dilihat langsung di tab *Dashboard*.`
    );
  }
  return (
    `✅ *Data Petani Lengkap & Berhasil Ditambahkan ke Database!*\n\n` +
    `Data pendaftaran lahan telah lengkap dan berhasil disimpan ke database resmi:\n\n` +
    `• *ID Registrasi:* \`${newRecord.id}\`\n` +
    `• *Nama Petani:* *${newRecord.nama}*\n` +
    `• *Komoditas:* *${newRecord.komoditas}*${varTxt}\n` +
    `• *Luas Lahan:* *${newRecord.luasLahanFormatted}*\n` +
    `• *Lokasi:* ${locTxt}\n` +
    `• *Estimasi Panen:* ${panenTxt}\n` +
    panenAsk +
    `• *Status Verifikasi:* 🟢 *${newRecord.statusVerifikasi}*\n\n` +
    `Data sudah dapat dilihat di tab Dashboard.`
  );
}

export function formatSuccessSupplierRegistration(record: SupplierRecord, activeAdmin?: AdminUser): string {
  const adminBadge = activeAdmin
    ? `\n👮 *Diverifikasi oleh:* ${activeAdmin.nama} (${activeAdmin.role} - ${activeAdmin.instansi})`
    : "";

  return (
    `✅ *Data Supplier Produk Pertanian Berhasil Ditambahkan ke Google Sheets!*\n\n` +
    `Data mitra penyedia sarana produksi / offtaker telah berhasil dicatat dan disinkronkan ke Lembar Database Supplier:\n\n` +
    `• *ID Mitra:* \`${record.id}\`\n` +
    `• *Nama Toko/Kios:* *${record.nama}*\n` +
    `• *Kategori Usaha:* *${record.kategori}*\n` +
    `• *Kontak WhatsApp:* ${record.kontak}\n` +
    `• *Wilayah:* ${record.alamat}, ${record.kabupaten}\n` +
    `• *Produk Unggulan:* ${record.produkUnggulan.join(", ")}\n` +
    `• *Status Kemitraan:* 🟢 *${record.statusKemitraan}*\n` +
    `• *Baris Google Sheets:* Baris #${record.googleSheetRow || "Baru"}\n` +
    `• *Koordinat Peta:* (${record.latitude.toFixed(4)}, ${record.longitude.toFixed(4)})\n` +
    adminBadge +
    `\n\n📌 *Data mitra ini kini otomatis muncul di Google Maps Platform* dan dapat dihubungkan langsung dengan petani binaan terdekat.`
  );
}

export function formatIncompleteSupplierPrompt(
  draft: Partial<SupplierRecord>,
  recipientName?: string,
  isAdmin: boolean = false
): {
  reply: string;
  quickReplies: string[];
  extractedSupplier: Partial<SupplierRecord>;
  isComplete: boolean;
} {
  const check = checkSupplierCompleteness(draft);

  const checklist = [
    `• Nama Toko/Kios: ${draft.nama ? `✅ *${draft.nama}*` : "❌ _Belum diisi_"}`,
    `• Kategori Usaha: ${draft.kategori ? `✅ *${draft.kategori}*` : "❌ _Belum diisi_"}`,
    `• Kontak / WA: ${draft.kontak ? `✅ *${draft.kontak}*` : "❌ _Belum diisi_"}`,
    `• Wilayah / Lokasi: ${draft.kabupaten || draft.alamat ? `✅ *${draft.kabupaten || draft.alamat}*` : "❌ _Belum diisi_"}`,
    `• Produk Unggulan: ${draft.produkUnggulan && draft.produkUnggulan.length > 0 ? `✅ *${draft.produkUnggulan.join(", ")}*` : "⚪ _Opsional_"}`,
  ].join("\n");

  const missingList = check.missingFields.map((m, idx) => `${idx + 1}. *${m}*`).join("\n");
  const salutation = isAdmin && recipientName ? `Bpk/Ibu *${recipientName}*` : `Bapak/Ibu`;

  const reply =
    `📝 *Draf Data Supplier Pertanian Dicatat (Belum Lengkap)*\n\n` +
    `Terima kasih ${salutation}. Data sementara mitra supplier telah tersimpan di draf percakapan, namun *belum dimasukkan ke Google Sheets* karena data pokok belum lengkap:\n\n` +
    `${checklist}\n\n` +
    `⚠️ *Data yang masih harus dilengkapi:*\n${missingList}\n\n` +
    `💡 *Silakan ketik data kelanjutannya* (misal: sebutkan nama toko, kategori pupuk/bibit/alsintan, atau kabupaten lokasinya).`;

  const quickReplies = [
    "Kategori: Pupuk & Saprodi",
    "Kategori: Bibit & Benih",
    "Kategori: Buyer & Offtaker",
    "Lokasi: Subang",
  ];

  return {
    reply,
    quickReplies,
    extractedSupplier: draft,
    isComplete: false,
  };
}

export function formatSuccessCash(entry: CashTransaction, sum: { saldo: number }): string {
  return (
    `✅ *Kas tercatat (${entry.id}):*\n` +
    `• ${entry.jenis} — ${entry.kategori}\n` +
    `• Nominal: Rp ${entry.jumlahRp.toLocaleString("id-ID")}\n` +
    (entry.komoditas ? `• Komoditas: ${entry.komoditas}\n` : "") +
    `• Saldo kas petani: Rp ${sum.saldo.toLocaleString("id-ID")}`
  );
}

export function formatSuccessStock(entry: StockMutation, sisa: number): string {
  return (
    `✅ *Stok tercatat (${entry.id}):*\n` +
    `• ${entry.produk} ${entry.arah} ${entry.qty} ${entry.satuan}\n` +
    `• Sisa stok: ${sisa} ${entry.satuan}`
  );
}

export function formatSuccessHpp(r: HppReport): string {
  return (
    `✅ *HPP dihitung (${r.id}):*\n` +
    `• Total biaya: Rp ${r.totalBiayaRp.toLocaleString("id-ID")}\n` +
    `• Volume: ${r.volumePanenKg} kg → *HPP Rp ${r.hppPerKg.toLocaleString("id-ID")}/kg*\n` +
    (r.hargaJualPerKg !== undefined
      ? `• Margin: Rp ${(r.marginPerKg || 0).toLocaleString("id-ID")}/kg (${r.marginPersen || 0}%)\n`
      : "") +
    (r.totalPendapatanRp ? `• Pendapatan tercatat: Rp ${r.totalPendapatanRp.toLocaleString("id-ID")}` : "")
  );
}
