const asyncHandler = require("express-async-handler");
const crypto = require("crypto");
const User = require("../models/User");
const Vendor = require("../models/Vendor");
const Rider = require("../models/Rider");
const generateToken = require("../utils/generateToken");
const sendEmail = require("../utils/sendEmail");
const {
  verificationEmail,
  vendorVerificationEmail,
  riderVerificationEmail,
  passwordResetEmail,
  passwordChangedEmail,
} = require("../utils/emailTemplates");
const { resolveBusiness, cleanTags } = require("../config/vendorCategories");
const { renderStatusPage, CLIENT_URL } = require("../utils/statusPage");
const { generateReferralCode, normalizeCode } = require("../utils/codes");
const { awardReferralBonus } = require("../services/points");
const cfg = require("../config/business");

// Merge into your auth controller. New requires go at the top of the file:
const jwt = require("jsonwebtoken");
const Admin = require("../models/Admin");

const ADMIN_ROLES = ["superadmin", "finance", "logistics", "manager"];
const STAFF_ROLES = ["finance", "logistics", "manager"];

const safeEqual = (a = "", b = "") => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return y.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
};

// register is a public route, so there is no req.user. Read the bearer token
// ourselves and return the Admin record only if the caller is the active
// superadmin. Adjust `decoded.id` if your token payload uses another key.
async function getSuperadmin(req) {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return null;
  try {
    const decoded = jwt.verify(header.split(" ")[1], process.env.JWT_SECRET);
    return await Admin.findOne({
      user: decoded.id,
      role: "superadmin",
      isActive: true,
    });
  } catch {
    return null;
  }
}

