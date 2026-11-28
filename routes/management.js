const express = require("express");
const router = express.Router();
const db = require("../db");

// Ensure management tables exist even if migrate.js wasn't re-run
async function ensureTables() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS gaushala_state (
      id VARCHAR(64) PRIMARY KEY DEFAULT 'default',
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS gaushala_audit_logs (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      user_name VARCHAR(255) NOT NULL,
      user_role VARCHAR(64) NOT NULL,
      module VARCHAR(128) NOT NULL,
      action VARCHAR(255) NOT NULL,
      details TEXT,
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS gaushala_backups (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      backup_type VARCHAR(64) DEFAULT 'manual',
      snapshot JSONB NOT NULL,
      created_by VARCHAR(255),
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    );
  `);
}

router.get("/health", (req, res) => {
  res.json({ status: "ok", module: "gaushala-management", timestamp: new Date().toISOString() });
});

// Get full Gaushala management state
router.get("/state", async (req, res) => {
  try {
    await ensureTables();
    const result = await db.query("SELECT data, updated_at FROM gaushala_state WHERE id = 'default'");
    if (result.rows.length === 0) {
      return res.json({ data: null, updated_at: null });
    }
    res.json({ data: result.rows[0].data, updated_at: result.rows[0].updated_at });
  } catch (err) {
    console.error("Error fetching management state:", err.message);
    res.status(500).json({ error: "Failed to fetch management state" });
  }
});

// Save full Gaushala management state + optional audit log
router.put("/state", async (req, res) => {
  try {
    await ensureTables();
    const { data, auditEntry } = req.body;
    if (!data || typeof data !== "object") {
      return res.status(400).json({ error: "Invalid state payload" });
    }

    await db.query(
      `INSERT INTO gaushala_state (id, data, updated_at)
       VALUES ('default', $1::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [JSON.stringify(data)]
    );

    if (auditEntry) {
      await db.query(
        `INSERT INTO gaushala_audit_logs (user_name, user_role, module, action, details)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          auditEntry.user || data.currentUser?.name || "Admin",
          auditEntry.role || data.currentUser?.role || "ADMIN",
          auditEntry.module || "Management",
          auditEntry.action || "Updated",
          auditEntry.details || "",
        ]
      );
    }

    res.json({ success: true, updated_at: new Date().toISOString() });
  } catch (err) {
    console.error("Error saving management state:", err.message);
    res.status(500).json({ error: "Failed to save management state" });
  }
});

// Get audit logs
router.get("/audit", async (req, res) => {
  try {
    await ensureTables();
    const result = await db.query(
      "SELECT id, user_name, user_role, module, action, details, created_at FROM gaushala_audit_logs ORDER BY created_at DESC LIMIT 200"
    );
    res.json(result.rows);
  } catch (err) {
    console.error("Error fetching audit logs:", err.message);
    res.status(500).json({ error: "Failed to fetch audit logs" });
  }
});

// Create & store backup snapshot
router.post("/backup", async (req, res) => {
  try {
    await ensureTables();
    const { data, backupType = "manual", createdBy = "Admin" } = req.body;
    let snapshot = data;
    if (!snapshot) {
      const stateRes = await db.query("SELECT data FROM gaushala_state WHERE id = 'default'");
      snapshot = stateRes.rows[0]?.data || {};
    }

    const inserted = await db.query(
      `INSERT INTO gaushala_backups (backup_type, snapshot, created_by)
       VALUES ($1, $2::jsonb, $3)
       RETURNING id, backup_type, created_by, created_at`,
      [backupType, JSON.stringify(snapshot), createdBy]
    );

    res.json({ success: true, backup: inserted.rows[0] });
  } catch (err) {
    console.error("Error creating backup:", err.message);
    res.status(500).json({ error: "Failed to create backup" });
  }
});

module.exports = router;
