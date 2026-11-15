const mongoose = require("mongoose");

// Integration tests need a real MongoDB. By default one is started in memory
// (mongodb-memory-server downloads a mongod binary on first run). To use your
// own instance set MONGO_URI_TEST; to run only the database-free tests set
// SKIP_DB_TESTS=true.
let memory = null;

const dbTestsEnabled = process.env.SKIP_DB_TESTS !== "true";

async function connect() {
  let uri = process.env.MONGO_URI_TEST;
  if (!uri) {
    const { MongoMemoryServer } = require("mongodb-memory-server");
    memory = await MongoMemoryServer.create();
    uri = memory.getUri();
  }
  await mongoose.connect(uri, { dbName: `emex_test_${process.pid}` });
  // Make sure unique / partial indexes exist before the first insert. A model
  // that can't build its indexes is a real bug (a missing unique index means a
  // missing safety rule), so fail loudly instead of carrying on.
  await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
}

async function clear() {
  const { collections } = mongoose.connection;
  await Promise.all(Object.values(collections).map((c) => c.deleteMany({})));
}

async function disconnect() {
  await mongoose.disconnect();
  if (memory) await memory.stop();
}

module.exports = { connect, clear, disconnect, dbTestsEnabled };
