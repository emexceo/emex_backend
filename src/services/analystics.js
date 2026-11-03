const orderRepo = require("./orderRepo");
const { buildStatField, pctChange } = require("./trend");
const { roundMoney } = require("../utils/money");
const { getPeriodRange, getPatternRange, isValidTimeframe, toBusinessWallClock } = require("./period");
const cache = require("./cache");
const { computePerformanceSeries } = require("./performance");
const { getWalletView, getWalletTransactions } = require("./walletService");
const Vendor = require("../models/Vendor");
const MenuItem = require("../models/MenuItem");
const User = require("../models/User");
const visitRepo = require("./Visitrepo");
const { computeReviewStats } = require("./reviewRepo");

const round1 = (n) => Math.round(n * 10) / 10;
const pct = (part, whole) => (whole > 0 ? round1((part / whole) * 100) : null);

const naira = (n) => `₦${Math.round(Number(n) || 0).toLocaleString("en-NG")}`;

const WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const hourLabel = (h) => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? "AM" : "PM"}`;

const PERIOD_WORDS = { daily: "the previous 24 hours", weekly: "last week", monthly: "last month" };

/**
 * Orchestrates all analytics reads for a vendor and shapes them into the API
 * contract the dashboard (and the AI assistant) read. Pure orchestration +
 * shaping — no Express objects in here, so this is directly unit-testable.
 *
 * The wallet is always read fresh and never cached: a withdrawal has to show
 * up in the balance immediately. Only the heavier order statistics are
 * cached (45s), and that cache is dropped as soon as an order, review, menu
 * item or the store's open/closed state changes.
 *
 * Definitions (the dashboard repeats these to vendors in plain words):
 *   - revenue / orders / customers count COMPLETED orders only (delivered, or
 *     picked up for pickup orders), by the day they were placed.
 *   - revenue is the items total: delivery and service fees belong to the rider
 *     and the platform.
 *   - the comparison period is the same length, one period earlier.
 */
async function getVendorAnalytics(vendorId, timeframeInput) {
  const timeframe = isValidTimeframe(timeframeInput) ? timeframeInput : "weekly";

  const cached = cache.get(vendorId, timeframe);
  if (cached) {
    return { data: { ...cached.data, wallet: await getWalletView(vendorId) } };
  }

  const range = getPeriodRange(timeframe);
  const { start, end, prevStart, prevEnd, bucketUnit, bucketCount } = range;
  const pattern = getPatternRange();

  const [
    current,
    previous,
    performanceData,
    wallet,
    recentOrdersRaw,
    breakdown,
    prevBreakdown,
    itemSales,
    prevItemSales,
    customerActivity,
    prevCustomerActivity,
    ops,
    prevOps,
    patternRows,
    reviews,
    visits,
    previousVisits,
    vendorDoc,
    menu,
  ] = await Promise.all([
    orderRepo.computePeriodStats(vendorId, start, end),
    orderRepo.computePeriodStats(vendorId, prevStart, prevEnd),
    computePerformanceSeries({
      vendorId,
      start,
      end,
      bucketUnit,
      bucketCount,
      computePerformanceBuckets: orderRepo.computePerformanceBuckets,
      computeVisitBuckets: visitRepo.computeVisitBuckets,
    }),
    getWalletView(vendorId),
    orderRepo.findRecentOrders(vendorId, 6),
    orderRepo.computeOrderBreakdown(vendorId, start, end),
    orderRepo.computeOrderBreakdown(vendorId, prevStart, prevEnd),
    orderRepo.computeItemSales(vendorId, start, end),
    orderRepo.computeItemSales(vendorId, prevStart, prevEnd),
    orderRepo.computeCustomerActivity(vendorId, start, end),
    orderRepo.computeCustomerActivity(vendorId, prevStart, prevEnd),
    orderRepo.computeOperationalTimes(vendorId, start, end),
    orderRepo.computeOperationalTimes(vendorId, prevStart, prevEnd),
    orderRepo.computeTimePatterns(vendorId, pattern.start, pattern.end),
    computeReviewStats(vendorId, range),
    visitRepo.computeVisitStats(vendorId, start, end),
    visitRepo.computeVisitStats(vendorId, prevStart, prevEnd),
    Vendor.findById(vendorId).select("businessName type isOpen isApproved avgPrepTimeMins rating numReviews categories").lean(),
    MenuItem.find({ vendor: vendorId }).select("name category price isAvailable").lean(),
  ]);

  // ---- Sales ---------------------------------------------------------------
  const revenue = roundMoney(current.revenue);
  const avgOrderValue = current.orders > 0 ? roundMoney(current.revenue / current.orders) : 0;
  const prevAvgOrderValue = previous.orders > 0 ? roundMoney(previous.revenue / previous.orders) : 0;

  // ---- Traffic and conversion ---------------------------------------------
  // Share of visitors who went on to complete an order. Approximate: orders and
  // visitors are counted separately (visitors are anonymous), so it's capped at 100%.
  const conversion = (orders, visitors) => (visitors > 0 ? Math.min(100, round1((orders / visitors) * 100)) : null);
  const conversionRate = conversion(current.orders, visits.visitors);
  const prevConversionRate = conversion(previous.orders, previousVisits.visitors);

  // ---- Rating --------------------------------------------------------------
  // Prefer what customers said during this period; with no ratings in it, show
  // the store's overall rating (the one on the store card) and flag the basis so
  // the dashboard can say so. The comparison is then flat rather than a jump from 0.
  const overallRating = reviews.overall.average ?? (vendorDoc?.numReviews > 0 ? round1(vendorDoc.rating) : null);
  const ratingFromPeriod = reviews.period.average != null;
  const ratingValue = ratingFromPeriod ? reviews.period.average : overallRating ?? 0;
  const ratingPrevious = ratingFromPeriod && reviews.previous.average != null ? reviews.previous.average : ratingValue;

  // ---- Order flow ----------------------------------------------------------
  const completionRate = pct(breakdown.completed, breakdown.placed - breakdown.open);
  const cancelRate = pct(breakdown.cancelled, breakdown.placed);
  const prevCancelRate = pct(prevBreakdown.cancelled, prevBreakdown.placed);

  // ---- Products ------------------------------------------------------------
  const products = shapeProducts({ itemSales, prevItemSales, menu });

  // ---- Customers -----------------------------------------------------------
  const customers = await shapeCustomers(customerActivity, prevCustomerActivity);

  // ---- When orders arrive --------------------------------------------------
  const patterns = shapePatterns(patternRows, pattern.days);

  // ---- Performance extras --------------------------------------------------
  const bestBucket = performanceData.reduce((best, b) => (b.revenue > (best?.revenue ?? 0) ? b : best), null);
  const elapsedBuckets = performanceData.filter((b) => new Date(b.bucketStart) <= end).length || 1;

  const sales = {
    revenue,
    previousRevenue: roundMoney(previous.revenue),
    avgOrderValue,
    itemsSold: breakdown.itemsSold,
    itemsPerOrder: breakdown.completed > 0 ? round1(breakdown.itemsSold / breakdown.completed) : 0,
    discounts: roundMoney(breakdown.discounts),
    pointsValue: roundMoney(breakdown.pointsValue),
    averagePerBucket: roundMoney(revenue / elapsedBuckets),
    bucketUnit,
    bestBucket: bestBucket
      ? { label: bestBucket.fullLabel, revenue: bestBucket.revenue, orders: bestBucket.orders }
      : null,
    byType: withShare(breakdown.byType, "revenue"),
    byPayment: withShare(breakdown.byPayment, "revenue"),
  };

  const orders = {
    placed: breakdown.placed,
    completed: breakdown.completed,
    cancelled: breakdown.cancelled,
    open: breakdown.open,
    refunded: breakdown.refunded,
    completionRate,
    cancelRate,
    cancelledValue: roundMoney(breakdown.cancelledValue),
    cancelReasons: breakdown.cancelReasons.slice(0, 6),
    statusCounts: breakdown.statusCounts,
    previous: { placed: prevBreakdown.placed, completed: prevBreakdown.completed, cancelled: prevBreakdown.cancelled },
    // Where visitors drop off: opened the store -> placed an order -> got it.
    funnel: [
      { key: "visitors", label: "Opened your store", value: visits.visitors },
      { key: "placed", label: "Placed an order", value: breakdown.placed },
      { key: "completed", label: "Order completed", value: breakdown.completed },
    ],
  };

  const traffic = {
    visitors: visits.visitors,
    views: visits.views,
    returningVisitors: visits.returningVisitors,
    viewsPerVisitor: visits.visitors > 0 ? round1(visits.views / visits.visitors) : 0,
    conversionRate,
    previous: { visitors: previousVisits.visitors, views: previousVisits.views },
  };

  const operations = {
    avgAcceptMinutes: ops.avgAcceptMinutes,
    avgPrepMinutes: ops.avgPrepMinutes,
    avgDeliveryMinutes: ops.avgDeliveryMinutes,
    avgFulfilmentMinutes: ops.avgFulfilmentMinutes,
    promisedPrepMinutes: vendorDoc?.avgPrepTimeMins ?? null,
    previous: prevOps,
  };

  const store = {
    name: vendorDoc?.businessName ?? null,
    type: vendorDoc?.type ?? null,
    categories: vendorDoc?.categories ?? [],
    isOpen: vendorDoc?.isOpen ?? null,
    isApproved: vendorDoc?.isApproved ?? null,
    rating: overallRating,
    numReviews: reviews.overall.count,
  };

  const data = {
    meta: {
      timeframe,
      bucketUnit,
      start,
      end,
      previousStart: prevStart,
      previousEnd: prevEnd,
      comparedWith: PERIOD_WORDS[timeframe],
      timezone: "Africa/Lagos",
      generatedAt: new Date(),
    },

    stats: {
      revenue: buildStatField({
        label: "Total revenue",
        value: revenue,
        previous: roundMoney(previous.revenue),
        unit: "NGN",
      }),
      orders: buildStatField({ label: "Completed orders", value: current.orders, previous: previous.orders }),
      avgOrderValue: buildStatField({
        label: "Avg. order value",
        value: avgOrderValue,
        previous: prevAvgOrderValue,
        unit: "NGN",
      }),
      customers: buildStatField({ label: "Active customers", value: current.customers, previous: previous.customers }),
      newCustomers: buildStatField({
        label: "New customers",
        value: customerActivity.newCustomers,
        previous: prevCustomerActivity.newCustomers,
      }),
      visitors: buildStatField({ label: "Store visitors", value: visits.visitors, previous: previousVisits.visitors }),
      conversionRate: buildStatField({
        label: "Conversion rate",
        value: conversionRate ?? 0,
        previous: prevConversionRate ?? conversionRate ?? 0,
        unit: "%",
        changeType: "absolute",
      }),
      cancelRate: buildStatField({
        label: "Cancellation rate",
        value: cancelRate ?? 0,
        previous: prevCancelRate ?? cancelRate ?? 0,
        unit: "%",
        changeType: "absolute",
        lowerIsBetter: true,
      }),
      rating: {
        ...buildStatField({
          label: "Average rating",
          value: ratingValue,
          previous: ratingPrevious,
          unit: "stars",
          changeType: "absolute",
        }),
        basis: ratingFromPeriod ? "period" : "overall",
        count: ratingFromPeriod ? reviews.period.count : reviews.overall.count,
      },
    },

    performanceData,
    sales,
    orders,
    products,
    customers,
    traffic,
    operations,
    reviews: {
      period: reviews.period,
      previous: reviews.previous,
      overall: reviews.overall,
      recent: reviews.recent,
    },
    patterns,
    store,

    recentOrders: recentOrdersRaw.map((o) => ({
      id: `#${String(o._id).slice(-4)}`,
      customer: o.customer?.name || "Customer",
      items: o.items?.length || 0,
      total: o.pricing?.itemsTotal ?? 0,
      status: o.status,
      time: o.createdAt,
    })),

    // Kept for older clients; everything here is also available above.
    quickStats: {
      avgOrderValue,
      newCustomers: customerActivity.newCustomers,
      rating: ratingValue,
      avgPrepTimeMinutes: ops.avgPrepMinutes,
      pageViews: visits.views,
      conversionRate,
    },
  };

  data.insights = buildInsights({ data, wallet, current, previous });

  cache.set(vendorId, timeframe, { data }, 45_000);
  return { data: { ...data, wallet } };
}

