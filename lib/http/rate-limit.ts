// F3: rate limiter stdlib (tanpa dep). Loopback bebas; ganti redis saat multi-instance.
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

export function rateLimit(max: number, windowMs: number) {
  return (req: any, res: any, next: any) => {
    const ip = (req.ip || req.headers["x-forwarded-for"] || "local") as string;
    // Loopback bebas (tes lokal/health/dashboard mesin sendiri); trafik WA
    // produksi datang dari IP remote forwarder sehingga tetap dibatasi.
    if (ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1") return next();
    const key = `${ip}:${req.path}`;
    const now = Date.now();
    if (rateBuckets.size > 1000) for (const [k, v] of rateBuckets) if (now > v.resetAt) rateBuckets.delete(k);
    const b = rateBuckets.get(key);
    if (!b || now > b.resetAt) {
      rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    b.count += 1;
    if (b.count > max) {
      return res.status(429).json({ error: "Terlalu banyak permintaan, coba lagi nanti." });
    }
    next();
  };
}
