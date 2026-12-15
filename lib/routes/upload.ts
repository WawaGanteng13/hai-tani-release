// F3: impor berkas dinas (PDF/DOCX/XLSX) -> parse tabel otomatis -> DB.
import fs from "fs";
import path from "path";
import multer from "multer";
import { nextId } from "../next-id";
import { nextSheetRow } from "../sheet-row";
import { requireSession } from "../session";
import { normalizePhone, sanitizeText } from "../util";
import type { FarmerRecord, MarketCommodity, SupplierRecord } from "../../src/types";

export interface UploadDeps {
  dataDir: string;
  getFarmers: () => FarmerRecord[];
  getSuppliers: () => SupplierRecord[];
  getCommodities: () => MarketCommodity[];
  resolveErpScope: (senderPhone?: string) => { isAdmin: boolean; farmerId: string | null; supplierId: string | null };
  saveFarmersToDisk: () => void;
  saveSuppliersToDisk: () => void;
  bumpDataVersion: () => void;
}

export function registerUploadRoutes(app: any, deps: UploadDeps) {
  const {
    dataDir, getFarmers, getSuppliers, getCommodities, resolveErpScope,
    saveFarmersToDisk, saveSuppliersToDisk, bumpDataVersion,
  } = deps;
  const farmersDb = getFarmers();
  const suppliersDb = getSuppliers();
  const commoditiesDb = getCommodities();

  // Raw data dinas -> parse tabel otomatis -> DB -> dashboard refresh via onRefresh().
  const dinasUpload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
      cb(null, /\.(pdf|docx|xlsx)$/i.test(file.originalname || ""));
    },
  });

  const FARMER_COL_KEYWORDS: Record<string, string[]> = {
    nama: ["nama", "name", "petani"],
    noHp: ["hp", "handphone", "telepon", "telp", "phone", "kontak", "wa", "nomor"],
    komoditas: ["komoditas", "komoditi", "tanaman"],
    varietas: ["varietas", "jenis"],
    luasLahan: ["luas", "hektar", "lahan"],
    alamat: ["alamat", "desa", "dusun", "kecamatan"],
    kabupaten: ["kabupaten", "kota", "kab"],
    estimasiPanen: ["panen", "estimasi"],
    statusVerifikasi: ["status", "verifikasi"],
  };
  const SUPPLIER_COL_KEYWORDS: Record<string, string[]> = {
    nama: ["nama", "name", "toko", "kios"],
    kategori: ["kategori", "jenis"],
    kontak: ["kontak", "hp", "telepon", "telp", "phone", "wa", "nomor"],
    alamat: ["alamat", "desa", "dusun", "kecamatan"],
    kabupaten: ["kabupaten", "kota", "kab"],
    produkUnggulan: ["produk", "unggulan", "komoditas"],
    stokTersedia: ["stok", "sedia", "ready"],
  };

  function splitRowCells(line: string): string[] {
    if (line.includes("\t")) return line.split("\t").map((s) => s.trim());
    const parts = line.split(/\s{2,}/).map((s) => s.trim()).filter(Boolean);
    return parts.length > 1 ? parts : [line.trim()];
  }

  function detectHeaderRow(rows: string[][], keywords: Record<string, string[]>): number {
    const allKw = new Set(Object.values(keywords).flat().map((k) => k.toLowerCase()));
    let best = -1;
    let bestHits = 0;
    const limit = Math.min(rows.length, 15);
    for (let i = 0; i < limit; i++) {
      if (rows[i].length < 2) continue;
      let hits = 0;
      for (const c of rows[i]) {
        const cl = c.toLowerCase();
        for (const k of allKw) {
          if (cl.includes(k)) { hits++; break; }
        }
      }
      if (hits >= 2 && hits > bestHits) { bestHits = hits; best = i; }
    }
    return best;
  }

  function headerKeywordHits(text: string, keywords: Record<string, string[]>): number {
    const allKw = new Set(Object.values(keywords).flat().map((k) => k.toLowerCase()));
    const cl = text.toLowerCase();
    let hits = 0;
    for (const k of allKw) if (cl.includes(k)) hits++;
    return hits;
  }

  // Ekstraksi pola untuk baris teks tanpa kolom jelas (mis. hasil PDF):
  // telepon + luas + komoditas (gazetteer) + kabupaten (gazetteer), sisa = nama.
  function extractPatternFields(line: string, entity: string): Record<string, string> | null {
    let rest = ` ${line} `;
    const out: Record<string, string> = {};
    const phone = rest.match(/(\+?62[\d\s\-.]{9,}|08[\d\s\-.]{9,})/);
    if (phone) { out.noHp = phone[1].trim(); out.kontak = phone[1].trim(); rest = rest.replace(phone[0], " "); }
    if (entity === "farmers") {
      const luas = rest.match(/([\d][\d.,]*)\s*(hektare|hektar|ha\b|m2|meter persegi)?/i);
      if (luas) { out.luasLahan = luas[0].trim(); rest = rest.replace(luas[0], " "); }
      for (const c of commoditiesDb) {
        if (c.nama && rest.toLowerCase().includes(c.nama.toLowerCase())) {
          out.komoditas = c.nama; rest = rest.replace(new RegExp(c.nama, "i"), " "); break;
        }
      }
      const kabs = [...new Set(farmersDb.map((f) => f.kabupaten).filter(Boolean))];
      for (const k of kabs) {
        if (k.length >= 4 && rest.toLowerCase().includes(k.toLowerCase())) {
          out.kabupaten = k; rest = rest.replace(new RegExp(k, "i"), " "); break;
        }
      }
    } else {
      for (const k of ["pupuk", "urea", "npk", "bibit", "benih", "pestisida", "obat", "alat", "traktor", "padi", "jagung", "cabai", "bawang"]) {
        if (rest.toLowerCase().includes(k)) { out.produkUnggulan = k; break; }
      }
    }
    const nama = rest.replace(/[-–—:|;,.]+/g, " ").replace(/\s+/g, " ").trim();
    if (!nama || /^\d+$/.test(nama)) return null;
    out.nama = nama;
    // Baris diterima bila nama + minimal satu identitas kuat.
    // Luas saja tidak cukup (angka footer/header bisa lolos sebagai luas).
    if (entity === "farmers") {
      if (!out.noHp && !out.komoditas && !out.kabupaten) return null;
    } else {
      if (!out.kontak && !out.produkUnggulan) return null;
    }
    return out;
  }

  function mapDinasColumns(header: string[], keywords: Record<string, string[]>): (string | null)[] {
    return header.map((h) => {
      const hl = h.toLowerCase();
      for (const [field, kws] of Object.entries(keywords)) {
        if (kws.some((k) => hl.includes(k))) return field;
      }
      return null;
    });
  }

  function parseLuasHa(raw: string): number | undefined {
    let t = String(raw || "").toLowerCase();
    const isM2 = /m2|meter persegi/.test(t);
    // Hapus token satuan DULU agar angka satuan (mis. "2" pada "m2") tak menempel ke angka luas
    t = t.replace(/meter persegi|hektare|hektar|m2|\bha\b/g, " ");
    let num = t.replace(/[^0-9,.\-]/g, "");
    if (num.includes(",")) num = num.replace(/\./g, "").replace(",", ".");
    const n = parseFloat(num);
    if (!Number.isFinite(n) || n <= 0 || n > 100000) return undefined;
    return isM2 ? Math.round((n / 10000) * 10000) / 10000 : n;
  }

  async function extractDinasTable(buf: Buffer, ext: string): Promise<{ rows: string[][]; source: string }> {
    if (ext === "xlsx") {
      // Parse di worker sekali pakai + batas 20 detik: SheetJS 0.18.5 di npm
      // memuat CVE proto-pollution & ReDoS tanpa patch upstream, jadi berkas
      // crafted tidak boleh menyentuh event loop / prototipe proses utama.
      const { Worker } = await import("worker_threads");
      const b64 = buf.toString("base64");
      const workerPath = path.join(process.cwd(), "lib", "dinas-xlsx-worker.cjs");
      const rows: string[][] = await new Promise((resolve, reject) => {
        let done = false;
        let w: any;
        try {
          w = new Worker(workerPath, { workerData: { b64 } });
        } catch (e) {
          reject(e);
          return;
        }
        const t = setTimeout(() => {
          if (done) return;
          done = true;
          try { w.terminate(); } catch {}
          reject(Object.assign(new Error("Berkas XLSX ditolak: waktu urai habis (kemungkinan berkas crafted)."), { statusCode: 400 }));
        }, 20000);
        w.on("message", (m: any) => {
          if (done) return;
          done = true;
          clearTimeout(t);
          try { w.terminate(); } catch {}
          if (m && m.ok) resolve(m.rows);
          else reject(Object.assign(new Error("Berkas XLSX ditolak: " + (m?.error || "gagal urai")), { statusCode: 400 }));
        });
        w.on("error", (e: any) => {
          if (done) return;
          done = true;
          clearTimeout(t);
          reject(Object.assign(new Error("Berkas XLSX ditolak: " + (e?.message || e)), { statusCode: 400 }));
        });
      });
      return { rows, source: "sheet1" };
    }
    if (ext === "docx") {
      const mammoth: any = await import("mammoth");
      const html = (await mammoth.convertToHtml({ buffer: buf })).value as string;
      const tables: string[][][] = [];
      for (const tm of html.matchAll(/<table[\s\S]*?<\/table>/gi)) {
        const trows: string[][] = [];
        for (const rm of tm[0].matchAll(/<tr[\s\S]*?<\/tr>/gi)) {
          const cells = [...rm[0].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) =>
            m[1].replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").trim(),
          );
          if (cells.length) trows.push(cells);
        }
        if (trows.length) tables.push(trows);
      }
      if (tables.length) {
        tables.sort((a, b) => b.length - a.length);
        return { rows: tables[0], source: "docx-table" };
      }
      // Fallback: baris <tr> tanpa pembungkus <table> (docx minimal)
      const bareRows: string[][] = [];
      for (const rm of html.matchAll(/<tr[\s\S]*?<\/tr>/gi)) {
        const cells = [...rm[0].matchAll(/<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) =>
          m[1].replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").trim(),
        );
        if (cells.length > 1) bareRows.push(cells);
      }
      if (bareRows.length) return { rows: bareRows, source: "docx-rows" };
      const raw = (await mammoth.extractRawText({ buffer: buf })).value as string;
      return { rows: raw.split(/\r?\n/).map((l) => splitRowCells(l)).filter((r) => r.some((c) => c)), source: "docx-text" };
    }
    // pdf: teks per baris -> inferensi kolom
    const pdfMod: any = await import("pdf-parse");
    const parser = new pdfMod.PDFParse({ data: buf });
    const out = await parser.getText();
    const text = typeof out === "string" ? out : String(out?.text ?? "");
    return { rows: text.split(/\r?\n/).map((l: string) => splitRowCells(l)).filter((r) => r.some((c) => c)), source: "pdf-text" };
  }

  app.post(
    "/api/upload",
    requireSession(),
    (req, res, next) => {
      dinasUpload.single("file")(req as any, res as any, (err: any) => {
        if (err) {
          return res.status(400).json({ error: "Berkas ditolak (maks 10 MB, format PDF/DOCX/XLSX)." });
        }
        next();
      });
    },
    async (req, res) => {
      try {
        const body = (req as any).body || {};
        const scope = resolveErpScope(body.senderPhone);
        if (!scope.isAdmin) {
          return res.status(403).json({ error: "Impor berkas hanya untuk admin/PPL terdaftar." });
        }
        const entity = String(body.entity || "farmers");
        if (entity !== "farmers" && entity !== "suppliers") {
          return res.status(400).json({ error: "entity harus farmers atau suppliers." });
        }
        const f = (req as any).file as { buffer: Buffer; originalname: string; size: number } | undefined;
        if (!f || !f.buffer) {
          return res.status(400).json({ error: "Berkas PDF/DOCX/XLSX (maks 10 MB) wajib diunggah pada field file." });
        }
        const ext = (f.originalname.split(".").pop() || "").toLowerCase();
        if (!["pdf", "docx", "xlsx"].includes(ext)) {
          return res.status(400).json({ error: "Format tidak didukung. Pakai PDF, DOCX, atau XLSX." });
        }
        // Arsip berkas mentah untuk audit
        try {
          const upDir = path.join(dataDir, "uploads");
          if (!fs.existsSync(upDir)) fs.mkdirSync(upDir, { recursive: true });
          const safeName = `${Date.now()}-${f.originalname.replace(/[^a-zA-Z0-9.\-_]/g, "_")}`;
          fs.writeFileSync(path.join(upDir, safeName), f.buffer);
        } catch {}
        const { rows, source } = await extractDinasTable(f.buffer, ext);
        const keywords = entity === "farmers" ? FARMER_COL_KEYWORDS : SUPPLIER_COL_KEYWORDS;
        const hi = detectHeaderRow(rows, keywords);
        // Tanpa header tabel jelas -> ekstraksi pola per baris (mis. teks PDF)
        const usePattern = hi < 0;
        const colMap = usePattern ? [] : mapDinasColumns(rows[hi], keywords);
        let inserted = 0;
        const skipped: Array<{ row: number; reason: string }> = [];
        const ids: string[] = [];
        const nowIso = new Date().toISOString();
        for (let i = (usePattern ? 0 : hi + 1); i < rows.length; i++) {
          const cells = rows[i];
          if (!cells.length || cells.every((c) => !c)) continue;
          const rowNo = i + 1;
          let get: (cellsOrField: any, field?: string) => string;
          if (usePattern) {
            const line = cells.join(" ");
            if (/^\s*--.*--\s*$/.test(line) || /^\s*\d+\s+of\s+\d+\s*$/i.test(line)) continue; // footer PDF
            if (headerKeywordHits(line, keywords) >= 2) continue; // baris judul
            const pf = extractPatternFields(line, entity);
            if (!pf) { skipped.push({ row: rowNo, reason: "baris tidak terbaca sebagai data" }); continue; }
            get = (c: any, f?: string) => pf[f ?? c] || "";
          } else {
            get = (c: any, f?: string) => {
              const field = f ?? c;
              const idx = colMap.indexOf(field);
              return idx >= 0 ? (cells[idx] || "").trim() : "";
            };
          }
          if (entity === "farmers") {
            const nama = sanitizeText(get(cells, "nama"), 100);
            if (!nama) { skipped.push({ row: rowNo, reason: "nama kosong" }); continue; }
            const noHp = get(cells, "noHp") || "+62 8xx-xxxx-xxxx";
            const dup = farmersDb.find(
              (x) => x.nama.toLowerCase() === nama.toLowerCase() && normalizePhone(x.noHp) === normalizePhone(noHp),
            );
            if (dup) { skipped.push({ row: rowNo, reason: `duplikat ${dup.id}` }); continue; }
            const luas = parseLuasHa(get(cells, "luasLahan"));
            const rec: FarmerRecord = {
              id: nextId("TANI", farmersDb.map((x) => x.id)),
              timestamp: nowIso.replace("T", " ").substring(0, 19),
              nama,
              noHp,
              alamat: sanitizeText(get(cells, "alamat"), 200) || "Impor berkas dinas",
              kabupaten: sanitizeText(get(cells, "kabupaten"), 60) || "Subang",
              luasLahan: luas ?? 0,
              luasLahanFormatted: luas ? `${luas} Ha` : "Belum diukur",
              komoditas: sanitizeText(get(cells, "komoditas"), 60) || "Belum diketahui",
              varietas: sanitizeText(get(cells, "varietas"), 60) || "Lokal Unggul",
              estimasiPanen: sanitizeText(get(cells, "estimasiPanen"), 60) || "-",
              estimasiHasilTon: 0,
              statusVerifikasi: "Menunggu Verifikasi",
              catatanAI: `Impor berkas ${f.originalname} — menunggu verifikasi PPL.`,
              syncStatus: "synced",
              googleSheetRow: nextSheetRow(
                farmersDb.map((x) => x.googleSheetRow),
                farmersDb.length,
              ),
              latitude: -6.5 + (Math.random() * 0.1 - 0.05),
              longitude: 107.5 + (Math.random() * 0.1 - 0.05),
            };
            farmersDb.unshift(rec);
            ids.push(rec.id);
            inserted++;
          } else {
            const nama = sanitizeText(get(cells, "nama"), 100);
            if (!nama) { skipped.push({ row: rowNo, reason: "nama kosong" }); continue; }
            const kontak = get(cells, "kontak") || "-";
            const dup = suppliersDb.find(
              (x) => x.nama.toLowerCase() === nama.toLowerCase() && x.kontak === kontak,
            );
            if (dup) { skipped.push({ row: rowNo, reason: `duplikat ${dup.id}` }); continue; }
            const rec: SupplierRecord = {
              id: nextId("SUP", suppliersDb.map((x) => x.id)),
              nama,
              kategori: "Pupuk & Saprodi",
              kontak,
              alamat: sanitizeText(get(cells, "alamat"), 200) || "Impor berkas dinas",
              kabupaten: sanitizeText(get(cells, "kabupaten"), 60) || "Subang",
              latitude: -7.0 + (Math.random() * 0.1 - 0.05),
              longitude: 108.5 + (Math.random() * 0.1 - 0.05),
              statusKemitraan: "Mitra Aktif",
              produkUnggulan: get(cells, "produkUnggulan")
                ? get(cells, "produkUnggulan").split(/[,;/|]/).map((s) => s.trim()).filter(Boolean)
                : [],
              stokTersedia: sanitizeText(get(cells, "stokTersedia"), 60) || undefined,
              googleSheetRow: nextSheetRow(
                suppliersDb.map((x) => x.googleSheetRow),
                suppliersDb.length,
              ),
            };
            suppliersDb.unshift(rec);
            ids.push(rec.id);
            inserted++;
          }
        }
        const usable = inserted > 0 || skipped.some((s) => s.reason !== "baris tidak terbaca sebagai data");
        if (!usable) {
          return res.status(400).json({
            error: "Tidak ada baris data yang terbaca. Pastikan berkas memuat tabel berjudul kolom (mis. Nama, No HP, Komoditas, Luas, Kabupaten) atau baris teks berisi nama + nomor HP/luas.",
            source,
          });
        }
        if (entity === "farmers") saveFarmersToDisk();
        else saveSuppliersToDisk();
        bumpDataVersion();
        res.status(201).json({
          filename: f.originalname,
          entity,
          source,
          inserted,
          skipped,
          ids,
        });
      } catch (err: any) {
        console.error("[Upload Error]", err?.message);
        const code = err?.statusCode === 400 ? 400 : 500;
        res.status(code).json({ error: code === 400 ? err.message : "Gagal mengurai berkas: " + (err?.message || "Internal error") });
      }
    },
  );
}
