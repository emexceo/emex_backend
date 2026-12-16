// Runs before every test file. Fixed, fake settings so tests never touch real services.
process.env.NODE_ENV = "test";
process.env.JWT_SECRET = "test-secret-that-is-long-enough-for-hs256-signing";
process.env.PAYSTACK_SECRET_KEY = "sk_test_secret";
process.env.RESEND_EMAIL_KEY = "re_test";
process.env.BACKEND_URL = "http://localhost:5000";
process.env.CLIENT_URL = "http://localhost:5173";
process.env.DISABLE_RATE_LIMIT = "true";
process.env.MANUAL_PAYOUTS = "true";
process.env.MIN_RIDER_PAYOUT_NGN = "1000";
process.env.BOOKING_PAYMENT_REQUIRED = "false"; // legacy booking tests run pay-at-the-store; payment is covered in services-crypto tests
