// F3: harga pasar live (SISKAPERBAPO, Mantung, InfoPangan) + detektor EWS.
// Factory dengan dependensi eksplisit; cache di dalam closure (pemilik tunggal).
import https from "https";
import type {
  AnomalyNotification, FarmerRecord, FruitPrice, MarketCommodity,
} from "../../src/types";
import { detectPasar } from "../chat/intent";
import {
  BUAH_LIVE_IDS, EN_MONTH, HARGA_ALIAS, KOMODITAS_ID, MANTUNG_ALIAS, PASAR_TTL_MS,
} from "../data/market";
import { parseIdNumber } from "../util";

export interface PasarPrice {
  nama: string;
  satuan: string;
  harga: number;
}

export interface MantungPrice {
  nama: string;
  satuan: string;
  harga: number;
  trend: string;
  alasan: string;
}

interface PasarRow {
  lokasi: string;
  harga: number;
  tanggal: string;
}

export interface MarketDeps {
  getCommodities: () => MarketCommodity[];
  getFarmers: () => FarmerRecord[];
  getNotifications: () => AnomalyNotification[];
  getFruitPrices: () => FruitPrice[];
  emitCanonicalEvent: (e: any) => void;
  bumpDataVersion: () => void;
}

export function createMarket(deps: MarketDeps) {
  let pasarCache: { at: number; tanggal: string; daftar: PasarPrice[] } | null = null;
  const pasarKomoditasCache = new Map<number, { at: number; rows: PasarRow[] }>();
  let mantungCache: { at: number; tanggal: string; daftar: MantungPrice[] } | null = null;
  let buahCache: { at: number; tanggal: string; daftar: Array<{ nama: string; satuan: string; harga: number; asal: string }> } | null = null;

  function stripHtmlTags(s: string): string {
    return (s || "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  }

  async function fetchHargaPasar(): Promise<{ tanggal: string; daftar: PasarPrice[]; live: boolean }> {
    const now = Date.now();
    if (pasarCache && now - pasarCache.at < PASAR_TTL_MS) {
      return { tanggal: pasarCache.tanggal, daftar: pasarCache.daftar, live: false };
    }
    const d = new Date();
    const tanggal = `${String(d.getDate()).padStart(2, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${d.getFullYear()}`;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15000);
      const res = await fetch("https://siskaperbapo.jatimprov.go.id/harga/tabel.nodesign", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `tanggal=${encodeURIComponent(tanggal)}&kabkota=&pasar=`,
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      const html = await res.text();
      const daftar: PasarPrice[] = [];
      const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
      let rm: RegExpExecArray | null;
      while ((rm = rowRe.exec(html)) !== null) {
        const cellRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
        const cells: string[] = [];
        let cm: RegExpExecArray | null;
        while ((cm = cellRe.exec(rm[1])) !== null) cells.push(stripHtmlTags(cm[1]));
        if (cells.length >= 4 && /^\d+$/.test(cells[0] || "")) {
          const harga = parseIdNumber(cells[3] || "");
          if (cells[1] && harga !== undefined) daftar.push({ nama: cells[1], satuan: cells[2] || "kg", harga });
        }
      }
      if (daftar.length > 0) {
        pasarCache = { at: now, tanggal, daftar };
        try { detectPriceAnomalies(daftar); } catch { /* detektor tak boleh ganggu chat */ }
        return { tanggal, daftar, live: true };
      }
    } catch (e) {
      console.log("[HargaPasar] fetch gagal, pakai cache:", (e as Error)?.message || e);
    }
    if (pasarCache) return { tanggal: pasarCache.tanggal, daftar: pasarCache.daftar, live: false };
    return { tanggal, daftar: [], live: false };
  }

  // ---- Auto-EWS: deteksi anomali dari harga live SISKAPERBAPO ----
  // Berjalan tiap fetch live sukses (sync, murah: ~5 komoditas). Hanya mencatat
  // transisi status -> notifikasi "Pending" untuk admin; broadcast ke petani tetap
  // manual 1-tap (hemat biaya WA, anti-spam). Tak boleh throw ke pemanggil.
  function detectPriceAnomalies(daftar: PasarPrice[]): void {
    try {
      if (!Array.isArray(daftar) || daftar.length === 0) return;
      const today = new Date().toLocaleDateString("id-ID", { day: "2-digit", month: "short", year: "numeric" });
      for (const item of deps.getCommodities()) {
        const cn = String(item.nama || "").toLowerCase();
        const alias = HARGA_ALIAS.find((a) => a.keys.some((k) => cn.includes(k)));
        if (!alias) continue;
        const row = daftar.find((d) => {
          const dn = String(d.nama || "").toLowerCase();
          return alias.keys.some((k) => dn.includes(k));
        });
        const live = Number(row?.harga);
        const base = Number(item.hargaSekarang);
        if (!(live > 0) || !(base > 0)) continue;
        const pct = Number((((live - base) / base) * 100).toFixed(2));
        const st: MarketCommodity["statusAnomali"] = pct >= 20 ? "LONJAKAN_EKSTREM"
          : pct <= -20 ? "PENURUNAN_DRASTIS"
          : Math.abs(pct) >= 10 ? "PERINGATAN_FLUKTUASI" : "NORMAL";
        if (st === item.statusAnomali) continue;
        item.hargaKemarin = base;
        item.hargaSekarang = live;
        item.perubahanPersen = pct;
        item.statusAnomali = st;
        item.tanggalUpdate = today;
        item.pesanAnomali = st === "NORMAL" ? "Kondisi harga relatif stabil dalam rentang normal."
          : st === "LONJAKAN_EKSTREM" ? `Lonjakan ekstrem (+${pct}%) terdeteksi otomatis dari SISKAPERBAPO.`
          : st === "PENURUNAN_DRASTIS" ? `Penurunan drastis (${pct}%) terdeteksi otomatis dari SISKAPERBAPO.`
          : `Perubahan signifikan (${pct}%) terdeteksi otomatis dari SISKAPERBAPO.`;
        item.tren7Hari.push({ tanggal: new Date().toLocaleDateString("id-ID", { day: "2-digit", month: "short" }), harga: live });
        if (item.tren7Hari.length > 7) item.tren7Hari.shift();
        if (st !== "NORMAL") {
          const growers = deps.getFarmers().filter((f) => String(f.komoditas || "").toLowerCase().split(/[;,]/).some((c) => {
            const cc = c.trim();
            return cc && (alias.keys.some((k) => cc.includes(k)) || cn.includes(cc));
          }));
          deps.getNotifications().unshift({
            id: `NOTIF-${Date.now()}-${item.id}`,
            komoditas: item.nama,
            tipeAnomali: (st === "PERINGATAN_FLUKTUASI" ? "PERINGATAN_PASAR" : st) as AnomalyNotification["tipeAnomali"],
            pesanPeringatan: item.pesanAnomali || "",
            waktuKirim: new Date().toISOString(),
            jumlahPetaniTerdampak: growers.length,
            status: "Pending",
            targetPetaniNames: growers.slice(0, 20).map((g) => g.nama),
          });
          deps.emitCanonicalEvent({
            source: "ews-auto", entity: "commodity", entityId: item.id,
            action: "anomaly", actor: "sistem",
            payload: { nama: item.nama, harga: live, pct, status: st },
          });
        }
        deps.bumpDataVersion();
      }
    } catch (err) {
      console.error("[EWS] deteksi gagal:", (err as Error)?.message || err);
    }
  }
  async function fetchPasarKomoditas(id: number): Promise<PasarRow[]> {
    const now = Date.now();
    const hit = pasarKomoditasCache.get(id);
    if (hit && now - hit.at < PASAR_TTL_MS) return hit.rows;
    const d = new Date();
    const tgl = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 15000);
      const res = await fetch("https://siskaperbapo.jatimprov.go.id/harga-komoditas", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `komoditas=${id}&tanggal_akhir=${tgl}`,
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      const html = await res.text();
      const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
      let dates: string[] = [];
      const rows: PasarRow[] = [];
      let rm: RegExpExecArray | null;
      while ((rm = rowRe.exec(html)) !== null) {
        const cellRe = /<t[dh][^>]*>([\s\S]*?)<\/t[dh]>/gi;
        const cells: string[] = [];
        let cm: RegExpExecArray | null;
        while ((cm = cellRe.exec(rm[1])) !== null) cells.push(stripHtmlTags(cm[1]));
        if (cells.length < 3) continue;
        if (/^no$/i.test(cells[0] || "") && /lokasi/i.test(cells[1] || "")) {
          dates = cells.slice(2);
          continue;
        }
        const lokasi = cells[1] || "";
        if (!lokasi || /propinsi/i.test(lokasi)) continue;
        for (let i = cells.length - 1; i >= 2; i--) {
          const h = parseIdNumber(cells[i] || "");
          if (h !== undefined) {
            const rawT = dates[i - 2] || "";
            const dm = rawT.match(/(\d{4})-(\d{2})-(\d{2})/);
            rows.push({ lokasi, harga: h, tanggal: dm ? `${dm[3]}-${dm[2]}-${dm[1]}` : rawT });
            break;
          }
        }
      }
      if (rows.length > 0) {
        pasarKomoditasCache.set(id, { at: now, rows });
        return rows;
      }
    } catch (e) {
      console.log("[HargaPasar] fetch per-pasar gagal:", (e as Error)?.message || e);
    }
    if (hit) return hit.rows;
    return [];
  }

  // Harga sayur live Pasar Mantung Kab. Malang (Dinas TPH / mantung.malangkab.go.id,
  // ~40 komoditas sayur, update harian). Sertifikat TLS situs ini tidak dikenali
  // Node -> pakai https.request rejectUnauthorized:false KHUSUS host ini (data publik).
  function fetchHttpsTextInsecure(url: string, redirects = 2): Promise<string> {
    return new Promise((resolve, reject) => {
      const req = https.get(
        url,
        { rejectUnauthorized: false, timeout: 15000, headers: { "User-Agent": "TaniAI-HargaBot/1.0" } },
        (res) => {
          const loc = res.headers.location;
          if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && loc && redirects > 0) {
            res.resume();
            fetchHttpsTextInsecure(new URL(loc, url).toString(), redirects - 1).then(resolve, reject);
            return;
          }
          if (res.statusCode !== 200) {
            res.resume();
            reject(new Error("HTTP " + res.statusCode));
            return;
          }
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (c) => {
            body += c;
            if (body.length > 2 * 1024 * 1024) {
              req.destroy();
              reject(new Error("respons terlalu besar"));
            }
          });
          res.on("end", () => resolve(body));
          res.on("error", reject);
        }
      );
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", reject);
    });
  }

  function mantungDateId(raw: string): string {
    const m = (raw || "").match(/(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/);
    if (!m) return (raw || "").trim();
    const mo = EN_MONTH[m[2].slice(0, 3).toLowerCase()] || "01";
    return `${m[1].padStart(2, "0")}-${mo}-${m[3]}`;
  }

  async function fetchHargaMantung(): Promise<{ tanggal: string; daftar: MantungPrice[]; live: boolean }> {
    const now = Date.now();
    if (mantungCache && now - mantungCache.at < PASAR_TTL_MS) {
      return { tanggal: mantungCache.tanggal, daftar: mantungCache.daftar, live: false };
    }
    const d = new Date();
    const todayId = `${String(d.getDate()).padStart(2, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${d.getFullYear()}`;
    try {
      const html = await fetchHttpsTextInsecure("https://mantung.malangkab.go.id/");
      const strip = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      const daftar: MantungPrice[] = [];
      const dates: string[] = [];
      const seenNames = new Set<string>();
      for (const chunk of html.split("Lihat Detail")) {
        const t = strip(chunk).slice(-500);
        // Tempered groups: nama & alasan tak boleh menelan blok harga kartu sebelumnya.
        const m = t.match(/((?:(?!Rp\s*[\d.]|Update:)[\s\S]){2,70}?)\s*Rp\s*([\d.]+)\s*\/\s*([A-Za-z]+)\s*(Naik|Turun|Stabil)?((?:(?!Rp\s*[\d.])[\s\S]){0,120}?)\s*Update:\s*(\d{1,2}\s+\w+\s+\d{4})?\s*$/);
        if (!m) continue;
        const nama = m[1].replace(/^[\s\S]*?(Tutup|Export to CSV)\s+/, "").replace(/\s+/g, " ").trim();
        const harga = parseIdNumber(m[2] || "");
        if (!nama || nama.length < 2 || /harga sayuran/i.test(nama) || harga === undefined || seenNames.has(nama.toLowerCase())) continue;
        seenNames.add(nama.toLowerCase());
        daftar.push({ nama, satuan: m[3] || "Kg", harga, trend: m[4] || "Stabil", alasan: (m[5] || "").replace(/\s+/g, " ").trim() });
        if (m[6]) dates.push(m[6]);
      }
      if (daftar.length > 0) {
        const freq = new Map<string, number>();
        for (const x of dates) freq.set(x, (freq.get(x) || 0) + 1);
        let mode = "";
        let best = 0;
        for (const [x, c] of freq) if (c > best) { best = c; mode = x; }
        const tanggal = mode ? mantungDateId(mode) : todayId;
        mantungCache = { at: now, tanggal, daftar };
        return { tanggal, daftar, live: true };
      }
    } catch (e) {
      console.log("[HargaMantung] fetch gagal, pakai cache:", (e as Error)?.message || e);
    }
    if (mantungCache) return { tanggal: mantungCache.tanggal, daftar: mantungCache.daftar, live: false };
    return { tanggal: todayId, daftar: [], live: false };
  }

  function mantungTrendEmoji(t: string): string {
    if (/naik/i.test(t || "")) return "📈";
    if (/turun/i.test(t || "")) return "📉";
    return "➡️";
  }

  function normLok(s: string): string {
    return (s || "").toLowerCase().replace(/[^a-z]/g, "");
  }

  function komoditasIdOf(nama: string): number | undefined {
    const key = (nama || "").toLowerCase().split(" /")[0].replace(/\s*\(.*\)\s*$/, "").trim();
    for (const [k, id] of Object.entries(KOMODITAS_ID)) {
      if (key.includes(k)) return id;
    }
    return undefined;
  }

  function hargaKeyHit(lower: string, key: string): boolean {
    if (key.length <= 3) return new RegExp(`\\b${key}\\b`).test(lower);
    return lower.includes(key);
  }
  async function formatHargaPasarReply(message: string): Promise<string> {
    const lower = (message || "").toLowerCase();
    // Tentukan sumber yg dibutuhkan dari intent dulu (hemat 1 fetch di jalur cepat).
    const siskaHit = HARGA_ALIAS.find((a) => a.keys.some((k) => hargaKeyHit(lower, k)));
    const mantungHit = MANTUNG_ALIAS.find((a) => a.keys.some((k) => hargaKeyHit(lower, k)));
    const sayurGenerik = !siskaHit && !mantungHit && /sayur|lalap/.test(lower);
    const pasarQ = detectPasar(lower);
    const isMantungPasar = !!pasarQ && /mantung|pujon/.test(normLok(pasarQ));
    const isPrei = /daun bawang|bawang prei|\bprei\b|layur|segon/.test(lower);
    const needSiska = !isPrei && !!(siskaHit || (!mantungHit && !sayurGenerik && !isMantungPasar));
    const needMantung = !!(mantungHit || sayurGenerik || isMantungPasar);
    const [s, mt] = await Promise.all([
      needSiska ? fetchHargaPasar() : Promise.resolve({ tanggal: "", daftar: [] as PasarPrice[], live: false }),
      needMantung ? fetchHargaMantung() : Promise.resolve({ tanggal: "", daftar: [] as MantungPrice[], live: false }),
    ]);
    const tanggal = s.tanggal || mt.tanggal;
    const byName = (want: string) => s.daftar.find((p) => p.nama.toLowerCase().includes(want));
    let picks: PasarPrice[] = [];
    if (needSiska && s.daftar.length > 0) {
      for (const a of HARGA_ALIAS) {
        if (a.keys.some((k) => hargaKeyHit(lower, k))) {
          picks = a.match.map(byName).filter((p): p is PasarPrice => !!p);
          if (picks.length > 0) break;
        }
      }
      if (picks.length === 0) {
        picks = ["beras premium", "cabe rawit merah", "bawang merah", "jagung pipilan kering"]
          .map(byName)
          .filter((p): p is PasarPrice => !!p);
      }
    }
    // Picks Mantung: semua varian yg cocok (maks 6 baris, dedup nama).
    const mWant: string[] = mantungHit
      ? mantungHit.match
      : (sayurGenerik || isMantungPasar ? ["tomat", "cabe rawit", "bawang merah", "kubis", "wortel", "kentang"] : []);
    const seen = new Set<string>();
    const mPicks: MantungPrice[] = [];
    for (const w of mWant) {
      for (const p of mt.daftar) {
        if (p.nama.toLowerCase().includes(w) && !seen.has(p.nama)) {
          seen.add(p.nama);
          mPicks.push(p);
        }
      }
    }
    const mLinesAll = mPicks.slice(0, 6).map((p) => {
      const extra = p.alasan && /naik|turun/i.test(p.trend) ? ` — ${p.alasan}` : "";
      return `• ${p.nama} *(Mantung)*: Rp ${p.harga.toLocaleString("id-ID")}/${p.satuan} ${mantungTrendEmoji(p.trend)}${extra}`;
    });
    if (pasarQ && !isMantungPasar && picks.length > 0) {
      const withId = picks
        .map((p) => ({ p, id: komoditasIdOf(p.nama) }))
        .filter((x): x is { p: PasarPrice; id: number } => x.id !== undefined);
      if (withId.length > 0) {
        const tables = await Promise.all(withId.map((x) => fetchPasarKomoditas(x.id)));
        const want = normLok(pasarQ);
        let foundAny = false;
        const mLines = withId.map((x, idx) => {
          const rows = tables[idx]
            .slice()
            .sort((a, b) => Number(b.lokasi.toLowerCase().startsWith("pasar")) - Number(a.lokasi.toLowerCase().startsWith("pasar")));
          const hitRow = rows.find((r) => {
            const a = normLok(r.lokasi);
            return a.includes(want) || want.includes(a);
          });
          if (hitRow) {
            foundAny = true;
            const short = x.p.nama.split(" /")[0];
            return `• ${short} di *${hitRow.lokasi}*: Rp ${hitRow.harga.toLocaleString("id-ID")}/${x.p.satuan} (${hitRow.tanggal})`;
          }
          return `• ${x.p.nama}: data pasar tidak ada, rata-rata Jatim Rp ${x.p.harga.toLocaleString("id-ID")}/${x.p.satuan}`;
        });
        if (foundAny) {
          const banding = mLinesAll.length > 0 ? `\n\n⚖️ *Pembanding Pasar Mantung (${mt.tanggal}):*\n${mLinesAll.join("\n")}` : "";
          const src = mLinesAll.length > 0
            ? "SISKAPERBAPO Disperindag Jatim + Pasar Mantung Kab. Malang"
            : "SISKAPERBAPO Disperindag Jatim";
          return `📊 *Harga Pasar (${tanggal}):*\n${mLines.join("\n")}${banding}\n\n🔎 _Sumber: ${src}_\n\nApakah Bapak/Ibu ingin mendaftarkan komoditas dan perkiraan waktu panen?`;
        }
      }
    }
    if (picks.length === 0 && mPicks.length === 0) {
      return `📊 *Informasi Harga Pasar:*\n\nMohon maaf, data harga pasar SISKAPERBAPO Jatim sedang tidak bisa diakses saat ini. Silakan coba lagi beberapa menit lagi atau cek langsung di siskaperbapo.jatimprov.go.id/harga/tabel`;
    }
    const lines = picks.map((p) => `• ${p.nama}: Rp ${p.harga.toLocaleString("id-ID")}/${p.satuan}`);
    const src: string[] = [];
    if (picks.length > 0) src.push("SISKAPERBAPO Disperindag Jatim");
    if (mLinesAll.length > 0) src.push(`Pasar Mantung Kab. Malang (${mt.tanggal})`);
    const head = picks.length > 0 && mLinesAll.length === 0 ? `📊 *Harga Pasar Jatim (${tanggal}):*` : `📊 *Harga Pasar (${tanggal}):*`;
    return `${head}\n${[...lines, ...mLinesAll].join("\n")}\n\n🔎 _Sumber: ${src.join(" + ")}_\n\nApakah Bapak/Ibu ingin mendaftarkan komoditas dan perkiraan waktu panen?`;
  }

  async function fetchHargaBuah(): Promise<{ tanggal: string; live: boolean; daftar: Array<{ nama: string; satuan: string; harga: number; asal: string }> }> {
    const admin = deps.getFruitPrices().map((r) => ({ nama: r.nama, satuan: r.satuan, harga: r.harga, asal: "admin" }));
    const now = Date.now();
    if (buahCache && now - buahCache.at < 30 * 60 * 1000) {
      return { tanggal: buahCache.tanggal, live: true, daftar: [...buahCache.daftar, ...admin] };
    }
    try {
      const res = await fetch("https://infopangan.jakarta.go.id/api2/v1/public/master-data/commodities", {
        signal: AbortSignal.timeout(20000),
        headers: { "user-agent": "HaiTani/1.0", accept: "application/json" },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j: any = await res.json();
      const rows: any[] = Array.isArray(j?.data?.data) ? j.data.data : [];
      const live = rows
        .filter((x) => BUAH_LIVE_IDS.has(Number(x?.commodity_id)) && /semangka|jeruk/i.test(String(x?.name || "")))
        .map((x) => ({ nama: String(x.name), satuan: String(x.unit || "kg"), harga: Number(x.newest_price) || 0, asal: "live" }))
        .filter((x) => x.harga > 0);
      const tanggal = String(j?.data?.selected_price_date || new Date().toISOString().slice(0, 10));
      buahCache = { at: now, tanggal, daftar: live };
      return { tanggal, live: true, daftar: [...live, ...admin] };
    } catch (_e) {
      if (buahCache) return { tanggal: buahCache.tanggal, live: false, daftar: [...buahCache.daftar, ...admin] };
      return { tanggal: new Date().toISOString().slice(0, 10), live: false, daftar: admin };
    }
  }

  return {
    stripHtmlTags, fetchHargaPasar, detectPriceAnomalies, fetchPasarKomoditas,
    fetchHttpsTextInsecure, mantungDateId, fetchHargaMantung, mantungTrendEmoji,
    normLok, komoditasIdOf, hargaKeyHit, formatHargaPasarReply, fetchHargaBuah,
    getCache: () => pasarCache,
  };
}
