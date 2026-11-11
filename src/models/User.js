const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");
const crypto = require('crypto');

const addressSchema = new mongoose.Schema(
  {
    label: { type: String, default: "Home" }, // Home, Work, etc.
    street: String,
    city: String,
    state: String,
    country: String,
    location: {
      type: { type: String, enum: ["Point"], default: "Point" },
      coordinates: { type: [Number], default: [0, 0] }, // [lng, lat]
    },
  },
  { _id: true },
);

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    email: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
      match: [/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "Enter a valid email address"],
    },
    // note: `unique: true` already creates an index, so we don't add schema.index({email:1}) separately
    phone: { type: String, required: true, trim: true },
    password: { type: String, required: true, minlength: 6, select: false },
    role: {
      type: String,
      enum: ["customer", "vendor", "rider", "superadmin", "finance", "logistics", "manager"],
      default: "customer",
    },
    addresses: [addressSchema],

    // --- Referrals & points ------------------------------------------------
    // referralCode: what this user shares. Generated on first use (see
    // services/points.js) so older accounts get one too.
    referralCode: { type: String, unique: true, sparse: true, uppercase: true, trim: true },
    referredBy: { type: mongoose.Schema.Types.ObjectId, ref: "User", default: null, index: true },
    referralBonusPaid: { type: Boolean, default: false }, // the referrer has been paid for this user
    points: { type: Number, default: 0, min: 0 }, // spendable balance; 1 point = NAIRA_PER_POINT
    pointsEarned: { type: Number, default: 0, min: 0 }, // lifetime, never decreases
    isActive: { type: Boolean, default: true },
    isVerified: { type: Boolean, default: false },

    verificationToken: {
      type: String,
      select: false,
    },
    verificationTokenExpire: {
      type: Date,
      select: false,
    },

    // Forgot-password: only the SHA-256 hash of the emailed token is stored.
    resetPasswordToken: { type: String, select: false },
    resetPasswordExpire: { type: Date, select: false },
  },
  { timestamps: true },
);

userSchema.pre("save", async function () {
  if (!this.isModified("password")) return;

  const salt = await bcrypt.genSalt(12);
  this.password = await bcrypt.hash(this.password, salt);
});

userSchema.methods.matchPassword = async function (enteredPassword) {
  return bcrypt.compare(enteredPassword, this.password);
};

userSchema.methods.generateVerificationToken = function () {
  // Raw token sent to the user via email
  const rawToken = crypto.randomBytes(32).toString('hex');

  // Hashed version stored in DB (never store the raw token)
  this.verificationToken = crypto
    .createHash('sha256')
    .update(rawToken)
    .digest('hex');

  this.verificationTokenExpire = Date.now() + 24 * 60 * 60 * 1000; // 24h

  return rawToken; // this is what goes in the email link
};

const RESET_TOKEN_TTL_MS = 60 * 60 * 1000; // 1 hour

userSchema.methods.generateResetToken = function () {
  const rawToken = crypto.randomBytes(32).toString('hex');
  this.resetPasswordToken = crypto.createHash('sha256').update(rawToken).digest('hex');
  this.resetPasswordExpire = Date.now() + RESET_TOKEN_TTL_MS;
  return rawToken; // goes in the email link; never stored
};

module.exports = mongoose.model("User", userSchema);
