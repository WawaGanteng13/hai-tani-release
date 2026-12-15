// F3: asisten chat — fallback admin deterministik, smalltalk 0ms, router intent,
// resolver chat, ERP chat, dan pembangun konteks LLM ramping.
import { HppChatDraft } from "./extract";
import {
  checkFarmerCompleteness, formatDuplicateAskPrompt, formatIncompleteFarmerPrompt,
  formatSuccessCash, formatSuccessFarmerRegistration, formatSuccessHpp, formatSuccessStock,
} from "./format";
import {
  detectErpIntent, ERP_QTY_UNIT_RE, isAnalyticsQuery, isListingQuery,
  isRegistrationQuery, isSupplierIntent,
} from "./intent";
import {
  cashSaldo, maskPhone, matchNameInText, normalizePhone,
} from "../util";
import type {
  AdminUser, CashTransaction, FarmerRecord, HppReport, MarketCommodity,
  StockMutation, SupplierRecord,
} from "../../src/types";

export interface ChatAssistDeps {
  getFarmers: () => FarmerRecord[];
  getSuppliers: () => SupplierRecord[];
  getCommodities: () => MarketCommodity[];
  getCash: () => CashTransaction[];
  resolveErpScope: (senderPhone?: string) => { isAdmin: boolean; farmerId: string | null; supplierId: string | null };
  processCashEntry: (data: any) => { status: number; body: any };
  processStockEntry: (data: any) => { status: number; body: any };
  processHppGenerate: (data: any) => { status: number; body: any };
  stockSaldo: (supplierId: string, produk?: string) => Array<{ produk: string; satuan: string; saldo: number }>;
  extractFarmerFromText: (text: string, ctx: any) => any;
  extractCashFromText: (text: string, ctx: any) => any;
  extractStockFromText: (text: string, ctx: any) => any;
  extractHppFromText: (text: string, ctx: any) => any;
  checkCashCompleteness: (merged: any) => { isComplete: boolean; missingFields: string[] };
  checkStockCompleteness: (merged: any) => { isComplete: boolean; missingFields: string[] };
  checkHppCompleteness: (merged: any) => { isComplete: boolean; missingFields: string[] };
  formatIncompleteErpPrompt: (kind: string, fields: any, missing: string[]) => { reply: string; quickReplies: string[] };
  findDuplicateFarmerByPhone: (draft: any, activeAdmin?: any, senderPhone?: string) => any;
  saveFarmerRecord: (draft: any, activeAdmin?: any, senderPhone?: string, source?: string) => FarmerRecord;
}

