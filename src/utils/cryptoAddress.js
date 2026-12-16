// Format checks for wallet addresses, by network. These catch the common,
// expensive mistakes (an Ethereum address pasted into a TRON field, a missing
// character) before money moves. They do NOT prove the address is owned by
// the customer or that it exists on-chain.

const HEX40 = /^0x[a-fA-F0-9]{40}$/;
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]+$/;

const NETWORKS = {
  TRC20: { label: "TRON (TRC20)", test: (a) => /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a) },
  ERC20: { label: "Ethereum (ERC20)", test: (a) => HEX40.test(a) },
  BEP20: { label: "BNB Smart Chain (BEP20)", test: (a) => HEX40.test(a) },
  POLYGON: { label: "Polygon", test: (a) => HEX40.test(a) },
  ARBITRUM: { label: "Arbitrum", test: (a) => HEX40.test(a) },
  BASE: { label: "Base", test: (a) => HEX40.test(a) },
  OPTIMISM: { label: "Optimism", test: (a) => HEX40.test(a) },
  AVAXC: { label: "Avalanche C-Chain", test: (a) => HEX40.test(a) },
  BTC: { label: "Bitcoin", test: (a) => /^(bc1[a-z0-9]{25,87}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/.test(a) },
  LTC: { label: "Litecoin", test: (a) => /^(ltc1[a-z0-9]{25,87}|[LM3][1-9A-HJ-NP-Za-km-z]{25,34})$/.test(a) },
  SOL: { label: "Solana", test: (a) => a.length >= 32 && a.length <= 44 && BASE58.test(a) },
  XRP: { label: "XRP Ledger", test: (a) => /^r[1-9A-HJ-NP-Za-km-z]{24,34}$/.test(a) },
  TON: { label: "TON", test: (a) => /^(EQ|UQ)[A-Za-z0-9_-]{46}$/.test(a) },
};

const normalizeNetwork = (n) => String(n || "").trim().toUpperCase().replace(/[\s-]+/g, "");
const knownNetworks = () => Object.entries(NETWORKS).map(([value, v]) => ({ value, label: v.label }));

/**
 * Returns the cleaned address, or throws an Error with a message safe to show.
 * Unknown networks only get a basic sanity check, so a vendor can add a newer chain.
 */
function validateAddress(network, address) {
  const a = String(address ?? "").trim();
  if (!a) throw new Error("Enter the wallet address.");
  if (/\s/.test(a)) throw new Error("A wallet address can't contain spaces.");
  const rule = NETWORKS[normalizeNetwork(network)];
  if (rule) {
    if (!rule.test(a)) throw new Error(`That doesn't look like a valid ${rule.label} address. Check the network and the address.`);
  } else if (a.length < 20 || a.length > 128) {
    throw new Error("That doesn't look like a valid wallet address.");
  }
  return a;
}

module.exports = { validateAddress, normalizeNetwork, knownNetworks, NETWORKS };
