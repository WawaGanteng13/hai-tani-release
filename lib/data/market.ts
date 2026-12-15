// F3: konstanta data pasar (alias, id SISKAPERBAPO, kalender). Murni, tanpa env.
export const HARGA_ALIAS: Array<{ keys: string[]; match: string[] }> = [
  { keys: ["rawit"], match: ["cabe rawit merah"] },
  { keys: ["keriting"], match: ["cabe merah keriting"] },
  { keys: ["cabai", "cabe", "lombok"], match: ["cabe rawit merah", "cabe merah keriting", "cabe merah besar"] },
  { keys: ["bawang merah"], match: ["bawang merah"] },
  { keys: ["bawang putih"], match: ["bawang putih"] },
  { keys: ["bawang"], match: ["bawang merah", "bawang putih"] },
  { keys: ["jagung"], match: ["jagung pipilan kering"] },
  { keys: ["beras", "padi", "gabah"], match: ["beras premium", "beras medium"] },
  { keys: ["kedelai", "kedele"], match: ["kacang kedelai lokal", "kacang kedelai impor"] },
  { keys: ["tomat"], match: ["tomat"] },
  { keys: ["kentang"], match: ["kentang"] },
  { keys: ["kubis"], match: ["kol/kubis"] },
  { keys: ["kol"], match: ["kol/kubis"] },
  { keys: ["wortel", "wortal"], match: ["wortel"] },
  { keys: ["buncis"], match: ["buncis"] },
  { keys: ["ketela", "singkong"], match: ["ketela pohon"] },
  { keys: ["ubi"], match: ["ketela pohon"] },
  { keys: ["kacang hijau"], match: ["kacang hijau"] },
  { keys: ["kacang tanah"], match: ["kacang tanah"] },
  { keys: ["telur"], match: ["telur ayam ras"] },
  { keys: ["ayam"], match: ["daging ayam ras", "telur ayam ras"] },
  { keys: ["urea"], match: ["pupuk urea"] },
  { keys: ["npk", "phonska"], match: ["pupuk npk"] },
  { keys: ["za"], match: ["pupuk za"] },
  { keys: ["kcl"], match: ["pupuk kcl"] },
  { keys: ["sp36", "sp-36", "sp 36"], match: ["pupuk sp"] },
  { keys: ["pupuk"], match: ["pupuk urea", "pupuk npk", "pupuk sp", "pupuk za", "pupuk kcl"] },
];

export const KOMODITAS_ID: Record<string, number> = {
  "cabe rawit merah": 50, "cabe merah keriting": 37, "cabe merah besar": 38,
  "bawang merah": 39, "bawang putih": 49, "jagung pipilan kering": 25,
  "beras premium": 2, "beras medium": 4,
  "kacang kedelai lokal": 33, "kacang kedelai impor": 32,
  "tomat": 46, "kentang": 45, "kol/kubis": 44, "wortel": 47, "buncis": 48,
  "ketela pohon": 43, "kacang hijau": 41, "kacang tanah": 42,
  "telur ayam ras": 16, "daging ayam ras": 13,
  "pupuk urea": 87, "pupuk npk": 85, "pupuk sp": 86, "pupuk za": 88, "pupuk kcl": 84,
};

export const EN_MONTH: Record<string, string> = {
  jan: "01", feb: "02", mar: "03", apr: "04", may: "05", mei: "05", jun: "06",
  jul: "07", aug: "08", agu: "08", sep: "09", oct: "10", okt: "10", nov: "11", dec: "12", des: "12",
};

export const MANTUNG_ALIAS: Array<{ keys: string[]; match: string[] }> = [
  { keys: ["rawit"], match: ["cabe rawit"] },
  { keys: ["keriting"], match: ["cabe keriting"] },
  { keys: ["cabe besar"], match: ["cabe besar"] },
  { keys: ["cabai", "cabe", "lombok"], match: ["cabe rawit", "cabe keriting", "cabe besar"] },
  { keys: ["bawang merah"], match: ["bawang merah"] },
  { keys: ["bawang putih"], match: ["bawang putih"] },
  { keys: ["daun bawang", "bawang prei", "prei", "layur", "segon"], match: ["prei", "layur", "segon"] },
  { keys: ["bombay", "bombai"], match: ["bombay"] },
  { keys: ["tomat"], match: ["tomat buah", "tomat sayur"] },
  { keys: ["kentang"], match: ["kentang"] },
  { keys: ["kubis", "kol"], match: ["kubis"] },
  { keys: ["wortel", "wortal"], match: ["wortel"] },
  { keys: ["buncis"], match: ["buncis"] },
  { keys: ["brokoli", "brocoli"], match: ["brokoli"] },
  { keys: ["bunga kol", "kembang kol"], match: ["bunga kol"] },
  { keys: ["sawi"], match: ["sawi daging", "sawi putih"] },
  { keys: ["seledri", "sledri"], match: ["seledri"] },
  { keys: ["terong", "terung"], match: ["terong"] },
  { keys: ["timun", "ketimun"], match: ["timun", "ketimun"] },
  { keys: ["selada"], match: ["selada"] },
  { keys: ["andewi", "endive"], match: ["andewi"] },
  { keys: ["jamur"], match: ["jamur kuping", "jamur tiram"] },
  { keys: ["kapri"], match: ["kapri"] },
  { keys: ["lobak"], match: ["lobak"] },
  { keys: ["manisa", "labusiem", "labu siem", "siem"], match: ["manisa", "labusiem"] },
  { keys: ["kacang merah"], match: ["kacang merah"] },
];

export const BUAH_LIVE_IDS = new Set([24, 25]);

export const PASAR_TTL_MS = 30 * 60 * 1000;
