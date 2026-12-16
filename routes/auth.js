const express = require("express");
const router = express.Router();
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const nodemailer = require("nodemailer");
const {
  authenticate,
  JWT_SECRET,
  ensureSessionsTable,
  clearAuthCaches,
  deviceFromUA,
  clientIp,
} = require("../middleware/authMiddleware");
const { sendTextMessage, sendTemplateMessage } = require("../services/metaApi");
const db = require("../db");

const BCRYPT_REGEX = /^\$2[aby]\$\d{2}\$/;
const otpStore = new Map();
let userContactColsEnsured = false;

async function ensureUserContactColumns() {
  if (userContactColsEnsured) return;
  try {
    await db.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS email VARCHAR(255)");
    await db.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS phone VARCHAR(25)");
    userContactColsEnsured = true;
  } catch (err) {
    console.error("Failed to ensure user email/phone columns:", err.message);
  }
}

function normalizePhone10(val) {
  const digits = String(val || "").replace(/\D/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
}

function isBcryptHash(val) {
  return typeof val === "string" && BCRYPT_REGEX.test(val);
}

async function verifyPassword(plain, stored) {
  if (!plain || !stored) return false;
  if (isBcryptHash(stored)) {
    return bcrypt.compare(plain, stored);
  }
  return plain === stored;
}

// Every login gets its own session row (device, IP, last seen) and the token carries
// the session id + the account's token version, so the admin can log devices out and a
// password change logs out every old login.
async function issueToken(req, account) {
  await ensureSessionsTable();
  const sid = crypto.randomUUID();
  const ua = String(req.headers["user-agent"] || "").slice(0, 500);
  const deviceName = String(req.body?.deviceName || "").trim().slice(0, 120);
  await db.query(
    `INSERT INTO gaushala_sessions (id, user_id, username, name, role, is_employee, device, user_agent, ip)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      sid,
      String(account.id),
      account.username || "",
      account.name || account.username || "",
      account.role || "",
      Boolean(account.isEmployee),
      deviceName || deviceFromUA(ua),
      ua,
      clientIp(req),
    ]
  );
  const payload = {
    id: account.id,
    username: account.username,
    name: account.name || account.username,
    role: account.role,
    sid,
    tv: Number(account.tokenVersion) || 0,
  };
  if (account.isEmployee) payload.isEmployee = true;
  return jwt.sign(payload, JWT_SECRET, { expiresIn: "10y" });
}

async function getUserTokenVersion(userId) {
  await ensureSessionsTable();
  const r = await db.query("SELECT token_version FROM users WHERE id::text = $1::text", [String(userId)]);
  return Number(r.rows[0]?.token_version) || 0;
}

async function getEmployeeRecord(empId) {
  const r = await db.query("SELECT data->'employeeAccounts' AS e FROM gaushala_state WHERE id = 'default'");
  const list = Array.isArray(r.rows[0]?.e) ? r.rows[0].e : [];
  return list.find((x) => String(x.id) === String(empId)) || null;
}

router.post("/login", async (req, res) => {
  const { username, password } = req.body || {};

  if (!username || !password) {
    return res.status(400).json({ error: "Username and password are required" });
  }

  const trimmedUsername = String(username).trim();

  try {
    // 1. Check main users table (Admin / system users)
    const result = await db.query(
      "SELECT * FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1",
      [trimmedUsername]
    );

    if (result.rows.length > 0) {
      const user = result.rows[0];
      const storedHash = user.password || user.password_hash;
      const valid = await verifyPassword(password, storedHash);

      if (valid) {
        // Seamlessly migrate legacy plain-text password to bcrypt hash without data loss
        if (!isBcryptHash(storedHash)) {
          const hashed = await bcrypt.hash(password, 10);
          if (user.password !== undefined) {
            await db.query("UPDATE users SET password = $1 WHERE id = $2", [hashed, user.id]);
          } else {
            await db.query("UPDATE users SET password_hash = $1 WHERE id = $2", [hashed, user.id]);
          }
        }

        const role = (user.role || "ADMIN").toUpperCase();
        const token = await issueToken(req, {
          id: user.id,
          username: user.username,
          name: user.username,
          role,
          tokenVersion: await getUserTokenVersion(user.id),
        });

        return res.json({
          message: "Login successful",
          token,
          user: { id: user.id, username: user.username, name: user.username, role },
        });
      }
    }

    // 2. Check employee accounts stored in gaushala_state on the server
    const stateResult = await db.query(
      "SELECT data FROM gaushala_state WHERE id = 'default' LIMIT 1"
    );

    if (stateResult.rows.length > 0 && stateResult.rows[0].data) {
      const stateData = stateResult.rows[0].data;
      const employees = Array.isArray(stateData.employeeAccounts) ? stateData.employeeAccounts : [];
      const empIndex = employees.findIndex(
        (a) => a.username && a.username.trim().toLowerCase() === trimmedUsername.toLowerCase()
      );

      if (empIndex !== -1) {
        const emp = employees[empIndex];
        const storedEmpSecret = emp.passwordHash || emp.password;
        const validEmp = await verifyPassword(password, storedEmpSecret);

        if (validEmp) {
          if (!emp.active) {
            return res.status(403).json({
              error: "यह कर्मचारी लॉगिन ID Admin द्वारा ब्लॉक की गई है।",
            });
          }

          // Seamlessly migrate legacy plain-text employee password to bcrypt hash
          if (!emp.passwordHash || emp.password) {
            const hashed = isBcryptHash(storedEmpSecret)
              ? storedEmpSecret
              : await bcrypt.hash(password, 10);
            const updatedEmp = { ...emp, passwordHash: hashed };
            delete updatedEmp.password;
            const nextEmployees = [...employees];
            nextEmployees[empIndex] = updatedEmp;
            await db.query(
              "UPDATE gaushala_state SET data = $1::jsonb, updated_at = NOW() WHERE id = 'default'",
              [JSON.stringify({ ...stateData, employeeAccounts: nextEmployees })]
            );
          }

          const empRole = (emp.role || "STAFF").toUpperCase();
          const token = await issueToken(req, {
            id: emp.id,
            username: emp.username,
            name: emp.name || emp.username,
            role: empRole,
            isEmployee: true,
            tokenVersion: Number(emp.tokenVersion) || 0,
          });

          return res.json({
            message: "Login successful",
            token,
            user: {
              id: emp.id,
              username: emp.username,
              name: emp.name || emp.username,
              role: empRole,
              modules: Array.isArray(emp.modules) ? emp.modules : null,
            },
          });
        }
      }
    }

    return res.status(401).json({ error: "Invalid username or password" });
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
});

router.put("/profile", authenticate, async (req, res) => {
  const { currentUsername, currentPassword, newUsername, newPassword } = req.body || {};

  if (!currentUsername || !currentPassword || !newUsername || !newPassword) {
    return res.status(400).json({ error: "All fields are required." });
  }

  try {
    const checkResult = await db.query(
      "SELECT * FROM users WHERE LOWER(username) = LOWER($1) LIMIT 1",
      [String(currentUsername).trim()]
    );

    if (checkResult.rows.length === 0) {
      return res.status(401).json({ error: "Current credentials do not match." });
    }

    const user = checkResult.rows[0];
    const storedHash = user.password || user.password_hash;
    const valid = await verifyPassword(currentPassword, storedHash);

    if (!valid) {
      return res.status(401).json({ error: "Current credentials do not match." });
    }

    const newHashedPassword = await bcrypt.hash(newPassword, 10);
    await ensureSessionsTable();

    if (user.password !== undefined) {
      await db.query(
        "UPDATE users SET username = $1, password = $2, token_version = COALESCE(token_version, 0) + 1 WHERE id = $3",
        [String(newUsername).trim(), newHashedPassword, user.id]
      );
    } else {
      await db.query(
        "UPDATE users SET username = $1, password_hash = $2, token_version = COALESCE(token_version, 0) + 1 WHERE id = $3",
        [String(newUsername).trim(), newHashedPassword, user.id]
      );
    }

    // Password changed: every old login (all devices) is logged out; this device gets a new token
    await db.query(
      "UPDATE gaushala_sessions SET revoked_at = NOW() WHERE user_id = $1 AND is_employee = FALSE AND revoked_at IS NULL",
      [String(user.id)]
    );
    clearAuthCaches();
    const role = (user.role || "ADMIN").toUpperCase();
    const token = await issueToken(req, {
      id: user.id,
      username: String(newUsername).trim(),
      name: String(newUsername).trim(),
      role,
      tokenVersion: await getUserTokenVersion(user.id),
    });
    return res.json({
      message: "Profile updated successfully. सभी पुराने डिवाइस से लॉगआउट कर दिया गया है।",
      token,
      user: { id: user.id, username: String(newUsername).trim(), name: String(newUsername).trim(), role },
    });
  } catch (error) {
    console.error("Profile update error:", error);
    if (error.code === "23505") {
      return res.status(400).json({ error: "Username already exists." });
    }
    res.status(500).json({ error: "Internal server error" });
  }
});

// Current user's saved email / phone (shown in Settings so it is clear what to enter at login)
router.get("/contact-info", authenticate, async (req, res) => {
  try {
    await ensureUserContactColumns();
    if (req.user?.isEmployee) {
      const emp = await getEmployeeRecord(req.user.id);
      return res.json({ email: emp?.email || "", phone: emp?.mobile || "", isEmployee: true });
    }
    const r = await db.query("SELECT email, phone FROM users WHERE id::text = $1::text", [String(req.user.id)]);
    res.json({ email: r.rows[0]?.email || "", phone: r.rows[0]?.phone || "", isEmployee: false });
  } catch (err) {
    console.error("Contact info read error:", err);
    res.status(500).json({ error: "Failed to read contact info" });
  }
});

// Update current user's email / phone for OTP login
router.put("/contact-info", authenticate, async (req, res) => {
  const { email, phone } = req.body || {};
  try {
    await ensureUserContactColumns();
    if (!req.user?.isEmployee) {
      await db.query(
        "UPDATE users SET email = COALESCE($1, email), phone = COALESCE($2, phone) WHERE id = $3",
        [email ? String(email).trim().toLowerCase() : null, phone ? String(phone).trim() : null, req.user.id]
      );
    }
    res.json({ message: "Contact info updated" });
  } catch (err) {
    console.error("Contact info update error:", err);
    res.status(500).json({ error: "Failed to update contact info" });
  }
});

async function findAccountByTarget(channel, target) {
  await ensureUserContactColumns();
  const cleanTarget = String(target || "").trim();

  if (channel === "email") {
    const emailLower = cleanTarget.toLowerCase();
    const userRes = await db.query(
      "SELECT * FROM users WHERE LOWER(email) = $1 LIMIT 1",
      [emailLower]
    );
    if (userRes.rows.length > 0) {
      const u = userRes.rows[0];
      return {
        id: u.id,
        username: u.username,
        name: u.username,
        role: (u.role || "ADMIN").toUpperCase(),
        isEmployee: false,
      };
    }

    // Fallback to ADMIN_EMAIL env var if configured
    if (process.env.ADMIN_EMAIL && process.env.ADMIN_EMAIL.trim().toLowerCase() === emailLower) {
      const adminRes = await db.query("SELECT * FROM users ORDER BY created_at ASC LIMIT 1");
      if (adminRes.rows.length > 0) {
        const u = adminRes.rows[0];
        return {
          id: u.id,
          username: u.username,
          name: u.username,
          role: (u.role || "ADMIN").toUpperCase(),
          isEmployee: false,
        };
      }
    }
  } else if (channel === "whatsapp") {
    const phone10 = normalizePhone10(cleanTarget);
    if (phone10.length >= 10) {
      const userRes = await db.query(
        "SELECT * FROM users WHERE RIGHT(REGEXP_REPLACE(COALESCE(phone,''), '\\D', '', 'g'), 10) = $1 LIMIT 1",
        [phone10]
      );
      if (userRes.rows.length > 0) {
        const u = userRes.rows[0];
        return {
          id: u.id,
          username: u.username,
          name: u.username,
          role: (u.role || "ADMIN").toUpperCase(),
          isEmployee: false,
        };
      }
    }
  }

  // Check employee accounts in gaushala_state
  const stateRes = await db.query("SELECT data FROM gaushala_state WHERE id = 'default' LIMIT 1");
  const employees = Array.isArray(stateRes.rows[0]?.data?.employeeAccounts)
    ? stateRes.rows[0].data.employeeAccounts
    : [];

  const emp = employees.find((a) => {
    if (channel === "email") {
      return a.email && a.email.trim().toLowerCase() === cleanTarget.toLowerCase();
    }
    return a.mobile && normalizePhone10(a.mobile) === normalizePhone10(cleanTarget);
  });

  if (!emp) return null;
  if (!emp.active) return { blocked: true };

  return {
    id: emp.id,
    username: emp.username,
    name: emp.name || emp.username,
    role: (emp.role || "STAFF").toUpperCase(),
    isEmployee: true,
  };
}

// Send OTP via Email or WhatsApp
router.post("/send-otp", async (req, res) => {
  const { channel = "email", target } = req.body || {};
  if (!target || !["email", "whatsapp"].includes(channel)) {
    return res.status(400).json({ error: "Valid email or WhatsApp number is required." });
  }

  try {
    const account = await findAccountByTarget(channel, target);
    if (!account) {
      return res.status(404).json({
        error:
          channel === "email"
            ? "यह Email ID किसी सक्रिय Admin या कर्मचारी खाते से जुड़ी नहीं है।"
            : "यह WhatsApp नम्बर किसी सक्रिय Admin या कर्मचारी खाते से जुड़ा नहीं है।",
      });
    }
    if (account.blocked) {
      return res.status(403).json({ error: "यह कर्मचारी लॉगिन ID Admin द्वारा ब्लॉक की गई है।" });
    }

    const otp = String(crypto.randomInt(100000, 999999));
    const otpHash = await bcrypt.hash(otp, 8);
    const key = `${channel}:${String(target).trim().toLowerCase()}`;
    otpStore.set(key, {
      otpHash,
      expiresAt: Date.now() + 10 * 60 * 1000,
      attempts: 0,
      account,
    });

    if (channel === "email") {
      if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) {
        otpStore.delete(key);
        return res.status(503).json({
          error: "Email OTP के लिए सर्वर पर SMTP (SMTP_HOST, SMTP_USER, SMTP_PASS) सेट नहीं है।",
        });
      }
      const transporter = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 587),
        secure: Number(process.env.SMTP_PORT) === 465,
        auth: {
          user: process.env.SMTP_USER,
          pass: process.env.SMTP_PASS,
        },
      });
      await transporter.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to: String(target).trim(),
        subject: "माँ आईनाथ गौ सेवा समिति — लॉगिन OTP",
        text: `जय गौ माता!\n\nआपका डैशबोर्ड लॉगिन OTP है: ${otp}\nयह OTP 10 मिनट के लिए मान्य है। कृपया इसे किसी के साथ साझा न करें।`,
      });
      return res.json({ message: "OTP आपके Email ID पर भेज दिया गया है।" });
    }

    // WhatsApp channel
    const digits = String(target).replace(/\D/g, "");
    const waPhone = digits.length === 10 ? `91${digits}` : digits;
    // A free-form text only reaches numbers that messaged us in the last 24 hours, so an
    // approved "authentication" template (WA_OTP_TEMPLATE) is used when configured.
    let waRes;
    if (process.env.WA_OTP_TEMPLATE) {
      waRes = await sendTemplateMessage(waPhone, process.env.WA_OTP_TEMPLATE, process.env.WA_OTP_TEMPLATE_LANG || "en", [
        { type: "body", parameters: [{ type: "text", text: otp }] },
        { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: otp }] },
      ]);
      if (!waRes.success) {
        // Some authentication templates have no copy-code button
        waRes = await sendTemplateMessage(waPhone, process.env.WA_OTP_TEMPLATE, process.env.WA_OTP_TEMPLATE_LANG || "en", [
          { type: "body", parameters: [{ type: "text", text: otp }] },
        ]);
      }
    }
    if (!waRes || !waRes.success) {
      waRes = await sendTextMessage(
        waPhone,
        `🙏 जय गौ माता\nमाँ आईनाथ गौ सेवा समिति, बालोतरा\n\nआपका डैशबोर्ड लॉगिन OTP है: *${otp}*\nयह OTP 10 मिनट के लिए मान्य है।`
      );
    }
    if (!waRes.success) {
      otpStore.delete(key);
      return res.status(502).json({
        error:
          "WhatsApp पर OTP नहीं जा सका। (WhatsApp नियम: बिना Approved OTP Template के मैसेज केवल उन्हीं नंबरों पर जाता है जिन्होंने पिछले 24 घंटे में गौशाला के नंबर पर मैसेज किया हो — पहले गौशाला के WhatsApp नंबर पर 'Hi' भेजकर फिर OTP मांगें, या Email / पासवर्ड से लॉगिन करें।)",
      });
    }
    return res.json({ message: "OTP आपके WhatsApp नम्बर पर भेज दिया गया है।" });
  } catch (err) {
    console.error("Send OTP error:", err);
    res.status(500).json({ error: "OTP भेजने में त्रुटि हुई।" });
  }
});

// Verify Email / WhatsApp OTP and issue JWT
router.post("/verify-otp", async (req, res) => {
  const { channel = "email", target, otp } = req.body || {};
  if (!target || !otp) {
    return res.status(400).json({ error: "Email/Phone and OTP are required." });
  }

  const key = `${channel}:${String(target).trim().toLowerCase()}`;
  const record = otpStore.get(key);
  if (!record) {
    return res.status(401).json({ error: "OTP अमान्य या समाप्त हो गया है। कृपया पुनः OTP भेजें।" });
  }
  if (Date.now() > record.expiresAt) {
    otpStore.delete(key);
    return res.status(401).json({ error: "OTP की समय सीमा समाप्त हो गई है। कृपया नया OTP भेजें।" });
  }
  record.attempts += 1;
  if (record.attempts > 5) {
    otpStore.delete(key);
    return res.status(429).json({ error: "अधिक गलत प्रयास। कृपया नया OTP भेजें।" });
  }

  const match = await bcrypt.compare(String(otp).trim(), record.otpHash);
  if (!match) {
    return res.status(401).json({ error: "गलत OTP। कृपया सही OTP दर्ज करें।" });
  }

  otpStore.delete(key);
  const acc = record.account;
  let tokenVersion = 0;
  if (acc.isEmployee) {
    const emp = await getEmployeeRecord(acc.id);
    if (!emp || emp.active === false) {
      return res.status(403).json({ error: "यह कर्मचारी लॉगिन ID Admin द्वारा ब्लॉक की गई है।" });
    }
    tokenVersion = Number(emp.tokenVersion) || 0;
    acc.modules = Array.isArray(emp.modules) ? emp.modules : null;
  } else {
    tokenVersion = await getUserTokenVersion(acc.id);
  }
  const token = await issueToken(req, { ...acc, tokenVersion });

  return res.json({
    message: "Login successful",
    token,
    user: {
      id: acc.id,
      username: acc.username,
      name: acc.name,
      role: acc.role,
      modules: acc.modules || null,
    },
  });
});

// ── Login sessions (devices) ──
router.get("/sessions", authenticate, async (req, res) => {
  try {
    await ensureSessionsTable();
    const isAdmin = (req.user?.role || "").toUpperCase() === "ADMIN";
    const params = [];
    let where = "revoked_at IS NULL AND last_seen > NOW() - INTERVAL '120 days'";
    if (!isAdmin) {
      params.push(String(req.user.id));
      where += ` AND user_id = $${params.length}`;
    }
    const r = await db.query(
      `SELECT id, user_id, username, name, role, is_employee, device, ip, created_at, last_seen
       FROM gaushala_sessions WHERE ${where} ORDER BY last_seen DESC LIMIT 300`,
      params
    );
    res.json(r.rows.map((row) => ({ ...row, current: row.id === req.user.sid })));
  } catch (err) {
    console.error("Sessions list error:", err);
    res.status(500).json({ error: "Failed to list sessions" });
  }
});

router.post("/sessions/:id/revoke", authenticate, async (req, res) => {
  try {
    await ensureSessionsTable();
    const isAdmin = (req.user?.role || "").toUpperCase() === "ADMIN";
    const r = await db.query("SELECT user_id FROM gaushala_sessions WHERE id = $1", [req.params.id]);
    if (r.rows.length === 0) return res.status(404).json({ error: "Session not found" });
    if (!isAdmin && String(r.rows[0].user_id) !== String(req.user.id)) {
      return res.status(403).json({ error: "Not allowed" });
    }
    await db.query("UPDATE gaushala_sessions SET revoked_at = NOW() WHERE id = $1", [req.params.id]);
    clearAuthCaches();
    res.json({ success: true });
  } catch (err) {
    console.error("Session revoke error:", err);
    res.status(500).json({ error: "Failed to revoke session" });
  }
});

// Log out every device of one account (admin), e.g. after blocking or a password reset
router.post("/sessions/revoke-user", authenticate, async (req, res) => {
  try {
    if ((req.user?.role || "").toUpperCase() !== "ADMIN") return res.status(403).json({ error: "Only admin" });
    await ensureSessionsTable();
    const { userId } = req.body || {};
    if (!userId) return res.status(400).json({ error: "userId required" });
    await db.query("UPDATE gaushala_sessions SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL", [String(userId)]);
    clearAuthCaches();
    res.json({ success: true });
  } catch (err) {
    console.error("Revoke user sessions error:", err);
    res.status(500).json({ error: "Failed to revoke sessions" });
  }
});

router.post("/logout", authenticate, async (req, res) => {
  try {
    if (req.user?.sid) {
      await ensureSessionsTable();
      await db.query("UPDATE gaushala_sessions SET revoked_at = NOW() WHERE id = $1", [req.user.sid]);
      clearAuthCaches();
    }
    res.json({ success: true });
  } catch (err) {
    res.json({ success: true });
  }
});

module.exports = router;
