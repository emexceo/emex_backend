// The single source of truth for what kinds of business can sell on Emexstores.
//
// The backend validates registration, profile edits and the public vendor
// filter against this list, and serves it at GET /api/vendors/meta so the
// client always shows exactly what the server accepts. The client keeps a
// copy in src/lib/vendorCategories.js only as an offline fallback.
//
//   value            stored in Vendor.type (kept stable: existing vendors use it)
//   label            what people read
//   defaultOffering  what the registration form pre-selects for this kind of business
//   offerings        which of "products" / "services" / "both" make sense for it
//   tags             suggested sub-categories, shown as one-tap chips

const OFFERINGS = [
  { value: "products", label: "Products only", hint: "You sell items — customers order and get delivery or pickup." },
  { value: "services", label: "Services only", hint: "You take bookings and reservations — no product catalogue." },
  { value: "both", label: "Products & services", hint: "You sell items and also take bookings." },
];

const ALL = ["products", "services", "both"];

const VENDOR_CATEGORIES = [
  {
    value: "restaurant",
    label: "Restaurant & food",
    icon: "utensils",
    defaultOffering: "products",
    offerings: ALL, // "services" = table reservations only (e.g. a lounge)
    tags: ["Jollof", "Grills", "Fast food", "Soups", "Bakery", "Desserts", "Drinks", "Vegan"],
  },
  {
    value: "grocery",
    label: "Grocery & market",
    icon: "shopping-basket",
    defaultOffering: "products",
    offerings: ["products"],
    tags: ["Fruits", "Vegetables", "Provisions", "Meat & fish", "Dairy", "Household"],
  },
  {
    value: "local spot",
    label: "Local spot",
    icon: "store",
    defaultOffering: "products",
    offerings: ALL,
    tags: ["Corner shop", "Snacks", "Water & drinks", "Stationery", "Gas refill"],
  },
  {
    value: "mall",
    label: "Mall & department store",
    icon: "building-2",
    defaultOffering: "products",
    offerings: ALL,
    tags: ["Electronics", "Home", "Kids", "Gifts", "Sports"],
  },
  {
    value: "fashion",
    label: "Fashion & accessories",
    icon: "shirt",
    defaultOffering: "products",
    offerings: ALL, // tailoring, fittings
    tags: ["Clothing", "Shoes", "Bags", "Jewellery", "Ankara", "Tailoring"],
  },
  {
    value: "beauty",
    label: "Beauty & cosmetics",
    icon: "sparkles",
    defaultOffering: "both",
    offerings: ALL,
    tags: ["Skincare", "Makeup", "Hair", "Fragrance", "Nails", "Wigs"],
  },
  {
    value: "electronics",
    label: "Phones & gadgets",
    icon: "smartphone",
    defaultOffering: "both",
    offerings: ALL, // sales + repairs
    tags: ["Phones", "Laptops", "Accessories", "Screen repair", "Chargers", "Speakers"],
  },
  {
    value: "pharmacy",
    label: "Pharmacy & health",
    icon: "pill",
    defaultOffering: "products",
    offerings: ALL, // consultations
    tags: ["Pharmacy", "Vitamins", "Baby care", "First aid", "Consultation"],
  },
  {
    value: "salon",
    label: "Salon, spa & barber",
    icon: "scissors",
    defaultOffering: "services",
    offerings: ALL,
    tags: ["Haircut", "Braiding", "Massage", "Facial", "Nails", "Barber", "Makeup artist"],
  },
  {
    value: "gym",
    label: "Gym & fitness",
    icon: "dumbbell",
    defaultOffering: "services",
    offerings: ["services", "both"],
    tags: ["Gym access", "Personal training", "Classes", "Yoga", "Boxing", "Swimming"],
  },
  {
    value: "laundry",
    label: "Laundry & cleaning",
    icon: "washing-machine",
    defaultOffering: "services",
    offerings: ["services", "both"],
    tags: ["Wash & fold", "Dry cleaning", "Ironing", "Shoe cleaning", "Carpet cleaning"],
  },
  
];

const VENDOR_TYPES = VENDOR_CATEGORIES.map((c) => c.value);

// Crypto buying, selling and swapping is run by the platform itself (the Emex
// Crypto Hub), for trust and reliability. Nobody can register a store for it.
const CRYPTO_BLOCKED = /crypto|bitcoin|\bbtc\b|\busdt\b|\beth(ereum)?\b|forex|token\s*swap|currency\s*exchange/i;
const CRYPTO_MESSAGE = "Crypto buying, selling and swapping is run by the Emex Crypto Hub, so it can't be set up as a store.";
const OFFERING_VALUES = OFFERINGS.map((o) => o.value);

const getCategory = (type) => VENDOR_CATEGORIES.find((c) => c.value === type) || null;

const MAX_TAGS = 8;
const MAX_TAG_LENGTH = 40;

/** Trims, de-duplicates (case-insensitively) and caps a list of sub-category tags. */
function cleanTags(input) {
  if (!Array.isArray(input)) return [];
  if (input.some((t) => CRYPTO_BLOCKED.test(String(t ?? "")))) throw new Error(CRYPTO_MESSAGE);
  const seen = new Set();
  const out = [];
  for (const raw of input) {
    const tag = String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_TAG_LENGTH);
    const key = tag.toLowerCase();
    if (!tag || seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

/**
 * Checks a (type, offering) pair. Returns { type, offering } ready to store,
 * or throws an Error whose message is safe to show the person.
 * A missing offering falls back to the category's default.
 */
function resolveBusiness(type, offering) {
  if (CRYPTO_BLOCKED.test(String(type || ""))) throw new Error(CRYPTO_MESSAGE);
  const category = getCategory(type);
  if (!category) {
    throw new Error(`Choose a valid business type: ${VENDOR_TYPES.join(", ")}.`);
  }
  const chosen = offering || category.defaultOffering;
  if (!OFFERING_VALUES.includes(chosen)) {
    throw new Error("Choose whether you sell products, offer services, or both.");
  }
  if (!category.offerings.includes(chosen)) {
    throw new Error(`${category.label} can't be set to "${chosen}". Pick ${category.offerings.join(" or ")}.`);
  }
  return { type: category.value, offering: chosen };
}

/** What the API serves to the client. */
const publicMeta = () => ({
  categories: VENDOR_CATEGORIES,
  offerings: OFFERINGS,
  limits: { maxTags: MAX_TAGS, maxTagLength: MAX_TAG_LENGTH },
});

module.exports = {
  OFFERINGS,
  OFFERING_VALUES,
  VENDOR_CATEGORIES,
  VENDOR_TYPES,
  MAX_TAGS,
  CRYPTO_BLOCKED,
  CRYPTO_MESSAGE,
  getCategory,
  cleanTags,
  resolveBusiness,
  publicMeta,
};
