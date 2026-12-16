const express = require("express");
const router = express.Router();
const bcrypt = require("bcryptjs");
const db = require("../db");
const { mergeManagementState } = require("../services/stateMerge");
const { clearAuthCaches, ensureSessionsTable } = require("../middleware/authMiddleware");

const BCRYPT_REGEX = /^\$2[aby]\$\d{2}\$/;

// Ensure management tables exist even if migrate.js wasn't re-run
async function ensureTables() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS gaushala_state (
      id VARCHAR(64) PRIMARY KEY DEFAULT 'default',
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS gaushala_photos (
      id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
      data TEXT NOT NULL,
      mime_type VARCHAR(100) DEFAULT 'image/jpeg',
      created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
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

function sanitizeStateForClient(data) {
  if (!data || typeof data !== "object") return data;
  const employees = Array.isArray(data.employeeAccounts)
    ? data.employeeAccounts.map((emp) => {
        // Pass every field through (modules, staffId, tokenVersion, _ts ...) except secrets
        const { password, passwordHash, ...rest } = emp || {};
        return {
          ...rest,
          email: emp.email || "",
          mobile: emp.mobile || "",
          hasPassword: Boolean(passwordHash || password),
        };
      })
    : [];
  return { ...data, employeeAccounts: employees };
}

async function extractAndStoreInlinePhotos(node) {
  let changed = false;

  async function walk(value) {
    if (typeof value === "string" && value.startsWith("data:image/") && value.length > 200) {
      const mimeMatch = value.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,/);
      const mimeType = mimeMatch ? mimeMatch[1] : "image/jpeg";
      const inserted = await db.query(
        "INSERT INTO gaushala_photos (data, mime_type) VALUES ($1, $2) RETURNING id",
        [value, mimeType]
      );
      changed = true;
      return `/api/management/photos/${inserted.rows[0].id}`;
    }
    if (Array.isArray(value)) {
      const out = [];
      for (const item of value) {
        out.push(await walk(item));
      }
      return out;
    }
    if (value && typeof value === "object") {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] = await walk(v);
      }
      return out;
    }
    return value;
  }

  const transformed = await walk(node);
  return { data: transformed, changed };
}

async function mergeEmployeePasswords(incomingEmployees, existingEmployees, requesterRole) {
  const existingList = Array.isArray(existingEmployees) ? existingEmployees : [];
  if (requesterRole !== "ADMIN") {
    return existingList;
  }
  const incomingList = Array.isArray(incomingEmployees) ? incomingEmployees : [];
  const existingById = new Map(existingList.map((e) => [e.id, e]));
  const result = [];

  for (const emp of incomingList) {
    const prev = existingById.get(emp.id);
    const cleaned = { ...emp };
    delete cleaned.hasPassword;

    // Token version is server-owned: the client copy never changes it
    cleaned.tokenVersion = Number(prev?.tokenVersion) || 0;
    if (typeof emp.password === "string" && emp.password.length > 0) {
      cleaned.passwordHash = BCRYPT_REGEX.test(emp.password)
        ? emp.password
        : await bcrypt.hash(emp.password, 10);
      delete cleaned.password;
      // New password → every old login of this employee stops working
      if (prev) {
        cleaned.tokenVersion = (Number(prev.tokenVersion) || 0) + 1;
        try {
          await ensureSessionsTable();
          await db.query(
            "UPDATE gaushala_sessions SET revoked_at = NOW() WHERE user_id = $1 AND is_employee = TRUE AND revoked_at IS NULL",
            [String(emp.id)]
          );
        } catch (e) {
          console.error("Could not revoke employee sessions:", e.message);
        }
      }
    } else if (prev?.passwordHash) {
      cleaned.passwordHash = prev.passwordHash;
      delete cleaned.password;
    } else if (prev?.password) {
      cleaned.passwordHash = BCRYPT_REGEX.test(prev.password)
        ? prev.password
        : await bcrypt.hash(prev.password, 10);
      delete cleaned.password;
    }
    result.push(cleaned);
  }
  return result;
}

