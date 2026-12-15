// F3: fulfil media/lokasi — foto seller dinilai lalu diteruskan ke buyer;
// ShareLoc buyer mengisi alamat kirim, ShareLoc seller diteruskan ke buyer.
import { JADWAL_HINT_RE } from "../data/patterns";
import { mirrorUser } from "../store";
import { normalizePhone, sanitizeText } from "../util";
import type { WaSendResult } from "../wa/outbound";
import type { FarmerRecord, Offer, UserRecord } from "../../src/types";

export interface FulfilDeps {
  getFarmers: () => FarmerRecord[];
  getUsers: () => UserRecord[];
  getOffers: () => Offer[];
  saveUsersToDisk: () => void;
  saveOffersToDisk: () => void;
  judgeImageForOffer: (buf: Buffer, mime: string, o: Offer) => Promise<{ cocok: boolean; alasan: string }>;
  sendWaImage: (to: string, buf: Buffer, mime: string, caption: string) => Promise<WaSendResult>;
  sendWaLocation: (to: string, lat: number, lng: number, name: string, address: string) => Promise<WaSendResult>;
  advanceFulfilToFoto: (o: Offer) => Promise<void>;
  emitCanonicalEvent: (e: {
    source: string; entity: string; entityId: string; action: string;
    actor?: unknown; payload: Record<string, unknown>;
  }) => void;
}

export function createFulfil(deps: FulfilDeps) {
  const { getFarmers, getUsers, getOffers, saveUsersToDisk, saveOffersToDisk, judgeImageForOffer, sendWaImage, sendWaLocation, advanceFulfilToFoto, emitCanonicalEvent } = deps;

  // (getUser/touchUser nested di handler chat; versi module-scope di sini.)
  function fulfilFindUser(phone: string): UserRecord | undefined {
    const key = normalizePhone(phone);
    if (!key) return undefined;
    return getUsers().find((u) => normalizePhone(u.phone) === key);
  }
  function fulfilTouchUser(u: UserRecord): void {
    u.updatedAt = new Date().toISOString();
    saveUsersToDisk();
    try { mirrorUser(u).catch(() => {}); } catch {}
  }
  function pickFulfilFotoOffer(senderPhone: string): Offer | undefined {
    const hit = getFarmers().find((f) => normalizePhone(f.noHp) === normalizePhone(senderPhone));
    if (!hit) return undefined;
    return getOffers()
      .filter((o) => o.status === "DEAL" && o.fulfil === "FOTO"
        && o.lines.some((l) => l.farmerId === hit.id && Number(l.alokasiKg) > 0))
      .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))[0];
  }
  async function handleFulfilFoto(senderPhone: string, buf: Buffer, mime: string, mediaPath: string, caption: string): Promise<string | null> {
    const o = pickFulfilFotoOffer(senderPhone);
    if (!o) return null;
    const dry = process.env.DISABLE_WA_OUTBOUND === "true";
    if (mediaPath) o.fotoMediaPath = mediaPath;
    const cap = String(caption || "").trim();
    if (cap.length >= 4 && JADWAL_HINT_RE.test(cap)) o.jadwalKirim = sanitizeText(cap, 200);
    let verdict = { cocok: false, alasan: "penilaian gagal, kirim ulang foto yang jelas" };
    try { verdict = await judgeImageForOffer(buf, mime, o); } catch {}
    o.updatedAt = new Date().toISOString();
    saveOffersToDisk();
    if (!verdict.cocok) {
      emitCanonicalEvent({ source: "wa-media", entity: "offer", entityId: o.id, action: "notify", actor: "system", payload: { to: "farmer", phase: "foto-tahan", alasan: verdict.alasan.slice(0, 120), dry } });
      return `📸 Foto ${o.id} DITAHAN: ${verdict.alasan}. Kirim ulang foto ${o.komoditas} yang jelas (terang & fokus).`;
    }
    const sent = dry ? true : (await sendWaImage(o.buyerPhone, buf, mime, `Foto barang ${o.id} dari petani — balas "foto oke" bila setuju.`).catch(() => ({ ok: false } as any))).ok;
    const bU = fulfilFindUser(o.buyerPhone);
    if (bU) { bU.pendingAsk = { kind: "FOTO_OK", offerId: o.id, ts: new Date().toISOString() }; fulfilTouchUser(bU); }
    emitCanonicalEvent({ source: "wa-media", entity: "offer", entityId: o.id, action: "notify", actor: "system", payload: { to: "buyer", phase: "foto-cocok", channel: dry ? "dry" : (sent ? "image" : "none"), dry } });
    const jadNote = o.jadwalKirim ? ` Jadwal "${o.jadwalKirim}" ikut tercatat.` : "";
    return `📸 *Foto ${o.id} LOLOS penilaian* ("${verdict.alasan}") — diteruskan ke buyer.${jadNote}${dry ? " (mode uji: tanpa kirim WA)" : ""}`;
  }
  async function handleFulfilLocation(senderPhone: string, loc: { latitude: number; longitude: number }, mapsUrl: string, label: string): Promise<string | null> {
    const dry = process.env.DISABLE_WA_OUTBOUND === "true";
    const me = normalizePhone(senderPhone);
    // (a) Buyer isi alamat kirim via ShareLoc saat fulfil ALAMAT.
    const asBuyer = getOffers()
      .filter((o) => o.status === "DEAL" && o.fulfil === "ALAMAT" && normalizePhone(o.buyerPhone) === me)
      .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))[0];
    if (asBuyer) {
      asBuyer.alamatKirim = sanitizeText(`Share Location${label ? ": " + label : ""} ${mapsUrl}`, 500);
      asBuyer.updatedAt = new Date().toISOString();
      saveOffersToDisk();
      const bU = fulfilFindUser(senderPhone);
      if (bU && bU.pendingAsk && bU.pendingAsk.offerId === asBuyer.id) { bU.pendingAsk = undefined; fulfilTouchUser(bU); }
      advanceFulfilToFoto(asBuyer).catch(() => {}); // F3: fire-and-forget (balasan tak butuh hasilnya)
      return `📍 *Lokasi pengiriman ${asBuyer.id} tercatat!*\n${mapsUrl}\n\nPetani kami minta kirim foto barang. Ketik "cek penawaran" untuk progres.`;
    }
    // (b) Seller teruskan titik ke buyer (pengiriman aktif).
    const fhit = getFarmers().find((f) => normalizePhone(f.noHp) === me);
    if (fhit) {
      const asSeller = getOffers()
        .filter((o) => o.status === "DEAL" && !!o.fulfil && !["SELESAI", "BATAL", "SENGKETA"].includes(o.fulfil)
          && o.lines.some((l) => l.farmerId === fhit.id && Number(l.alokasiKg) > 0))
        .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")))[0];
      if (asSeller) {
        const sent = dry ? true : (await sendWaLocation(asSeller.buyerPhone, loc.latitude, loc.longitude, label || `Lokasi ${fhit.nama}`, mapsUrl).catch(() => ({ ok: false } as any))).ok;
        emitCanonicalEvent({ source: "wa-location", entity: "offer", entityId: asSeller.id, action: "notify", actor: "system", payload: { to: "buyer", phase: "lokasi-forward", channel: dry ? "dry" : (sent ? "location" : "none"), dry } });
        return `📍 Lokasi Anda diteruskan ke buyer ${asSeller.id}.${dry ? " (mode uji: tanpa kirim WA)" : ""}`;
      }
    }
    return null;
  }

  return {
    fulfilFindUser, fulfilTouchUser, pickFulfilFotoOffer,
    handleFulfilFoto, handleFulfilLocation,
  };
}
