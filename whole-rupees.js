// Money is kept in whole rupees (INTEGER columns), so ₹1,234.50 would be refused by the database.
// Any amount or fee arriving with paise is rounded to the nearest rupee before a route sees it.
const MONEY_KEY = /(amount|fee)$/i;
const PAISE = /^\s*-?\d*\.\d+\s*$/;
function wholeRupees(v, depth = 0) {
  if (!v || typeof v !== "object" || Buffer.isBuffer(v) || depth > 6) return v;
  for (const k of Object.keys(v)) {
    const x = v[k];
    if (x && typeof x === "object") wholeRupees(x, depth + 1);
    else if (MONEY_KEY.test(k)) {
      if (typeof x === "number" && Number.isFinite(x) && !Number.isInteger(x)) v[k] = Math.round(x);
      else if (typeof x === "string" && PAISE.test(x)) v[k] = String(Math.round(Number(x)));
    }
  }
  return v;
}
module.exports = { wholeRupees };
