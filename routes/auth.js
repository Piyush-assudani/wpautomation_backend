const express = require("express");
const router = express.Router();
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");
const { authenticate, JWT_SECRET } = require("../middleware/authMiddleware");
const db = require("../db");

const BCRYPT_REGEX = /^\$2[aby]\$\d{2}\$/;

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

module.exports = router;