// ---------------------------------------------------------------------------
// Shaping helpers
// ---------------------------------------------------------------------------

function withShare(group, key) {
  const total = Object.values(group).reduce((sum, g) => sum + (g[key] || 0), 0);
  return Object.fromEntries(
    Object.entries(group).map(([name, g]) => [name, { ...g, share: pct(g[key] || 0, total) ?? 0 }]),
  );
}

/**
 * Best sellers, categories and what is not selling, from item sales joined to
 * the vendor's current menu. Sorting and ranking happen here, not in the UI.
 */
function shapeProducts({ itemSales, prevItemSales, menu }) {
  const menuById = new Map(menu.map((m) => [String(m._id), m]));
  const prevById = new Map(prevItemSales.map((i) => [i.menuItem, i]));
  const totalRevenue = itemSales.reduce((sum, i) => sum + i.revenue, 0);
  const totalUnits = itemSales.reduce((sum, i) => sum + i.quantity, 0);

  const ranked = itemSales.map((i) => {
    const item = menuById.get(i.menuItem);
    const prev = prevById.get(i.menuItem);
    return {
      id: i.menuItem,
      name: item?.name || i.name,
      category: item?.category || "Uncategorised",
      quantity: i.quantity,
      revenue: roundMoney(i.revenue),
      orders: i.orders,
      share: pct(i.revenue, totalRevenue) ?? 0,
      previousQuantity: prev?.quantity ?? 0,
      quantityChange: pctChange(i.quantity, prev?.quantity ?? 0),
      available: item ? item.isAvailable !== false : null,
      removed: !item,
    };
  });

  const categories = new Map();
  for (const i of ranked) {
    const row = categories.get(i.category) || { name: i.category, revenue: 0, quantity: 0, items: 0 };
    row.revenue += i.revenue;
    row.quantity += i.quantity;
    row.items += 1;
    categories.set(i.category, row);
  }

  const soldIds = new Set(itemSales.map((i) => i.menuItem));
  const notSelling = menu
    .filter((m) => m.isAvailable !== false && !soldIds.has(String(m._id)))
    .sort((a, b) => b.price - a.price)
    .map((m) => ({ id: String(m._id), name: m.name, category: m.category || "Uncategorised", price: m.price }));

  // Items that sold less than in the comparison period, biggest fall first.
  const declining = ranked
    .filter((i) => i.previousQuantity > 0 && i.quantity < i.previousQuantity)
    .sort((a, b) => b.previousQuantity - b.quantity - (a.previousQuantity - a.quantity))
    .slice(0, 5);

  return {
    totalUnits,
    totalRevenue: roundMoney(totalRevenue),
    top: ranked.slice(0, 10),
    byUnits: ranked.slice().sort((a, b) => b.quantity - a.quantity).slice(0, 5),
    declining,
    categories: [...categories.values()]
      .map((c) => ({ ...c, revenue: roundMoney(c.revenue), share: pct(c.revenue, totalRevenue) ?? 0 }))
      .sort((a, b) => b.revenue - a.revenue),
    notSelling: notSelling.slice(0, 10),
    notSellingCount: notSelling.length,
    menu: {
      total: menu.length,
      available: menu.filter((m) => m.isAvailable !== false).length,
      unavailable: menu.filter((m) => m.isAvailable === false).length,
    },
  };
}

