// F3: route ekspor CSV + live-view Sheets. Pola domain:
// registerXxxRoutes(app, deps) dengan dependensi eksplisit (tanpa akses
// global server.ts).
import type {
  CashTransaction, FarmerRecord, StockMutation, SupplierRecord,
} from "../../src/types";
import { requireSession } from "../session";
import { escAttr, escHtml } from "../util";
import { drainSheetsQueue, getSheetsRemote, getSheetsStatus } from "../sheets-sync";

export interface SheetsDeps {
  getFarmers: () => FarmerRecord[];
  getSuppliers: () => SupplierRecord[];
  getCash: () => CashTransaction[];
  getStock: () => StockMutation[];
  resolveErpScope: (senderPhone?: string) => { isAdmin: boolean; farmerId: string | null; supplierId: string | null };
  cleanHost: (h: unknown, fb?: string) => string;
  requireRequesterAdmin: (body: any, sessionAdmin?: any) => { ok: boolean; error?: string };
}

function csvCell(val: any): string {
  if (val === null || val === undefined) return '""';
  let str = String(val).replace(/"/g, '""');
  if (/^[=+\-@]/.test(str)) {
    str = "'" + str;
  }
  return `"${str}"`;
}

export function registerSheetsRoutes(app: any, deps: SheetsDeps): void {
  // GET CSV export for suppliers (Google Sheets Lembar 2)
  app.get("/api/sheets/suppliers/export.csv", requireSession(), (_req: any, res: any) => {
    const headers = [
      "ID Supplier",
      "Waktu Terdaftar",
      "Nama Supplier / Kios",
      "Kategori Usaha",
      "Kontak WhatsApp",
      "Alamat",
      "Kabupaten",
      "Status Kemitraan",
      "Produk Unggulan",
      "Stok Tersedia",
      "Radius Layanan (Km)",
      "Jam Buka",
      "Petani Binaan Terhubung",
      "Latitude",
      "Longitude",
      "Catatan",
    ];

    const rows = deps.getSuppliers().map((s, idx) => [
      s.id,
      (s as any).timestamp || `2026-09-${String(10 + (idx % 15)).padStart(2, "0")} 08:00:00`,
      `"${(s.nama || "").replace(/"/g, '""')}"`,
      `"${(s.kategori || "").replace(/"/g, '""')}"`,
      `"${(s.kontak || "").replace(/"/g, '""')}"`,
      `"${(s.alamat || "").replace(/"/g, '""')}"`,
      `"${(s.kabupaten || "").replace(/"/g, '""')}"`,
      `"${(s.statusKemitraan || "").replace(/"/g, '""')}"`,
      `"${((s.produkUnggulan || []).join("; ")).replace(/"/g, '""')}"`,
      `"${((s as any).stokTersedia || "").replace(/"/g, '""')}"`,
      (s as any).radiusLayananKm || 25,
      `"${((s as any).jamBuka || "").replace(/"/g, '""')}"`,
      (s as any).petaniBinaanCount || 10,
      s.latitude,
      s.longitude,
      `"${((s as any).catatan || "").replace(/"/g, '""')}"`,
    ]);

    const csvContent = [headers.join(","), ...rows.map((r) => r.join(","))].join("\n");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="TaniAI_Suppliers_Database.csv"');
    res.send(csvContent);
  });

  // GET ekspor CSV kas tani (Lembar 3)
  app.get("/api/sheets/cash/export.csv", requireSession(), (req: any, res: any) => {
    const q = req.query as any;
    const scope = deps.resolveErpScope(q.senderPhone);
    let rows = [...deps.getCash()];
    if (scope.farmerId) rows = rows.filter((c) => c.farmerId === scope.farmerId);
    else if (q.farmerId) rows = rows.filter((c) => c.farmerId === q.farmerId);
    const headers = ["ID", "Farmer ID", "Tanggal", "Jenis", "Kategori", "Jumlah (Rp)", "Komoditas", "Musim Tanam", "Catatan", "Dicatat Oleh", "Waktu Catat"];
    const body = rows.map((c) => [
      csvCell(c.id), csvCell(c.farmerId), csvCell(c.tanggal), csvCell(c.jenis), csvCell(c.kategori),
      c.jumlahRp, csvCell(c.komoditas || ""), csvCell((c as any).musimTanam || ""), csvCell(c.catatan || ""),
      csvCell(c.dicatatOleh), csvCell(c.waktuCatat),
    ]);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="TaniAI_Kas_Tani.csv"');
    res.send("﻿" + [headers.join(","), ...body.map((r) => r.join(","))].join("\n"));
  });

  // GET ekspor CSV stok kios (Lembar 4)
  app.get("/api/sheets/stock/export.csv", requireSession(), (req: any, res: any) => {
    const q = req.query as any;
    const scope = deps.resolveErpScope(q.senderPhone);
    let rows = [...deps.getStock()];
    if (scope.supplierId) rows = rows.filter((m) => m.supplierId === scope.supplierId);
    else if (q.supplierId) rows = rows.filter((m) => m.supplierId === q.supplierId);
    const headers = ["ID", "Supplier ID", "Produk", "Satuan", "Arah", "Qty", "Harga Satuan (Rp)", "Tanggal", "Keterangan", "Dicatat Oleh", "Waktu Catat"];
    const body = rows.map((m) => [
      csvCell(m.id), csvCell(m.supplierId), csvCell(m.produk), csvCell(m.satuan), csvCell(m.arah),
      m.qty, (m as any).hargaSatuanRp ?? "", csvCell(m.tanggal), csvCell((m as any).keterangan || ""),
      csvCell(m.dicatatOleh), csvCell(m.waktuCatat),
    ]);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="TaniAI_Stok_Kios.csv"');
    res.send("﻿" + [headers.join(","), ...body.map((r) => r.join(","))].join("\n"));
  });
  // GET CSV export for farmers (Google Sheets Lembar 1)
  app.get("/api/sheets/export.csv", requireSession(), (_req: any, res: any) => {
    const headers = [
      "ID",
      "Waktu Pencatatan",
      "Nama Petani",
      "Nomor WhatsApp",
      "Alamat / Desa",
      "Kabupaten / Provinsi",
      "Luas Lahan (Ha)",
      "Komoditas",
      "Varietas",
      "Estimasi Panen",
      "Estimasi Hasil (Ton)",
      "Status Verifikasi",
      "Catatan Rekomendasi AI",
    ];

    const sanitizeCsv = (val: any) => {
      if (val === null || val === undefined) return '""';
      let str = String(val).replace(/"/g, '""');
      if (/^[=+\-@]/.test(str)) {
        str = "'" + str;
      }
      return `"${str}"`;
    };

    const rows = deps.getFarmers().map((f) => [
      sanitizeCsv(f.id),
      sanitizeCsv(f.timestamp),
      sanitizeCsv(f.nama),
      sanitizeCsv(f.noHp),
      sanitizeCsv(f.alamat),
      sanitizeCsv(f.kabupaten || ""),
      f.luasLahan,
      sanitizeCsv(f.komoditas),
      sanitizeCsv(f.varietas || ""),
      sanitizeCsv(f.estimasiPanen),
      f.estimasiHasilTon,
      sanitizeCsv(f.statusVerifikasi),
      sanitizeCsv(f.catatanAI || ""),
    ]);

    const csvContent = "\uFEFF" + [headers.join(","), ...rows.map((r) => r.join(","))].join("\n");
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="TaniAI_Database_Petani_GoogleSheets.csv"');
    res.send(csvContent);
  });

  // Status cermin Sheets write-behind (terbuka; tanpa rahasia di output).
  app.get("/api/sheets/status", async (_req: any, res: any) => {
    res.json({ ...getSheetsStatus(), remote: await getSheetsRemote() });
  });

  // Paksa kirim antrean sekarang (Admin Utama bersesi).
  app.post("/api/sheets/sync-now", requireSession(), async (req: any, res: any) => {
    const gate = deps.requireRequesterAdmin(req.body, (req as any).sessionAdmin);
    if (!gate.ok) {
      return res.status(403).json({ error: gate.error });
    }
    try {
      const r = await drainSheetsQueue("manual");
      res.json(r);
    } catch (e: any) {
      res.status(502).json({ error: "Gagal sinkronisasi", detail: String(e?.message || e) });
    }
  });

  // Standalone Google Sheets Live View Web Page with authentic spreadsheet UI & interaction
  app.get("/api/sheets/live-view", requireSession(), (req: any, res: any) => {
    const farmers = deps.getFarmers();
    const totalLuas = farmers.reduce((acc, f) => acc + (f.luasLahan || 0), 0).toFixed(1);
    const totalTon = farmers.reduce((acc, f) => acc + (f.estimasiHasilTon || 0), 0).toFixed(1);
    const protoRaw = String(req.headers["x-forwarded-proto"] || req.protocol || "https").split(",")[0].trim();
    const protocol = protoRaw === "http" ? "http" : "https";
    const host = deps.cleanHost(req.get("host"));
    const fullCsvUrl = `${protocol}://${host}/api/sheets/export.csv`;

    const rowsHtml = farmers
      .map(
        (f, idx) => `
      <tr class="farmer-row hover:bg-emerald-50/50 transition-colors" data-nama="${escAttr((f.nama || "").toLowerCase())}" data-komoditas="${escAttr((f.komoditas || "").toLowerCase())}" data-alamat="${escAttr((f.alamat || "").toLowerCase())}">
        <td class="row-num select-none">${idx + 2}</td>
        <td class="cell font-mono font-semibold text-emerald-800" data-col="A" data-row="${idx + 2}">${escHtml(f.id)}</td>
        <td class="cell text-slate-500 font-mono text-xs" data-col="B" data-row="${idx + 2}">${escHtml(f.timestamp)}</td>
        <td class="cell font-semibold text-slate-900" data-col="C" data-row="${idx + 2}">${escHtml(f.nama)}</td>
        <td class="cell font-mono text-slate-700" data-col="D" data-row="${idx + 2}">${escHtml(f.noHp)}</td>
        <td class="cell text-slate-700" data-col="E" data-row="${idx + 2}">${escHtml(f.alamat)}</td>
        <td class="cell text-slate-700" data-col="F" data-row="${idx + 2}">${escHtml(f.kabupaten || "—")}</td>
        <td class="cell text-right font-mono font-bold text-emerald-900 bg-emerald-50/40" data-col="G" data-row="${idx + 2}">${Number(f.luasLahan || 0).toFixed(1)}</td>
        <td class="cell font-medium text-slate-800" data-col="H" data-row="${idx + 2}">${escHtml(f.komoditas)}</td>
        <td class="cell text-slate-600" data-col="I" data-row="${idx + 2}">${escHtml(f.varietas || "—")}</td>
        <td class="cell text-slate-700" data-col="J" data-row="${idx + 2}">${escHtml(f.estimasiPanen)}</td>
        <td class="cell text-right font-mono font-bold text-amber-900 bg-amber-50/40" data-col="K" data-row="${idx + 2}">${Number(f.estimasiHasilTon || 0).toFixed(1)}</td>
        <td class="cell text-center" data-col="L" data-row="${idx + 2}"><span class="badge">${escHtml(f.statusVerifikasi)}</span></td>
        <td class="cell text-slate-600 max-w-sm truncate" data-col="M" data-row="${idx + 2}" title="${escAttr(f.catatanAI || "")}">${escHtml(f.catatanAI || "—")}</td>
      </tr>`
      )
      .join("\n");
    const html = `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="UTF-8">
  <title>Petani_TaniAI_2026_Database_Master - Google Sheets</title>
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <script src="https://cdn.tailwindcss.com"></script>
  <link rel="icon" href="https://ssl.gstatic.com/docs/spreadsheets/favicon3.ico">
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background-color: #f8fafc; color: #1e293b; }
    table { border-collapse: collapse; width: 100%; font-size: 12px; }
    th, td { border: 1px solid #cbd5e1; padding: 6px 10px; white-space: nowrap; }
    th { background: #f8fafc; color: #475569; position: sticky; top: 0; z-index: 10; font-weight: 600; text-align: left; }
    .col-header { text-align: center; color: #64748b; font-size: 11px; font-weight: 600; background: #f1f5f9; }
    .row-num { background: #f1f5f9; text-align: center; color: #64748b; font-family: monospace; width: 42px; font-size: 11px; }
    .badge { background: #dcfce7; color: #166534; padding: 2px 8px; border-radius: 9999px; font-size: 11px; font-weight: 600; border: 1px solid #bbf7d0; display: inline-block; }
    .cell-selected { outline: 2px solid #059669 !important; background-color: #ecfdf5 !important; position: relative; z-index: 2; }
    .scrollbar-thin::-webkit-scrollbar { height: 7px; width: 7px; }
    .scrollbar-thin::-webkit-scrollbar-thumb { background: #cbd5e1; border-radius: 4px; }
  </style>
</head>
<body class="bg-slate-100 flex flex-col h-screen overflow-hidden">
  <!-- Google Sheets Top Bar -->
  <header class="bg-white border-b border-slate-200 px-4 py-2 flex items-center justify-between shrink-0 shadow-2xs">
    <div class="flex items-center space-x-3">
      <!-- Sheets Green Logo -->
      <div class="w-9 h-9 rounded-lg bg-emerald-600 text-white flex items-center justify-center shadow-xs">
        <svg class="w-5 h-5" fill="currentColor" viewBox="0 0 24 24">
          <path d="M19 3H5c-1.1 0-2 .9-2 2v14c0 1.1.9 2 2 2h14c1.1 0 2-.9 2-2V5c0-1.1-.9-2-2-2zm-7 14H6v-2h6v2zm0-4H6v-2h6v2zm0-4H6V7h6v2zm6 8h-4v-2h4v2zm0-4h-4v-2h4v2zm0-4h-4V7h4v2z"/>
        </svg>
      </div>
      <div>
        <div class="flex items-center space-x-2">
          <span class="font-bold text-slate-900 text-base">Petani_TaniAI_2026_Database_Master</span>
          <span class="bg-emerald-100 text-emerald-800 text-[10px] font-semibold px-2 py-0.5 rounded-full border border-emerald-300">
            Live Web Spreadsheet
          </span>
          <span class="text-xs text-slate-400 hidden sm:inline">&bull; Tersimpan otomatis</span>
        </div>
        <!-- Menus -->
        <div class="flex items-center space-x-3 text-xs text-slate-600 mt-0.5">
          <span class="hover:text-emerald-700 cursor-pointer font-medium">File</span>
          <span class="hover:text-emerald-700 cursor-pointer font-medium">Edit</span>
          <span class="hover:text-emerald-700 cursor-pointer font-medium">Tampilan</span>
          <span class="hover:text-emerald-700 cursor-pointer font-medium">Sisipkan</span>
          <span class="hover:text-emerald-700 cursor-pointer font-medium">Format</span>
          <span class="hover:text-emerald-700 cursor-pointer font-medium">Data</span>
          <span class="hover:text-emerald-700 cursor-pointer font-medium">Alat</span>
          <span class="hover:text-emerald-700 cursor-pointer font-medium">Ekstensi</span>
          <span class="hover:text-emerald-700 cursor-pointer font-medium">Bantuan</span>
        </div>
      </div>
    </div>

    <!-- Quick Action Buttons -->
    <div class="flex items-center space-x-2">
      <button onclick="copyAllTSV()" class="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-medium flex items-center space-x-1.5 transition cursor-pointer" title="Salin semua data tabel untuk di-paste (Ctrl+V) langsung ke Google Sheets">
        <span>📋 Salin Data (TSV)</span>
      </button>

      <button onclick="copyImportFormula()" class="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-medium flex items-center space-x-1.5 transition cursor-pointer" title="Salin rumus =IMPORTDATA untuk live sync">
        <span>🔗 Salin Rumus Live</span>
      </button>

      <a href="/api/sheets/export.csv" download class="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-semibold flex items-center space-x-1.5 shadow-sm transition cursor-pointer">
        <span>📥 Unduh .CSV</span>
      </a>

      <button onclick="openDocsGoogle()" class="px-3.5 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-semibold flex items-center space-x-1.5 shadow-sm transition cursor-pointer" title="Buka docs.google.com dengan panduan paste instan">
        <span>🌐 Buka di docs.google.com</span>
      </button>
    </div>
  </header>

  <!-- Formula Bar & Filter Toolbar -->
  <div class="bg-slate-50 border-b border-slate-200 px-4 py-1.5 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
    <div class="flex items-center space-x-2 w-full sm:w-auto">
      <div id="cellCoord" class="bg-white border border-slate-300 rounded px-2.5 py-1 font-mono text-slate-800 font-bold text-xs min-w-[50px] text-center shadow-2xs">
        C2
      </div>
      <div class="text-slate-400 font-serif italic text-sm select-none px-1">
        fx
      </div>
      <input id="formulaInput" type="text" readonly value="${farmers[0]?.nama || ""}" class="bg-white border border-slate-300 rounded px-3 py-1 text-slate-800 text-xs flex-1 sm:w-96 font-mono shadow-2xs focus:outline-none" />
    </div>

    <!-- Search / Filter Box -->
    <div class="flex items-center space-x-2">
      <div class="relative">
        <input id="searchInput" type="text" onkeyup="filterTable()" placeholder="Cari nama, komoditas, desa..." class="pl-3 pr-3 py-1 text-xs bg-white border border-slate-300 rounded-lg focus:outline-none focus:ring-1 focus:ring-emerald-500 w-52 sm:w-64" />
      </div>
      <button onclick="window.location.reload()" class="px-2.5 py-1 rounded-lg bg-white border border-slate-300 hover:bg-slate-100 text-slate-700 transition cursor-pointer font-medium" title="Perbarui data terbaru">
        🔄 Refresh
      </button>
    </div>
  </div>

  <!-- Notification Banner -->
  <div id="toastBanner" class="hidden bg-emerald-700 text-white text-xs px-4 py-1.5 flex items-center justify-between transition-all">
    <span id="toastText">Data berhasil disalin!</span>
    <button onclick="document.getElementById('toastBanner').classList.add('hidden')" class="text-white/80 hover:text-white font-bold ml-4">✕</button>
  </div>

  <!-- Spreadsheet Data Table Container -->
  <div class="flex-1 overflow-auto bg-white scrollbar-thin">
    <table id="farmerTable" class="w-full">
      <thead>
        <tr>
          <th class="row-num select-none">#</th>
          <th class="col-header min-w-[90px]"><span class="block text-[10px] text-slate-400">A</span>ID Petani</th>
          <th class="col-header min-w-[130px]"><span class="block text-[10px] text-slate-400">B</span>Waktu Registrasi</th>
          <th class="col-header min-w-[160px]"><span class="block text-[10px] text-slate-400">C</span>Nama Petani</th>
          <th class="col-header min-w-[130px]"><span class="block text-[10px] text-slate-400">D</span>Nomor WhatsApp</th>
          <th class="col-header min-w-[180px]"><span class="block text-[10px] text-slate-400">E</span>Alamat / Desa</th>
          <th class="col-header min-w-[120px]"><span class="block text-[10px] text-slate-400">F</span>Kabupaten</th>
          <th class="col-header min-w-[110px] text-right bg-emerald-50/50"><span class="block text-[10px] text-slate-400">G</span>Luas Lahan (Ha)</th>
          <th class="col-header min-w-[130px]"><span class="block text-[10px] text-slate-400">H</span>Komoditas</th>
          <th class="col-header min-w-[120px]"><span class="block text-[10px] text-slate-400">I</span>Varietas</th>
          <th class="col-header min-w-[120px]"><span class="block text-[10px] text-slate-400">J</span>Estimasi Panen</th>
          <th class="col-header min-w-[110px] text-right bg-amber-50/50"><span class="block text-[10px] text-slate-400">K</span>Hasil (Ton)</th>
          <th class="col-header min-w-[120px] text-center"><span class="block text-[10px] text-slate-400">L</span>Status Verifikasi</th>
          <th class="col-header min-w-[260px]"><span class="block text-[10px] text-slate-400">M</span>Catatan AI Rekomendasi</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml}
        <!-- Total Formula Row -->
        <tr class="bg-slate-100 font-bold border-t-2 border-slate-300 text-slate-900">
          <td class="row-num select-none">${farmers.length + 2}</td>
          <td colspan="6" class="p-2 font-mono text-emerald-900">∑ TOTAL REKAPITULASI ( =SUM )</td>
          <td class="cell text-right font-mono text-emerald-900 bg-emerald-100 font-bold" data-col="G" data-row="${farmers.length + 2}">
            ${totalLuas} Ha
          </td>
          <td colspan="3" class="p-2 text-slate-600">
            Rata-rata: ${(Number(totalLuas) / (farmers.length || 1)).toFixed(2)} Ha/Petani
          </td>
          <td class="cell text-right font-mono text-amber-900 bg-amber-100 font-bold" data-col="K" data-row="${farmers.length + 2}">
            ${totalTon} Ton
          </td>
          <td colspan="2" class="p-2 text-center text-slate-500 font-normal">
            Database Siap Data Science
          </td>
        </tr>
      </tbody>
    </table>
  </div>
  <!-- Bottom Sheet Tabs Bar -->
  <footer class="bg-slate-100 border-t border-slate-300 px-4 py-1.5 flex items-center justify-between text-xs shrink-0">
    <div class="flex items-center space-x-1">
      <div class="bg-white border-t-2 border-emerald-600 px-3 py-1 text-xs font-bold text-slate-800 rounded-t shadow-2xs flex items-center space-x-1.5">
        <span class="text-emerald-700">📄</span>
        <span>Lahan_Petani_Master</span>
      </div>
      <div class="px-3 py-1 text-xs text-slate-500 hover:bg-slate-200 rounded cursor-pointer hidden sm:block">
        📊 Rekap_Komoditas
      </div>
      <div class="px-3 py-1 text-xs text-slate-500 hover:bg-slate-200 rounded cursor-pointer hidden sm:block">
        📈 Analisis_Harga_Pasar
      </div>
    </div>
    <div class="text-slate-500 text-[11px] flex items-center space-x-3">
      <span>Total Baris: <strong>${farmers.length} Petani Terdata</strong></span>
      <span>• Total Lahan: <strong>${totalLuas} Ha</strong></span>
      <span>• Proyeksi Panen: <strong>${totalTon} Ton</strong></span>
    </div>
  </footer>

  <script>
    const fullCsvUrl = "${fullCsvUrl}";
    const importFormula = '=IMPORTDATA("' + fullCsvUrl + '")';

    // Interactive Cell Selection
    let activeCell = null;
    document.querySelectorAll('.cell').forEach(td => {
      td.addEventListener('click', () => {
        if (activeCell) activeCell.classList.remove('cell-selected');
        td.classList.add('cell-selected');
        activeCell = td;
        const col = td.getAttribute('data-col') || 'A';
        const row = td.getAttribute('data-row') || '2';
        document.getElementById('cellCoord').innerText = col + row;
        document.getElementById('formulaInput').value = td.innerText.trim();
      });
    });

    function showToast(msg) {
      const banner = document.getElementById('toastBanner');
      const text = document.getElementById('toastText');
      text.textContent = String(msg || "").replace(/<[^>]*>/g, "");
      banner.classList.remove('hidden');
      setTimeout(() => banner.classList.add('hidden'), 5000);
    }

    function copyAllTSV() {
      const table = document.getElementById('farmerTable');
      let tsv = '';
      for (const row of table.rows) {
        const cells = Array.from(row.cells).map(c => c.innerText.replace(/\t|\n/g, ' ').trim());
        tsv += cells.join('\t') + '\n';
      }
      navigator.clipboard.writeText(tsv);
      showToast('✅ Seluruh tabel data petani berhasil disalin ke clipboard! Buka Google Sheets lalu tekan <strong>Ctrl+V</strong>.');
    }

    function copyImportFormula() {
      navigator.clipboard.writeText(importFormula);
      showToast('✅ Rumus Live Sync disalin: <code>' + importFormula + '</code>. Tempelkan di sel A1 Google Sheets Anda.');
    }

    function openDocsGoogle() {
      copyAllTSV();
      showToast('🌐 Membuka Google Sheets... Data telah disalin! Tekan <strong>Ctrl+V</strong> di sel A1 pada lembar kerja baru.');
      setTimeout(() => {
        window.open('https://docs.google.com/spreadsheets/create', '_blank');
      }, 500);
    }

    function filterTable() {
      const query = document.getElementById('searchInput').value.toLowerCase();
      const rows = document.querySelectorAll('.farmer-row');
      rows.forEach(r => {
        const nama = r.getAttribute('data-nama') || '';
        const komoditas = r.getAttribute('data-komoditas') || '';
        const alamat = r.getAttribute('data-alamat') || '';
        if (nama.includes(query) || komoditas.includes(query) || alamat.includes(query)) {
          r.style.display = '';
        } else {
          r.style.display = 'none';
        }
      });
    }
  </script>
</body>
</html>`;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  });
}
