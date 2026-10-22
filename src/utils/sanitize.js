// Strips Mongo operators ("$gt") and dotted keys from user input so a JSON
// body like { "email": { "$ne": null } } can't turn into a query operator.
function clean(value, depth = 0) {
  if (depth > 10) return undefined;
  if (Array.isArray(value)) return value.map((v) => clean(v, depth + 1));
  if (value && typeof value === "object" && !Buffer.isBuffer(value) && !(value instanceof Date)) {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (key.startsWith("$") || key.includes(".")) continue;
      out[key] = clean(val, depth + 1);
    }
    return out;
  }
  return value;
}

const sanitizeBody = (req, _res, next) => {
  if (req.body && typeof req.body === "object") req.body = clean(req.body);
  next();
};

module.exports = { sanitizeBody, clean };
