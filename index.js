require("dotenv").config();
const http = require("http");
const { Server } = require("socket.io");
const chalk = require("chalk");
const app = require("./src/app");
const connectDB = require("./src/config/db");
const initSockets = require("./src/sockets");

const PORT = process.env.PORT || 5000;

const start = async () => {
  await connectDB();

  const server = http.createServer(app);

  const allowedOrigins = (process.env.CLIENT_URLS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const io = new Server(server, {
    cors: {
      origin: allowedOrigins.length ? allowedOrigins : "*",
      credentials: true,
    },
  });

  initSockets(io);
  app.set("io", io); // makes io accessible from controllers via req.app.get('io')

  server.listen(PORT, () => {
    console.log(chalk.green("🚀 Server Started"));
    console.log(chalk.cyan("━━━━━━━━━━━━━━━━━━━━━━━━━━"));
    console.log(chalk.yellow(`📡 Port : ${PORT}`));
    console.log(
      chalk.magenta(`🌍 Mode : ${process.env.NODE_ENV || "development"}`),
    );
    console.log(chalk.blue(`🔗 URL  : http://localhost:${PORT}`));
    console.log(chalk.cyan("━━━━━━━━━━━━━━━━━━━━━━━━━━"));
  });
};

start();