export function createChatAssist(deps: ChatAssistDeps) {
  const {
    getFarmers, getSuppliers, getCommodities, getCash,
    resolveErpScope, processCashEntry, processStockEntry, processHppGenerate, stockSaldo,
    extractFarmerFromText, extractCashFromText, extractStockFromText, extractHppFromText,
    checkCashCompleteness, checkStockCompleteness, checkHppCompleteness, formatIncompleteErpPrompt,
    findDuplicateFarmerByPhone, saveFarmerRecord,
  } = deps;

  // Smart Dynamic Fallback Generator for Admin queries if AI is busy/offline
  function generateSmartAdminFallback(
    message: string,
    activeAdmin: AdminUser,
    farmers: FarmerRecord[],
    commodities: MarketCommodity[],
    currentDraft: Partial<FarmerRecord> = {}
  ) {
    const lower = (message || "").toLowerCase();
    const totalLuas = farmers.reduce((acc, f) => acc + (f.luasLahan || 0), 0).toFixed(1);
    const totalPanen = farmers.reduce((acc, f) => acc + (f.estimasiHasilTon || 0), 0).toFixed(1);
    const unverified = farmers.filter((f) => f.statusVerifikasi !== "Terverifikasi");

    // 0. Admin adding or registering a farmer directly via WhatsApp
    const isAddRequest =
      lower.includes("tambah") ||
      lower.includes("daftarkan") ||
      lower.includes("daftar") ||
      lower.includes("input") ||
      lower.includes("masukkan") ||
      lower.includes("catat") ||
      lower.includes("simpan");

    // P1-8: frasa pasif/tanya ("apakah petani sudah terdaftar?") BUKAN aksi daftar.
    if (!/terdaftar|pendaftaran|daftar sebagai|daftar harga|apakah|bagaimana|berapa/.test(lower) && (isAddRequest || (lower.includes("petani") && (lower.includes("lahan") || lower.includes("pak ") || lower.includes("bu "))))) {
      const { extracted: ext } = extractFarmerFromText(message, currentDraft || {});
      const merged = { ...(currentDraft || {}), ...ext };
      const check = checkFarmerCompleteness(merged);

      // If incomplete, DO NOT save to database yet! Ask for missing fields.
      if (!check.isComplete) {
        const incomplete = formatIncompleteFarmerPrompt(merged, activeAdmin.nama, true);
        if (!merged.noHp) incomplete.reply += "\n\n➕ *Admin: cantumkan juga No HP/WA petani* (misal: 0812xxxxxxx).";
        return {
          ...incomplete,
          isAdminAction: true,
        };
      }

      // Only save when data is complete (+ nomor petani wajib untuk pendaftaran admin)
      if (!merged.noHp) {
        const incompleteNoHp = formatIncompleteFarmerPrompt(merged, activeAdmin.nama, true);
        incompleteNoHp.reply += "\n\n➕ *Admin: cantumkan juga No HP/WA petani* (misal: 0812xxxxxxx).";
        return { ...incompleteNoHp, isAdminAction: true };
      }
      // Gerbang duplikat: nomor sama -> tanya Ya/Tidak (aturan user).
      const dupAdmFb = findDuplicateFarmerByPhone(merged, activeAdmin, activeAdmin.noHp);
      if (dupAdmFb) {
        return {
          reply: formatDuplicateAskPrompt(dupAdmFb, merged),
          extracted: { ...merged, _pendingUpdate: dupAdmFb.id },
          isComplete: false,
          isAdminAction: true,
          quickReplies: ["Ya, update", "Tidak"],
        };
      }
      const newRecord = saveFarmerRecord(merged, activeAdmin, activeAdmin.noHp);
      return {
        reply: formatSuccessFarmerRegistration(newRecord, activeAdmin),
        extracted: newRecord,
        isComplete: true,
        isAdminAction: true,
        savedRecord: newRecord,
        quickReplies: ["📊 Rekap Semua Petani", "📥 Buka Google Sheets", "🌾 Tambah Petani Lainnya"],
      };
    }

    // 1. Unverified / verifikasi inquiry
    if (lower.includes("belum") || lower.includes("verifikasi") || lower.includes("unverified")) {
      const list = unverified
        .map(
          (f, i) =>
            `${i + 1}. *${f.nama}* (${f.noHp})\n   📍 ${f.kabupaten || f.alamat} | Lahan: *${f.luasLahan} Ha* (${f.komoditas})\n   🗓️ Proyeksi Panen: ${f.estimasiPanen} (~${f.estimasiHasilTon} Ton)\n   ⚠️ Catatan: ${f.catatanAI || "Menunggu validasi polygon lahan oleh PPL."}`
        )
        .join("\n\n");

      return {
        reply: `🎖️ *Laporan Validasi Petani untuk Admin ${activeAdmin.nama}:*\n\nSaat ini terdapat *${unverified.length} data petani* berstatus *Menunggu Verifikasi* dari total ${farmers.length} petani mitra terdaftar:\n\n${list || "✅ Seluruh data petani saat ini telah berstatus Terverifikasi."}\n\n💡 *Rekomendasi Tindakan PPL:*\n1. Koordinasikan dengan petugas penyuluh di wilayah bersangkutan untuk ground-check batas lahan.\n2. Lakukan validasi nomor rekening kelompok tani untuk penyaluran bantuan sarana produksi.`,
        extracted: {},
        isComplete: false,
        isAdminAction: true,
        quickReplies: ["🌾 Data Petani Padi", "🌶️ Data Petani Cabai", "📥 Siapkan Ekspor Data Sheets", "📊 Rekap Statistik Lengkap"],
      };
    }

    // 2. Broadcast / Draf Pesan WA
    if (
      lower.includes("draf") ||
      lower.includes("broadcast") ||
      lower.includes("pesan") ||
      lower.includes("blast") ||
      lower.includes("umumkan")
    ) {
      return {
        reply: `🎖️ *Draf Pesan WhatsApp Resmi Disiapkan untuk Admin ${activeAdmin.nama}*\n*(Siap Salin & Kirim ke Grup Kelompok Tani / Petugas PPL)*:\n\n━━━━━━━━━━━━━━━━━━━━\n🌾 *PEMBERITAHUAN RESMI DINAS PERTANIAN & KETAHANAN PANGAN*\n\nKepada Yth. Seluruh Ketua Kelompok Tani & Petani Mitra,\n\nMenindaklanjuti pemantauan data agroklimat dan dinamika pasokan panen bulan ${new Date().toLocaleDateString("id-ID", { month: "long", year: "numeric" })}, kami menghimbau:\n\n1. *Optimalisasi Jadwal Panen:* Segera koordinasikan waktu panen dengan petugas PPL desa masing-masing untuk kelancaran logistik dan penyerapan hasil panen.\n2. *Kewaspadaan Hama & Cuaca:* Waspadai serangan hama pasca-hujan dan pastikan saluran drainase lahan tetap bersih.\n3. *Pembaruan Data Lahan:* Petani yang belum melengkapi data pendaftaran Google Sheets agar segera melapor melalui layanan WhatsApp Kang Tani AI.\n\nDemikian himbauan ini kami sampaikan demi menjaga stabilitas pasokan dan kesejahteraan bersama.\n\n*Hormat kami,*\n*${activeAdmin.nama}*\n_${activeAdmin.role} - ${activeAdmin.instansi}_\n━━━━━━━━━━━━━━━━━━━━`,
        extracted: {},
        isComplete: false,
        isAdminAction: true,
        quickReplies: ["⚠️ Cek Belum Verifikasi", "📊 Rekap Semua Petani", "🌶️ Analisis Harga Cabai", "📥 Ekspor Sheets"],
      };
    }

    // 3. Price anomaly / Pasar inquiry
    if (lower.includes("harga") || lower.includes("anomali") || lower.includes("pasar") || lower.includes("inflasi")) {
      const anomalyList = commodities
        .filter((c) => c.statusAnomali !== "NORMAL")
        .map(
          (c) =>
            `• *${c.nama}*: Rp ${c.hargaSekarang.toLocaleString("id-ID")}/kg (${c.perubahanPersen > 0 ? "+" : ""}${c.perubahanPersen}% | Status: *${c.statusAnomali}*)\n  📝 _${c.pesanAnomali || c.rekomendasiPetani}_`
        )
        .join("\n\n");

      return {
        reply: `🎖️ *Analisis Intelijen Pasar & Anomali Pangan*\n*Disiapkan untuk: ${activeAdmin.nama}*\n\nBerikut komoditas yang terdeteksi mengalami deviasi harga signifikan per ${new Date().toLocaleDateString("id-ID")}:\n\n${anomalyList}\n\n💡 *Rekomendasi Taktis Dinas:*\n1. *Intervensi Pasar Cabai:* Gelar Operasi Pasar Murah mandiri di sentra konsumen dan pasok langsung dari panen Kediri/Garut.\n2. *Subsidi Ongkos Angkut:* Manfaatkan dana BTT (Belanja Tidak Terduga) untuk subsidi logistik armada truk dari sentra surplus ke daerah defisit.\n3. *Fasilitasi Cold Storage:* Tampung kelebihan pasokan sementara di CAS (Controlled Atmosphere Storage).`,
        extracted: {},
        isComplete: false,
        isAdminAction: true,
        quickReplies: ["🌶️ Detail Petani Cabai", "🧅 Detail Petani Bawang", "📊 Rekap Semua Petani", "📥 Ekspor Sheets"],
      };
    }

    // 4. Commodity filtering (e.g. padi, cabai, bawang, jagung)
    if (lower.includes("padi") || lower.includes("cabai") || lower.includes("bawang") || lower.includes("jagung")) {
      const keyword = lower.includes("cabai")
        ? "cabai"
        : lower.includes("bawang")
        ? "bawang"
        : lower.includes("jagung")
        ? "jagung"
        : "padi";

      const filtered = farmers.filter(
        (f) => f.komoditas.toLowerCase().includes(keyword) || (f.varietas || "").toLowerCase().includes(keyword)
      );
      const cLuas = filtered.reduce((acc, f) => acc + (f.luasLahan || 0), 0).toFixed(1);
      const cPanen = filtered.reduce((acc, f) => acc + (f.estimasiHasilTon || 0), 0).toFixed(1);

      const list = filtered
        .slice(0, 5)
        .map(
          (f, i) =>
            `${i + 1}. *${f.nama}* (${f.noHp})\n   📍 ${f.kabupaten || f.alamat}\n   🌾 Varietas: ${f.varietas || "—"} | Lahan: *${f.luasLahan} Ha*\n   🗓️ Estimasi Panen: ${f.estimasiPanen} (~*${f.estimasiHasilTon} Ton*) [${f.statusVerifikasi}]`
        )
        .join("\n\n");

      return {
        reply: `🎖️ *Analisis Komoditas ${keyword.toUpperCase()} untuk Admin ${activeAdmin.nama}:*\n\n📊 *Ringkasan Agregat:*\n• Jumlah Petani Terdaftar: *${filtered.length} Petani*\n• Total Luas Lahan: *${cLuas} Hektar*\n• Estimasi Total Produksi: *${cPanen} Ton*\n\n📋 *Daftar Petani Terdata:*\n${list}\n\n💡 Seluruh data telah tercatat di Google Sheets real-time dan siap dianalisis data science.`,
        extracted: {},
        isComplete: false,
        isAdminAction: true,
        quickReplies: [
          `📥 Ekspor Data ${keyword.toUpperCase()}`,
          "📊 Rekap Semua Komoditas",
          "⚠️ Cek Belum Verifikasi",
          "📈 Analisis Harga Pasar",
        ],
      };
    }

    // 5. Export / Download
    if (
      lower.includes("ekspor") ||
      lower.includes("download") ||
      lower.includes("unduh") ||
      lower.includes("link") ||
      lower.includes("csv")
    ) {
      return {
        reply: `📥 *Akses Data Google Sheets & Ekspor CSV Siap!*\n\nBpk/Ibu ${activeAdmin.nama}, berikut tautan resmi penarikan database:\n\n• *Format CSV Master:* [/api/sheets/export.csv](/api/sheets/export.csv)\n• *Live Spreadsheet View:* [/api/sheets/live-view](/api/sheets/live-view)\n• *Total Record:* ${farmers.length} data petani mitra terdaftar\n• *Integritas Sinkronisasi:* 100% Synced ke Google Sheets Cloud\n\nFile CSV dapat langsung dibuka di Microsoft Excel, Google Sheets, atau diimpor ke Jupyter Notebook/Pandas untuk pemodelan data science.`,
        extracted: {},
        isComplete: false,
        isAdminAction: true,
        quickReplies: ["📊 Rekap Semua Petani", "🌾 Data Panen Padi", "🌶️ Data Petani Cabai"],
      };
    }

    // 5b. Google Drive & Sheets API Key Status & Security
    if (
      lower.includes("api key") ||
      lower.includes("drive") ||
      lower.includes("kunci api") ||
      lower.includes("keamanan") ||
      lower.includes("token")
    ) {
      const rawKey = process.env.GOOGLE_DRIVE_SHEETS_API_KEY;
      const isReady = !!rawKey && rawKey.length > 5;
      const masked = isReady
        ? `${rawKey!.slice(0, 4)}••••••••••••••••••••${rawKey!.slice(-4)}`
        : "Belum Dikonfigurasi";

      return {
        reply: `🔐 *Keamanan & Status Kredensial Google Drive / Sheets API*\n\nBpk/Ibu ${activeAdmin.nama}, kredensial API telah *diamankan di backend server*:\n\n• *Status Kunci:* ${isReady ? "🟢 TERPASANG & AKTIF" : "🔴 BELUM AKTIF"}\n• *Kunci Terproteksi:* \`${masked}\`\n• *Tingkat Keamanan:* *Server-Side Isolated Environment* (kunci tidak pernah dibagikan ke browser publik)\n• *Otoritas:* Read & Write Sinkronisasi Google Sheets / Drive Cloud\n• *Jumlah Data Tersinkronisasi:* *${farmers.length} Petani* (${totalPanen} Ton Proyeksi)\n\nAgent TaniAI siap mengeksekusi integrasi dan pembaruan data secara langsung dengan otorisasi kredensial ini.`,
        extracted: {},
        isComplete: false,
        isAdminAction: true,
        quickReplies: ["📥 Buka Live Sheets", "🌾 Rekap Semua Petani", "📊 Analisis Klaster Padi"],
      };
    }

    // 6. Default Executive Summary / Rekap
    const komoditasSummary = farmers.reduce((acc: any, f) => {
      acc[f.komoditas] = (acc[f.komoditas] || 0) + 1;
      return acc;
    }, {});
    const komoditasText = Object.entries(komoditasSummary)
      .map(([k, count]) => `• ${k}: *${count} Petani*`)
      .join("\n");

    return {
      reply: `🎖️ *Halo Bpk/Ibu ${activeAdmin.nama}!* \n*(Otoritas: ${activeAdmin.role} - ${activeAdmin.instansi})*\n\nBerikut ringkasan eksekutif database pertanian per ${new Date().toLocaleDateString("id-ID")}:\n\n📊 *Indikator Utama:* \n• Total Petani Terdata: *${farmers.length} Petani*\n• Total Luas Lahan: *${totalLuas} Hektar*\n• Proyeksi Total Panen: *${totalPanen} Ton*\n• Terverifikasi: *${farmers.length - unverified.length} Petani* (${unverified.length} menunggu verifikasi)\n\n🌾 *Komoditas Terdaftar:*\n${komoditasText}\n\nSilakan instruksikan analisis spesifik yang ingin Bpk/Ibu lakukan, seperti: *"analisis panen cabai"*, *"draf broadcast hama"*, *"tampilkan yang belum verifikasi"*, atau *"rekomendasi stabilisasi harga"*.`,
      extracted: {},
      isComplete: false,
      isAdminAction: true,
      quickReplies: ["📊 Analisis Klaster Padi", "🌶️ Rekomendasi Harga Cabai", "📢 Buat Draf Broadcast WA", "⚠️ Cek Belum Verifikasi", "📥 Ekspor CSV Sheets"],
    };
  }

  // Fast-path smalltalk 0ms (tanpa LLM/Laya): salam, identitas, makasih, bantuan.
  // Pola dijangkar + batas panjang agar tak membajak intent fungsional (ERP,
  // daftar, analitik). "oke/makasih" mengalah bila ada draf terbuka (konfirmasi).
  function handleFastSmalltalk(
    message: string, isAdmin: boolean, activeAdmin: AdminUser | undefined,
    effPhone: string | undefined, hasOpenDraft: boolean
  ): { reply: string; quickReplies: string[]; extracted: {}; isComplete: boolean; isAdminAction: boolean } | null {
    const clean = String(message || "").trim().toLowerCase();
    if (!clean || clean.length > 40) return null;
    const bare = (re: RegExp) => re.test(clean);
    // Salam — admin: ringkasan eksekutif yang sama via fallback deterministik.
    if (bare(/^(halo+|hallo+|hai+|hi+|hei+|pagi+|siang|sore|malam|selamat (pagi|siang|sore|malam)|assalamu'?alaikum|punten|sampurasun|permisi)[?!.\s]*$/)) {
      if (isAdmin && activeAdmin) {
        const fb: any = generateSmartAdminFallback(message, activeAdmin, getFarmers(), getCommodities(), {});
        return { reply: String(fb.reply || ""), quickReplies: fb.quickReplies || [], extracted: {}, isComplete: false, isAdminAction: true };
      }
      return {
        reply: "🌾 *Salam Berkah Petani!* Saya Kang Tani AI. Mau daftar lahan, cek harga pasar, atau konsultasi hama & pupuk?",
        quickReplies: ["Daftarkan Lahan Saya", "Cek Harga Pasar Hari Ini", "Konsultasi Hama Tanaman"],
        extracted: {}, isComplete: false, isAdminAction: false,
      };
    }
    // Identitas.
    if (bare(/^(aku siapa|siapa (saya|aku|gue)|kamu siapa|siapa kamu|who am i)\s*\??$/)) {
      if (isAdmin && activeAdmin) {
        return {
          reply: `👋 Halo Bpk/Ibu *${activeAdmin.nama}*!\n\nAnda terdaftar sebagai *${activeAdmin.role}* di sistem Kang Tani AI.\n🏢 *${activeAdmin.instansi}*\nAda yang bisa saya bantu?`,
          quickReplies: ["📊 Rekap Semua Petani", "🌶️ Analisis Anomali Cabai", "📥 Siapkan Ekspor Sheets"],
          extracted: {}, isComplete: false, isAdminAction: true,
        };
      }
      const me = getFarmers().find((f) => normalizePhone(f.noHp) === normalizePhone(effPhone));
      if (me) {
        return {
          reply: `👋 Halo *${me.nama}*!\n\nNomor ini terdaftar sebagai petani mitra (${me.komoditas || "-"}, ${me.luasLahan || "-"} Ha, ${me.kabupaten || me.alamat || "-"}). Status: *${me.statusVerifikasi}*. Ada yang bisa saya bantu?`,
          quickReplies: ["Cek Harga Pasar Hari Ini", "Konsultasi Hama Tanaman", "Cek Status Lahan Saya"],
          extracted: {}, isComplete: false, isAdminAction: false,
        };
      }
      return {
        reply: "👋 Halo! Nomor ini belum terdaftar sebagai petani mitra. Ketik *daftar* untuk mendaftarkan lahan, atau tanya harga pasar & hama langsung.",
        quickReplies: ["Daftarkan Lahan Saya", "Cek Harga Pasar Hari Ini"],
        extracted: {}, isComplete: false, isAdminAction: false,
      };
    }
    // Makasih/oke — mengalah bila ada draf terbuka.
    if (!hasOpenDraft && clean.length <= 30 && bare(/^(makasih|terima kasih|thanks?|thank you|oke+|ok+|okay|siap+|baik+|mantap+|sip+)( banyak| banget)?[!.\s]*$/)) {
      return {
        reply: isAdmin ? "Sama-sama, Bpk/Ibu! 🙏 Ada lagi yang bisa saya bantu?" : "Sama-sama! 🙏 Ada lagi yang bisa saya bantu?",
        quickReplies: isAdmin ? ["📊 Rekap Semua Petani", "🌶️ Analisis Anomali Cabai"] : ["Cek Harga Pasar Hari Ini", "Konsultasi Hama Tanaman"],
        extracted: {}, isComplete: false, isAdminAction: isAdmin,
      };
    }
    // Bantuan.
    if (clean.length <= 30 && bare(/^(bantuan|help|tolong|bisa apa|menu|panduan|info|fitur)[?.\s]*$/)) {
      if (isAdmin && activeAdmin) {
        return {
          reply: `🤖 *Bantuan Kang Tani AI (Admin)*\n\n• *Rekap & laporan* — "rekap semua petani", "analisis panen cabai"\n• *Verifikasi* — "tampilkan yang belum verifikasi"\n• *Broadcast* — "draf broadcast hama", "peringatan harga"\n• *Kas/Stok/HPP* — "catat kas", "stok urea keluar", "hitung hpp"\n• *Data* — "ekspor csv", "buka sheets"`,
          quickReplies: ["📊 Rekap Semua Petani", "Verifikasi Semua", "Buat Draf Broadcast WA"],
          extracted: {}, isComplete: false, isAdminAction: true,
        };
      }
      return {
        reply: `🤖 *Bantuan Kang Tani AI*\n\n• *Daftar lahan* — ketik "daftar" lalu ikuti panduan\n• *Harga pasar* — "cek harga cabai hari ini"\n• *Hama & pupuk* — ceritakan gejala + komoditas\n• *Status lahan* — "cek status lahan saya"`,
        quickReplies: ["Daftarkan Lahan Saya", "Cek Harga Pasar Hari Ini", "Konsultasi Hama Tanaman"],
        extracted: {}, isComplete: false, isAdminAction: false,
      };
    }
    return null;
  }

  // Router precedence eksplisit (telemetri + dokumen; cabang tetap early-return):
  // batalkan > ERP > supplier > registrasi > analitik > harga > hama > smalltalk > LLM.
  function detectTopIntent(
    message: string, isAdmin: boolean, activeAdmin: AdminUser | undefined,
    effPhone: string | undefined, hasOpenDraft: boolean
  ): string {
    const lower = String(message || "").toLowerCase();
    if (/^\s*batal/i.test(message || "")) return "cancel";
    if (detectErpIntent(lower, null) && !(/supplier|suplier|distributor/.test(lower) && /catat|tambah|daftar|baru/.test(lower) && !/\b(masuk|keluar)\b/.test(lower) && !ERP_QTY_UNIT_RE.test(lower))) return "erp"; // P0-6 telemetri
    if (isSupplierIntent(message)) return "supplier";
    if (isRegistrationQuery(lower) && !isListingQuery(lower) && !/daftar harga/.test(lower)) return "register"; // P0-2 telemetri
    if (isAdmin && isAnalyticsQuery(lower)) return "analytics";
    if (/harga|pasar|anomali/.test(lower)) return "price";
    if (/hama|penyakit|wereng|ulat|tikus|keong|sundep|blas|kresek|tungro/.test(lower)) return "hama";
    if (handleFastSmalltalk(message, isAdmin, activeAdmin, effPhone, hasOpenDraft)) return "smalltalk";
    return "llm";
  }

  function resolveChatFarmer(senderPhone: string | undefined, text: string): FarmerRecord | null {
    const scope = resolveErpScope(senderPhone);
    if (scope.farmerId) return getFarmers().find((f) => f.id === scope.farmerId) || null;
    if (!scope.isAdmin) return null;
    const phoneInText = String(text || "").match(/(\+?62[\d\s\-.]{9,}|08[\d\s\-.]{9,})/);
    if (phoneInText) {
      const norm = normalizePhone(phoneInText[1]);
      const byPhone = getFarmers().find((f) => normalizePhone(f.noHp) === norm);
      if (byPhone) return byPhone;
    }
    const lower = String(text || "").toLowerCase();
    const byName = getFarmers().find((f) => f.nama && f.nama.length >= 4 && matchNameInText(lower, f.nama));
    return byName || null;
  }

  function resolveChatSupplier(senderPhone: string | undefined, text: string): SupplierRecord | null {
    const scope = resolveErpScope(senderPhone);
    if (scope.supplierId) return getSuppliers().find((s) => s.id === scope.supplierId) || null;
    if (!scope.isAdmin) return null;
    const lower = String(text || "").toLowerCase();
    const byName = getSuppliers().find((s) => s.nama && s.nama.length >= 4 && matchNameInText(lower, s.nama));
    return byName || null;
  }

  async function handleErpChat(opts: {
    intent: "cash" | "stock" | "hpp";
    message: string;
    senderPhone?: string;
    cashDraft: Partial<CashTransaction>;
    stockDraft: Partial<StockMutation>;
    hppDraft: HppChatDraft;
  }): Promise<any | null> {
    const { intent, message, senderPhone } = opts;
    const scope = resolveErpScope(senderPhone);

    if (intent === "cash") {
      if (!scope.isAdmin && !scope.farmerId) {
        return { reply: "⚠️ Nomor ini belum terdaftar sebagai petani/admin. Minta PPL mendaftarkan nomor Anda dulu via menu Admin.", quickReplies: ["Lihat Contoh Format"], isComplete: false };
      }
      const { extracted } = extractCashFromText(message, opts.cashDraft);
      const farmer = resolveChatFarmer(senderPhone, message);
      const merged: any = { ...extracted, farmerId: farmer ? farmer.id : (extracted as any).farmerId };
      const check = checkCashCompleteness(merged);
      if (!check.isComplete) {
        const p = formatIncompleteErpPrompt("cash", {
          Jenis: merged.jenis, Kategori: merged.kategori,
          Nominal: merged.jumlahRp !== undefined ? `Rp ${Number(merged.jumlahRp).toLocaleString("id-ID")}` : undefined,
          Komoditas: merged.komoditas, Petani: farmer ? farmer.nama : undefined,
        }, check.missingFields);
        return { reply: p.reply, quickReplies: p.quickReplies, extractedCash: merged, isComplete: false };
      }
      const r = processCashEntry({ ...merged, senderPhone });
      if (r.status !== 201) {
        return { reply: `⚠️ Gagal mencatat kas: ${r.body.error}`, quickReplies: ["Coba Lagi", "Lihat Contoh Format"], extractedCash: merged, isComplete: false };
      }
      const sum = cashSaldo(getCash().filter((c) => c.farmerId === merged.farmerId));
      return {
        reply: formatSuccessCash(r.body as CashTransaction, sum),
        quickReplies: ["Lihat Saldo Kas", "Hitung HPP", "Catat Lagi"], extractedCash: {}, savedCash: r.body, isComplete: true,
      };
    }

    if (intent === "stock") {
      if (!scope.isAdmin && !scope.supplierId) {
        return { reply: "⚠️ Nomor ini belum terdaftar sebagai kios/admin. Minta PPL mendaftarkan nomor Anda dulu via menu Admin.", quickReplies: ["Lihat Contoh Format"], isComplete: false };
      }
      const { extracted } = extractStockFromText(message, opts.stockDraft);
      const supplier = resolveChatSupplier(senderPhone, message);
      const merged: any = { ...extracted, supplierId: supplier ? supplier.id : (extracted as any).supplierId };
      const check = checkStockCompleteness(merged);
      if (!check.isComplete) {
        const p = formatIncompleteErpPrompt("stock", {
          Produk: merged.produk, Arah: merged.arah,
          Jumlah: merged.qty !== undefined ? `${merged.qty} ${merged.satuan || ""}`.trim() : undefined,
          Kios: supplier ? supplier.nama : undefined,
        }, check.missingFields);
        return { reply: p.reply, quickReplies: p.quickReplies, extractedStock: merged, isComplete: false };
      }
      const r = processStockEntry({ ...merged, senderPhone });
      if (r.status !== 201) {
        return { reply: `⚠️ Gagal mencatat stok: ${r.body.error}`, quickReplies: ["Coba Lagi", "Lihat Contoh Format"], extractedStock: merged, isComplete: false };
      }
      const sisa = (stockSaldo(merged.supplierId, merged.produk).find((s) => s.satuan === merged.satuan)?.saldo) || 0;
      return {
        reply: formatSuccessStock(r.body as StockMutation, sisa),
        quickReplies: ["Cek Sisa Stok", "Catat Lagi"], extractedStock: {}, savedStock: r.body, isComplete: true,
      };
    }

    // hpp
    if (!scope.isAdmin && !scope.farmerId) {
      return { reply: "⚠️ Nomor ini belum terdaftar sebagai petani/admin. Minta PPL mendaftarkan nomor Anda dulu via menu Admin.", quickReplies: ["Lihat Contoh Format"], isComplete: false };
    }
    const { extracted } = extractHppFromText(message, opts.hppDraft);
    const farmer = resolveChatFarmer(senderPhone, message);
    const merged: HppChatDraft = { ...extracted, farmerId: farmer ? farmer.id : extracted.farmerId };
    const check = checkHppCompleteness(merged);
    if (!check.isComplete) {
      const p = formatIncompleteErpPrompt("hpp", {
        Komoditas: merged.komoditas, Musim: merged.musimTanam,
        "Volume panen": merged.volumePanenKg !== undefined ? `${merged.volumePanenKg} kg` : undefined,
        "Harga jual": merged.hargaJualPerKg !== undefined ? `Rp ${merged.hargaJualPerKg.toLocaleString("id-ID")}/kg` : undefined,
        Petani: farmer ? farmer.nama : undefined,
      }, check.missingFields);
      return { reply: p.reply, quickReplies: p.quickReplies, extractedHpp: merged, isComplete: false };
    }
    const r = processHppGenerate({ ...merged, senderPhone });
    if (r.status !== 201) {
      return { reply: `⚠️ Gagal menghitung HPP: ${r.body.error}`, quickReplies: ["Coba Lagi", "Lihat Contoh Format"], extractedHpp: merged, isComplete: false };
    }
    return {
      reply: formatSuccessHpp(r.body as HppReport),
      quickReplies: ["Hitung Lagi", "Catat Biaya"], extractedHpp: {}, savedHpp: r.body, isComplete: true,
    };
  }

  // 1. Targeted & Summarized Context Builder (No massive raw JSON dumps!)
  function buildLeanTargetedContext(message: string, isAdmin: boolean) {
    const lower = (message || "").toLowerCase();
    const farmersDb = getFarmers();
    const commoditiesDb = getCommodities();

    const totalLuas = farmersDb.reduce((acc, f) => acc + (f.luasLahan || 0), 0).toFixed(1);
    const totalPanen = farmersDb.reduce((acc, f) => acc + (f.estimasiHasilTon || 0), 0).toFixed(1);
    const unverified = farmersDb.filter((f) => f.statusVerifikasi !== "Terverifikasi");

    // Aggregate stats per crop
    const cropSummary: Record<string, { count: number; luas: number; ton: number }> = {};
    for (const f of farmersDb) {
      const key = f.komoditas ? f.komoditas.split(" ")[0] : "Lainnya";
      if (!cropSummary[key]) cropSummary[key] = { count: 0, luas: 0, ton: 0 };
      cropSummary[key].count += 1;
      cropSummary[key].luas += f.luasLahan || 0;
      cropSummary[key].ton += f.estimasiHasilTon || 0;
    }
    const cropLine = Object.entries(cropSummary)
      .map(([k, v]) => `${k}: ${v.count} petani (${v.luas.toFixed(1)} Ha, ~${v.ton.toFixed(1)} Ton)`)
      .join(" | ");

    // Targeted on-demand retrieval: only attach specific records if asked!
    const mentionsCabai = lower.includes("cabai") || lower.includes("rawit");
    const mentionsPadi = lower.includes("padi") || lower.includes("beras");
    const mentionsBawang = lower.includes("bawang");
    const mentionsJagung = lower.includes("jagung");
    const mentionsVerifikasi = lower.includes("verifikasi") || lower.includes("pending") || lower.includes("belum");
    const mentionsAll = lower.includes("semua petani") || lower.includes("daftar semua") || lower.includes("rekap semua") || lower.includes("seluruh petani") || lower.includes("direktori");

    const kabList = ["subang", "karawang", "brebes", "kediri", "malang", "blitar", "garut", "cianjur", "nganjuk"];
    const matchedKab = kabList.find((k) => lower.includes(k));

    const matchedFarmer = farmersDb.find((f) => {
      const fn = f.nama.toLowerCase().replace(/^(pak|bu|bapak|ibu)\s+/, "");
      return fn.length > 2 && lower.includes(fn);
    });

    let targetedDetails = "";
    let detailsType = "none";

    if (matchedFarmer) {
      detailsType = "single_farmer";
      targetedDetails = `DATA DETAIL PETANI YANG DITANYAKAN:
- Nama: ${matchedFarmer.nama} (ID: ${matchedFarmer.id})
- Kontak: ${isAdmin ? maskPhone(matchedFarmer.noHp) : "(disembunyikan — hanya admin)"}
- Komoditas: ${matchedFarmer.komoditas} (${matchedFarmer.varietas || "Unggul"})
- Luas: ${matchedFarmer.luasLahan} Ha | Panen: ${matchedFarmer.estimasiPanen} (~${matchedFarmer.estimasiHasilTon} Ton)
- Lokasi: ${matchedFarmer.alamat}, ${matchedFarmer.kabupaten}
- Status: ${matchedFarmer.statusVerifikasi}`;
    } else if (mentionsVerifikasi) {
      detailsType = "unverified_list";
      targetedDetails = `DATA PETANI BELUM DIVERIFIKASI (${unverified.length} orang):
${unverified.map((u) => `• ${u.nama} | ${u.komoditas} ${u.luasLahan} Ha | ${u.kabupaten}`).join("\n") || "Semua sudah terverifikasi."}`;
    } else if (matchedKab) {
      detailsType = `kabupaten_${matchedKab}`;
      const kabFarmers = farmersDb.filter((f) => (f.kabupaten || "").toLowerCase().includes(matchedKab));
      targetedDetails = `DATA PETANI DI KABUPATEN ${matchedKab.toUpperCase()} (${kabFarmers.length} orang):
${kabFarmers.slice(0, 5).map((f) => `• ${f.nama} | ${f.komoditas} ${f.luasLahan} Ha | Panen: ${f.estimasiPanen}`).join("\n")}`;
    } else if (mentionsCabai || mentionsPadi || mentionsBawang || mentionsJagung) {
      const cropName = mentionsCabai ? "Cabai" : mentionsPadi ? "Padi" : mentionsBawang ? "Bawang" : "Jagung";
      detailsType = `crop_${cropName}`;
      const matchedFarmers = farmersDb.filter((f) => (f.komoditas || "").toLowerCase().includes(cropName.toLowerCase()));
      const matchedCom = commoditiesDb.find((c) => c.nama.toLowerCase().includes(cropName.toLowerCase()));
      targetedDetails = `DATA SPESIFIK KOMODITAS ${cropName.toUpperCase()}:
${matchedCom ? `• Harga live TIDAK ada di konteks (data seed basi) — JANGAN sebut angka; arahkan user: "cek harga ${cropName}".` : ""}
• Petani Terdata (${matchedFarmers.length} orang):
${matchedFarmers.slice(0, 5).map((f) => `• ${f.nama} (${f.kabupaten || f.alamat}, ${f.luasLahan} Ha, est. ${f.estimasiHasilTon} Ton, panen ${f.estimasiPanen})`).join("\n")}`;
    } else if (mentionsAll && isAdmin) {
      detailsType = "directory";
      targetedDetails = `DIREKTORI RINGKAS (Total ${farmersDb.length} petani):
${farmersDb.slice(0, 8).map((f) => `• ${f.nama} | ${f.komoditas} ${f.luasLahan} Ha | ${f.kabupaten} | Panen: ${f.estimasiPanen}`).join("\n")}
${farmersDb.length > 8 ? `...dan ${farmersDb.length - 8} petani lainnya tercatat di Google Sheets.` : ""}`;
    }

    // ANTI-BASI: seed commoditiesDb berumur hari/minggu — angka Rp & status trennya
    // PERNAH dikutip LLM sebagai "hari ini" (kasus Rp78.500). Konteks hanya bawa
    // NAMA komoditas; angka pasti selalu via jalur harga live. Aturan prompt no.4
    // di kedua system prompt adalah backstop kedua.
    let marketHighlight = "";
    if (lower.includes("harga") || lower.includes("pasar") || mentionsCabai || mentionsPadi || mentionsBawang || mentionsJagung) {
      marketHighlight = `KOMODITAS PANTAUAN PASAR (nama saja — angka & tren di konteks ini BASI, JANGAN dikutip):
${commoditiesDb.map((c) => `• ${c.nama}`).join("\n")}
Angka rupiah pasti HANYA dari jawaban "cek harga <komoditas>" (jalur live).`;
    } else {
      const anomalies = commoditiesDb.filter((c) => c.statusAnomali !== "NORMAL");
      if (anomalies.length > 0) {
        marketHighlight = `KOMODITAS PANTAUAN: ${anomalies.map((a) => a.nama).join(", ")}. Angka & status tren terkini TIDAK tersedia di konteks ini — JANGAN dikarang; arahkan user bertanya "cek harga <komoditas>".`;
      }
    }

    return {
      summary: `RINGKASAN STATISTIK: ${farmersDb.length} Petani Terdata, Luas ${totalLuas} Ha, Proyeksi Panen ${totalPanen} Ton.\nKomoditas: ${cropLine}.\nBelum Diverifikasi: ${unverified.length} petani.`,
      targetedDetails,
      marketHighlight,
      detailsType,
    };
  }

  return {
    generateSmartAdminFallback, handleFastSmalltalk, detectTopIntent,
    resolveChatFarmer, resolveChatSupplier, handleErpChat, buildLeanTargetedContext,
  };
}
