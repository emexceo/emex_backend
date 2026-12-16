// Pure rate maths for the crypto hub. Token amounts keep up to 8 decimals,
// naira keeps 2. Rounding always favours the hub, so a rate never leaves it short.
//
//   buy   customer pays naira, receives tokens        ngn = tokens * rate   (rounded up)
//   sell  customer sends tokens, receives naira       ngn = tokens * rate   (rounded down)
//   swap  customer sends token A, receives token B    receive = A * rate    (rounded down)
//
// `rate` is naira per 1 token for buy/sell, and units of the "to" token per 1
// "from" token for swap.
const TOKEN_DP = 8;
const up = (n, dp) => Math.ceil(Number((n * 10 ** dp).toFixed(4))) / 10 ** dp;
const down = (n, dp) => Math.floor(Number((n * 10 ** dp).toFixed(4))) / 10 ** dp;

class CryptoMathError extends Error {}

/**
 * @param type      "buy" | "sell" | "swap"
 * @param rate      the offer's rate
 * @param amount    what the customer typed
 * @param amountIn  "token" (default) or "ngn" (buy and sell only)
 */
function quote({ type, rate, amount, amountIn = "token" }) {
  const r = Number(rate);
  const a = Number(amount);
  if (!Number.isFinite(r) || r <= 0) throw new CryptoMathError("This offer has no valid rate right now.");
  if (!Number.isFinite(a) || a <= 0) throw new CryptoMathError("Enter an amount greater than zero.");

  if (type === "swap") {
    if (amountIn === "ngn") throw new CryptoMathError("Swaps are entered in tokens.");
    const send = down(a, TOKEN_DP);
    return { amountToken: send, amountNgn: 0, receiveAmount: down(send * r, TOKEN_DP) };
  }
  if (type !== "buy" && type !== "sell") throw new CryptoMathError("Unknown offer type.");

  let tokens;
  let ngn;
  if (amountIn === "ngn") {
    ngn = Math.round(a * 100) / 100;
    tokens = down(ngn / r, TOKEN_DP);
  } else {
    tokens = down(a, TOKEN_DP);
    ngn = type === "buy" ? up(tokens * r, 2) : down(tokens * r, 2);
  }
  if (tokens <= 0 || ngn <= 0) throw new CryptoMathError("That amount is too small.");
  return type === "buy" ? { amountToken: tokens, amountNgn: ngn, receiveAmount: tokens } : { amountToken: tokens, amountNgn: ngn, receiveAmount: ngn };
}

module.exports = { quote, CryptoMathError, TOKEN_DP };
