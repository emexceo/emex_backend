function generatePickupCode(length = 6) {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // No O, 0, I, 1, L
  const bytes = crypto.getRandomValues(new Uint8Array(length));

  return Array.from(bytes, b => chars[b % chars.length]).join("");
}


module.exports = generatePickupCode