// @desc   Register a new user (customer by default; vendor/rider/admin roles create a linked profile)
// @route  POST /api/auth/register
// @access Public (admin roles are restricted, see below)
const registerUser = asyncHandler(async (req, res) => {
  const {
    name,
    email,
    phone,
    password,
    role,
    businessName,
    businessType,
    offering,
    categories,
    vehicleType,
    setupKey,
    referralCode,
  } = req.body;

  const resolvedRole =
    role && ["vendor", "rider", ...ADMIN_ROLES].includes(role)
      ? role
      : "customer";
  const isAdminRole = ADMIN_ROLES.includes(resolvedRole);

  // Authorise admin roles first, so unauthorised callers can't probe which
  // emails are already registered.
  let createdBy = null;
  if (resolvedRole === "superadmin") {
    // One-time bootstrap: needs the secret from .env, and only while none exists.
    if (!safeEqual(setupKey, process.env.SUPERADMIN_SETUP_KEY)) {
      res.status(403);
      throw new Error("Invalid setup key");
    }
    if (await Admin.exists({ role: "superadmin" })) {
      res.status(400);
      throw new Error("A superadmin already exists");
    }
  } else if (STAFF_ROLES.includes(resolvedRole)) {
    const superadmin = await getSuperadmin(req);
    if (!superadmin) {
      res.status(403);
      throw new Error(
        "Only the superadmin can create finance, logistics or manager accounts",
      );
    }
    createdBy = superadmin.user;
  }

  // --- Input checks ---
  const cleanEmail = String(email || "").trim().toLowerCase();
  if (!String(name || "").trim() || !String(phone || "").trim()) {
    res.status(400);
    throw new Error("Name, email, phone and password are required");
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    res.status(400);
    throw new Error("Enter a valid email address");
  }
  if (typeof password !== "string" || password.length < 8 || password.length > 128) {
    res.status(400);
    throw new Error("Password must be between 8 and 128 characters");
  }

  // Vendors: validate the business before creating any account, so a bad
  // category never leaves a half-registered user behind.
  let business = null;
  let vendorTags = [];
  if (resolvedRole === "vendor") {
    if (!String(businessName || "").trim() || !businessType) {
      res.status(400);
      throw new Error("Business name and business type are required to register a vendor");
    }
    try {
      business = resolveBusiness(businessType, offering);
      vendorTags = cleanTags(categories); // checked before the account is created
    } catch (err) {
      res.status(400);
      throw err;
    }
  }

  const userExists = await User.findOne({ email: cleanEmail });
  if (userExists) {
    res.status(400);
    throw new Error("An account with this email already exists");
  }

  // --- Referral code (customers only) ---
  let referrer = null;
  const suppliedCode = normalizeCode(referralCode);
  if (suppliedCode && resolvedRole === "customer") {
    referrer = await User.findOne({ referralCode: suppliedCode, isActive: true }).select("_id phone");
    if (!referrer) {
      res.status(400);
      throw new Error("That referral code isn't valid. Check it and try again, or leave it blank.");
    }
    if (String(referrer.phone || "").trim() === String(phone).trim()) {
      res.status(400);
      throw new Error("A referral code can't be used by the person who owns it.");
    }
  }

  let user;
  try {
    user = await User.create({
      name: String(name).trim(),
      email: cleanEmail,
      phone: String(phone).trim(),
      password,
      role: resolvedRole,
      referredBy: referrer?._id || null,
      // Everyone who can refer gets a code of their own (customers only).
      ...(resolvedRole === "customer" && { referralCode: generateReferralCode() }),
    });
  } catch (err) {
    if (err.code === 11000 && err.keyPattern?.referralCode) {
      // A one-in-a-billion code collision: try once more with a fresh code.
      user = await User.create({
        name: String(name).trim(),
        email: cleanEmail,
        phone: String(phone).trim(),
        password,
        role: resolvedRole,
        referredBy: referrer?._id || null,
        referralCode: generateReferralCode(),
      });
    } else if (err.code === 11000) {
      res.status(400);
      throw new Error("An account with this email already exists");
    } else {
      throw err;
    }
  }

  if (user.role === "vendor") {
    await Vendor.create({
      owner: user._id,
      businessName: String(businessName).trim().slice(0, 120),
      type: business.type,
      offering: business.offering,
      categories: vendorTags,
      contactPhone: user.phone,
    });
  } else if (user.role === "rider") {
    await Rider.create({
      user: user._id,
      vehicleType: vehicleType || "motorcycle",
    });
  } else if (isAdminRole) {
    try {
      await Admin.create({ user: user._id, role: resolvedRole, createdBy });

      return res.status(201).json({
        success: true,
        message:
          "Admin account created.",
      });
    } catch (err) {
      await User.findByIdAndDelete(user._id); // never leave an orphaned User
      const duplicate = err.code === 11000;
      res.status(duplicate ? 400 : 500);
      throw new Error(
        duplicate
          ? "A superadmin already exists"
          : "Could not create the admin profile",
      );
    }
  }

  const rawToken = user.generateVerificationToken();
  await user.save({ validateBeforeSave: false });

  const verifyUrl = `${process.env.BACKEND_URL}/api/auth/verify-email/${rawToken}`;

  let subject;
  let html;

  if (user.role === "vendor") {
    subject = `Verify your email to list ${businessName} on Emexstores 🏪`;
    html = vendorVerificationEmail({
      name: user.name,
      businessName,
      verifyUrl,
    });
  } else if (user.role === "rider") {
    subject = "Verify your email to start earning with Emexstores 🏍️";
    html = riderVerificationEmail({ name: user.name, verifyUrl });
  } else {
    subject = "Verify your email address to get started with Emexstores 🔥";
    html = verificationEmail({ name: user.name, verifyUrl });
  }

  try {
    await sendEmail({ to: user.email, subject, html });
  } catch (err) {
    console.error("Verification email failed to send:", err.message);
  }

  return res.status(201).json({
    success: true,
    message: "Registration successful. Please log in to access your dashboard"
      //"Registration successful. Please check your email to verify your account.",
  });
});

