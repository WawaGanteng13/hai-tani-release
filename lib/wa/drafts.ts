// F3: draf WA sisi server (pendaftaran multi-pesan) + tulis koordinat ShareLoc.
// TTL 30 mnt, maks 500 pengirim. Restart = draf hilang (terdokumentasi).
import { WA_DRAFT_TTL_MS } from "../data/config";
import {
  hashPhone, isIndonesiaCoords, normalizePhone, waLocationMapsUrl,
} from "../util";
import type { FarmerRecord } from "../../src/types";

export interface WaDraft { farmer: any; supplier: any; cash: any; stock: any; hpp: any; updatedAt: number }

export interface DraftsDeps {
  getFarmers: () => FarmerRecord[];
  saveFarmersToDisk: () => void;
  bumpDataVersion: () => void;
  emitCanonicalEvent: (e: {
    source: string; entity: string; entityId: string; action: string;
    actor?: unknown; payload: Record<string, unknown>;
  }) => void;
}

export function createDrafts(deps: DraftsDeps) {
  const { getFarmers, saveFarmersToDisk, bumpDataVersion, emitCanonicalEvent } = deps;
  const waDrafts = new Map<string, WaDraft>();

  function blankWaDraft() { return { farmer: {}, supplier: {}, cash: {}, stock: {}, hpp: {} }; }
  function getWaDraft(phone?: string) {
    if (!phone) return blankWaDraft();
    const d = waDrafts.get(phone);
    if (!d || Date.now() - d.updatedAt > WA_DRAFT_TTL_MS) {
      if (d) waDrafts.delete(phone);
      return blankWaDraft();
    }
    return d;
  }
  // Sanitasi nilai-hampa saat menyimpan draf: penulis draf kerap mengembalikan
  // objek bentuk-penuh (mis. { farmerId: undefined } dari "catat kas" telanjang)
  // yang hilang di JSON tapi terhitung Object.keys -> hasOpenDraft macet-true
  // sementara cancel tak melihatnya. Selaraskan dengan semantik draftScore /
  // draftHasAny: undefined/null/"" dianggap absen. Array tak pernah draf valid.
  function cleanStoredDraft(o: any): any {
    if (!o || typeof o !== "object" || Array.isArray(o)) return {};
    const c: any = {};
    for (const k of Object.keys(o)) {
      const v = (o as any)[k];
      if (v !== undefined && v !== null && v !== "") c[k] = v;
    }
    return c;
  }
  function saveWaDraft(phone: string | undefined, body: any) {
    if (!phone || !body || typeof body !== "object") return;
    let d = waDrafts.get(phone);
    if (!d || Date.now() - d.updatedAt > WA_DRAFT_TTL_MS) {
      d = { ...blankWaDraft(), updatedAt: 0 };
    }
    if (body.clearErpDrafts) { d.cash = {}; d.stock = {}; d.hpp = {}; }
    if (body.clearFarmerDraft) { d.farmer = {}; }
    if (body.clearSupplierDraft) { d.supplier = {}; }
    if (body.extracted && typeof body.extracted === "object") d.farmer = body.savedRecord ? {} : cleanStoredDraft(body.extracted);
    else if (body.savedRecord) d.farmer = {};
    if (body.extractedSupplier && typeof body.extractedSupplier === "object") d.supplier = body.savedSupplier ? {} : cleanStoredDraft(body.extractedSupplier);
    else if (body.savedSupplier) d.supplier = {};
    if (body.extractedCash && typeof body.extractedCash === "object") d.cash = body.savedCash ? {} : cleanStoredDraft(body.extractedCash);
    else if (body.savedCash) d.cash = {};
    if (body.extractedStock && typeof body.extractedStock === "object") d.stock = body.savedStock ? {} : cleanStoredDraft(body.extractedStock);
    else if (body.savedStock) d.stock = {};
    if (body.extractedHpp && typeof body.extractedHpp === "object") d.hpp = body.savedHpp ? {} : cleanStoredDraft(body.extractedHpp);
    else if (body.savedHpp) d.hpp = {};
    d.updatedAt = Date.now();
    waDrafts.delete(phone);
    waDrafts.set(phone, d);
    while (waDrafts.size > 500) {
      const oldest = waDrafts.keys().next().value;
      if (oldest === undefined) break;
      waDrafts.delete(oldest);
    }
  }

  // ---- ShareLoc WA (pesan location Meta Cloud API) ----
  // Format Meta: msg.type === "location", koordinat di msg.location.latitude /
  // msg.location.longitude (+ msg.location.name / .address opsional).
  // Definisi tunggal: validasi + URL Maps + tulis ke draf/record petani.
  // Tulis koordinat ShareLoc: petani terdaftar -> update record; tamu/belum
  // terdaftar -> simpan ke draf WA agar terbawa saat pendaftaran lengkap.
  function applyWaLocationToFarmer(
    senderPhone: string | undefined,
    loc: { latitude: number; longitude: number; name?: string; address?: string },
    source?: string,
  ): { farmerId?: string; updated: boolean; mapsUrl: string; weak: boolean; label: string } {
    const lat = Number(loc.latitude);
    const lng = Number(loc.longitude);
    const mapsUrl = waLocationMapsUrl(lat, lng);
    const weak = !isIndonesiaCoords(lat, lng);
    const label = [loc.name, loc.address].filter((s) => String(s || "").trim()).join(", ").slice(0, 200);
    const normKey = normalizePhone(senderPhone);
    const hit = normKey.length >= 10
      ? getFarmers().find((f) => normalizePhone(f.noHp) === normKey)
      : undefined;
    if (hit) {
      hit.latitude = Number(lat.toFixed(6));
      hit.longitude = Number(lng.toFixed(6));
      if (label && (!hit.alamat || hit.alamat === "Belum diketahui" || hit.alamat.includes("Sentra Tani"))) {
        hit.alamat = label;
      }
      hit.syncStatus = "synced";
      saveFarmersToDisk();
      bumpDataVersion();
      emitCanonicalEvent({
        source: source || "wa-location", entity: "farmer", entityId: hit.id,
        action: "loc_update", actor: senderPhone,
        payload: { latitude: hit.latitude, longitude: hit.longitude, mapsUrl, label: label || undefined, weak },
      });
      return { farmerId: hit.id, updated: true, mapsUrl, weak, label };
    }
    if (senderPhone) {
      let d = waDrafts.get(senderPhone);
      if (!d || Date.now() - d.updatedAt > WA_DRAFT_TTL_MS) {
        d = { ...blankWaDraft(), updatedAt: 0 };
      }
      d.farmer = {
        ...cleanStoredDraft(d.farmer),
        latitude: Number(lat.toFixed(6)),
        longitude: Number(lng.toFixed(6)),
        ...(label && !d.farmer?.alamat ? { alamat: label } : {}),
      };
      d.updatedAt = Date.now();
      waDrafts.delete(senderPhone);
      waDrafts.set(senderPhone, d);
      while (waDrafts.size > 500) {
        const oldest = waDrafts.keys().next().value;
        if (oldest === undefined) break;
        waDrafts.delete(oldest);
      }
    }
    emitCanonicalEvent({
      source: source || "wa-location", entity: "farmer", entityId: normKey ? `draft-${hashPhone(senderPhone).slice(0, 12)}` : "draft-unknown",
      action: "loc_draft", actor: senderPhone,
      payload: { latitude: Number(lat.toFixed(6)), longitude: Number(lng.toFixed(6)), mapsUrl, label: label || undefined, weak },
    });
    return { farmerId: undefined, updated: false, mapsUrl, weak, label };
  }

  return { blankWaDraft, getWaDraft, cleanStoredDraft, saveWaDraft, applyWaLocationToFarmer };
}
