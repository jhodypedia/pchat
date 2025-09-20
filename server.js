import "dotenv/config";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import session from "express-session";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { createServer } from "http";
import { Server } from "socket.io";
import multer from "multer";
import crypto from "crypto";
import { pool } from "./db.js";

import authRoutes from "./routes/auth.routes.js";
import chatRoutes from "./routes/chat.routes.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, { cors: { origin: "*" } });

/* ===== Presence ===== */
const onlineUsers = new Set();
const socketsOfUser = new Map();
app.locals.online = onlineUsers;

/* ===== App setup ===== */
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

app.use(helmet());
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));
app.use("/uploads", express.static(path.join(__dirname, "uploads")));
app.use(rateLimit({ windowMs: 60_000, max: 600 }));
app.use(
  session({
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false
  })
);

app.use(authRoutes);
app.use(chatRoutes);

app.get("/", (req, res) => {
  if (req.session.user) return res.redirect("/chat");
  res.redirect("/login");
});

/* ===== Utils ===== */
function roomFor(a, b) {
  const [x, y] = [Number(a), Number(b)].sort((m, n) => m - n);
  return `room:${x}-${y}`;
}
function groupRoom(gid) {
  return `group:${gid}`;
}
function markOnline(userId, socketId, online = true) {
  let set = socketsOfUser.get(userId);
  if (!set) { set = new Set(); socketsOfUser.set(userId, set); }
  if (online) { set.add(socketId); onlineUsers.add(userId); }
  else {
    set.delete(socketId);
    if (set.size === 0) { socketsOfUser.delete(userId); onlineUsers.delete(userId); }
  }
}
async function isBlocked(senderId, receiverId) {
  const [rows] = await pool.query(
    "SELECT 1 FROM user_blocks WHERE (user_id=? AND blocked_user_id=?) OR (user_id=? AND blocked_user_id=?) LIMIT 1",
    [receiverId, senderId, senderId, receiverId]
  );
  return rows.length > 0;
}

/* ===== Upload (multer) ===== */
import fs from "fs";
const uploadDir = path.join(__dirname, "uploads");
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir);

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, uploadDir),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const name = crypto.randomBytes(16).toString("hex") + ext;
    cb(null, name);
  }
});
const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const safe = ["image/png","image/jpeg","image/gif","image/webp","application/pdf","text/plain","application/zip"];
    if (safe.includes(file.mimetype)) cb(null, true);
    else cb(new Error("FILE_TYPE_NOT_ALLOWED"));
  }
});

// HTTP endpoint DM upload
app.post("/api/upload", upload.single("file"), async (req, res) => {
  try {
    const { fromId, toId } = req.body || {};
    if (!fromId || !toId || !req.file) return res.status(400).json({ ok: false });
    if (await isBlocked(fromId, toId)) return res.status(403).json({ ok: false, error: "BLOCKED" });

    const isImage = (req.file.mimetype || "").startsWith("image/");
    const mediaType = isImage ? "image" : "file";
    const mediaUrl = `/uploads/${req.file.filename}`;
    await pool.query(
      "INSERT INTO messages (from_user_id,to_user_id,content,media_url,media_type,status) VALUES (?,?,?,?,?,'sent')",
      [fromId, toId, "", mediaUrl, mediaType]
    );
    io.to(roomFor(fromId, toId)).emit("message", {
      from_user_id: Number(fromId),
      to_user_id: Number(toId),
      content: "",
      media_url: mediaUrl,
      media_type: mediaType,
      created_at: new Date().toISOString(),
      status: "sent"
    });
    res.json({ ok: true, mediaUrl, mediaType });
  } catch (e) {
    console.error(e); res.status(500).json({ ok: false });
  }
});