async function shapeCustomers(activity, prevActivity) {
  const ids = activity.top.map((c) => c.customerId);
  const users = ids.length ? await User.find({ _id: { $in: ids } }).select("name").lean() : [];
  const nameById = new Map(users.map((u) => [String(u._id), u.name]));

  const { active } = activity;
  return {
    active,
    newCustomers: activity.newCustomers,
    returningCustomers: activity.returningCustomers,
    newShare: pct(activity.newCustomers, active) ?? 0,
    // Of the customers who ordered this period, how many have ordered 2+ times ever.
    repeatRate: pct(activity.repeatLifetime, active),
    repeatInPeriod: activity.repeatInPeriod,
    ordersPerCustomer: activity.ordersPerCustomer,
    spendPerCustomer: activity.spendPerCustomer,
    newRevenue: roundMoney(activity.newRevenue),
    returningRevenue: roundMoney(activity.returningRevenue),
    previous: {
      active: prevActivity.active,
      newCustomers: prevActivity.newCustomers,
      returningCustomers: prevActivity.returningCustomers,
    },
    top: activity.top.map((c) => ({
      name: nameById.get(c.customerId) || "Customer",
      orders: c.orders,
      spent: roundMoney(c.spent),
      lifetimeOrders: c.lifetimeOrders,
      lastOrderAt: c.lastOrderAt,
      isNew: c.isNew,
    })),
  };
}

