// 404 handler for unmatched routes
const notFound = (req, res, next) => {
  res.status(404);
  next(new Error(`Route not found - ${req.originalUrl}`));
};

// Generic error handler - always returns JSON
const errorHandler = (err, req, res, next) => {
  if (res.headersSent) return next(err);

  let status = err.statusCode || err.status || (res.statusCode && res.statusCode !== 200 ? res.statusCode : 500);
  let message = err.message;

  // Bad input that Mongoose / the JSON parser rejected is the client's fault.
  if (err.name === "ValidationError") {
    status = 400;
    message = Object.values(err.errors || {}).map((e) => e.message).join(", ") || message;
  } else if (err.name === "CastError") {
    status = 400;
    message = "Invalid value supplied";
  } else if (err.type === "entity.parse.failed") {
    status = 400;
    message = "Invalid JSON body";
  } else if (err.type === "entity.too.large") {
    status = 413;
    message = "Request body too large";
  } else if (err.code === 11000) {
    status = 409;
    message = "That record already exists";
  }

  if (status >= 500 && process.env.NODE_ENV !== "test") console.error(`[${req.method} ${req.originalUrl}]`, err);
  const production = process.env.NODE_ENV === "production";

  res.status(status).json({
    success: false,
    message: production && status === 500 ? "Something went wrong. Please try again." : message,
    stack: production ? undefined : err.stack,
  });
};

module.exports = { notFound, errorHandler };
