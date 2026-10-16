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
} = require("../utils/emailTemplates");
const { renderStatusPage, CLIENT_URL } = require("../utils/statusPage");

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
    vehicleType,
    setupKey,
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

  const userExists = await User.findOne({ email });
  if (userExists) {
    res.status(400);
    throw new Error("An account with this email already exists");
  }

  if (resolvedRole === "vendor" && (!businessName || !businessType)) {
    res.status(400);
    throw new Error(
      "businessName and businessType are required to register a vendor",
    );
  }

  const user = await User.create({
    name,
    email,
    phone,
    password,
    role: resolvedRole,
  });

  if (user.role === "vendor") {
    await Vendor.create({ owner: user._id, businessName, type: businessType });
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
  console.log(verifyUrl)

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
    message:
      "Registration successful. Please check your email to verify your account.",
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

    return res.status(200).send(
      renderStatusPage({
        success: true,
        title: "Email verified 🎉",
        message: `Welcome, ${user.name.split(" ")[0]}! Your account is now active. You can log in and start exploring Emexstores.`,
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
  const { email } = req.body;

  const user = await User.findOne({ email });
  if (!user) {
    res.status(404);
    throw new Error("No account found with this email");
  }

  if (user.isVerified) {
    res.status(400);
    throw new Error("This account is already verified");
  }

  const rawToken = user.generateVerificationToken();
  await user.save({ validateBeforeSave: false });

  const verifyUrl = `${process.env.CLIENT_URL}/verify-email/${rawToken}`;

  await sendEmail({
    to: user.email,
    subject: "Verify your email address",
    html: `
      <h2>Hi ${user.name},</h2>
      <p>Click the link below to verify your email:</p>
      <a href="${verifyUrl}" target="_blank">${verifyUrl}</a>
      <p>This link expires in 24 hours.</p>
    `,
  });

  res.json({ success: true, message: "Verification email sent" });
});

// @desc   Login with email & password
// @route  POST /api/auth/login
// @access Public
const loginUser = asyncHandler(async (req, res) => {
  const { email, password } = req.body;

  const user = await User.findOne({ email }).select("+password");

  if (!user || !(await user.matchPassword(password))) {
    res.status(401);
    throw new Error("Invalid email or password");
  }

  if (!user.isActive) {
    res.status(403);
    throw new Error("This account has been deactivated");
  }

  if (!user.isVerified && !ADMIN_ROLES.includes(user.role)) {
    res.status(403);
    throw new Error("Please verify your email before logging in");
  }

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
};
