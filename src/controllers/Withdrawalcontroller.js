const crypto = require("crypto");
const asyncHandler = require("express-async-handler"); // or whatever wrapper your other controllers use
const Vendor = require("../models/Vendor");
const PayoutAccount = require("../models/PayoutAccount");
const Withdrawal = require("../models/Withdrawal");
const {
  listBanks,
  resolveAccount,
  createTransferRecipient,
  initiateTransfer,
} = require("../services/paystackService");
const { getWalletSummary, MIN_WITHDRAWAL } = require("../services/walletService");

const naira = (n) => `₦${Number(n).toLocaleString("en-NG")}`;

// While the Paystack account is a "starter business" it can't send payouts to
// third parties. Rather than fail, those withdrawals are held ("queued") with
// the money reserved, and paid once the account is upgraded or manually.
// Set MANUAL_PAYOUTS=true to skip calling Paystack entirely until then.
const MANUAL_PAYOUTS = process.env.MANUAL_PAYOUTS === "true";
const PAYOUTS_NOT_ENABLED = /starter business|third party payouts/i;
const QUEUED_MESSAGE =
  "Your withdrawal request has been received and is being processed.";

async function requireVendor(req, res) {
  const vendor = await Vendor.findOne({ owner: req.user._id }).select(
    "_id businessName",
  );
  if (!vendor) {
    res.status(404);
    throw new Error("Vendor profile not found.");
  }
  return vendor;
}

function badRequest(message) {
  const err = new Error(message);
  err.statusCode = 400;
  return err;
}

function maskAccount(account) {
  return {
    bankName: account.bankName,
    accountName: account.accountName,
    accountLast4: String(account.accountNumber).slice(-4),
  };
}

/**
 * Checks the bank + account number with Paystack, then makes sure a transfer
 * recipient exists for it. The account name always comes from Paystack, never
 * from the client.
 */
async function registerPayoutAccount(vendor, bankCode, accountNumber) {
  if (!/^\d{10}$/.test(String(accountNumber || "")) || !bankCode) {
    throw badRequest("Choose a bank and enter a 10-digit account number.");
  }

  const banks = await listBanks();
  const bank = banks.find((b) => b.code === String(bankCode));
  if (!bank) throw badRequest("That bank isn't supported.");

  const { accountName } = await resolveAccount(accountNumber, bank.code);

  const existing = await PayoutAccount.findOne({ vendor: vendor._id });
  if (
    existing &&
    existing.accountNumber === accountNumber &&
    existing.bankCode === bank.code
  ) {
    return existing;
  }

  const recipientCode = await createTransferRecipient({
    name: accountName,
    accountNumber,
    bankCode: bank.code,
  });

  return PayoutAccount.findOneAndUpdate(
    { vendor: vendor._id },
    {
      bankName: bank.name,
      bankCode: bank.code,
      accountNumber,
      accountName,
      recipientCode,
    },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );
}

// @desc   List supported banks
// @route  GET /api/vendors/me/banks
// @access Private (vendor)
const getBanks = asyncHandler(async (req, res) => {
  await requireVendor(req, res);
  try {
    res.json({ success: true, data: await listBanks() });
  } catch (err) {
    res.status(err.statusCode || 502);
    throw err;
  }
});

// @desc   Look up the account holder's name before withdrawing
// @route  GET /api/vendors/me/banks/resolve?bankCode=&accountNumber=
// @access Private (vendor)
const resolveBankAccount = asyncHandler(async (req, res) => {
  await requireVendor(req, res);
  const { bankCode, accountNumber } = req.query;

  if (!/^\d{10}$/.test(String(accountNumber || "")) || !bankCode) {
    res.status(400);
    throw new Error("Choose a bank and enter a 10-digit account number.");
  }

  try {
    const { accountName } = await resolveAccount(accountNumber, String(bankCode));
    res.json({ success: true, data: { accountName } });
  } catch (err) {
    res.status(err.statusCode || 502);
    throw err;
  }
});

// @desc   The vendor's saved payout account (masked), or null
// @route  GET /api/vendors/me/payout-account
// @access Private (vendor)
const getPayoutAccount = asyncHandler(async (req, res) => {
  const vendor = await requireVendor(req, res);
  const account = await PayoutAccount.findOne({ vendor: vendor._id });
  res.json({ success: true, data: account ? maskAccount(account) : null });
});

