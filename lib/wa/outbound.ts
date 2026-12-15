// F3: WhatsApp Cloud API outbound + router multi-nomor (hemat jatah gratis).
// Dipindah verbatim dari server.ts; satu-satunya state adalah cache kuota/sticky.
import path from "path";
import { WA_DEFAULT_PHONE_ID, WA_FREE_QUOTA, WA_GRAPH_VERSION } from "../data/config";
import { mirrorDoc } from "../store";
import { normalizePhone, toWaNumber, waMonth } from "../util";

export interface WaQuotaStore { usage: Record<string, Record<string, number>>; sticky: Record<string, string> }
export interface WaNumber { id: string; label: string }
export type WaSendResult = { to: string; ok: boolean; messageId?: string; errorCode?: number; error?: string };

export interface WaOutboundDeps {
  dataDir: string;
  readJsonSafe: <T>(file: string, fallback: T, label: string) => T;
  writeJsonAtomic: (file: string, data: unknown, label: string) => void;
}

export function createWaOutbound(deps: WaOutboundDeps) {
  const { dataDir, readJsonSafe, writeJsonAtomic } = deps;
  const WAQUOTA_FILE = path.join(dataDir, "waquota_db.json");
  let waQuotaCache: WaQuotaStore | null = null;
  let waNumbersCache: WaNumber[] | null = null;

  // Token System User permanen dari WHATSAPP_ACCESS_TOKEN. phoneId default =
  // nomor bisnis produksi +62 881-0261-39498 (bukan secret, hanya routing id).
  function waOutboundConfig(): { token: string; phoneId: string } {
    return {
      token: (process.env.WHATSAPP_ACCESS_TOKEN || "").trim(),
      phoneId: (process.env.PHONE_NUMBER_ID || WA_DEFAULT_PHONE_ID).trim(),
    };
  }
  // WA_NUMBERS_JSON = [{"id":"<phone_number_id>","label":"CS-1"}, ...].
  // Tanpa env: 1 nomor (PHONE_NUMBER_ID) = perilaku lama. Sticky per user agar
  // konteks tidak pindah nomor; chat baru ke nomor yang jatahnya tersisa.
  function waQuota(): WaQuotaStore {
    if (!waQuotaCache) {
      const d = readJsonSafe<unknown>(WAQUOTA_FILE, null, "waquota_db.json");
      waQuotaCache = (d && typeof d === "object" ? d : { usage: {}, sticky: {} }) as WaQuotaStore;
      if (!waQuotaCache.usage) waQuotaCache.usage = {};
      if (!waQuotaCache.sticky) waQuotaCache.sticky = {};
    }
    return waQuotaCache;
  }
  function waQuotaSave(): void {
    const q = waQuotaCache;
    if (!q) return;
    const months = Object.keys(q.usage).sort();
    while (months.length > 3) delete q.usage[months.shift() as string];
    writeJsonAtomic(WAQUOTA_FILE, q, "waquota_db.json");
    try { mirrorDoc("waquota", "current", q as any).catch(() => {}); } catch {}
  }
  function waNumbers(): WaNumber[] {
    if (!waNumbersCache) {
      try {
        const raw = JSON.parse(process.env.WA_NUMBERS_JSON || "[]");
        const list = (Array.isArray(raw) ? raw : []).filter((x: any) => x && String(x.id || "").trim());
        if (list.length > 0) {
          waNumbersCache = list.map((x: any, i: number) => ({ id: String(x.id).trim(), label: String(x.label || `WA-${i + 1}`).trim() }));
        }
      } catch { /* abaikan, fallback di bawah */ }
      if (!waNumbersCache) {
        const { phoneId } = waOutboundConfig();
        waNumbersCache = phoneId ? [{ id: phoneId, label: "Utama" }] : [];
      }
    }
    return waNumbersCache;
  }
  function waUsage(phoneId: string): number {
    return waQuota().usage[waMonth()]?.[phoneId] || 0;
  }
  function waNoteInbound(userPhone: string, receivingPhoneId: string): void {
    const ids = waNumbers().map((n) => n.id);
    if (!ids.includes(receivingPhoneId)) return;
    const key = normalizePhone(userPhone);
    if (!key) return;
    const q = waQuota();
    if (q.sticky[key] !== receivingPhoneId) {
      q.sticky[key] = receivingPhoneId;
      waQuotaSave();
    }
  }
  function waPickNumber(userPhone?: string): string {
    const nums = waNumbers();
    if (nums.length === 0) return "";
    const ids = nums.map((n) => n.id);
    if (userPhone) {
      const stick = waQuota().sticky[normalizePhone(userPhone)];
      if (stick && ids.includes(stick)) return stick;
    }
    const withFree = nums.filter((n) => waUsage(n.id) < WA_FREE_QUOTA);
    const pool = withFree.length > 0 ? withFree : nums;
    let best = pool[0];
    for (const n of pool) {
      if (waUsage(n.id) < waUsage(best.id)) best = n;
    }
    if (userPhone && normalizePhone(userPhone)) {
      waQuota().sticky[normalizePhone(userPhone)] = best.id;
      waQuotaSave();
    }
    return best.id;
  }
  function waCountSend(phoneId: string): void {
    const q = waQuota();
    const m = waMonth();
    q.usage[m] = q.usage[m] || {};
    q.usage[m][phoneId] = (q.usage[m][phoneId] || 0) + 1;
    waQuotaSave();
  }
  async function waPostGraph(path: string, payload: Record<string, unknown>, timeoutMs = 8000): Promise<{ ok: boolean; json: any; status: number }> {
    // Kill-switch terpusat (smoke/CI): tanpa HTTP apa pun, kuota tak tersentuh.
    if (process.env.DISABLE_WA_OUTBOUND === "true") {
      console.log(`[WA out] dimatikan (smoke) -> ${String((payload as any)?.to || "?")}`);
      return { ok: false, json: null, status: 0 };
    }
    const { token } = waOutboundConfig();
    const __via = String((payload as any)?.__via || "");
    const __to = String((payload as any)?.to || "");
    const __ids = waNumbers().map((n) => n.id);
    let phoneId: string;
    if (__via && __ids.includes(__via)) {
      phoneId = __via;
      if (__to) waNoteInbound(__to, __via);
    } else {
      phoneId = waPickNumber(__to || undefined);
      if (!phoneId) phoneId = waOutboundConfig().phoneId || "";
    }
    if (!token || !phoneId) return { ok: false, json: null, status: 0 };
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetch(`https://graph.facebook.com/${WA_GRAPH_VERSION}/${phoneId}${path}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(({ messaging_product: "whatsapp", ...payload, __via: undefined })),
        signal: ctl.signal,
      });
      const json: any = await r.json().catch(() => null);
      if (r.ok) waCountSend(phoneId);
      return { ok: r.ok, json, status: r.status };
    } finally {
      clearTimeout(t);
    }
  }
  function waResult(to: string, r: { ok: boolean; json: any; status: number }): WaSendResult {
    if (r.status === 0) return { to, ok: false, error: "WHATSAPP_ACCESS_TOKEN belum dikonfigurasi" };
    if (!r.ok) {
      return {
        to, ok: false,
        errorCode: Number(r.json?.error?.code) || undefined,
        error: String(r.json?.error?.message || `HTTP ${r.status}`).slice(0, 200),
      };
    }
    return { to, ok: true, messageId: String(r.json?.messages?.[0]?.id || "") };
  }
  // Teks biasa: hanya terkirim bila jendela layanan 24 jam penerima terbuka
  // (di luar itu Meta menolak 131047 — pakai template).
  async function sendWaText(toRaw: string, body: string): Promise<WaSendResult> {
    const to = toWaNumber(toRaw);
    if (!/^62[0-9]{8,13}$/.test(to)) return { to, ok: false, error: "nomor tujuan tidak valid" };
    try {
      const r = await waPostGraph("/messages", {
        to, type: "text", text: { body: String(body).slice(0, 4000), preview_url: false },
      });
      return waResult(to, r);
    } catch (err: any) {
      return { to, ok: false, error: String((err && err.message) || err).slice(0, 200) };
    }
  }
  // P-vn: audio (balasan VN) — upload dulu lalu kirim by ID (cermin sendWaImage).
  async function sendWaAudio(toRaw: string, buf: Buffer, mime: string): Promise<WaSendResult> {
    const to = toWaNumber(toRaw);
    if (!/^62[0-9]{8,13}$/.test(to)) return { to, ok: false, error: "nomor tujuan tidak valid" };
    if (process.env.DISABLE_WA_OUTBOUND === "true") return { to, ok: false, error: "outbound dimatikan (smoke)" };
    try {
      const { token, phoneId } = waOutboundConfig();
      if (!token || !phoneId) return { to, ok: false, error: "WHATSAPP_ACCESS_TOKEN belum dikonfigurasi" };
      const form = new FormData();
      form.append("messaging_product", "whatsapp");
      form.append("file", new Blob([buf as any], { type: mime || "audio/ogg" }), "balasan.ogg");
      const up = await fetch(`https://graph.facebook.com/${WA_GRAPH_VERSION}/${phoneId}/media`, {
        method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form as any, signal: AbortSignal.timeout(20000),
      });
      const uj: any = await up.json().catch(() => null);
      const mid = uj && uj.id ? String(uj.id) : "";
      if (!up.ok || !mid) return { to, ok: false, errorCode: Number(uj?.error?.code) || undefined, error: String(uj?.error?.message || `upload HTTP ${up.status}`).slice(0, 200) };
      const r = await waPostGraph("/messages", { to, type: "audio", audio: { id: mid } });
      return waResult(to, r);
    } catch (err: any) {
      return { to, ok: false, error: String((err && err.message) || err).slice(0, 200) };
    }
  }
  // Template tersetujui: terkirim kapan pun (inisiasi bisnis). bodyParams = {{1}}, {{2}}, ...
  // Template statis (tanpa variabel) = components dihilangkan.
  async function sendWaTemplate(toRaw: string, templateName: string, langCode: string, bodyParams: string[]): Promise<WaSendResult> {
    const to = toWaNumber(toRaw);
    if (!/^62[0-9]{8,13}$/.test(to)) return { to, ok: false, error: "nomor tujuan tidak valid" };
    try {
      const tpl: Record<string, unknown> = { name: templateName, language: { code: langCode || "id" } };
      if (bodyParams.length > 0) {
        tpl.components = [{ type: "body", parameters: bodyParams.map((p) => ({ type: "text", text: String(p).slice(0, 1024) })) }];
      }
      const r = await waPostGraph("/messages", { to, type: "template", template: tpl });
      return waResult(to, r);
    } catch (err: any) {
      return { to, ok: false, error: String((err && err.message) || err).slice(0, 200) };
    }
  }
  // Pembuka jendela 24 jam: template statis (lolos review tanpa variabel).
  const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function broadcastWaText(targets: { nama: string; noHp: string }[], body: string): Promise<{
    attempted: number; sent: number; failed: { nama: string; to: string; errorCode?: number; error?: string }[];
  }> {
    const out = { attempted: targets.length, sent: 0, failed: [] as { nama: string; to: string; errorCode?: number; error?: string }[] };
    for (const t of targets) {
      const r = await sendWaText(t.noHp, body);
      if (r.ok) {
        out.sent++;
      } else {
        out.failed.push({ nama: t.nama, to: r.to, errorCode: r.errorCode, error: r.error });
      }
      console.log(`[WA bcast] ${r.ok ? "OK" : "GAGAL"} ${t.nama} (${r.to})${r.ok ? "" : " " + (r.errorCode || "") + " " + (r.error || "")}`);
      await sleepMs(400);
    }
    return out;
  }
  async function broadcastWaTemplate(targets: { nama: string; noHp: string }[], templateName: string, langCode: string, params: string[]): Promise<{
    attempted: number; sent: number; failed: { nama: string; to: string; errorCode?: number; error?: string }[];
  }> {
    const out = { attempted: targets.length, sent: 0, failed: [] as { nama: string; to: string; errorCode?: number; error?: string }[] };
    for (const t of targets) {
      const r = await sendWaTemplate(t.noHp, templateName, langCode, params);
      if (r.ok) {
        out.sent++;
      } else {
        out.failed.push({ nama: t.nama, to: r.to, errorCode: r.errorCode, error: r.error });
      }
      console.log(`[WA tpl] ${r.ok ? "OK" : "GAGAL"} ${t.nama} (${r.to})${r.ok ? "" : " " + (r.errorCode || "") + " " + (r.error || "")}`);
      await sleepMs(400);
    }
    return out;
  }

  // Gambar: upload dulu (POST /PHONE_NUMBER_ID/media multipart -> ID), lalu kirim by ID.
  async function sendWaImage(toRaw: string, buf: Buffer, mime: string, caption: string): Promise<WaSendResult> {
    const to = toWaNumber(toRaw);
    if (!/^62[0-9]{8,13}$/.test(to)) return { to, ok: false, error: "nomor tujuan tidak valid" };
    if (process.env.DISABLE_WA_OUTBOUND === "true") return { to, ok: false, error: "outbound dimatikan (smoke)" };
    try {
      const { token, phoneId } = waOutboundConfig();
      if (!token || !phoneId) return { to, ok: false, error: "WHATSAPP_ACCESS_TOKEN belum dikonfigurasi" };
      const form = new FormData();
      form.append("messaging_product", "whatsapp");
      form.append("file", new Blob([buf as any], { type: mime || "image/jpeg" }), "foto.jpg");
      const up = await fetch(`https://graph.facebook.com/${WA_GRAPH_VERSION}/${phoneId}/media`, {
        method: "POST", headers: { Authorization: `Bearer ${token}` }, body: form as any, signal: AbortSignal.timeout(20000),
      });
      const uj: any = await up.json().catch(() => null);
      const mid = uj && uj.id ? String(uj.id) : "";
      if (!up.ok || !mid) return { to, ok: false, errorCode: Number(uj?.error?.code) || undefined, error: String(uj?.error?.message || `upload HTTP ${up.status}`).slice(0, 200) };
      const r = await waPostGraph("/messages", { to, type: "image", image: { id: mid, caption: String(caption || "").slice(0, 1024) } });
      return waResult(to, r);
    } catch (err: any) {
      return { to, ok: false, error: String((err && err.message) || err).slice(0, 200) };
    }
  }
  // Lokasi: kirim pin Share Location (butuh jendela 24 jam; di luar itu 131047).
  async function sendWaLocation(toRaw: string, lat: number, lng: number, name: string, address: string): Promise<WaSendResult> {
    const to = toWaNumber(toRaw);
    if (!/^62[0-9]{8,13}$/.test(to)) return { to, ok: false, error: "nomor tujuan tidak valid" };
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return { to, ok: false, error: "koordinat tidak valid" };
    try {
      const r = await waPostGraph("/messages", { to, type: "location", location: { latitude: lat, longitude: lng, name: String(name || "").slice(0, 1000), address: String(address || "").slice(0, 1000) } });
      return waResult(to, r);
    } catch (err: any) {
      return { to, ok: false, error: String((err && err.message) || err).slice(0, 200) };
    }
  }

  return {
    waOutboundConfig, waQuota, waQuotaSave, waNumbers, waUsage, waNoteInbound,
    waPickNumber, waCountSend, waPostGraph, waResult, sendWaText, sendWaAudio,
    sendWaTemplate, sleepMs, broadcastWaText, broadcastWaTemplate, sendWaImage,
    sendWaLocation,
  };
}
