const express = require("express");
const http = require("http");

const dotenv = require("dotenv");
const { Server } = require("socket.io");
const cors = require("cors");
const jwt = require("jsonwebtoken");
const { authenticate, JWT_SECRET, requireModule } = require("./middleware/authMiddleware");

dotenv.config();

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT || 5000;

const io = new Server(server, {
  cors: {
    origin: true,
    methods: ["GET", "POST"],
    credentials: true
  }
});

io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) {
    return next(new Error("Unauthorized: Token missing"));
  }
  try {
    socket.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch (err) {
    next(new Error("Unauthorized: Invalid token"));
  }
});

app.set("io", io);

io.on("connection", (socket) => {
  console.log(`🔌 Client connected: ${socket.id}`);

  socket.on("disconnect", () => {
    console.log(`🔌 Client disconnected: ${socket.id}`);
  });
});

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  } else {
    res.setHeader("Access-Control-Allow-Origin", "*");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, PATCH, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Origin, X-Requested-With, Content-Type, Accept, Authorization");
  res.setHeader("Access-Control-Allow-Credentials", "true");
  if (req.method === "OPTIONS") {
    return res.status(200).end();
  }
  next();
});

app.use(cors({ origin: true, credentials: true }));
app.use(express.json({
  limit: "50mb",
  verify: (req, res, buf) => {
    req.rawBody = buf;
  }
}));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));

const apiRoutes = require("./routes/api");
const contactRoutes = require("./routes/contacts");
const messageRoutes = require("./routes/messages");
const campaignRoutes = require("./routes/campaigns");
const webhookRoutes = require("./routes/webhook");
const authRoutes = require("./routes/auth");
const contactListsRoutes = require("./routes/contact_lists");
const templateRoutes = require("./routes/templates");
const mediaRoutes = require("./routes/media");
const dashboardRoutes = require("./routes/dashboard");
const managementRoutes = require("./routes/management");

app.use("/api", apiRoutes);
app.use("/api/auth", authRoutes);
// WA Manager is only for the admin and employees the admin has ticked "WA Manager" for.
// Management pages may still send a single, already-edited message to a phone number.
const waAccess = requireModule("wa");
const waAccessExceptDirectSend = (req, res, next) =>
  req.method === "POST" && req.path === "/send-to-phone" ? next() : waAccess(req, res, next);
app.use("/api/contact_lists", authenticate, waAccess, contactListsRoutes);
app.use("/api/contacts", authenticate, waAccess, contactRoutes);
app.use("/api/messages", authenticate, waAccessExceptDirectSend, messageRoutes);
app.use("/api/campaigns", authenticate, waAccess, campaignRoutes);
app.use("/api/templates", authenticate, waAccess, templateRoutes);
app.use("/api/media", authenticate, waAccess, mediaRoutes);
app.use("/api/dashboard", authenticate, waAccess, dashboardRoutes);
app.use("/api/management", authenticate, managementRoutes);
app.use("/webhook", webhookRoutes);


app.get("/", (req, res) => {
  res.json({
    message: "WP Automation Backend API",
    status: "running",
    timestamp: new Date().toISOString(),
    endpoints: {
      health: "GET /api/health",
      auth: "POST /api/auth/login",
      contact_lists: "GET/POST /api/contact_lists",
      contacts: "GET /api/contacts",
      messages: "GET /api/messages/:contactId",
      campaigns: "GET /api/campaigns",
      webhook: "GET/POST /webhook",
    },
  });
});






app.use((req, res) => {
  res.status(404).json({ error: "Route not found" });
});


app.use((err, req, res, next) => {
  console.error(err.stack);
  res.status(500).json({
    error: "Internal Server Error",
    message: process.env.NODE_ENV === "development" ? err.message : undefined,
  });
});




const { initBullMQ } = require("./services/campaignProcessor");


initBullMQ(io);

server.listen(PORT, () => {
  console.log(`🚀 Server running on http://localhost:${PORT}`);
  console.log(`📦 Environment: ${process.env.NODE_ENV || "development"}`);
  console.log(`🔌 WebSocket server ready`);
  console.log(`📡 Webhook endpoint: http://localhost:${PORT}/webhook`);
});
