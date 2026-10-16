const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');
const { notFound, errorHandler } = require('./middleware/errorHandler');

const authRoutes = require('./routes/authRoutes');
const vendorRoutes = require('./routes/vendorRoutes');
const menuRoutes = require('./routes/menuRoutes');
const orderRoutes = require('./routes/orderRoutes');
const riderRoutes = require('./routes/riderRoutes');
const transactionRoutes = require("./routes/transactionRoutes")
const korapayRoutes = require("./routes/webhookRoutes")
const adminRoute = require("./routes/adminRoute")

const app = express();

const allowedOrigins = (process.env.CLIENT_URLS || '').split(',').map((s) => s.trim()).filter(Boolean);
app.use(cors({ origin: '*', credentials: true }));
app.use(helmet());
app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(express.urlencoded({ extended: true }))
if (process.env.NODE_ENV !== 'production') app.use(morgan('dev'));

app.get('/api/health', (req, res) => res.json({ success: true, message: 'API is healthy' }));

app.use('/api/auth', authRoutes);
app.use('/api/vendors', vendorRoutes);
app.use('/api/menu', menuRoutes);
app.use('/api/orders', orderRoutes);
app.use('/api/riders', riderRoutes);
app.use("/api/transactions", transactionRoutes)
app.use("/api/paystack", korapayRoutes)
app.use("/api/admin", adminRoute)

app.use(notFound);
app.use(errorHandler);

module.exports = app;
