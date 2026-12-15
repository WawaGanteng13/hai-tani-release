// F3: cache respons AI + versi data (3 pillar: ringkas, batasi, pakai-ulang).
// State tunggal; server + route chat memakai via getter agar tak duplikat.
export interface AICacheEntry {
  reply: string;
  quickReplies?: string[];
  extracted?: any;
  isAdminAction?: boolean;
  timestamp: number;
  dataVersion: number;
  provider: "cache";
}

export function createAiCache() {
  const aiResponseCache = new Map<string, AICacheEntry>();
  let currentDataVersion = 1;
  let totalTokensSavedEstimate = 0;
  let totalCacheHits = 0;

  function bumpDataVersion() {
    currentDataVersion++;
    // ponytail: clear ganti LRU saat cache besar.
    if (aiResponseCache.size > 200) for (const k of aiResponseCache.keys()) { aiResponseCache.delete(k); if (aiResponseCache.size <= 150) break; }
  }

  return {
    aiCache: aiResponseCache,
    bumpDataVersion,
    getDataVersion: () => currentDataVersion,
    bumpCacheHit: (tokens: number) => { totalCacheHits++; totalTokensSavedEstimate += tokens; },
    getMetrics: () => ({ hits: totalCacheHits, saved: totalTokensSavedEstimate, cacheSize: aiResponseCache.size, dataVersion: currentDataVersion }),
  };
}