/**
 * Turns (weekday, hour) rows into the chart-ready shapes: a Monday-first
 * 7 x 24 heatmap, totals per weekday and per hour, and the busiest slots.
 */
function shapePatterns(rows, days) {
  const heatmap = WEEKDAYS.map(() => Array(24).fill(0));
  const dayTotals = WEEKDAYS.map((name) => ({ name, short: name.slice(0, 3), orders: 0, revenue: 0 }));
  const hourTotals = Array.from({ length: 24 }, (_, hour) => ({ hour, label: hourLabel(hour), orders: 0, revenue: 0 }));

  for (const r of rows) {
    const dayIndex = (r.day + 5) % 7; // Mongo: 1 = Sunday ... 7 = Saturday -> 0 = Monday
    if (dayIndex < 0 || dayIndex > 6 || r.hour < 0 || r.hour > 23) continue;
    heatmap[dayIndex][r.hour] += r.orders;
    dayTotals[dayIndex].orders += r.orders;
    dayTotals[dayIndex].revenue += r.revenue;
    hourTotals[r.hour].orders += r.orders;
    hourTotals[r.hour].revenue += r.revenue;
  }
  dayTotals.forEach((d) => (d.revenue = roundMoney(d.revenue)));
  hourTotals.forEach((h) => (h.revenue = roundMoney(h.revenue)));

  const totalOrders = dayTotals.reduce((sum, d) => sum + d.orders, 0);
  const best = (list) => list.reduce((top, x) => (x.orders > (top?.orders ?? 0) ? x : top), null);
  const quietest = (list) => {
    const open = list.filter((x) => x.orders > 0);
    return open.length > 1 ? open.reduce((low, x) => (x.orders < low.orders ? x : low)) : null;
  };

  let peakSlot = null;
  heatmap.forEach((row, d) =>
    row.forEach((orders, h) => {
      if (orders > (peakSlot?.orders ?? 0)) peakSlot = { day: WEEKDAYS[d], hour: h, label: hourLabel(h), orders };
    }),
  );

  return {
    days,
    totalOrders,
    heatmap,
    maxCell: Math.max(0, ...heatmap.flat()),
    weekdays: dayTotals,
    hours: hourTotals,
    peakDay: totalOrders ? best(dayTotals) : null,
    quietestDay: totalOrders ? quietest(dayTotals) : null,
    peakHour: totalOrders ? best(hourTotals) : null,
    peakSlot,
  };
}