// @desc   Verify email via token from link
// @route  GET /api/auth/verify-email/:token
// @access Public
const verifyEmail = async (req, res) => {
  try {
    const { token } = req.params;
    const hashedToken = crypto.createHash("sha256").update(token).digest("hex");

    const user = await User.findOne({
      verificationToken: hashedToken,
      verificationTokenExpire: { $gt: Date.now() },
    }).select("+verificationToken +verificationTokenExpire");

    if (!user) {
      return res.status(400).send(
        renderStatusPage({
          success: false,
          title: "Link expired or invalid",
          message:
            "This verification link is no longer valid. It may have expired or already been used. Please request a new one from the login page.",
          ctaUrl: `${CLIENT_URL}/login`,
          ctaLabel: "Go to login",
        }),
      );
    }

    if (user.isVerified) {
      return res.status(200).send(
        renderStatusPage({
          success: true,
          title: "Already verified",
          message:
            "This email address has already been verified. You can log in now.",
          ctaUrl: `${CLIENT_URL}/login`,
          ctaLabel: "Go to login",
        }),
      );
    }

    user.isVerified = true;
    user.verificationToken = undefined;
    user.verificationTokenExpire = undefined;
    await user.save({ validateBeforeSave: false });

    // The person who referred this customer is rewarded once the email is
    // confirmed (so typo'd or throwaway addresses don't earn anyone points).
    // Skipped when the bonus is configured to wait for the first order.
    if (user.referredBy && !cfg.REFERRAL_REQUIRES_FIRST_ORDER) {
      try {
        await awardReferralBonus(user._id);
      } catch (err) {
        console.error("[referral] could not pay bonus:", err.message);
      }
    }

    return res.status(200).send(
      renderStatusPage({
        success: true,
        title: "Email verified 🎉",
        message: `Welcome, ${String(user.name.split(" ")[0]).replace(/[<>&"']/g, "")}! Your account is now active. You can log in and start exploring Emexstores.`,
        ctaUrl: `${CLIENT_URL}/login`,
        ctaLabel: "Go to login",
      }),
    );
  } catch (err) {
    return res.status(500).send(
      renderStatusPage({
        success: false,
        title: "Something went wrong",
        message:
          "We couldn't verify your email right now. Please try again in a moment.",
        ctaUrl: `${CLIENT_URL}/login`,
        ctaLabel: "Back to login",
      }),
    );
  }
};

// @desc   Resend verification email
// @route  POST /api/auth/resend-verification
// @access Public
const resendVerification = asyncHandler(async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();

  // Same answer whether or not the account exists, so this can't be used to
  // find out who has registered.
  const generic = { success: true, message: "If that account exists and isn't verified yet, we've sent a new link." };

  const user = await User.findOne({ email });
  if (!user || user.isVerified) return res.json(generic);

  const rawToken = user.generateVerificationToken();
  await user.save({ validateBeforeSave: false });

  const verifyUrl = `${process.env.BACKEND_URL}/api/auth/verify-email/${rawToken}`;
  try {
    await sendEmail({
      to: user.email,
      subject: "Verify your email address",
      html: verificationEmail({ name: user.name, verifyUrl }),
    });
  } catch (err) {
    console.error("Verification email failed to send:", err.message);
  }
  return res.json(generic);
});

// @desc   Start a password reset: emails a single-use link, valid for 1 hour
// @route  POST /api/auth/forgot-password
// @access Public
const forgotPassword = asyncHandler(async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();

  // The same answer whether or not the account exists, so this can't be used
  // to find out who has registered.
  const generic = {
    success: true,
    message: "If an account exists for that email, we've sent a link to reset the password.",
  };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.json(generic);

  const user = await User.findOne({ email });
  if (!user || !user.isActive) return res.json(generic);

  const rawToken = user.generateResetToken();
  await user.save({ validateBeforeSave: false });

  const resetUrl = `${CLIENT_URL}/reset-password/${rawToken}?role=${encodeURIComponent(user.role)}`;
  try {
    await sendEmail({
      to: user.email,
      subject: "Reset your Emexstores password",
      html: passwordResetEmail({ name: user.name, resetUrl }),
    });
  } catch (err) {
    // Don't leave a live token behind for an email that never went out.
    user.resetPasswordToken = undefined;
    user.resetPasswordExpire = undefined;
    await user.save({ validateBeforeSave: false });
    console.error("Password reset email failed to send:", err.message);
  }
  return res.json(generic);
});

