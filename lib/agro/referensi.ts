// F3: retrieval korpus pertanian terverifikasi (keyword-gated, tanpa embedding).
// Dipindah verbatim dari server.ts; murni.
import { REFERENSI_PERTANIAN } from "../../src/data/referensi_pertanian";
import { PPL_LINE } from "../data/config";
import { REF_GATE_RE } from "../data/patterns";

type RefHit = { ref: (typeof REFERENSI_PERTANIAN)[number]; skor: number };

export function cariReferensiTani(teks: string, topN = 2): Array<(typeof REFERENSI_PERTANIAN)[number]> {
  try {
    const t = String(teks || "").toLowerCase();
    if (!REF_GATE_RE.test(t)) return [];
    const scored: RefHit[] = REFERENSI_PERTANIAN.map((r) => {
      let skor = 0;
      for (const k of r.kunci) if (k && t.includes(k.toLowerCase())) skor += 3;
      for (const c of r.komoditas) if (c && t.includes(c.toLowerCase())) skor += 2;
      return { ref: r, skor };
    }).filter((x) => x.skor >= 3).sort((a, b) => b.skor - a.skor);
    return scored.slice(0, Math.max(1, topN)).map((x) => x.ref);
  } catch {
    return [];
  }
}

export function blokReferensiLLM(tanya: string): string {
  const hits = cariReferensiTani(tanya, 2);
  if (hits.length === 0) return "";
  const daftar = hits.map((h) => `[${h.id}] ${h.judul} — ${h.isi} (Sumber: ${h.sumber})`).join("\n");
  return `[REFERENSI TERVERIFIKASI — pakai bila relevan dengan pertanyaan; jawab sebagai asisten agronomi: cantumkan kode [REF-xxx] tiap fakta dosis/produk, JANGAN mengarang dosis di luar referensi; tutup saran tanaman dengan: "${PPL_LINE}" Bila tak relevan, abaikan blok ini.]\n${daftar}`;
}

export function rujukanPupuk(crop: string): string {
  const hits = cariReferensiTani(`pupuk ${crop} dosis`, 2).filter((h) => h.kategori === "pupuk");
  if (hits.length === 0) return "";
  return `\n\n📚 *Rujukan terverifikasi:*\n` + hits.map((h) => `• [${h.id}] ${h.judul} (${h.sumber})`).join("\n") + `\n${PPL_LINE}`;
}