// ---------------------------------------------------------------------------
// Insights
// ---------------------------------------------------------------------------

const SEVERITY = { warning: 0, positive: 1, info: 2 };

/**
 * Plain-language observations a vendor can act on, derived from the numbers
 * above. Thresholds avoid commenting on tiny samples. `ask` is a ready-made
 * question the AI assistant can pick up from the dashboard.
 */
function buildInsights({ data, wallet, current, previous }) {
  const { stats, orders, traffic, operations, products, customers, patterns, store, reviews, meta } = data;
  const list = [];
  const add = (type, title, detail, ask) => list.push({ type, title, detail, ask });
  const vs = meta.comparedWith;

  if (store.isOpen === false) {
    add("warning", "Your store is closed", "Customers can't place orders while the store is switched to closed.", "How much am I losing when my store is closed?");
  }

  if (orders.placed === 0) {
    add(
      "info",
      "No orders in this period",
      traffic.visitors > 0
        ? `${traffic.visitors} people opened your store but nobody ordered. Check your prices, photos and that items are available.`
        : "Nobody has opened your store in this period. Share your store link or QR code to bring in customers.",
      "How can I get more customers to find and order from my store?",
    );
  } else {
    const revChange = stats.revenue.change;
    if (previous.revenue > 0 && revChange != null && revChange >= 10) {
      add("positive", `Revenue is up ${revChange}%`, `${naira(current.revenue)} compared with ${naira(previous.revenue)} ${vs}.`, "What is driving my sales growth and how do I keep it going?");
    } else if (previous.revenue > 0 && revChange != null && revChange <= -10) {
      add("warning", `Revenue is down ${Math.abs(revChange)}%`, `${naira(current.revenue)} compared with ${naira(previous.revenue)} ${vs}.`, "Why are my sales down compared with the previous period?");
    } else if (previous.revenue === 0 && current.revenue > 0) {
      add("positive", "Sales picked up", `You earned ${naira(current.revenue)}, with nothing to compare against ${vs}.`);
    }

    if (orders.placed >= 5 && orders.cancelRate != null && orders.cancelRate >= 10) {
      const top = orders.cancelReasons[0];
      add(
        "warning",
        `${orders.cancelRate}% of orders were cancelled`,
        `${orders.cancelled} cancelled orders (worth ${naira(orders.cancelledValue)}).${top ? ` Most common reason: "${top.reason}".` : ""}`,
        "Why are my orders being cancelled and how do I reduce it?",
      );
    }

    if (operations.avgAcceptMinutes != null && operations.avgAcceptMinutes > 10) {
      add("warning", `You take ${operations.avgAcceptMinutes} min to confirm orders`, "Customers wait for you to accept before anything happens. Faster confirmation means fewer cancellations.", "How can I confirm orders faster?");
    }

    if (
      operations.avgPrepMinutes != null &&
      operations.promisedPrepMinutes &&
      operations.avgPrepMinutes > operations.promisedPrepMinutes * 1.3
    ) {
      add("warning", `Orders take ${operations.avgPrepMinutes} min to prepare`, `That's longer than the ${operations.promisedPrepMinutes} min your store profile promises customers.`, "How can I cut my preparation time?");
    }

    if (traffic.visitors >= 20 && traffic.conversionRate != null && traffic.conversionRate < 5) {
      add("warning", `Only ${traffic.conversionRate}% of visitors order`, `${traffic.visitors} people viewed your store. Better photos, clearer prices or fewer unavailable items usually lift this.`, "How can I turn more of my store visitors into customers?");
    } else if (traffic.visitors >= 20 && traffic.conversionRate != null && traffic.conversionRate >= 15) {
      add("positive", `${traffic.conversionRate}% of visitors order`, "Your store converts well. More visitors would now mean more sales.");
    }

    if (customers.active >= 5 && customers.repeatRate != null) {
      if (customers.repeatRate < 20) {
        add("info", `Only ${customers.repeatRate}% of customers come back`, "Most buyers haven't ordered from you twice. Consistency, packaging and a thank-you can bring them back.", "How do I get my customers to order again?");
      } else if (customers.repeatRate >= 40) {
        add("positive", `${customers.repeatRate}% of customers are repeat buyers`, "Strong loyalty — these customers are your most valuable.");
      }
    }

    const leader = products.top[0];
    if (leader && products.top.length > 1 && leader.share >= 40) {
      add("info", `${leader.name} is ${leader.share}% of your sales`, "A lot rides on one item. Keep it in stock and consider promoting a second best seller.", `Should I change the price of ${leader.name}?`);
    }

    if (current.orders >= 10 && products.notSellingCount >= 3) {
      add("info", `${products.notSellingCount} available items didn't sell`, `Including ${products.notSelling.slice(0, 3).map((i) => i.name).join(", ")}. Consider promoting, repricing or removing them.`, "Which of my menu items should I stop selling?");
    }

    if (patterns.totalOrders >= 10 && patterns.peakDay && patterns.peakHour) {
      add("info", `Busiest: ${patterns.peakDay.name}s around ${patterns.peakHour.label}`, `Based on your last ${patterns.days} days. Make sure you're open and staffed then.`, "How should I schedule staff around my busiest times?");
    }
  }

  const periodRating = reviews.period;
  if (periodRating.average != null && periodRating.count >= 3 && periodRating.average < 4) {
    add("warning", `Recent ratings average ${periodRating.average}★`, `From ${periodRating.count} ratings this period. Read the latest comments below for what to fix.`, "How can I improve my customer ratings?");
  }

  if (products.menu.total > 0 && products.menu.unavailable / products.menu.total >= 0.3) {
    add("warning", `${products.menu.unavailable} of ${products.menu.total} menu items are unavailable`, "Customers can't order these. Switch them back on when they're in stock.");
  }

  if (wallet && wallet.available >= wallet.minWithdrawal) {
    add("info", `${naira(wallet.available)} is ready to withdraw`, "Your earnings from completed orders are available in your wallet.");
  }

  return list.sort((a, b) => SEVERITY[a.type] - SEVERITY[b.type]).slice(0, 8);
}