// Keep a rolling automatic snapshot of the state before it is overwritten, so any
// mistake can always be rolled back (at most one auto snapshot every 3 hours).
async function autoBackupIfDue(existingData, createdBy) {
  try {
    if (!existingData || typeof existingData !== "object" || Object.keys(existingData).length === 0) return;
    const last = await db.query(
      "SELECT created_at FROM gaushala_backups WHERE backup_type = 'auto' ORDER BY created_at DESC LIMIT 1"
    );
    const lastAt = last.rows[0]?.created_at ? new Date(last.rows[0].created_at).getTime() : 0;
    if (Date.now() - lastAt < 3 * 60 * 60 * 1000) return;
    await db.query(
      "INSERT INTO gaushala_backups (backup_type, snapshot, created_by) VALUES ('auto', $1::jsonb, $2)",
      [JSON.stringify(existingData), createdBy || "system"]
    );
    // Auto snapshots older than 60 days are pruned (manual backups are never pruned)
    await db.query(
      "DELETE FROM gaushala_backups WHERE backup_type = 'auto' AND created_at < NOW() - INTERVAL '60 days'"
    );
  } catch (err) {
    console.error("Auto backup failed:", err.message);
  }
}

function countRecords(data) {
  const out = {};
  if (!data || typeof data !== "object") return out;
  for (const [k, v] of Object.entries(data)) {
    if (Array.isArray(v) && k !== "auditLogs" && k !== "deletedRecords") out[k] = v.length;
  }
  return out;
}

router.get("/health", (req, res) => {
  res.json({ status: "ok", module: "gaushala-management", timestamp: new Date().toISOString() });
});

// Upload a single management photo separately so gaushala_state stays small
router.post("/photos", async (req, res) => {
  try {
    await ensureTables();
    const { dataUrl } = req.body || {};
    if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/")) {
      return res.status(400).json({ error: "Invalid image data" });
    }
    const mimeMatch = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,/);
    const mimeType = mimeMatch ? mimeMatch[1] : "image/jpeg";

    const inserted = await db.query(
      "INSERT INTO gaushala_photos (data, mime_type) VALUES ($1, $2) RETURNING id",
      [dataUrl, mimeType]
    );
    const id = inserted.rows[0].id;
    res.status(201).json({ id, url: `/api/management/photos/${id}` });
  } catch (err) {
    console.error("Error uploading management photo:", err.message);
    res.status(500).json({ error: "Failed to upload photo" });
  }
});

