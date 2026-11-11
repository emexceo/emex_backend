const express = require('express');
const router = express.Router();
const {
  registerUser,
  loginUser,
  getMe,
  verifyEmail,
  resendVerification,
  forgotPassword,
  checkResetToken,
  resetPassword,
} = require('../controllers/authController');
const { protect } = require('../middleware/auth');
const limits = require('../middleware/rateLimit');

router.post('/register', limits.register, registerUser);
router.post('/login', limits.login, loginUser);
router.get('/verify-email/:token', verifyEmail);
router.post('/resend-verification', limits.resend, resendVerification);
router.post('/forgot-password', limits.forgotPassword, forgotPassword);
router.get('/reset-password/:token', limits.resetPassword, checkResetToken);
router.post('/reset-password/:token', limits.resetPassword, resetPassword);
router.get('/me', protect, getMe);

module.exports = router;