// ---------------------------------------------------------------------------
// Order history and export
// ---------------------------------------------------------------------------

const HISTORY_TIMEFRAMES = ["all", "daily", "weekly", "monthly"];

function historyWindow(timeframe) {
  if (!HISTORY_TIMEFRAMES.includes(timeframe) || timeframe === "all") return {};
  const { start, end } = getPeriodRange(timeframe);
  return { start, end };
}

function shapeOrderRow(o) {
  const items = (o.items || []).map((i) => ({ name: i.name || "Item", quantity: i.quantity || 1 }));
  return {
    id: String(o._id),
    shortId: `#${String(o._id).slice(-4)}`,
    customer: o.customer?.name || "Customer",
    items,
    itemCount: items.reduce((sum, i) => sum + i.quantity, 0),
    total: o.pricing?.itemsTotal ?? 0,
    orderTotal: o.pricing?.total ?? 0,
    status: o.status,
    type: o.delivery === false || o.orderType === "pickup" ? "pickup" : "delivery",
    paymentMethod: o.payment?.method ?? null,
    paymentStatus: o.payment?.status ?? null,
    createdAt: o.createdAt,
    deliveredAt: o.deliveredAt ?? null,
    cancelReason: o.cancelReason ?? null,
  };
}

/** One page of the vendor's orders, for the "View all" table. */
async function getVendorOrderHistory(vendorId, { timeframe = "all", status = "all", page = 1, limit = 15 } = {}) {
  const safeStatus = orderRepo.ORDER_FILTERS.includes(status) ? status : "all";
  const safeTimeframe = HISTORY_TIMEFRAMES.includes(timeframe) ? timeframe : "all";
  const { orders, total } = await orderRepo.findOrdersPage(vendorId, {
    ...historyWindow(safeTimeframe),
    status: safeStatus,
    page,
    limit,
  });
  return {
    orders: orders.map(shapeOrderRow),
    total,
    page,
    pages: Math.max(1, Math.ceil(total / limit)),
    filters: { timeframe: safeTimeframe, status: safeStatus },
  };
}

