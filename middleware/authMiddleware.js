const jwt = require("jsonwebtoken");

const JWT_SECRET = process.env.JWT_SECRET || "fallback_super_secret_key_for_gau_shala";

// Lazily required so this file can be loaded before the db module is configured
let dbRef = null;
function getDb() {
  if (!dbRef) dbRef = require("../db");
  return dbRef;
}

// ── Sessions: every login gets a row; admin can see devices and log any of them out ──
let sessionsTableReady = false;
async function ensureSessionsTable() {
  if (sessionsTableReady) return;
  await getDb().query(`
    CREATE TABLE IF NOT EXISTS gaushala_sessions (
      id VARCHAR(64) PRIMARY KEY,
      user_id VARCHAR(128) NOT NULL,
      username VARCHAR(255),
      name VARCHAR(255),
      role VARCHAR(64),
      is_employee BOOLEAN DEFAULT FALSE,
      device VARCHAR(255),
      user_agent TEXT,
      ip VARCHAR(128),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
      last_seen TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
      revoked_at TIMESTAMP WITH TIME ZONE
    );
  `);
  await getDb().query("ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER DEFAULT 0").catch(() => {});
  sessionsTableReady = true;
}

// Short cache so every request doesn't hit the database
const CACHE_MS = 20 * 1000;
const sessionCache = new Map(); // sid -> { revoked, at }
const accountCache = new Map(); // key -> { info, at }
const lastSeenWritten = new Map(); // sid -> ms

function clearAuthCaches() {
  sessionCache.clear();
  accountCache.clear();
}

async function getSessionState(sid) {
  const hit = sessionCache.get(sid);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit;
  await ensureSessionsTable();
  const r = await getDb().query("SELECT revoked_at FROM gaushala_sessions WHERE id = $1", [sid]);
  const state = { exists: r.rows.length > 0, revoked: r.rows.length > 0 && Boolean(r.rows[0].revoked_at), at: Date.now() };
  sessionCache.set(sid, state);
  return state;
}

// Current state of the account behind a token: token version, active flag, modules
async function getAccountInfo(decoded) {
  const key = `${decoded.isEmployee ? "e" : "u"}:${decoded.id}`;
  const hit = accountCache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.info;
  let info = null;
  if (decoded.isEmployee) {
    const r = await getDb().query("SELECT data->'employeeAccounts' AS e FROM gaushala_state WHERE id = 'default'");
    const list = Array.isArray(r.rows[0]?.e) ? r.rows[0].e : [];
    const emp = list.find((x) => String(x.id) === String(decoded.id));
    info = emp
      ? {
          exists: true,
          active: emp.active !== false,
          tokenVersion: Number(emp.tokenVersion) || 0,
          modules: Array.isArray(emp.modules) ? emp.modules : null,
          role: (emp.role || "STAFF").toUpperCase(),
        }
      : { exists: false };
  } else {
    await ensureSessionsTable();
    const r = await getDb().query("SELECT token_version FROM users WHERE id::text = $1::text", [String(decoded.id)]);
    info = r.rows.length ? { exists: true, active: true, tokenVersion: Number(r.rows[0].token_version) || 0, modules: null, role: "ADMIN" } : { exists: false };
  }
  accountCache.set(key, { info, at: Date.now() });
  return info;
}

