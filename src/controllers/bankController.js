const asyncHandler = require("express-async-handler");
const { listBanks } = require("../services/paystackService");
const { verifyBankAccount } = require("../services/payouts");

// @desc   Supported banks (for rider and referral payouts)
// @route  GET /api/banks
// @access Private
const getBanks = asyncHandler(async (req, res) => {
  try {
    res.json({ success: true, data: await listBanks() });
  } catch (err) {
    res.status(err.statusCode || 502);
    throw err;
  }
});

// @desc   Look up the account holder's name before withdrawing
// @route  GET /api/banks/resolve?bankCode=&accountNumber=
// @access Private
const resolveBank = asyncHandler(async (req, res) => {
  try {
    const { accountName, bankName } = await verifyBankAccount(
      String(req.query.bankCode || ""),
      String(req.query.accountNumber || ""),
    );
    res.json({ success: true, data: { accountName, bankName } });
  } catch (err) {
    res.status(err.statusCode || 502);
    throw err;
  }
});

module.exports = { getBanks, resolveBank };