// @desc   Check a reset link is still usable (lets the page tell people early)
// @route  GET /api/auth/reset-password/:token
// @access Public
const checkResetToken = asyncHandler(async (req, res) => {
  const hashed = crypto.createHash("sha256").update(String(req.params.token || "")).digest("hex");
  const user = await User.findOne({
    resetPasswordToken: hashed,
    resetPasswordExpire: { $gt: Date.now() },
  }).select("_id role");
  if (!user) {
    res.status(400);
    throw new Error("This reset link is invalid or has expired. Request a new one.");
  }
  res.json({ success: true, data: { role: user.role } });
});

// @desc   Set a new password with the emailed token
// @route  POST /api/auth/reset-password/:token
// @access Public
const resetPassword = asyncHandler(async (req, res) => {
  const { password } = req.body;
  if (typeof password !== "string" || password.length < 8 || password.length > 128) {
    res.status(400);
    throw new Error("Password must be between 8 and 128 characters");
  }

  const hashed = crypto.createHash("sha256").update(String(req.params.token || "")).digest("hex");
  const user = await User.findOne({
    resetPasswordToken: hashed,
    resetPasswordExpire: { $gt: Date.now() },
  }).select("+resetPasswordToken +resetPasswordExpire +password");

  if (!user) {
    res.status(400);
    throw new Error("This reset link is invalid or has expired. Request a new one.");
  }

  user.password = password; // hashed by the pre-save hook
  user.resetPasswordToken = undefined;
  user.resetPasswordExpire = undefined;
  await user.save({ validateBeforeSave: false });

  try {
    await sendEmail({
      to: user.email,
      subject: "Your Emexstores password was changed",
      html: passwordChangedEmail({ name: user.name }),
    });
  } catch (err) {
    console.error("Password-changed email failed to send:", err.message);
  }

  res.json({ success: true, message: "Password updated. You can log in with your new password.", data: { role: user.role } });
});

// @desc   Login with email & password
// @route  POST /api/auth/login
// @access Public
const loginUser = asyncHandler(async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  const { password } = req.body;

  const user = typeof password === "string" ? await User.findOne({ email }).select("+password") : null;

  if (!user || !(await user.matchPassword(password))) {
    res.status(401);
    throw new Error("Invalid email or password");
  }

  if (!user.isActive) {
    res.status(403);
    throw new Error("This account has been deactivated");
  }

  // if (!user.isVerified && !ADMIN_ROLES.includes(user.role)) {
  //   res.status(403);
  //   throw new Error("Please verify your email before logging in");
  // }

  // Role-specific checks: each kind of account is validated against its
  // own profile before a token is issued.
  if (ADMIN_ROLES.includes(user.role)) {
    const admin = await Admin.findOne({ user: user._id });

    if (!admin) {
      res.status(403);
      throw new Error("No admin profile found for this account");
    }
    if (!admin.isActive) {
      res.status(403);
      throw new Error("Your admin access has been deactivated");
    }
    // The Admin record is the source of truth for the staff role
    if (admin.role !== user.role) {
      res.status(403);
      throw new Error("Your admin role is out of sync. Contact the superadmin");
    }
  }

  res.json({
    success: true,
    data: {
      _id: user._id,
      name: user.name,
      email: user.email,
      role: user.role,
      isVerified: user.isVerified,
      token: generateToken(user._id, user.role),
    },
  });
});

// @desc   Get logged-in user's profile
// @route  GET /api/auth/me
// @access Private
const getMe = asyncHandler(async (req, res) => {
  res.json({ success: true, data: req.user });
});

module.exports = {
  registerUser,
  loginUser,
  getMe,
  verifyEmail,
  resendVerification,
  forgotPassword,
  checkResetToken,
  resetPassword,
};
