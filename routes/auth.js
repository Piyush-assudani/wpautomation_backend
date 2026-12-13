const express = require("express");
const router = express.Router();
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const nodemailer = require("nodemailer");
const { authenticate, JWT_SECRET } = require("../middleware/authMiddleware");
const { sendTextMessage } = require("../services/metaApi");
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
        const token = jwt.sign(
          { id: user.id, username: user.username, name: user.username, role },
          JWT_SECRET,
          { expiresIn: "10y" }
        );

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
          const token = jwt.sign(
            {
              id: emp.id,
              username: emp.username,
              name: emp.name || emp.username,
              role: empRole,
              isEmployee: true,
            },
            JWT_SECRET,
            { expiresIn: "10y" }
          );

          return res.json({
            message: "Login successful",
            token,
            user: {
              id: emp.id,
              username: emp.username,
              name: emp.name || emp.username,
              role: empRole,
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

    if (user.password !== undefined) {
      await db.query(
        "UPDATE users SET username = $1, password = $2 WHERE id = $3",
        [String(newUsername).trim(), newHashedPassword, user.id]
      );
    } else {
      await db.query(
        "UPDATE users SET username = $1, password_hash = $2 WHERE id = $3",
        [String(newUsername).trim(), newHashedPassword, user.id]
      );
    }

    res.json({ message: "Profile updated successfully." });
  } catch (error) {
    console.error("Profile update error:", error);
    if (error.code === "23505") {
      return res.status(400).json({ error: "Username already exists." });
    }
    res.status(500).json({ error: "Internal server error" });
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
    const waRes = await sendTextMessage(
      waPhone,
      `🙏 जय गौ माता\nमाँ आईनाथ गौ सेवा समिति, बालोतरा\n\nआपका डैशबोर्ड लॉगिन OTP है: *${otp}*\nयह OTP 10 मिनट के लिए मान्य है।`
    );
    if (!waRes.success) {
      otpStore.delete(key);
      return res.status(502).json({ error: waRes.error || "WhatsApp पर OTP भेजने में त्रुटि।" });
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
  const token = jwt.sign(
    {
      id: acc.id,
      username: acc.username,
      name: acc.name,
      role: acc.role,
      isEmployee: acc.isEmployee,
    },
    JWT_SECRET,
    { expiresIn: "10y" }
  );

  return res.json({
    message: "Login successful",
    token,
    user: {
      id: acc.id,
      username: acc.username,
      name: acc.name,
      role: acc.role,
    },
  });
});

module.exports = router;