// HTTP endpoint group upload
app.post("/api/upload/group", upload.single("file"), async (req, res) => {
  try {
    const { fromId, groupId } = req.body || {};
    if (!fromId || !groupId || !req.file) return res.status(400).json({ ok: false });

    const [m] = await pool.query("SELECT 1 FROM group_members WHERE group_id=? AND user_id=? LIMIT 1", [groupId, fromId]);
    if (!m.length) return res.status(403).json({ ok: false, error: "NOT_MEMBER" });

    const isImage = (req.file.mimetype || "").startsWith("image/");
    const mediaType = isImage ? "image" : "file";
    const mediaUrl = `/uploads/${req.file.filename}`;
    await pool.query(
      "INSERT INTO group_messages (group_id,from_user_id,content,media_url,media_type) VALUES (?,?,?,?,?)",
      [groupId, fromId, "", mediaUrl, mediaType]
    );
    io.to(groupRoom(groupId)).emit("group:message", {
      group_id: Number(groupId),
      from_user_id: Number(fromId),
      content: "",
      media_url: mediaUrl,
      media_type: mediaType,
      created_at: new Date().toISOString()
    });
    res.json({ ok: true, mediaUrl, mediaType });
  } catch (e) {
    console.error(e); res.status(500).json({ ok: false });
  }
});

/* ===== Socket.IO ===== */
io.on("connection", (socket) => {
  socket.on("identify", ({ userId }) => {
    if (!userId) return;
    socket.data.userId = Number(userId);
    markOnline(socket.data.userId, socket.id, true);
  });

  socket.on("join", ({ meId, otherId }) => {
    if (!meId || !otherId) return;
    socket.join(roomFor(meId, otherId));
    const isOnline = onlineUsers.has(Number(otherId));
    io.to(socket.id).emit("presence", { userId: Number(otherId), online: isOnline });
    pool.query("UPDATE messages SET status='delivered',delivered_at=NOW() WHERE to_user_id=? AND status='sent'", [meId]);
  });

  socket.on("typing:start", ({ meId, otherId }) =>
    io.to(roomFor(meId, otherId)).emit("typing", { fromId: Number(meId), toId: Number(otherId), typing: true })
  );
  socket.on("typing:stop", ({ meId, otherId }) =>
    io.to(roomFor(meId, otherId)).emit("typing", { fromId: Number(meId), toId: Number(otherId), typing: false })
  );

  socket.on("send", async ({ fromId, toId, content }) => {
    const text = (content || "").trim();
    if (!fromId || !toId || (!text && text !== "")) return;
    if (await isBlocked(fromId, toId)) { io.to(socket.id).emit("error:blocked",{toId}); return; }
    await pool.query("INSERT INTO messages (from_user_id,to_user_id,content,status) VALUES (?,?,?,'sent')",[fromId,toId,text]);
    io.to(roomFor(fromId, toId)).emit("message",{from_user_id:Number(fromId),to_user_id:Number(toId),content:text,created_at:new Date().toISOString(),status:"sent"});
  });

  socket.on("messages:read", async ({ meId, otherId }) => {
    if (!meId || !otherId) return;
    await pool.query("UPDATE messages SET status='read',read_at=NOW() WHERE to_user_id=? AND from_user_id=? AND status IN ('sent','delivered')",[meId,otherId]);
    io.to(roomFor(meId, otherId)).emit("messages:read:ack",{readerId:Number(meId),writerId:Number(otherId)});
  });

  socket.on("group:join", async ({ groupId, userId }) => {
    const [m] = await pool.query("SELECT 1 FROM group_members WHERE group_id=? AND user_id=? LIMIT 1",[groupId,userId]);
    if (!m.length) return;
    socket.join(groupRoom(groupId));
  });

  socket.on("group:send", async ({ groupId, fromId, content }) => {
    const text = (content || "").trim();
    if (!groupId || !fromId || !text) return;
    const [m] = await pool.query("SELECT 1 FROM group_members WHERE group_id=? AND user_id=? LIMIT 1",[groupId,fromId]);
    if (!m.length) return;
    await pool.query("INSERT INTO group_messages (group_id,from_user_id,content) VALUES (?,?,?)",[groupId,fromId,text]);
    io.to(groupRoom(groupId)).emit("group:message",{group_id:Number(groupId),from_user_id:Number(fromId),content:text,created_at:new Date().toISOString()});
  });

  socket.on("disconnect", () => {
    const uid = socket.data.userId;
    if (uid) markOnline(uid, socket.id, false);
  });
});

const PORT = process.env.PORT || 3000;
httpServer.listen(PORT, () => console.log("Chat app running on :" + PORT));
