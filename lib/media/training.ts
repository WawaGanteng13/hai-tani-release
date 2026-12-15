// F3: penyimpanan training (JSONL event + biner media). Tak pernah melempar.
import crypto from "node:crypto";
import fs from "fs";
import path from "path";

export interface TrainingDeps {
  dataDir: string;
}

export function createTraining(deps: TrainingDeps) {
  const TRAINING_DIR = path.join(deps.dataDir, "training");

  // Tak pernah melempar: kegagalan simpan hanya di-log agar bot tak terpengaruh.
  // Nonaktifkan darurat via env TRAINING_STORE_OFF=1.
  function trainingLog(entry: Record<string, unknown>): void {
    try {
      if (process.env.TRAINING_STORE_OFF === "1") return;
      if (!fs.existsSync(TRAINING_DIR)) fs.mkdirSync(TRAINING_DIR, { recursive: true });
      const day = new Date().toISOString().slice(0, 10);
      const line = JSON.stringify({ ts: new Date().toISOString(), ...entry }) + "\n";
      fs.appendFileSync(path.join(TRAINING_DIR, `events-${day}.jsonl`), line, "utf-8");
    } catch (err) {
      console.error("[Training] gagal simpan:", (err as any)?.message || err);
    }
  }
  // Simpan biner media untuk training; kembalikan path relatif ("" bila gagal).
  function trainingSaveMedia(kind: "voice" | "image" | "document", buf: Buffer, mime: string): string {
    try {
      const day = new Date().toISOString().slice(0, 10);
      const dir = path.join(TRAINING_DIR, "media", day);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const m = String(mime || "").toLowerCase();
      const ext = m.includes("png") ? "png"
        : m.includes("jpeg") || m.includes("jpg") ? "jpg"
        : m.includes("webp") ? "webp"
        : m.includes("ogg") ? "ogg"
        : m.includes("mp3") || m.includes("mpeg") ? "mp3"
        : m.includes("wav") ? "wav"
        : m.includes("pdf") ? "pdf"
        : m.includes("wordprocessingml") || m.includes("msword") ? "docx"
        : m.includes("spreadsheetml") || m.includes("ms-excel") ? "xlsx"
        : m.includes("csv") ? "csv"
        : m.includes("text/plain") ? "txt"
        : kind === "image" ? "jpg" : kind === "document" ? "bin" : "webm";
      const id = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
      const rel = `media/${day}/${kind}-${id}.${ext}`;
      fs.writeFileSync(path.join(TRAINING_DIR, rel), buf);
      return rel;
    } catch (err) {
      console.error("[Training] gagal simpan media:", (err as any)?.message || err);
      return "";
    }
  }

  return { TRAINING_DIR, trainingLog, trainingSaveMedia };
}