const authenticate = async (req, res, next) => {
  const authHeader = req.headers.authorization;
  let token = null;

  if (authHeader && authHeader.startsWith("Bearer ")) {
    token = authHeader.split(" ")[1];
  } else if (req.query && typeof req.query.token === "string" && req.query.token) {
    token = req.query.token;
  }

  if (!token) {
    return res.status(401).json({ error: "Unauthorized: Token missing" });
  }

  let decoded;
  try {
    decoded = jwt.verify(token, JWT_SECRET);
  } catch (err) {
    return res.status(401).json({ error: "Unauthorized: Invalid token" });
  }

  try {
    const info = await getAccountInfo(decoded);
    if (info && info.exists) {
      if (!info.active) {
        return res.status(401).json({ error: "यह लॉगिन ID Admin द्वारा ब्लॉक की गई है।", blocked: true });
      }
      // Password changed / logged out everywhere → older tokens stop working
      if ((Number(decoded.tv) || 0) !== info.tokenVersion) {
        return res.status(401).json({ error: "पासवर्ड बदल गया है, कृपया दोबारा लॉगिन करें।", expired: true });
      }
      if (info.role && decoded.isEmployee) decoded.role = info.role;
      decoded.modules = info.modules;
    }
    if (decoded.sid) {
      const st = await getSessionState(decoded.sid);
      if (st.revoked) {
        return res.status(401).json({ error: "यह डिवाइस लॉगआउट कर दिया गया है।", revoked: true });
      }
      const last = lastSeenWritten.get(decoded.sid) || 0;
      if (st.exists && Date.now() - last > 60 * 1000) {
        lastSeenWritten.set(decoded.sid, Date.now());
        getDb()
          .query("UPDATE gaushala_sessions SET last_seen = NOW(), ip = COALESCE($2, ip) WHERE id = $1", [decoded.sid, clientIp(req)])
          .catch(() => {});
      }
    }
  } catch (err) {
    // Database hiccup: fall back to the signed token so the app keeps working
    console.error("Auth state check failed:", err.message);
  }

  req.user = decoded;
  next();
};

function clientIp(req) {
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd) return fwd.split(",")[0].trim().slice(0, 120);
  return (req.socket?.remoteAddress || "").slice(0, 120) || null;
}

// Human readable device name from the user agent
function deviceFromUA(ua = "") {
  const s = String(ua);
  let os = "Unknown";
  if (/Android/i.test(s)) {
    const m = s.match(/Android [\d.]+;\s*([^;)]+)/i);
    os = `Android${m ? ` (${m[1].trim()})` : ""}`;
  } else if (/iPhone/i.test(s)) os = "iPhone";
  else if (/iPad/i.test(s)) os = "iPad";
  else if (/Windows/i.test(s)) os = "Windows PC";
  else if (/Macintosh|Mac OS X/i.test(s)) os = "Mac";
  else if (/Linux/i.test(s)) os = "Linux";
  let browser = "Browser";
  if (/Edg\//i.test(s)) browser = "Edge";
  else if (/OPR\//i.test(s)) browser = "Opera";
  else if (/Chrome\//i.test(s)) browser = "Chrome";
  else if (/Firefox\//i.test(s)) browser = "Firefox";
  else if (/Safari\//i.test(s)) browser = "Safari";
  return `${os} • ${browser}`;
}

// Modules every role gets when the admin has not ticked anything for the employee
const ROLE_DEFAULT_MODULES = {
  DOCTOR: ["dashboard", "gaumata", "hospital", "ambulance", "stock"],
  ACCOUNTANT: ["dashboard", "donors", "staff", "accounts", "assets", "works", "reports"],
  STAFF: ["dashboard", "gaumata", "ambulance"],
};

function hasModule(user, moduleKey) {
  if (!user) return false;
  if ((user.role || "").toUpperCase() === "ADMIN") return true;
  const list = Array.isArray(user.modules) ? user.modules : ROLE_DEFAULT_MODULES[(user.role || "").toUpperCase()] || [];
  return list.includes(moduleKey);
}

const requireModule = (moduleKey) => (req, res, next) => {
  if (hasModule(req.user, moduleKey)) return next();
  return res.status(403).json({ error: "इस सेक्शन की अनुमति Admin ने नहीं दी है।" });
};

module.exports = authenticate;
module.exports.authenticate = authenticate;
module.exports.JWT_SECRET = JWT_SECRET;
module.exports.ensureSessionsTable = ensureSessionsTable;
module.exports.clearAuthCaches = clearAuthCaches;
module.exports.deviceFromUA = deviceFromUA;
module.exports.clientIp = clientIp;
module.exports.requireModule = requireModule;
module.exports.hasModule = hasModule;
