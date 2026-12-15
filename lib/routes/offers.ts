// F3: route penawaran (negosiasi). Pola domain: registerXxxRoutes(app, deps)
// dengan dependensi eksplisit (tanpa akses global server.ts).
import type { AdminUser, Offer } from "../../src/types";
import { requireSession } from "../session";

export interface OffersDeps {
  getOffers: () => Offer[];
  saveOffers: () => void;
  bumpDataVersion: () => void;
  evalOffer: (o: Offer) => { cocokKg: number; overLines: unknown[]; waitingPrice: number };
  requireRequesterAdmin: (body: any, sessionAdmin?: AdminUser) => { ok: boolean; error?: string };
}

export function registerOffersRoutes(app: any, deps: OffersDeps): void {
  app.get("/api/offers", requireSession(), (_req: any, res: any) => {
    res.json(deps.getOffers());
  });
  app.patch("/api/offers/:id", requireSession(), (req: any, res: any) => {
    const gate = deps.requireRequesterAdmin(req.body, (req as any).sessionAdmin);
    if (!gate.ok) {
      return res.status(403).json({ error: gate.error });
    }
    const id = String(req.params.id || "").toUpperCase();
    const o = deps.getOffers().find((x) => x.id.toUpperCase() === id);
    if (!o) {
      return res.status(404).json({ error: "Penawaran tidak ditemukan." });
    }
    // Status terminal: field pemicu-eval (spesifikasi) tak boleh berubah pada DEAL/BATAL; catatan/followup murni tetap boleh.
    if ((o.status === "DEAL" || o.status === "BATAL") && req.body?.spesifikasi !== undefined) {
      return res.status(409).json({ error: `Penawaran ${o.id} sudah ${o.status} - spesifikasi tak bisa diubah.` });
    }
    // Status/lines milik mesin negosiasi chat; admin hanya boleh mencatat + spek.
    if (req.body?.namaBuyer !== undefined) o.namaBuyer = String(req.body.namaBuyer || "").trim().slice(0, 60) || undefined;
    if (req.body?.spesifikasi !== undefined) {
      o.spesifikasi = String(req.body.spesifikasi || "").trim().slice(0, 120) || undefined;
      for (const l of o.lines) l.spekOk = undefined;
      deps.evalOffer(o);
    }
    if (req.body?.catatan !== undefined) o.catatan = String(req.body.catatan || "").trim().slice(0, 300) || undefined;
    if (req.body?.followupAt !== undefined) {
      o.followupAt = req.body.followupAt === "now" ? new Date().toISOString() : undefined;
    }
    deps.saveOffers();
    deps.bumpDataVersion();
    res.json(o);
  });
}
