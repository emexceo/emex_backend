// Holds the socket.io server instance in a module of its own.
//
// It used to live in sockets/index.js, but that file requires
// services/assignRider.js, and assignRider.js needs getIO() from it: a
// circular require. Node hands assignRider an empty, half-loaded copy of
// sockets/index.js, so its `getIO` came out undefined ("getIO is not a
// function"). This module requires nothing, so nothing can be circular.

let ioInstance = null;

// Called once from initSockets(io) when the server starts.
const setIO = (io) => {
  ioInstance = io;
};

// For code that needs to emit outside a socket event handler (e.g.
// assignRider sending 'order:assigned').
const getIO = () => {
  if (!ioInstance) {
    throw new Error(
      "getIO() called before initSockets(io) ran — check your server startup order.",
    );
  }
  return ioInstance;
};

module.exports = { setIO, getIO };