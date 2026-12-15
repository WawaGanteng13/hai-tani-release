// F3: route status provider AI (9Router, Meta, Laya). Pola domain:
// registerXxxRoutes(app, deps) dengan dependensi eksplisit (tanpa akses
// global server.ts).
import { requireSession } from "../session";

export interface ProviderConfig {
  isConfigured: boolean;
  model: string;
  key?: string;
  url: string;
}

export interface ProviderHealth {
  ok: boolean;
  latencyMs?: number;
  message?: string;
}

export interface ProvidersDeps {
  getNineRouterConfig: () => ProviderConfig;
  checkNineRouterHealth: () => Promise<ProviderHealth>;
  getMetaModelConfig: () => ProviderConfig;
  checkMetaModelHealth: () => Promise<ProviderHealth>;
  getGemini: () => unknown;
  layaUrl: string;
  intentEngine: string;
  layaCooldownRemainingSec: () => number;
  isLayaDown: () => boolean;
  isGeminiDecisionDown: () => boolean;
  decisionCacheSize: () => number;
  getDecisionIntent: (text: string) => Promise<any>;
}

export function registerProvidersRoutes(app: any, deps: ProvidersDeps): void {
  // GET 9Router Gateway status & model discovery
  app.get("/api/9router/status", requireSession(), async (_req: any, res: any) => {
    const cfg = deps.getNineRouterConfig();
    const health = await deps.checkNineRouterHealth();
    let availableModels: string[] = [];

    if (cfg.isConfigured && health.ok) {
      try {
        const headers: Record<string, string> = {};
        if (cfg.key) headers["Authorization"] = `Bearer ${cfg.key}`;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 4000);
        const mRes = await fetch(`${cfg.url}/v1/models`, { headers, signal: controller.signal });
        clearTimeout(timeout);
        if (mRes.ok) {
          const mData: any = await mRes.json();
          if (Array.isArray(mData?.data)) {
            availableModels = mData.data.map((m: any) => m.id).slice(0, 20);
          }
        }
      } catch {}
    }

    const geminiAvailable = !!deps.getGemini();
    const metaCfg = deps.getMetaModelConfig();
    const metaHealth = metaCfg.isConfigured ? await deps.checkMetaModelHealth() : { ok: false, message: "META_MODEL_KEY belum dikonfigurasi." };
    const activeProvider = metaCfg.isConfigured && metaHealth.ok
      ? "meta"
      : (cfg.isConfigured && health.ok ? "9router" : (geminiAvailable ? "gemini" : "rule_based"));

    res.json({
      configured: cfg.isConfigured,
      url: cfg.url,
      hasKey: Boolean(cfg.key),
      model: cfg.model,
      healthy: health.ok,
      latencyMs: health.latencyMs,
      message: health.message,
      activeProvider,
      availableModels,
      meta: {
        configured: metaCfg.isConfigured,
        model: metaCfg.model,
        healthy: metaHealth.ok,
        latencyMs: (metaHealth as any).latencyMs,
        message: metaHealth.message,
      },
    });
  });

  // GET Meta Model API status & model discovery
  app.get("/api/meta/status", requireSession(), async (_req: any, res: any) => {
    const cfg = deps.getMetaModelConfig();
    const health = await deps.checkMetaModelHealth();
    let availableModels: string[] = [];

    if (cfg.isConfigured && health.ok) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 6000);
        const mRes = await fetch(`${cfg.url}/models`, {
          headers: { Authorization: `Bearer ${cfg.key}` },
          signal: controller.signal,
        });
        clearTimeout(timeout);
        if (mRes.ok) {
          const mData: any = await mRes.json();
          if (Array.isArray(mData?.data)) {
            availableModels = mData.data.map((m: any) => m.id).slice(0, 20);
          }
        }
      } catch {}
    }

    res.json({
      configured: cfg.isConfigured,
      url: cfg.url,
      hasKey: Boolean(cfg.key),
      model: cfg.model,
      healthy: health.ok,
      latencyMs: health.latencyMs,
      message: health.message,
      availableModels,
    });
  });

  // GET Laya Intent Engine status
  app.get("/api/laya/status", requireSession(), async (_req: any, res: any) => {
    const isCircuitOpen = deps.isLayaDown();
    let sidecarHealthy = false;
    let sidecarData: any = null;
    let latencyMs = 0;

    if (deps.layaUrl && !isCircuitOpen) {
      const t0 = Date.now();
      try {
        const c = new AbortController();
        const t = setTimeout(() => c.abort(), 1500);
        const r = await fetch(`${deps.layaUrl}/health`, { signal: c.signal });
        clearTimeout(t);
        latencyMs = Date.now() - t0;
        if (r.ok) {
          sidecarHealthy = true;
          sidecarData = await r.json();
        }
      } catch (e: any) {
        sidecarData = { error: e.message };
      }
    }

    res.json({
      configured: !!deps.layaUrl,
      url: deps.layaUrl,
      decisionEngine: deps.intentEngine,
      geminiDecision: { available: !!deps.getGemini(), down: deps.isGeminiDecisionDown() },
      healthy: sidecarHealthy,
      circuitBreakerActive: isCircuitOpen,
      circuitBreakerCooldownRemainingSec: deps.layaCooldownRemainingSec(),
      latencyMs,
      sidecarDetails: sidecarData,
      cacheStats: {
        cachedKeysCount: deps.decisionCacheSize(),
        maxKeys: 2000,
        ttlMs: 600000,
      },
      engineSpecs: {
        repo: "https://github.com/NandhaKishorM/laya",
        huggingface: "convaiinnovations/laya",
        primitive: "choice",
        confidenceThreshold: 0.5,
        supportedIntents: ["daftar_lahan", "cek_harga", "hama_pupuk", "supplier", "catat_kas", "catat_stok", "hitung_hpp", "lain"],
        optimizations: [
          "Zero-token non-autoregressive decision (sub-50ms)",
          "Choice primitive avoids noul label sensitivity & score position bias",
          "Confidence-gated routing (AUROC 0.77 vs act_prob 0.30)",
          "Physical CPU core capping for thread affinity",
          "10-min LRU memory cache + 30s automatic circuit breaker",
        ],
      },
    });
  });

  // POST test Laya decision endpoint
  app.post("/api/laya/decide", requireSession(), async (req: any, res: any) => {
    const { text } = req.body || {};
    if (!text || typeof text !== "string") {
      return res.status(400).json({ error: "Text string is required" });
    }
    const t0 = Date.now();
    const decisionResult = await deps.getDecisionIntent(text);
    const latencyMs = Date.now() - t0;

    res.json({
      text,
      result: decisionResult,
      latencyMs,
      source: decisionResult ? (decisionResult.source || "laya_engine") : "fallback_heuristic",
      layaAvailable: deps.intentEngine !== "gemini" && !deps.isLayaDown() && !!deps.layaUrl,
      decisionEngine: deps.intentEngine,
      geminiDecisionAvailable: !!deps.getGemini() && !deps.isGeminiDecisionDown(),
    });
  });
}
