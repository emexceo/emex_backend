// Refuses to start a production server that is missing the settings it can't
// safely run without. Warns (doesn't stop) about the ones that only disable a feature.
function checkEnv() {
  const production = process.env.NODE_ENV === "production";
  const required = ["MONGO_URI", "JWT_SECRET"];
  const needed = ["PAYSTACK_SECRET_KEY", "CLIENT_URLS", "BACKEND_URL", "CLIENT_URL", "RESEND_EMAIL_KEY", "EMAIL_FROM", "ANTHROPIC_API_KEY"];

  const missing = required.filter((k) => !process.env[k]);
  if (missing.length) throw new Error(`Missing required environment variables: ${missing.join(", ")}`);

  if (process.env.JWT_SECRET.length < 32 && production) {
    throw new Error("JWT_SECRET must be at least 32 characters in production");
  }

  const absent = needed.filter((k) => !process.env[k]);
  if (absent.length) {
    const msg = `Missing environment variables (some features will not work): ${absent.join(", ")}`;
    if (production) console.warn(msg);
  }
}

module.exports = { checkEnv };