// @desc   Withdraw wallet money to the vendor's bank account
// @route  POST /api/vendors/me/withdrawals
// @access Private (vendor)
const createWithdrawal = asyncHandler(async (req, res) => {
  const vendor = await requireVendor(req, res);

  // --- Amount ---
  const amount = Number(req.body.amount);
  const amountKobo = Math.round(amount * 100);
  if (
    !Number.isFinite(amount) ||
    amount <= 0 ||
    Math.abs(amountKobo - amount * 100) > 1e-6
  ) {
    res.status(400);
    throw new Error("Enter a valid amount (at most 2 decimal places).");
  }
  if (amount < MIN_WITHDRAWAL) {
    res.status(400);
    throw new Error(`The minimum withdrawal is ${naira(MIN_WITHDRAWAL)}.`);
  }

  const { available } = await getWalletSummary(vendor._id);
  if (amount > available) {
    res.status(400);
    throw new Error(
      available > 0
        ? `You can withdraw up to ${naira(available)}.`
        : "You don't have any funds available to withdraw yet.",
    );
  }

  // --- Where the money goes ---
  const { bankCode, accountNumber } = req.body;
  let account;
  try {
    account =
      bankCode || accountNumber
        ? await registerPayoutAccount(vendor, bankCode, accountNumber)
        : await PayoutAccount.findOne({ vendor: vendor._id });
  } catch (err) {
    res.status(err.statusCode || 502);
    throw err;
  }
  if (!account) {
    res.status(400);
    throw new Error("Add a bank account to withdraw to.");
  }

  // --- Record the withdrawal BEFORE moving any money ---
  // The unique in-flight index means a second request for the same vendor
  // fails here, so the same funds can't be withdrawn twice at once.
  // 3 + 24 + 1 + 16 = 44 chars, inside Paystack's 16-50 limit.
  const reference = `wd-${vendor._id}-${crypto.randomBytes(8).toString("hex")}`;

  let withdrawal;
  try {
    withdrawal = await Withdrawal.create({
      vendor: vendor._id,
      amount,
      reference,
      recipientCode: account.recipientCode, // kept so a queued withdrawal can be sent later
      bank: {
        bankName: account.bankName,
        bankCode: account.bankCode,
        accountNumber: account.accountNumber,
        accountName: account.accountName,
      },
    });
  } catch (err) {
    if (err.code === 11000) {
      res.status(409);
      throw new Error(
        "You already have a withdrawal in progress. Please wait for it to finish.",
      );
    }
    throw err;
  }

  // --- Ask Paystack to send it ---
  try {
    if (MANUAL_PAYOUTS) {
      throw Object.assign(new Error("Payouts are processed manually."), {
        manual: true,
      });
    }

    const transfer = await initiateTransfer({
      amountKobo,
      recipientCode: account.recipientCode,
      reference,
      reason: `${vendor.businessName} payout`,
    });

    withdrawal.transferCode = transfer.transferCode;
    if (transfer.status === "success") {
      withdrawal.status = "completed";
      withdrawal.inFlight = false;
      withdrawal.completedAt = new Date();
    } else {
      // Normal case: 'pending'; the transfer.* webhook delivers the result.
      // 'otp' means your Paystack account still asks for OTP confirmation on
      // transfers, which this flow can't give, so turn that off (see notes).
      if (transfer.status === "otp") {
        console.error(
          `Withdrawal ${reference} is waiting for OTP confirmation on Paystack. Disable OTP for transfers.`,
        );
      }
      withdrawal.status = "processing";
    }
    await withdrawal.save();
  } catch (err) {
    if (err.manual || (err.definitive && PAYOUTS_NOT_ENABLED.test(err.message))) {
      // Not a failure from the vendor's side: hold the request with the money
      // still reserved (queued counts against their balance), to be paid once
      // payouts are available. Needs a human or the retry script to finish it.
      console.warn(`Withdrawal ${reference} queued: ${err.message}`);
      withdrawal.status = "queued";
      withdrawal.failureReason = err.manual ? undefined : err.message;
      await withdrawal.save();

      return res.status(201).json({
        success: true,
        message: QUEUED_MESSAGE,
        data: {
          id: withdrawal._id,
          amount: withdrawal.amount,
          status: "queued",
          bank: maskAccount(account),
        },
      });
    }

    if (err.definitive) {
      // Paystack said no: nothing was sent, so release the funds.
      console.error(`Paystack refused withdrawal ${reference}:`, err.message);
      withdrawal.status = "failed";
      withdrawal.inFlight = false;
      withdrawal.failureReason = err.message;
      await withdrawal.save();

      res.status(502);
      throw new Error(
        "We couldn't start this payout right now. Please try again later.",
      );
    }

    // No clear answer (timeout / network / 5xx): it may or may not have gone
    // through. Leave it processing so the funds stay held; the webhook will
    // settle it either way.
    console.error(`Unconfirmed transfer for withdrawal ${reference}:`, err.message);
    withdrawal.status = "processing";
    await withdrawal.save();
  }

  res.status(201).json({
    success: true,
    message:
      withdrawal.status === "completed"
        ? "Withdrawal sent."
        : "Your withdrawal is on its way. It usually arrives within a few minutes.",
    data: {
      id: withdrawal._id,
      amount: withdrawal.amount,
      status: withdrawal.status,
      bank: maskAccount(account),
    },
  });
});

module.exports = {
  getBanks,
  resolveBankAccount,
  getPayoutAccount,
  createWithdrawal,
};