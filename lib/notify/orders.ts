// F3: notifikasi proaktif order/deal/fulfil via WA (hormat jendela 24 jam Meta).
// Dipindah verbatim dari server.ts; tulis ke offersDb via closure + saveOffersToDisk.
import { WA_OPENER_TEMPLATE } from "../data/config";
import { fmtKg, fmtRp, maskPhone, normalizePhone } from "../util";
import type { WaSendResult } from "../wa/outbound";
import type { FarmerRecord, Offer, OfferLine, UserRecord } from "../../src/types";

export type NotifyChannel = "text" | "template" | "none";

export interface NotifyDeps {
  getFarmers: () => FarmerRecord[];
  getUsers: () => UserRecord[];
  getAdmins: () => any[];
  saveOffersToDisk: () => void;
  waOutboundConfig: () => { token: string; phoneId: string };
  sendWaText: (to: string, body: string) => Promise<WaSendResult>;
  sendWaTemplate: (to: string, templateName: string, langCode: string, bodyParams: string[]) => Promise<WaSendResult>;
  emitCanonicalEvent: (e: {
    source: string; entity: string; entityId: string; action: string;
    actor?: unknown; payload: Record<string, unknown>;
  }) => void;
}

export function createNotify(deps: NotifyDeps) {
  const { getFarmers, getUsers, getAdmins, saveOffersToDisk, waOutboundConfig, sendWaText, sendWaTemplate, emitCanonicalEvent } = deps;
  const notifyInflight = new Set<string>();

  // Notifikasi order baru ke petani (OFR-047: Annisa->Joji tanpa kabar). Proaktif,
  // 1x per (offer, farmer). Dalam jendela 24 jam Meta -> teks bebas; di luar itu
  // -> template opener (teks bebas ditolak 131047), detail menyusul saat petani
  // chat (digest nudge). DISABLE_WA_OUTBOUND=true: tanpa HTTP, cabang + dedupe
  // tetap dihitung agar teruji gate.
  async function notifyFarmersNewOrder(o: Offer): Promise<void> {
    if (!o || o.status === "DEAL" || o.status === "BATAL") return;
    const dry = process.env.DISABLE_WA_OUTBOUND === "true";
    const { token } = waOutboundConfig();
    if (!dry && !token) { console.log(`[Notify] ${o.id}: tanpa token, lewati`); return; }
    const sent = new Set(o.notifiedFarmerIds || []);
    let changed = false;
    for (const l of o.lines) {
      if (Number(l.hargaPetaniPerKg) || sent.has(l.farmerId)) continue;
      const f = getFarmers().find((x) => x.id === l.farmerId);
      if (!f || !f.noHp) continue;
      const u = getUsers().find((x) => normalizePhone(x.phone) === normalizePhone(f.noHp));
      if (u && u.status === "BLOCKED") continue;
      const body = `Pesanan baru ${o.id}: buyer butuh ${o.komoditas} ${fmtKg(Number(o.qtyKg) || 0)}${Number(o.budgetPerKg) ? ` (budget ${fmtRp(Number(o.budgetPerKg))}/kg)` : ""}.${o.spesifikasi ? `\nSpek: ${o.spesifikasi}.` : ""}\nStok Anda tercatat ${fmtKg(Number(l.stokKg) || 0)} — balas harga jual, mis. "jual ${o.komoditas} 8000".`;
      const ch = await sendNotifyText(f.noHp, body, `${o.id} -> ${l.farmerId}`);
      if (ch === "none") continue;
      emitCanonicalEvent({ source: "wa-chat", entity: "offer", entityId: o.id, action: "notify", actor: "system", payload: { farmerId: l.farmerId, channel: ch, dry } });
      sent.add(l.farmerId); changed = true;
    }
    if (changed) { o.notifiedFarmerIds = [...sent]; o.updatedAt = new Date().toISOString(); saveOffersToDisk(); }
  }

  // Kirim teks proaktif dengan hormat jendela 24 jam Meta (SEJATI: lastWaInboundAt).
  // Kembali: "text" | "template" | "none" (diblokir / gagal; dry tetap hitung cabang).
  async function sendNotifyText(phoneRaw: string, body: string, tag: string): Promise<NotifyChannel> {
    const u = getUsers().find((x) => normalizePhone(x.phone) === normalizePhone(phoneRaw));
    if (u && u.status === "BLOCKED") return "none";
    const lastIn = u && u.lastWaInboundAt ? Date.parse(u.lastWaInboundAt) : 0;
    const inWindow = !!lastIn && Date.now() - lastIn < 24 * 3600e3;
    if (process.env.DISABLE_WA_OUTBOUND === "true") {
      console.log(`[Notify:dry] ${tag} -> ${inWindow ? "text" : "template"}`);
      return inWindow ? "text" : "template";
    }
    try {
      if (inWindow) {
        const r = await sendWaText(phoneRaw, body);
        console.log(`[Notify] ${tag} ${r.ok ? "TERKIRIM" : "GAGAL " + (r.error || "")}`);
        return r.ok ? "text" : "none";
      }
      const r = await sendWaTemplate(phoneRaw, WA_OPENER_TEMPLATE, "id", []);
      console.log(`[Notify] ${tag} opener ${r.ok ? "TERKIRIM" : "GAGAL " + (r.error || "")}`);
      return r.ok ? "template" : "none";
    } catch (e: any) {
      console.log(`[Notify] ${tag} EXC ${String((e && e.message) || e).slice(0, 120)}`);
      return "none";
    }
  }
  // Buyer dikabari saat offer MASUK COCOK atau semua-harga-di-atas-budget.
  // Dipanggil fire-and-forget dari evalOffer (hook transisi); in-flight guard
  // cegah kirim ganda; flag persisten cegah kirim ulang.
  async function notifyBuyerOffer(o: Offer, ev: { cocokKg: number; overLines: OfferLine[]; waitingPrice: number }, kind: "cocok" | "over"): Promise<void> {
    const key = o.id + ":buyer:" + kind;
    if (notifyInflight.has(key)) return;
    if (kind === "cocok" ? o.notifiedBuyerCocok : o.notifiedBuyerOver) return;
    notifyInflight.add(key);
    try {
      const alloc = o.lines.filter((l) => Number(l.alokasiKg) > 0);
      const cheapest = alloc.sort((a, b) => Number(a.hargaPetaniPerKg) - Number(b.hargaPetaniPerKg))[0];
      const fBest = cheapest ? getFarmers().find((x) => x.id === cheapest.farmerId) : undefined;
      const body = kind === "cocok"
        ? `Kabar baik! ${o.id} COCOK: ${o.komoditas} ${fmtKg(ev.cocokKg)} @ ${fmtRp(Number(cheapest?.hargaPetaniPerKg) || 0)}/kg dari ${fBest ? fBest.nama : "petani"}.\nBalas "deal oke" untuk kunci transaksi, atau "batal ${o.id}".`
        : `Info ${o.id}: harga termurah ${fmtRp(Math.min(...ev.overLines.map((l) => Number(l.hargaPetaniPerKg))))}/kg di atas budget ${fmtRp(Number(o.budgetPerKg))}/kg Anda.\nBalas "budget <angka>" untuk menaikkan, atau "batal ${o.id}".`;
      const ch = await sendNotifyText(o.buyerPhone, body, `${o.id} buyer:${kind}`);
      if (ch === "none") return;
      if (kind === "cocok") o.notifiedBuyerCocok = true; else o.notifiedBuyerOver = true;
      o.updatedAt = new Date().toISOString();
      saveOffersToDisk();
      emitCanonicalEvent({ source: "wa-chat", entity: "offer", entityId: o.id, action: "notify", actor: "system", payload: { to: "buyer", kind, channel: ch, dry: process.env.DISABLE_WA_OUTBOUND === "true" } });
    } finally {
      notifyInflight.delete(key);
    }
  }
  // DEAL terkunci -> kabari kedua belah pihak (petani siapkan barang, buyer terima resi).
  async function notifyDealClosed(o: Offer): Promise<void> {
    const key = o.id + ":deal";
    if (notifyInflight.has(key)) return;
    notifyInflight.add(key);
    try {
      const done = new Set(o.notifiedDeal || []);
      const dry = process.env.DISABLE_WA_OUTBOUND === "true";
      for (const l of o.lines) {
        if (!(Number(l.alokasiKg) > 0) || done.has(l.farmerId)) continue;
        const f = getFarmers().find((x) => x.id === l.farmerId);
        if (!f || !f.noHp) continue;
        const ch = await sendNotifyText(f.noHp, `DEAL ${o.id}! Siapkan ${o.komoditas} ${fmtKg(Number(l.alokasiKg))} @ ${fmtRp(Number(l.hargaPetaniPerKg))}/kg untuk buyer. Total Anda terima ${fmtRp(Number(l.alokasiKg) * Number(l.hargaPetaniPerKg))}.`, `${o.id} deal->${l.farmerId}`);
        if (ch === "none") continue;
        done.add(l.farmerId);
        emitCanonicalEvent({ source: "wa-chat", entity: "offer", entityId: o.id, action: "notify", actor: "system", payload: { to: "farmer", phase: "deal", farmerId: l.farmerId, channel: ch, dry } });
      }
      if (!done.has("BUYER")) {
        const total = o.lines.reduce((a, l) => a + (Number(l.alokasiKg) || 0) * Number(o.budgetPerKg || 0), 0);
        const ch = await sendNotifyText(o.buyerPhone, `DEAL ${o.id} terkunci: ${o.komoditas} ${fmtKg(Number(o.qtyKg))}. Total ${fmtRp(total)}. Petani menyiapkan barang — ketik "cek penawaran" untuk status. 📍 Alamat kirim ke mana? Balas alamat lengkap (atau bagikan Share Location).`, `${o.id} deal->buyer`);
        if (ch !== "none") {
          done.add("BUYER");
          emitCanonicalEvent({ source: "wa-chat", entity: "offer", entityId: o.id, action: "notify", actor: "system", payload: { to: "buyer", phase: "deal", channel: ch, dry } });
        }
      }
      o.notifiedDeal = [...done];
      o.updatedAt = new Date().toISOString();
      saveOffersToDisk();
    } finally {
      notifyInflight.delete(key);
    }
  }

  // Alamat masuk -> fulfil FOTO + minta foto & jadwal ke seller beralokasi.
  async function advanceFulfilToFoto(o: Offer): Promise<void> {
    o.fulfil = "FOTO";
    o.updatedAt = new Date().toISOString();
    saveOffersToDisk();
    const dry = process.env.DISABLE_WA_OUTBOUND === "true";
    const targets = o.lines.filter((l) => Number(l.alokasiKg) > 0);
    // F3: kirim paralel (independen per petani), event tetap urut target.
    const jobs: { farmerId: string; p: Promise<"text" | "template" | "none"> }[] = [];
    for (const l of (targets.length > 0 ? targets : o.lines)) {
      const f = getFarmers().find((x) => x.id === l.farmerId);
      if (!f || !f.noHp) continue;
      jobs.push({ farmerId: l.farmerId, p: sendNotifyText(f.noHp, `Pesanan ${o.id} lanjut! Buyer sudah isi alamat. Kirim FOTO barang ${o.komoditas} ${fmtKg(Number(l.alokasiKg) || Number(o.qtyKg))} + jam kirim, mis. "kirim besok jam 9".`, `${o.id} foto-request->${l.farmerId}`).catch(() => "none" as const) });
    }
    const channels = await Promise.all(jobs.map((j) => j.p));
    jobs.forEach((j, i) => {
      const ch = channels[i];
      if (ch === "none") return;
      emitCanonicalEvent({ source: "wa-chat", entity: "offer", entityId: o.id, action: "notify", actor: "system", payload: { to: "farmer", phase: "foto-request", farmerId: j.farmerId, channel: ch, dry } });
    });
  }
  // Fulfil dibekukan (sengketa/batal tengah jalan): kabari buyer + seller + admin.
  async function notifyFulfilFrozen(o: Offer, byPhone: string): Promise<void> {
    const dry = process.env.DISABLE_WA_OUTBOUND === "true";
    const parties: { phone: string; label: string }[] = [{ phone: o.buyerPhone, label: "buyer" }];
    for (const l of o.lines) {
      if (!(Number(l.alokasiKg) > 0)) continue;
      const f = getFarmers().find((x) => x.id === l.farmerId);
      if (f && f.noHp) parties.push({ phone: f.noHp, label: l.farmerId });
    }
    for (const p of parties) {
      const ch = await sendNotifyText(p.phone, `Info ${o.id}: transaksi DIBEKUKAN sementara (sengketa/pembatalan). Admin Hai Tani akan menghubungi kedua pihak. Ketik "cek penawaran" untuk status.`, `${o.id} frozen->${p.label}`);
      if (ch === "none") continue;
      emitCanonicalEvent({ source: "wa-chat", entity: "offer", entityId: o.id, action: "notify", actor: "system", payload: { to: p.label === "buyer" ? "buyer" : "farmer", phase: "frozen", channel: ch, dry } });
    }
    try {
      const admins = (getAdmins() as any[]).filter((a) => a && a.aktif !== false).map((a) => a.noHp || a.phone || a.wa).filter(Boolean);
      for (const ap of admins.slice(0, 5)) {
        await sendNotifyText(String(ap), `Sengketa ${o.id} (${o.komoditas}, diminta ${maskPhone(byPhone)}). Cek dashboard untuk mediasi.`, `${o.id} frozen->admin`);
      }
    } catch {}
  }

  return {
    notifyFarmersNewOrder, sendNotifyText, notifyBuyerOffer,
    notifyDealClosed, advanceFulfilToFoto, notifyFulfilFrozen,
  };
}
