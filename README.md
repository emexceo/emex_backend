# Food & Grocery Delivery Platform — Backend

Multi-vendor marketplace backend: restaurants, grocery stores, and other "spots" register,
list menus, and customers order for delivery with live rider tracking.

## Stack
- Node.js + Express
- MongoDB + Mongoose (geospatial `2dsphere` indexes for "near me" search & rider matching)
- JWT auth with roles: `customer`, `vendor`, `rider`, `admin`
- Socket.io for real-time order status + live rider GPS

## Getting started

```bash
cp .env.example .env      # then fill in MONGO_URI, JWT_SECRET, etc.
npm install
npm run dev                # nodemon, or `npm start` for plain node
```

Requires a running MongoDB instance (local or Atlas) at `MONGO_URI`.

## Project structure

```
server.js                 # entry point: HTTP server + Socket.io + DB connect
src/
  app.js                  # Express app, middleware, route mounting
  config/db.js            # Mongoose connection
  models/                 # User, Vendor, MenuItem, Order, Rider
  middleware/              # JWT auth (protect/authorize), error handler
  controllers/             # business logic per resource
  routes/                  # Express routers
  sockets/index.js         # Socket.io auth + real-time events
  utils/generateToken.js
```

## Roles & flow

1. **Register** as `customer`, `vendor`, or `rider` via `POST /api/auth/register`.
   Vendors/riders also get a linked `Vendor`/`Rider` profile automatically.
2. **Vendor** fills out their profile (`PUT /api/vendors/me`), sets `location`
   (GeoJSON `[lng, lat]`), adds menu items (`POST /api/menu`), and must be
   `isApproved` by an admin before appearing in public search.
3. **Customer** browses nearby vendors (`GET /api/vendors?lng=&lat=&type=`),
   views a menu (`GET /api/vendors/:id/menu`), and places an order
   (`POST /api/orders`). Prices are recalculated server-side from the DB —
   never trust client-submitted prices.
4. **Vendor** moves the order through `confirmed → preparing → ready_for_pickup`
   (`PATCH /api/orders/:id/status`), then assigns a rider
   (`POST /api/orders/:id/assign-rider` — auto-picks nearest available rider,
   or pass `riderId` to assign manually).
5. **Rider** updates `picked_up → on_the_way → delivered`
   (`PATCH /api/orders/:id/rider-status`) and streams live location over
   Socket.io.
6. **Customer** watches the whole thing live over Socket.io (see below) —
   no polling needed.

## Order status lifecycle

```
pending → confirmed → preparing → ready_for_pickup → rider_assigned
        → picked_up → on_the_way → delivered
(cancelled can occur from pending/confirmed)
```

## REST API summary

| Method | Route | Access | Description |
|---|---|---|---|
| POST | /api/auth/register | Public | Register customer/vendor/rider |
| POST | /api/auth/login | Public | Login, returns JWT |
| GET | /api/auth/me | Private | Current user |
| GET | /api/vendors | Public | Search vendors (geo + type + text) |
| GET | /api/vendors/:id | Public | Vendor detail |
| GET | /api/vendors/:vendorId/menu | Public | Vendor's menu |
| GET/PUT | /api/vendors/me | Vendor | Own vendor profile |
| PATCH | /api/vendors/me/status | Vendor | Toggle open/closed |
| PATCH | /api/vendors/:id/approve | Admin | Approve a vendor |
| POST/PUT/DELETE | /api/menu[/:id] | Vendor | Manage menu items |
| POST | /api/orders | Customer | Place order |
| GET | /api/orders/my | Customer | Own order history |
| GET | /api/orders/vendor | Vendor | Incoming orders |
| GET | /api/orders/rider | Rider | Assigned active orders |
| GET | /api/orders/:id | Any participant | Order detail |
| PATCH | /api/orders/:id/status | Vendor | confirmed/preparing/ready_for_pickup/cancelled |
| POST | /api/orders/:id/assign-rider | Vendor/Admin | Assign nearest or specific rider |
| PATCH | /api/orders/:id/rider-status | Rider | picked_up/on_the_way/delivered |
| PATCH | /api/orders/:id/cancel | Customer | Cancel while pending/confirmed |
| GET/PATCH | /api/riders/me[/availability\|/location] | Rider | Go online, update location |

All private routes require `Authorization: Bearer <token>`.

## Real-time tracking (Socket.io)

Connect with the JWT from login:

```js
const socket = io('http://localhost:5000', { auth: { token: jwtToken } });
```

**Customer app** (tracking screen for a specific order):
```js
socket.emit('order:watch', orderId);
socket.on('order:update', (order) => { /* status changed */ });
socket.on('rider:location', ({ orderId, coordinates }) => { /* move map pin */ });
```

**Rider app** (while an order is active):
```js
navigator.geolocation.watchPosition((pos) => {
  socket.emit('rider:location:update', {
    lng: pos.coords.longitude,
    lat: pos.coords.latitude,
  });
});
```

**Vendor dashboard**: auto-joins `vendor:<id>` room on connect and receives
`order:new` whenever a customer places an order.

## Notes & next steps

- Passwords are hashed with bcrypt; never returned in responses (`select: false`).
- Order pricing is always recomputed server-side from live menu data — the
  client cannot manipulate totals.
- Add a payment gateway (Stripe/Paystack/Flutterwave) by extending
  `payment.method`/`payment.status` and hooking a webhook into
  `orderController.js`.
- Add image uploads (menu photos, vendor logos) via `multer` (already a
  dependency) + S3/Cloudinary.
- For production: add rate limiting, request validation (express-validator
  is included), refresh tokens, and horizontal scaling for Socket.io via the
  `@socket.io/redis-adapter` if you run multiple server instances.
