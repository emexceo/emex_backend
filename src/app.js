const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const compression = require("compression");
const mongoose = require("mongoose");
const { notFound, errorHandler } = require("./middleware/errorHandler");
const limits = require("./middleware/rateLimit");
const { sanitizeBody } = require("./utils/sanitize");

const authRoutes = require("./routes/authRoutes");
const vendorRoutes = require("./routes/vendorRoutes");
const menuRoutes = require("./routes/menuRoutes");
const orderRoutes = require("./routes/orderRoutes");
const riderRoutes = require("./routes/riderRoutes");
const transactionRoutes = require("./routes/transactionRoutes");
const webhookRoutes = require("./routes/webhookRoutes");
const adminRoute = require("./routes/adminRoute");
const waybillRoutes = require("./routes/waybillRoutes");
const referralRoutes = require("./routes/referralRoutes");
const serviceRoutes = require("./routes/serviceRoutes");
const bookingRoutes = require("./routes/bookingRoutes");
const rulesRoutes = require("./routes/rulesRoutes");
const membershipRoutes = require("./routes/membershipRoutes");
const cryptoRoutes = require("./routes/cryptoRoutes");
const promotionRoutes = require("./routes/promotionRoutes");
const sharedCartRoutes = require("./routes/sharedCartRoutes");

const app = express();

// Behind Railway's proxy: needed so rate limits see the real client IP.
app.set("trust proxy", 1);
// The simple parser keeps `?a[$ne]=x` as a plain string key instead of
// turning it into a nested object that could reach a Mongo query.
app.set("query parser", "simple");
app.disable("x-powered-by");

const allowedOrigins = (process.env.CLIENT_URLS || "")
  .split(",")
  .map((s) => s.trim().replace(/\/$/, ""))
  .filter(Boolean);

app.use(helmet());
app.use(
  cors({
    // No list configured (local development): allow any origin.
    // origin: allowedOrigins.length
    //   ? (origin, cb) => cb(null, !origin || allowedOrigins.includes(origin))
    //   : true,
    origin: "*",
    credentials: false,
  }),
);
app.use(compression());
app.use(
  express.json({
    limit: "200kb",
    verify: (req, _res, buf) => {
      req.rawBody = buf; // Paystack signs the raw bytes
    },
  }),
);
app.use(express.urlencoded({ extended: false, limit: "50kb" }));
app.use(sanitizeBody);
if (process.env.NODE_ENV !== "production" && process.env.NODE_ENV !== "test") app.use(morgan("dev"));

app.get("/api/health", (req, res) => {
  const dbUp = mongoose.connection.readyState === 1;
  res.status(dbUp ? 200 : 503).json({ success: dbUp, message: dbUp ? "API is healthy" : "Database unavailable" });
});

// Paystack calls these itself, so no global limiter and no auth.
app.use("/api/paystack", webhookRoutes);
app.use("/api/webhooks/paystack", webhookRoutes);

app.use("/api", limits.global);

app.use("/api/auth", authRoutes);
app.use("/api/vendors", vendorRoutes);
app.use("/api/menu", menuRoutes);
app.use("/api/services", serviceRoutes);
app.use("/api/bookings", bookingRoutes);
app.use("/api/rules", rulesRoutes);
app.use("/api/memberships", membershipRoutes);
app.use("/api/crypto", cryptoRoutes);
app.use("/api/orders", orderRoutes);
app.use("/api/promotions", promotionRoutes);
app.use("/api/shared-carts", sharedCartRoutes);
app.use("/api/riders", riderRoutes);
app.use("/api/transactions", transactionRoutes);
app.use("/api/admin", adminRoute);
app.use("/api/public", waybillRoutes); // rider pages + waybills: no login
app.use("/api", referralRoutes); // /referrals/*, /banks/*

app.use(notFound);
app.use(errorHandler);

module.exports = app;
