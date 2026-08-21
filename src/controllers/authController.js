const asyncHandler = require('express-async-handler');
const crypto = require('crypto');
const User = require('../models/User');
const Vendor = require('../models/Vendor');
const Rider = require('../models/Rider');
const generateToken = require('../utils/generateToken');
const sendEmail = require('../utils/sendEmail');
const { verificationEmail, vendorVerificationEmail, riderVerificationEmail } = require('../utils/emailTemplates');
const { renderStatusPage, CLIENT_URL } = require('../utils/statusPage');

/// @desc   Register a new user (customer by default; vendor/rider create a linked profile)
// @route  POST /api/auth/register
// @access Public
const registerUser = asyncHandler(async (req, res) => {
  const { name, email, phone, password, role, businessName, businessType, vehicleType } = req.body;

  const resolvedRole = role && ['vendor', 'rider'].includes(role) ? role : 'customer';

  const userExists = await User.findOne({ email });
  if (userExists) {
    res.status(400);
    throw new Error('An account with this email already exists');
  }

  // Validate role-specific fields BEFORE creating the user, so a failed
  // vendor/rider check never leaves an orphaned User record behind.
  if (resolvedRole === 'vendor' && (!businessName || !businessType)) {
    res.status(400);
    throw new Error('businessName and businessType are required to register a vendor');
  }

  const user = await User.create({
    name,
    email,
    phone,
    password,
    role: resolvedRole,
  });

  if (user.role === 'vendor') {
    await Vendor.create({
      owner: user._id,
      businessName,
      type: businessType,
    });
  } else if (user.role === 'rider') {
    await Rider.create({
      user: user._id,
      vehicleType: vehicleType || 'motorcycle',
    });
  }

  // Generate email verification token and send a role-appropriate email
  const rawToken = user.generateVerificationToken();
  await user.save({ validateBeforeSave: false });

  const verifyUrl = `${process.env.BACKEND_URL}/api/auth/verify-email/${rawToken}`;

  let subject;
  let html;

  if (user.role === 'vendor') {
    subject = `Verify your email to list ${businessName} on Ember 🏪`;
    html = vendorVerificationEmail({ name: user.name, businessName, verifyUrl });
  } else if (user.role === 'rider') {
    subject = 'Verify your email to start earning with Ember 🏍️';
    html = riderVerificationEmail({ name: user.name, verifyUrl });
  } else {
    subject = 'Verify your email address to get started with Ember 🔥';
    html = verificationEmail({ name: user.name, verifyUrl });
  }

  try {
    await sendEmail({ to: user.email, subject, html });
  } catch (err) {
    // Don't fail registration if email fails — user can request a resend
    console.error('Verification email failed to send:', err.message);
  }

  res.status(201).json({
    success: true,
    message: 'Registration successful. Please check your email to verify your account.',
  });
});

// @desc   Verify email via token from link
// @route  GET /api/auth/verify-email/:token
// @access Public
const verifyEmail = async (req, res) => {
  try {
    const { token } = req.params;
    const hashedToken = crypto.createHash('sha256').update(token).digest('hex');

    const user = await User.findOne({
      verificationToken: hashedToken,
      verificationTokenExpire: { $gt: Date.now() },
    }).select('+verificationToken +verificationTokenExpire');

    if (!user) {
      return res.status(400).send(
        renderStatusPage({
          success: false,
          title: 'Link expired or invalid',
          message:
            'This verification link is no longer valid. It may have expired or already been used. Please request a new one from the login page.',
          ctaUrl: `${CLIENT_URL}/login`,
          ctaLabel: 'Go to login',
        })
      );
    }

    if (user.isVerified) {
      return res.status(200).send(
        renderStatusPage({
          success: true,
          title: 'Already verified',
          message: 'This email address has already been verified. You can log in now.',
          ctaUrl: `${CLIENT_URL}/login`,
          ctaLabel: 'Go to login',
        })
      );
    }

    user.isVerified = true;
    user.verificationToken = undefined;
    user.verificationTokenExpire = undefined;
    await user.save({ validateBeforeSave: false });

    return res.status(200).send(
      renderStatusPage({
        success: true,
        title: 'Email verified 🎉',
        message: `Welcome, ${user.name.split(' ')[0]}! Your account is now active. You can log in and start exploring Ember.`,
        ctaUrl: `${CLIENT_URL}/login`,
        ctaLabel: 'Go to login',
      })
    );
  } catch (err) {
    console.error('Email verification failed:', err.message);
    return res.status(500).send(
      renderStatusPage({
        success: false,
        title: 'Something went wrong',
        message: 'We couldn\'t verify your email right now. Please try again in a moment.',
        ctaUrl: `${CLIENT_URL}/login`,
        ctaLabel: 'Back to login',
      })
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
    throw new Error('No account found with this email');
  }

  if (user.isVerified) {
    res.status(400);
    throw new Error('This account is already verified');
  }

  const rawToken = user.generateVerificationToken();
  await user.save({ validateBeforeSave: false });

  const verifyUrl = `${process.env.CLIENT_URL}/verify-email/${rawToken}`;

  await sendEmail({
    to: user.email,
    subject: 'Verify your email address',
    html: `
      <h2>Hi ${user.name},</h2>
      <p>Click the link below to verify your email:</p>
      <a href="${verifyUrl}" target="_blank">${verifyUrl}</a>
      <p>This link expires in 24 hours.</p>
    `,
  });

  res.json({ success: true, message: 'Verification email sent' });
});

// @desc   Login with email & password
// @route  POST /api/auth/login
// @access Public
const loginUser = asyncHandler(async (req, res) => {
  const { email, password } = req.body;

  const user = await User.findOne({ email }).select('+password');

  if (!user || !(await user.matchPassword(password))) {
    res.status(401);
    throw new Error('Invalid email or password');
  }

  if (!user.isActive) {
    res.status(403);
    throw new Error('This account has been deactivated');
  }

  // Uncomment to block unverified users from logging in:
  if (!user.isVerified) {
    res.status(403);
    throw new Error('Please verify your email before logging in');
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

module.exports = { registerUser, loginUser, getMe, verifyEmail, resendVerification };