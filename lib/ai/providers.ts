// F3: provider AI (9Router, NIM, Meta, Gemini) + dispatcher + klasifikasi intent.
// Dipindah verbatim dari server.ts; state: geminiClient, decisionCache, cooldown.
import { spawn, ChildProcess } from "child_process";
import fs from "fs";
import path from "path";
import { GoogleGenAI } from "@google/genai";
import { buildDecisionPrompt, parseDecisionResponse } from "../decision";
import { clipText, extractAckReplyText, hashPhone, maskPhone } from "../util";
import type { WaSendResult } from "../wa/outbound";

export type DecisionIntent = { intent: string; confidence: number; model?: string; source?: string };
export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };
export type AiProvider = "9router" | "gemini" | "meta" | "nim";

export interface AiProvidersDeps {
  blokReferensiLLM: (tanya: string) => string;
  logFeedback: (phone: string, kategori: string, pesan: string, konteks?: string) => unknown;
  sendWaText: (to: string, body: string) => Promise<WaSendResult>;
  trainingLog: (entry: Record<string, unknown>) => void;
  emitCanonicalEvent: (e: {
    source: string; entity: string; entityId: string; action: string;
    actor?: unknown; payload: Record<string, unknown>;
  }) => void;
}

export function createAiProviders(deps: AiProvidersDeps) {
  const { blokReferensiLLM, logFeedback, sendWaText, trainingLog, emitCanonicalEvent } = deps;

  // 9Router AI Gateway Configuration & Discovery
  function getNineRouterConfig() {
    let url = process.env.NINEROUTER_URL?.trim() || "";
    const key = process.env.NINEROUTER_KEY?.trim() || "";
    let model = process.env.NINEROUTER_MODEL?.trim() || "gpt-4.1";

    url = url.replace(/\/+$/, "");
    if (url.endsWith("/v1")) {
      url = url.slice(0, -3);
    }

    // Handle incompatible model aliases
    if (model === "combo1" || model.includes("openai/")) {
      model = "gpt-4.1";
    }

    const isConfigured = Boolean(url && url.length > 5);
    return {
      url,
      key,
      model,
      isConfigured,
    };
  }

  async function checkNineRouterHealth(): Promise<{ ok: boolean; latencyMs?: number; message?: string }> {
    const cfg = getNineRouterConfig();
    if (!cfg.isConfigured) {
      return { ok: false, message: "NINEROUTER_URL belum dikonfigurasi di environment." };
    }
    const startTime = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    try {
      const headers: Record<string, string> = {};
      if (cfg.key) headers["Authorization"] = `Bearer ${cfg.key}`;

      const res = await fetch(`${cfg.url}/api/health`, {
        method: "GET",
        headers,
        signal: controller.signal,
      });
      const latency = Date.now() - startTime;
      if (res.ok) {
        return { ok: true, latencyMs: latency, message: "Terhubung ke 9Router Gateway" };
      }
      // Probe models endpoint if health endpoint is 404
      const probeRes = await fetch(`${cfg.url}/v1/models`, { headers, signal: controller.signal });
      if (probeRes.ok) {
        return { ok: true, latencyMs: Date.now() - startTime, message: "Terhubung ke 9Router (/v1/models aktif)" };
      }
      return { ok: false, latencyMs: latency, message: `9Router status: ${res.status}` };
    } catch (err: any) {
      return { ok: false, message: err?.message || "Gagal menghubungi 9Router gateway" };
    } finally {
      clearTimeout(timeout);
    }
  }

  // Mesin keputusan intent: "gemini" | "laya" | "auto" (default: Gemini bila
  // GEMINI_API_KEY terisi, else sidecar Laya). Kedua engine berbagi bentuk hasil
  // {intent, confidence, model, source} + cache 60 mnt. Regex tetap jalan dulu
  // (0ms); engine hanya fetch saat regex miss.
  const INTENT_ENGINE = (() => {
    const v = (process.env.INTENT_ENGINE || "auto").trim().toLowerCase();
    return v === "gemini" || v === "laya" ? v : "auto";
  })();
  // Laya intent sidecar (stdlib http, opt-in via LAYA_URL or local auto-daemon). Timeout 1.2s, cooldown 30s saat down.
  const LAYA_URL = (process.env.LAYA_URL?.trim() || "http://127.0.0.1:8787").replace(/\/+$/, "");
  let layaUnavailableUntil = 0;
  let geminiDecisionUnavailableUntil = 0;
  const decisionCache = new Map<string, { v: DecisionIntent; exp: number }>();

  let layaProcess: ChildProcess | null = null;
  // Kandidat interpreter: env LAYA_PYTHON diutamakan; Windows pakai "python" dulu
  // karena alias Store "python3" gagal diam-diam. Fallback otomatis bila spawn gagal.
  function layaPythonCandidates(): string[] {
    const env = (process.env.LAYA_PYTHON || "").trim();
    const rest = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
    return env ? [env, ...rest.filter((c) => c !== env)] : rest;
  }

  function startLayaWith(pyScript: string, cmds: string[], startedAt: number = Date.now()) {
    if (!cmds.length) {
      console.log("[Laya Daemon Warning] Tidak ada interpreter Python yang bisa menjalankan sidecar.");
      return;
    }
    const [cmd, ...rest] = cmds;
    let errOut = "";
    try {
      layaProcess = spawn(cmd, [pyScript, "--port", "8787"], {
        stdio: ["ignore", "pipe", "pipe"],
        detached: false,
      });
    } catch (err: any) {
      console.log(`[Laya Daemon] ${cmd} gagal (${err?.message}); coba ${rest[0] || "-"}.`);
      startLayaWith(pyScript, rest, Date.now());
      return;
    }

    layaProcess.stdout?.on("data", (d: Buffer) => {
      const msg = d.toString().trim();
      if (msg) console.log(`[Laya Daemon] ${msg}`);
    });

    layaProcess.stderr?.on("data", (d: Buffer) => {
      const msg = d.toString().trim();
      errOut += msg + "\n";
      if (msg) console.log(`[Laya Daemon Note] ${msg}`);
    });

    layaProcess.on("error", (err: Error) => {
      console.log(`[Laya Daemon] ${cmd} gagal (${err.message}); coba ${rest[0] || "-"}.`);
      startLayaWith(pyScript, rest, Date.now());
    });

    // Alias Store Windows: proses langsung exit dengan pesan Store -> fallback kandidat berikut
    layaProcess.on("exit", (code) => {
      if (code !== 0 && Date.now() - startedAt < 5000 && /microsoft store|was not found/i.test(errOut) && rest.length) {
        console.log(`[Laya Daemon] ${cmd} stub Store; fallback ke ${rest[0]}.`);
        startLayaWith(pyScript, rest, Date.now());
      }
    });

    const cleanup = () => {
      if (layaProcess && !layaProcess.killed) {
        try {
          layaProcess.kill();
        } catch {}
      }
    };
    process.on("exit", cleanup);
    process.on("SIGINT", () => {
      cleanup();
      process.exit();
    });
  }

  function initLayaDaemon() {
    if (process.env.DISABLE_LAYA_SIDECAR === "true") return;
    if (INTENT_ENGINE === "gemini") {
      console.log("[Laya Daemon] Dilewati (INTENT_ENGINE=gemini, tanpa proses Python).");
      return;
    }
    try {
      const pyScript = path.join(process.cwd(), "laya_sidecar.py");
      if (!fs.existsSync(pyScript)) return;
      startLayaWith(pyScript, layaPythonCandidates());
    } catch (err: any) {
      console.log(`[Laya Daemon Warning] Failed to start sidecar: ${err.message}`);
    }
  }

  async function getLayaIntent(message: string): Promise<DecisionIntent | null> {
    if (!message || !LAYA_URL || Date.now() < layaUnavailableUntil) return null;
    const key = message.slice(0, 200).toLowerCase();
    const hit = decisionCache.get(key);
    if (hit) {
      if (Date.now() < hit.exp) return hit.v;
      decisionCache.delete(key);
    }
    if (decisionCache.size > 2000) {
      for (const [k, v] of decisionCache) {
        if (Date.now() > v.exp) decisionCache.delete(k);
        if (decisionCache.size <= 1500) break;
      }
    }
    try {
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 1200);
      const res = await fetch(`${LAYA_URL}/decide`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: message.slice(0, 2000) }),
        signal: c.signal,
      });
      clearTimeout(t);
      if (!res.ok) throw new Error(`laya ${res.status}`);
      const j: any = await res.json();
      if (!j?.intent) return null;
      const v = {
        intent: String(j.intent),
        confidence: Number(j.confidence || 0),
        model: j.model ? String(j.model) : undefined,
        source: "laya_sidecar",
      };
      decisionCache.set(key, { v, exp: Date.now() + 3600000 });
      console.log(`[Laya Decision] Intent: "${v.intent}" (${(v.confidence * 100).toFixed(1)}%) for "${message.slice(0, 30)}..."`);
      return v;
    } catch {
      layaUnavailableUntil = Date.now() + 30000;
      return null;
    }
  }

  // Klasifikasi intent via Gemini (pengganti sidecar Laya). Bentuk hasil identik
  // {intent, confidence, model, source} + cache & cooldown yang sama. Timeout
  // 6 dtk: lite p50 ~1.8 dtk; null saat gagal agar regex/caller tetap jalan.
  async function getGeminiIntent(message: string): Promise<DecisionIntent | null> {
    const ai = getGemini();
    if (!message || !ai || Date.now() < geminiDecisionUnavailableUntil) return null;
    const key = message.slice(0, 200).toLowerCase();
    const hit = decisionCache.get(key);
    if (hit && Date.now() < hit.exp) return hit.v;
    try {
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 6000);
      let g: { text: string; model: string };
      try {
        g = await callGeminiGenerate(ai, buildDecisionPrompt(message), { signal: c.signal });
      } finally {
        clearTimeout(t);
      }
      const parsed = parseDecisionResponse(g.text);
      if (!parsed) throw new Error("unparseable decision");
      const v = {
        intent: parsed.intent,
        confidence: parsed.confidence,
        model: g.model,
        source: "gemini_decision",
      };
      decisionCache.set(key, { v, exp: Date.now() + 3600000 });
      console.log(`[Gemini Decision] Intent: "${v.intent}" (${(v.confidence * 100).toFixed(1)}%) for "${message.slice(0, 30)}..."`);
      return v;
    } catch {
      geminiDecisionUnavailableUntil = Date.now() + 30000;
      return null;
    }
  }

  // Pintu tunggal klasifikasi intent. auto = Gemini bila kunci ada (lebih akurat
  // + tanpa proses Python), fallback sidecar Laya bila Gemini gagal/null.
  async function getDecisionIntent(message: string): Promise<DecisionIntent | null> {
    const wantGemini = INTENT_ENGINE === "gemini" || (INTENT_ENGINE === "auto" && !!getGemini());
    if (wantGemini) {
      const g = await getGeminiIntent(message);
      if (g) return g;
      if (INTENT_ENGINE === "gemini") return null;
    }
    if (INTENT_ENGINE === "laya" || INTENT_ENGINE === "auto") return getLayaIntent(message);
    return null;
  }

  async function callNineRouterChat(
    messages: Array<{ role: "system" | "user" | "assistant"; content: string }>,
    modelOverride?: string,
    options?: { signal?: AbortSignal; maxTokens?: number }
  ): Promise<string> {
    const cfg = getNineRouterConfig();
    if (!cfg.isConfigured) {
      throw new Error("9Router belum dikonfigurasi");
    }

    let model = modelOverride || cfg.model;
    if (model === "combo1") {
      model = "gpt-4.1";
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 16000);

    if (options?.signal) {
      options.signal.addEventListener("abort", () => {
        clearTimeout(timeout);
        controller.abort();
      });
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (cfg.key) {
      headers["Authorization"] = `Bearer ${cfg.key}`;
    }

    const doChatCall = async (modelToUse: string) => {
      return fetch(`${cfg.url}/v1/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: modelToUse,
          messages,
          temperature: 0.2,
          max_tokens: options?.maxTokens || 550,
        }),
        signal: controller.signal,
      });
    };

    try {
      let res = await doChatCall(model);

      if (!res.ok) {
        const errText = await res.text().catch(() => "");

        // Auto-fallback if 9Router mentions available models (e.g. integrator vscode-chat)
        const availableMatch = errText.match(/Available models:\s*\[([^\]]+)\]/i);
        if (availableMatch && availableMatch[1]) {
          const availableModels = availableMatch[1]
            .split(/[\s,]+/)
            .map((m) => m.trim().replace(/['"]/g, ""))
            .filter(Boolean);

          const candidate =
            availableModels.find((m) => m === "gpt-4.1" || m.includes("claude-fable") || m.includes("gpt")) ||
            availableModels[0];

          if (candidate && candidate !== model) {
            console.log(`[9Router] Model ${model} not permitted by gateway, auto-retrying with: ${candidate}`);
            const retryRes = await doChatCall(candidate);
            if (retryRes.ok) {
              const data: any = await retryRes.json();
              const content = data?.choices?.[0]?.message?.content;
              if (content) return content;
            }
          }
        }

        throw new Error(`9Router error ${res.status}: ${errText.substring(0, 200)}`);
      }

      const data: any = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      if (!content) {
        throw new Error("Respon 9Router kosong atau tidak memiliki format choices[0].message.content");
      }
      return content;
    } finally {
      clearTimeout(timeout);
    }
  }

  // ==========================================
  // NVIDIA NIM Provider (OpenAI-compatible /v1/chat/completions)
  // Default: z-ai/glm-5.3-flash (gratis s.d. 40 RPM, multimodal teks+gambar).
  // Cadangan utama Gemini; gagal -> 9Router -> Gemini -> rule_based.
  // ==========================================
  function getNimConfig() {
    let url = process.env.NVIDIA_NIM_URL?.trim() || "https://integrate.api.nvidia.com/v1";
    const key = process.env.NVIDIA_NIM_KEY?.trim() || "";
    const model = process.env.NVIDIA_NIM_MODEL?.trim() || "z-ai/glm-5.3-flash";
    url = url.replace(/\/+$/, "");
    if (!url.endsWith("/v1")) {
      url = `${url}/v1`;
    }
    const isConfigured = Boolean(key && key.length > 10);
    return { url, key, model, isConfigured };
  }

  async function callNimChat(
    messages: Array<{ role: "system" | "user" | "assistant"; content: string }>,
    modelOverride?: string,
    options?: { signal?: AbortSignal; maxTokens?: number; timeoutMs?: number }
  ): Promise<string> {
    const cfg = getNimConfig();
    if (!cfg.isConfigured) {
      throw new Error("NVIDIA NIM belum dikonfigurasi (NVIDIA_NIM_KEY kosong)");
    }
    const model = modelOverride || cfg.model;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), Math.max(1000, options?.timeoutMs || 7000));
    if (options?.signal) {
      if (options.signal.aborted) {
        clearTimeout(timeout);
        controller.abort();
      }
      options.signal.addEventListener("abort", () => {
        clearTimeout(timeout);
        controller.abort();
      });
    }
    try {
      const res = await fetch(`${cfg.url}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${cfg.key}`,
        },
        body: JSON.stringify({
          model,
          messages,
          temperature: 0.2,
          max_tokens: options?.maxTokens || 550,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(`NIM error ${res.status}: ${errText.substring(0, 200)}`);
      }
      const data: any = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      // Model reasoning: konten bisa array parts -> gabung teksnya.
      const text = typeof content === "string" ? content : Array.isArray(content)
        ? content.map((p: any) => (typeof p === "string" ? p : p?.text || "")).join("")
        : "";
      if (!text) {
        throw new Error("Respon NIM kosong atau tanpa choices[0].message.content");
      }
      return text;
    } finally {
      clearTimeout(timeout);
    }
  }

  // ==========================================
  // Meta Model API Provider (Hackathon: Muse Spark via https://api.meta.ai/v1)
  // OpenAI-compatible /v1/chat/completions, auth: Bearer [REDACTED] (format LLM|id|secret)
  // Dipakai pertama bila dikonfigurasi; gagal -> 9Router -> Gemini -> rule_based.
  // ==========================================
  function getMetaModelConfig() {
    let url = process.env.META_MODEL_URL?.trim() || "https://api.meta.ai/v1";
    const key = process.env.META_MODEL_KEY?.trim() || "";
    const model = process.env.META_MODEL_MODEL?.trim() || "muse-spark-1.3";

    url = url.replace(/\/+$/, "");
    if (!url.endsWith("/v1")) {
      url = `${url}/v1`;
    }

    const isConfigured = Boolean(key && key.length > 10);
    return { url, key, model, isConfigured };
  }

  async function checkMetaModelHealth(): Promise<{ ok: boolean; latencyMs?: number; message?: string }> {
    const cfg = getMetaModelConfig();
    if (!cfg.isConfigured) {
      return { ok: false, message: "META_MODEL_KEY belum dikonfigurasi di environment." };
    }
    const startTime = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    try {
      const res = await fetch(`${cfg.url}/models`, {
        method: "GET",
        headers: { Authorization: `Bearer ${cfg.key}` },
        signal: controller.signal,
      });
      const latency = Date.now() - startTime;
      if (res.ok) {
        return { ok: true, latencyMs: latency, message: `Terhubung ke Meta Model API (${cfg.model})` };
      }
      return { ok: false, latencyMs: latency, message: `Meta Model API status: ${res.status}` };
    } catch (err: any) {
      return { ok: false, message: err?.message || "Gagal menghubungi Meta Model API" };
    } finally {
      clearTimeout(timeout);
    }
  }

  async function callMetaModelChat(
    messages: Array<{ role: "system" | "user" | "assistant"; content: string }>,
    modelOverride?: string,
    options?: { signal?: AbortSignal; maxTokens?: number; timeoutMs?: number }
  ): Promise<string> {
    const cfg = getMetaModelConfig();
    if (!cfg.isConfigured) {
      throw new Error("Meta Model API belum dikonfigurasi (META_MODEL_KEY kosong)");
    }
    const model = modelOverride || cfg.model;
    const controller = new AbortController();
    // Muse Spark selalu reasoning sebelum menjawab -> default 25 dtk; chat oper 7 dtk via options.
    const timeout = setTimeout(() => controller.abort(), options?.timeoutMs || 25000);
    if (options?.signal) {
      options.signal.addEventListener("abort", () => {
        clearTimeout(timeout);
        controller.abort();
      });
    }
    try {
      const res = await fetch(`${cfg.url}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cfg.key}`,
        },
        body: JSON.stringify({
          model,
          messages,
          temperature: 0.2,
          max_tokens: options?.maxTokens || 550,
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        throw new Error(`Meta Model API error ${res.status}: ${errText.substring(0, 200)}`);
      }
      const data: any = await res.json();
      const content = data?.choices?.[0]?.message?.content;
      if (!content) {
        throw new Error("Respon Meta Model API kosong atau tidak memiliki format choices[0].message.content");
      }
      return content;
    } finally {
      clearTimeout(timeout);
    }
  }

  // Lazy initialize Gemini client
  let geminiClient: GoogleGenAI | null = null;
  function getGemini(): GoogleGenAI | null {
    if (!geminiClient) {
      const key = process.env.GEMINI_API_KEY;
      if (key && key !== "MY_GEMINI_API_KEY") {
        geminiClient = new GoogleGenAI({ apiKey: key });
      }
    }
    return geminiClient;
  }

  // Helper to invoke Gemini with automatic model fallback & cancellation/token limit support
  async function callGeminiGenerate(
    ai: GoogleGenAI,
    contents: any,
    options?: { signal?: AbortSignal; maxOutputTokens?: number; systemInstruction?: string }
  ): Promise<{ text: string; model: string }> {
    // lite dulu (1.8 dtk, teruji akurat); 3.5 reasoning (~9 dtk) hanya cadangan.
    // Keluarga 2.x/2.0 mati untuk kunci baru (404) -> jangan buang waktu retry.
    const models = ["gemini-3.1-flash-lite", "gemini-3.5-flash", "gemini-3-flash-preview", "gemini-3.8-flash"];
    let lastErr: any = null;

    for (const model of models) {
      if (options?.signal?.aborted) {
        throw new Error("AI Generation dibatalkan oleh pengguna (hemat biaya)");
      }
      let timer: any = null;
      try {
        // Pagu khusus Gemini: model reasoning (3.5-flash) memakai jatah output
        // untuk thinking internal; 550 token hanya menyisakan ~20 token teks
        // (finish=MAX_TOKENS di 59 karakter). Prompt "padat" tetap menekan
        // pemakaian aktual; pagu bukan belanja.
        const geminiBudget = Math.max(options?.maxOutputTokens || 550, 2048);
        const callPromise = ai.models.generateContent({
          model,
          contents,
          config: {
            maxOutputTokens: geminiBudget,
            abortSignal: options?.signal,
            temperature: 0.2,
            systemInstruction: options?.systemInstruction,
          },
        });
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timeout (15s) calling ${model}`)), 15000);
        });
        const res: any = await Promise.race([callPromise, timeoutPromise]);
        if (timer) clearTimeout(timer);
        // Ekstraksi robust: gabung semua part teks (res.text kadang parsial).
        let text = "";
        try {
          const parts = res?.candidates?.[0]?.content?.parts;
          if (Array.isArray(parts)) text = parts.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join("");
        } catch {}
        if (!text && res && typeof res.text === "string") text = res.text;
        const finish = res?.candidates?.[0]?.finishReason || "?";
        if (text) {
          console.log(`[Gemini] model=${model} chars=${text.length} finish=${finish}`);
          return { text, model };
        }
        lastErr = new Error(`Respons kosong dari ${model} (finish=${finish})`);
      } catch (err: any) {
        if (timer) clearTimeout(timer);
        lastErr = err;
        if (options?.signal?.aborted || err?.name === "AbortError" || err?.message?.includes("Abort")) {
          throw new Error("AI Generation dibatalkan oleh pengguna (hemat biaya)");
        }
        const errMsg = err?.status || err?.message || err;
        console.log(`[Gemini Info] Model ${model} fallback triggered (${errMsg}), trying next available model...`);
      }
    }
    throw lastErr || new Error("All Gemini models failed");
  }

  // ---- F5: ack cepat untuk query berat (anti-abort forwarder 8 dtk) ----
  // WA berpacu dengan LLM: bila > ACK_AFTER_MS, balas ack sekarang + jawaban
  // asli susulan via sendWaText langsung (masih dalam sesi 24 jam user).
  // 7000: jawaban terstruktur LLM p50 ~5-6 dtk; 1 dtk margin ke budget 8 dtk.
  const ACK_AFTER_MS = Math.max(1000, Number(process.env.ACK_AFTER_MS || "7000") || 7000);
  const ACK_BG_CAP_MS = Math.max(15000, Number(process.env.ACK_BG_CAP_MS || "45000") || 45000);
  const ACK_UNKNOWN = "Maaf, saya belum mengetahui hal ini. Terima kasih, ini akan menjadi bahan pengembangan Hai Tani.";
  // Susulan ack: kirim jawaban asli (v1 answer-only, tanpa simpan draf/registrasi).
  function deliverAckFollowup(kind: "admin" | "petani", phone: string, question: string, p: Promise<{ text: string; provider: string; model: string }>): void {
    const t0 = Date.now();
    p.then(
      async (r) => {
        const extracted = extractAckReplyText(r.text);
        if (!extracted) { try { logFeedback(phone, "TIDAK_TAHU", question, "ack-followup kosong"); } catch {} }
        else if (extracted.includes("belum mengetahui hal ini")) { try { logFeedback(phone, "TIDAK_TAHU", question, "ack-followup jujur"); } catch {} }
        const reply = extracted || ACK_UNKNOWN;
        const sent = await sendWaText(phone, reply).catch((e) => ({ to: phone, ok: false as const, error: String(e).slice(0, 200) }));
        console.log(`[Ack] susulan ${kind} ${maskPhone(phone)} ${sent.ok ? "TERKIRIM" : "GAGAL " + (sent.error || "")} ${Date.now() - t0}ms`);
        try {
          trainingLog({ kind: "chat", channel: "wa", role: kind === "admin" ? "admin" : "petani", phoneHash: hashPhone(phone), in: clipText(`[ack-susulan] ${question}`), out: clipText(reply), provider: String(r.provider || ""), model: String(r.model || ""), ms: Date.now() - t0, intent: "ack_followup" });
        } catch { /* statistik saja */ }
        emitCanonicalEvent({ source: "wa-chat", entity: "ack", entityId: `ack-${Date.now().toString(36)}`, action: "followup", actor: phone, payload: { kind, ok: sent.ok } });
      },
      async (e) => {
        try { logFeedback(phone, "TIDAK_TAHU", question, "ack-followup gagal-LLM"); } catch {}
        const sent = await sendWaText(phone, ACK_UNKNOWN).catch((er) => ({ to: phone, ok: false as const, error: String(er).slice(0, 200) }));
        console.log(`[Ack] susulan ${kind} ${maskPhone(phone)} gagal-LLM (${String((e as any)?.message || e).slice(0, 80)}) kirim-jujur:${sent.ok ? "OK" : "GAGAL"}`);
        emitCanonicalEvent({ source: "wa-chat", entity: "ack", entityId: `ack-${Date.now().toString(36)}`, action: "followup_fail", actor: phone, payload: { kind, error: String((e as any)?.message || e).slice(0, 120) } });
      },
    );
  }

  // Universal AI Caller with Priority Chain, Cancellation Support & Token Guarding
  async function callUniversalAI(
    systemPrompt: string,
    userPrompt: string,
    history?: Array<{ sender: string; text: string }>,
    options?: { signal?: AbortSignal; maxOutputTokens?: number; timeoutMs?: number }
  ): Promise<{ text: string; provider: AiProvider; model: string }> {
    if (options?.signal?.aborted) {
      throw new Error("Operasi dibatalkan sebelum pengiriman (hemat token)");
    }

    const metaCfg = getMetaModelConfig();
    const nimCfg = getNimConfig();
    const nineRouterCfg = getNineRouterConfig();
    let nineRouterErr: any = null;
    let nimErr: any = null;
    let metaErr: any = null;

    // Compact conversation history: keep only last 2-3 exchanges, trim length
    const compactHistory = (history || [])
      .slice(-3)
      .map((h) => ({
        sender: h.sender,
        text: (h.text || "").length > 200 ? (h.text || "").slice(0, 200) + "..." : h.text,
      }));

    // Grounding korpus terverifikasi: tanpa hit => prompt utuh tak berubah.
    const refCtxAgro = blokReferensiLLM(userPrompt);
    const userAugmented = refCtxAgro ? `${refCtxAgro}\n\nPERTANYAAN (patuhi blok referensi di atas):\n"${userPrompt}"` : userPrompt;
    // Bangun messages OpenAI-compatible sekali; dipakai Meta, NIM & 9Router
    const chatMessages: Array<{ role: "system" | "user" | "assistant"; content: string }> = [];
    if (systemPrompt) {
      chatMessages.push({ role: "system", content: systemPrompt });
    }
    for (const h of compactHistory) {
      chatMessages.push({
        role: h.sender === "bot" ? "assistant" : "user",
        content: h.text,
      });
    }
    chatMessages.push({ role: "user", content: userAugmented });

    // 1. Meta Model API (Muse Spark) bila dikonfigurasi — prioritas untuk hackathon.
    // Gagal-cepat 2.5 dtk: endpoint sering timeout; budget forwarder WA hanya 8 dtk.
    if (metaCfg.isConfigured) {
      try {
        const text = await callMetaModelChat(chatMessages, undefined, {
          signal: options?.signal,
          maxTokens: options?.maxOutputTokens || 550,
          timeoutMs: Math.min(options?.timeoutMs || 7000, 2500),
        });
        console.log(`[AI Dispatcher] Balasan via Meta Model API (${metaCfg.model})`);
        return { text, provider: "meta", model: metaCfg.model };
      } catch (err: any) {
        if (options?.signal?.aborted) throw err;
        metaErr = err;
        console.warn(`[Meta Model API Warning] Pemanggilan Meta gagal (${err.message}). Beralih ke 9Router...`);
      }
    }

    // 2. NVIDIA NIM (GLM) bila dikonfigurasi — cadangan utama saat Gemini gangguan.
    // Batas 6 dtk: NIM yang hang (0 byte, kasus 31 Okt 2026) harus gagal-cepat
    // ke Gemini, bukan menahan rantai.
    if (nimCfg.isConfigured) {
      try {
        const text = await callNimChat(chatMessages, undefined, {
          signal: options?.signal,
          maxTokens: options?.maxOutputTokens || 550,
          timeoutMs: Math.min(options?.timeoutMs || 7000, 6000),
        });
        console.log(`[AI Dispatcher] Balasan via NVIDIA NIM (${nimCfg.model})`);
        return { text, provider: "nim", model: nimCfg.model };
      } catch (err: any) {
        if (options?.signal?.aborted) throw err;
        nimErr = err;
        console.warn(`[NIM Warning] Pemanggilan NIM gagal (${err.message}). Beralih ke 9Router...`);
      }
    }

    // 3. Coba 9Router jika NINEROUTER_URL dikonfigurasi
    if (nineRouterCfg.isConfigured) {
      try {
        const text = await callNineRouterChat(chatMessages, undefined, {
          signal: options?.signal,
          maxTokens: options?.maxOutputTokens || 550,
        });
        console.log(`[AI Dispatcher] Balasan via 9Router (${nineRouterCfg.model})`);
        return { text, provider: "9router", model: nineRouterCfg.model };
      } catch (err: any) {
        if (options?.signal?.aborted) throw err;
        nineRouterErr = err;
        console.warn(`[9Router Warning] Pemanggilan 9Router gagal (${err.message}). Beralih ke Google Gemini...`);
      }
    }

    // 4. Fallback ke Google Gemini API
    const ai = getGemini();
    if (ai) {
      const historyFormatted = compactHistory
        .map((h: any) => `${h.sender === "bot" ? "Kang Tani AI" : "User"}: ${h.text}`)
        .join("\n");

      const contents = [
        {
          role: "user",
          parts: [
            {
              text: `${systemPrompt}\n\n${
                historyFormatted ? `RIWAYAT PERCAKAPAN SINGKAT:\n${historyFormatted}\n\n` : ""
              }PERTANYAAN PENGGUNA:\n"${userAugmented}"`,
            },
          ],
        },
      ];

      const g = await callGeminiGenerate(ai, contents, {
        signal: options?.signal,
        maxOutputTokens: options?.maxOutputTokens || 550,
      });
      console.log(`[AI Dispatcher] Balasan via Google Gemini API (${g.model})`);
      return { text: g.text, provider: "gemini", model: g.model };
    }

    throw new Error(
      metaErr || nimErr || nineRouterErr
        ? `AI gagal (Meta: ${metaErr?.message || "tidak dicoba"}; NIM: ${nimCfg.isConfigured ? nimErr?.message || "tidak dicoba" : "tidak dikonfigurasi"}; 9Router: ${nineRouterCfg.url || nineRouterCfg.key ? nineRouterErr?.message || "tidak dicoba" : "tidak dikonfigurasi"}; Gemini: ${getGemini() ? "gagal" : "tidak tersedia"})`
        : "Tidak ada provider AI yang aktif (META_MODEL_KEY, NVIDIA_NIM_KEY, NINEROUTER_URL, atau GEMINI_API_KEY belum diisi)"
    );
  }

  return {
    getNineRouterConfig, checkNineRouterHealth, callNineRouterChat,
    getNimConfig, callNimChat,
    getMetaModelConfig, checkMetaModelHealth, callMetaModelChat,
    getGemini, callGeminiGenerate, callUniversalAI,
    getLayaIntent, getGeminiIntent, getDecisionIntent,
    layaPythonCandidates, startLayaWith, initLayaDaemon,
    deliverAckFollowup,
    ACK_AFTER_MS, ACK_BG_CAP_MS,
    INTENT_ENGINE, LAYA_URL,
    isLayaDown: () => Date.now() < layaUnavailableUntil,
    isGeminiDecisionUp: () => Date.now() >= geminiDecisionUnavailableUntil,
    isGeminiDecisionDown: () => Date.now() < geminiDecisionUnavailableUntil,
    layaCooldownRemainingSec: () => Date.now() < layaUnavailableUntil
      ? Math.max(0, Math.round((layaUnavailableUntil - Date.now()) / 1000))
      : 0,
    decisionCacheSize: () => decisionCache.size,
  };
}