// Serve a stored management photo
router.get("/photos/:id", async (req, res) => {
  try {
    await ensureTables();
    const { id } = req.params;
    const result = await db.query(
      "SELECT data, mime_type FROM gaushala_photos WHERE id = $1 LIMIT 1",
      [id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Photo not found" });
    }
    const { data, mime_type } = result.rows[0];
    const base64Part = data.includes(",") ? data.split(",")[1] : data;
    const buffer = Buffer.from(base64Part, "base64");
    res.setHeader("Content-Type", mime_type || "image/jpeg");
    res.setHeader("Cache-Control", "private, max-age=31536000");
    res.send(buffer);
  } catch (err) {
    console.error("Error serving management photo:", err.message);
    res.status(500).json({ error: "Failed to load photo" });
  }
});

// Get full Gaushala management state
router.get("/state", async (req, res) => {
  try {
    await ensureTables();
    const result = await db.query("SELECT data, updated_at FROM gaushala_state WHERE id = 'default'");
    if (result.rows.length === 0) {
      return res.json({ data: null, updated_at: null });
    }

    let stateData = result.rows[0].data;
    // Automatically migrate any legacy inline base64 photos out of gaushala_state
    const extracted = await extractAndStoreInlinePhotos(stateData);
    if (extracted.changed) {
      stateData = extracted.data;
      await db.query(
        "UPDATE gaushala_state SET data = $1::jsonb, updated_at = NOW() WHERE id = 'default'",
        [JSON.stringify(stateData)]
      );
    }

    res.json({ data: sanitizeStateForClient(stateData), updated_at: result.rows[0].updated_at });
  } catch (err) {
    console.error("Error fetching management state:", err.message);
    res.status(500).json({ error: "Failed to fetch management state" });
  }
});

// Save full Gaushala management state + optional audit log
router.put("/state", async (req, res) => {
  try {
    await ensureTables();
    const { data, auditEntry, reset } = req.body;
    if (!data || typeof data !== "object") {
      return res.status(400).json({ error: "Invalid state payload" });
    }

    const existingRes = await db.query("SELECT data FROM gaushala_state WHERE id = 'default'");
    const existingData = existingRes.rows[0]?.data || {};

    const requesterRole = (req.user?.role || "ADMIN").toUpperCase();
    const requesterName = req.user?.name || req.user?.username || "unknown";

    await autoBackupIfDue(existingData, requesterName);

    // A full reset is only honoured for the admin, and a snapshot is always taken first
    const isReset = reset === true && requesterRole === "ADMIN";
    let incoming = data;
    if (isReset) {
      if (Object.keys(existingData).length > 0) {
        await db.query(
          "INSERT INTO gaushala_backups (backup_type, snapshot, created_by) VALUES ('before-reset', $1::jsonb, $2)",
          [JSON.stringify(existingData), requesterName]
        );
      }
    } else {
      // Never let a stale copy drop records: merge record-by-record with the server copy
      const { data: merged, stats } = mergeManagementState(existingData, data);
      incoming = merged;
      if (stats.restored > 0) {
        console.warn(
          `[management] kept ${stats.restored} record(s) missing from ${requesterName}'s save:`,
          JSON.stringify(stats.restoredBy)
        );
      }
    }

    const mergedEmployees = await mergeEmployeePasswords(
      incoming.employeeAccounts,
      existingData.employeeAccounts,
      requesterRole
    );

    const extracted = await extractAndStoreInlinePhotos({
      ...incoming,
      employeeAccounts: mergedEmployees,
    });
    const cleanData = extracted.data;

    await db.query(
      `INSERT INTO gaushala_state (id, data, updated_at)
       VALUES ('default', $1::jsonb, NOW())
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = NOW()`,
      [JSON.stringify(cleanData)]
    );

    if (auditEntry) {
      await db.query(
        `INSERT INTO gaushala_audit_logs (user_name, user_role, module, action, details)
         VALUES ($1, $2, $3, $4, $5)`,
        [
          auditEntry.user || req.user?.name || data.currentUser?.name || "Admin",
          auditEntry.role || req.user?.role || data.currentUser?.role || "ADMIN",
          auditEntry.module || "Management",
          auditEntry.action || "Updated",
          auditEntry.details || "",
        ]
      );
    }

    // Blocking / module ticks / password changes take effect immediately
    clearAuthCaches();

    res.json({
      success: true,
      updated_at: new Date().toISOString(),
      data: sanitizeStateForClient(cleanData),
    });
  } catch (err) {
    console.error("Error saving management state:", err.message);
    res.status(500).json({ error: "Failed to save management state" });
  }
});

// List stored backups (admin only)
router.get("/backups", async (req, res) => {
  try {
    if ((req.user?.role || "").toUpperCase() !== "ADMIN") {
      return res.status(403).json({ error: "Only admin can view backups" });
    }
    await ensureTables();
    const result = await db.query(
      "SELECT id, backup_type, created_by, created_at, snapshot FROM gaushala_backups ORDER BY created_at DESC LIMIT 60"
    );
    res.json(
      result.rows.map((r) => ({
        id: r.id,
        backup_type: r.backup_type,
        created_by: r.created_by,
        created_at: r.created_at,
        counts: countRecords(r.snapshot),
      }))
    );
  } catch (err) {
    console.error("Error listing backups:", err.message);
    res.status(500).json({ error: "Failed to list backups" });
  }
});

// Download one backup as JSON (admin only)
router.get("/backups/:id", async (req, res) => {
  try {
    if ((req.user?.role || "").toUpperCase() !== "ADMIN") {
      return res.status(403).json({ error: "Only admin can download backups" });
    }
    await ensureTables();
    const result = await db.query("SELECT snapshot, created_at FROM gaushala_backups WHERE id = $1", [req.params.id]);
    if (result.rows.length === 0) return res.status(404).json({ error: "Backup not found" });
    res.setHeader("Content-Disposition", `attachment; filename="gaushala-backup-${req.params.id}.json"`);
    res.json(sanitizeStateForClient(result.rows[0].snapshot));
  } catch (err) {
    console.error("Error downloading backup:", err.message);
    res.status(500).json({ error: "Failed to download backup" });
  }
});

// Restore a backup (admin only). The current state is snapshotted first, and records
// added after the backup are kept (merge), so a restore can never lose newer data.
router.post("/backups/:id/restore", async (req, res) => {
  try {
    if ((req.user?.role || "").toUpperCase() !== "ADMIN") {
      return res.status(403).json({ error: "Only admin can restore backups" });
    }
    await ensureTables();
    const result = await db.query("SELECT snapshot FROM gaushala_backups WHERE id = $1", [req.params.id]);
    if (result.rows.length === 0) return res.status(404).json({ error: "Backup not found" });
    const snapshot = result.rows[0].snapshot || {};
    const currentRes = await db.query("SELECT data FROM gaushala_state WHERE id = 'default'");
    const current = currentRes.rows[0]?.data || {};
    const who = req.user?.name || req.user?.username || "Admin";
    await db.query(
      "INSERT INTO gaushala_backups (backup_type, snapshot, created_by) VALUES ('before-restore', $1::jsonb, $2)",
      [JSON.stringify(current), who]
    );
    // Restore = bring back every record from the backup that is missing now (with a
    // fresh _ts so older deletions don't remove it again); keep everything that exists now.
    const now = Date.now();
    const stamped = {};
    for (const [k, v] of Object.entries(snapshot)) {
      stamped[k] = Array.isArray(v) && k !== "auditLogs" && k !== "deletedRecords"
        ? v.map((r) => (r && typeof r === "object" && r.id !== undefined ? { ...r, _ts: Math.max(Number(r._ts) || 0, 1) } : r))
        : v;
    }
    const { data: merged } = mergeManagementState({ ...stamped, deletedRecords: [] }, { ...current, deletedRecords: [] });
    // Records that came back only from the backup get a fresh stamp
    for (const [k, v] of Object.entries(merged)) {
      if (!Array.isArray(v) || k === "auditLogs" || k === "deletedRecords") continue;
      const nowIds = new Set((Array.isArray(current[k]) ? current[k] : []).filter((r) => r && r.id !== undefined).map((r) => String(r.id)));
      merged[k] = v.map((r) => (r && typeof r === "object" && r.id !== undefined && !nowIds.has(String(r.id)) ? { ...r, _ts: now } : r));
    }
    merged.deletedRecords = Array.isArray(current.deletedRecords) ? current.deletedRecords : [];
    merged.employeeAccounts = Array.isArray(current.employeeAccounts) ? current.employeeAccounts : merged.employeeAccounts;
    await db.query(
      "UPDATE gaushala_state SET data = $1::jsonb, updated_at = NOW() WHERE id = 'default'",
      [JSON.stringify(merged)]
    );
    await db.query(
      `INSERT INTO gaushala_audit_logs (user_name, user_role, module, action, details) VALUES ($1, 'ADMIN', 'Security & Backup', 'Backup Restored', $2)`,
      [who, `Backup ${req.params.id} से रिकॉर्ड वापस लाए गए`]
    );
    res.json({ success: true, data: sanitizeStateForClient(merged) });
  } catch (err) {
    console.error("Error restoring backup:", err.message);
    res.status(500).json({ error: "Failed to restore backup" });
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
