// Puts a featured client on the homepage billboard (a complimentary slot, no
// payment). Run it once against the real database:
//
//   npm run seed:billboard
//   npm run seed:billboard -- --days 30 --name "Mikora Food"
//
// If a store with that business name exists on Emexstores the slide links to
// its page; otherwise it links to the homepage. Safe to run again: it updates
// the same slide instead of adding a second one.
require("dotenv").config();
const mongoose = require("mongoose");
const Promotion = require("../src/models/Promotion");
const Vendor = require("../src/models/Vendor");

const arg = (flag, fallback) => {
  const i = process.argv.indexOf(flag);
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const NAME = arg("--name", "Mikora Food");
const DAYS = Math.max(1, parseInt(arg("--days", "30"), 10) || 30);
const HEADLINE = `${NAME}`;

async function main() {
const URL = "mongodb+srv://emexstores:eetqmibS0B4zC5Yi@cluster0.nd2mvfv.mongodb.net/?appName=Cluster0"

  if (!URL) throw new Error("MONGO_URI is not set");
  await mongoose.connect(URL);

  const escaped = NAME.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const vendor = await Vendor.findOne({ businessName: new RegExp(`^${escaped}$`, "i") }).select("_id businessName");

  const now = new Date();
  const fields = {
    vendor: vendor?._id || null,
    source: "featured",
    plan: { id: "featured", label: `${DAYS} days (complimentary)`, days: DAYS },
    amount: 0,
    headline: HEADLINE,
    tagline: "Genuine Apple devices, delivered to your door.",
    image: "https://res.cloudinary.com/qm2xcrgk/image/upload/v1794574190/ember/vendor-covers/kcmlsmtxwunqaelsndla.png",
    ctaLabel: "Order now",
    link: vendor ? `/store/${vendor._id}` : "/",
    status: "paid",
    startsAt: now,
    endsAt: new Date(now.getTime() + DAYS * 24 * 60 * 60 * 1000),
  };

  const existing = await Promotion.findOne({ source: "featured", headline: HEADLINE });
  if (existing) {
    await existing.set(fields).save();
    console.log(`Updated the featured slide for ${NAME} (${DAYS} days from now).`);
  } else {
    await Promotion.create(fields);
    console.log(`Added a featured slide for ${NAME} for ${DAYS} days.`);
  }
  console.log(vendor ? `Linked to the store page of ${vendor.businessName}.` : `No store called "${NAME}" found, so the slide links to the homepage.`);
}

main()
  .catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