/** One page of the wallet history (earnings and withdrawals), for "View all". */
async function getVendorWalletHistory(vendorId, options) {
  return getWalletTransactions(vendorId, options);
}

// A spreadsheet treats a cell starting with = + - @ as a formula. Customer
// names and cancel reasons are typed by other people, so neutralise those.
function csvCell(value) {
  let text = value == null ? "" : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

function lagosDateTime(date) {
  if (!date) return "";
  return toBusinessWallClock(new Date(date)).toISOString().replace("T", " ").slice(0, 16);
}

/** The vendor's orders in a timeframe as a CSV (opens in Excel / Sheets). */
async function exportVendorOrdersCsv(vendorId, { timeframe = "weekly", status = "all" } = {}) {
  const safeStatus = orderRepo.ORDER_FILTERS.includes(status) ? status : "all";
  const orders = await orderRepo.findOrdersForExport(vendorId, { ...historyWindow(timeframe), status: safeStatus });

  const header = [
    "Order ID",
    "Placed (Lagos time)",
    "Customer",
    "Items",
    "Items total (NGN)",
    "Delivery fee (NGN)",
    "Service fee (NGN)",
    "Discount (NGN)",
    "Order total (NGN)",
    "Type",
    "Payment method",
    "Payment status",
    "Status",
    "Delivered (Lagos time)",
    "Cancel reason",
  ];

  const rows = orders.map((o) => [
    String(o._id),
    lagosDateTime(o.createdAt),
    o.customer?.name || "Customer",
    (o.items || []).map((i) => `${i.quantity || 1} x ${i.name || "Item"}`).join("; "),
    o.pricing?.itemsTotal ?? 0,
    o.pricing?.deliveryFee ?? 0,
    o.pricing?.serviceFee ?? 0,
    o.pricing?.discount ?? 0,
    o.pricing?.total ?? 0,
    o.delivery === false || o.orderType === "pickup" ? "Pickup" : "Delivery",
    o.payment?.method ?? "",
    o.payment?.status ?? "",
    o.status,
    lagosDateTime(o.deliveredAt),
    o.cancelReason ?? "",
  ]);

  // BOM so Excel reads the file as UTF-8 (the ₦-free headers stay plain ASCII on purpose).
  const csv = "﻿" + [header, ...rows].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
  return { csv, count: orders.length, truncated: orders.length >= orderRepo.EXPORT_LIMIT };
}

module.exports = {
  getVendorAnalytics,
  getVendorOrderHistory,
  getVendorWalletHistory,
  exportVendorOrdersCsv,
  // exported for tests
  shapeProducts,
  shapePatterns,
  buildInsights,
  csvCell,
};
