const jwt = require('jsonwebtoken');

/**
 * Generate a signed JWT for a user.
 * @param {string} id - Mongo document _id
 * @param {string} role - 'customer' | 'vendor' | 'rider' | 'admin'
 */
const generateToken = (id, role) => {
  return jwt.sign({ id, role }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  });
};

module.exports = generateToken;
