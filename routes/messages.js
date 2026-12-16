const express = require("express");
const router = express.Router();
const db = require("../db");
const { sendTextMessage, sendTemplateMessage, sendMediaMessage } = require("../services/metaApi");
const { uploadFileToCloudinary } = require("../services/cloudinaryService");
const { normalizePhone } = require("../utils/phone");
const multer = require("multer");
const os = require("os");
const fs = require("fs");

const upload = multer({
  storage: multer.diskStorage({
    destination: os.tmpdir(),
    filename: (req, file, cb) => {
      cb(null, `${Date.now()}-${file.originalname}`);
    },
  }),
  limits: { fileSize: 16 * 1024 * 1024 }, 
});




router.get("/inbound", async (req, res) => {
  try {
    const result = await db.query(
      `SELECT m.*, c.phone_number, c.name
       FROM messages m
       JOIN contacts c ON m.contact_id = c.id
       WHERE m.direction = 'inbound'
       ORDER BY m.timestamp DESC
       LIMIT 100`
    );
    res.json(result.rows);
  } catch (err) {
    console.error("❌ Get inbound messages error:", err);
    res.status(500).json({ error: err.message });
  }
});




// Send an (already edited) text to any phone number from the management modules.
// Free text only reaches the person inside WhatsApp's 24-hour window; outside it the
// app tells the user so, and the page offers to open WhatsApp with the same text.
router.post("/send-to-phone", async (req, res) => {
  try {
    const { phone, name, message } = req.body || {};
    const cleanedPhone = normalizePhone(phone);
    if (!cleanedPhone || cleanedPhone.length < 10) {
      return res.status(400).json({ error: "सही मोबाइल नंबर दर्ज करें।" });
    }
    if (!message || !String(message).trim()) {
      return res.status(400).json({ error: "मैसेज खाली है।" });
    }
    let contactRes = await db.query("SELECT * FROM contacts WHERE phone_number = $1 LIMIT 1", [cleanedPhone]);
    if (contactRes.rows.length === 0) {
      contactRes = await db.query(
        "INSERT INTO contacts (name, phone_number) VALUES ($1, $2) RETURNING *",
        [String(name || "").trim() || "Unknown", cleanedPhone]
      );
    }
    const contact = contactRes.rows[0];
    const lastInbound = await db.query(
      `SELECT timestamp FROM messages WHERE contact_id = $1 AND direction = 'inbound' AND timestamp IS NOT NULL
       ORDER BY timestamp DESC NULLS LAST LIMIT 1`,
      [contact.id]
    );
    const lastAt = lastInbound.rows[0]?.timestamp;
    if (!lastAt || Date.now() - new Date(lastAt).getTime() >= 24 * 60 * 60 * 1000) {
      return res.status(403).json({
        error: "इस नंबर से पिछले 24 घंटे में कोई मैसेज नहीं आया, इसलिए WhatsApp API से सीधा मैसेज नहीं जा सकता। 'WhatsApp खोलें' से भेजें।",
        window_closed: true,
      });
    }
    const text = String(message).trim();
    const result = await sendTextMessage(contact.phone_number, text);
    if (!result.success) {
      return res.status(502).json({ error: "WhatsApp API से मैसेज नहीं गया", details: result.error });
    }
    const msgResult = await db.query(
      `INSERT INTO messages (contact_id, direction, message_body, meta_message_id, status, timestamp)
       VALUES ($1, 'outbound', $2, $3, 'sent', NOW()) RETURNING *`,
      [contact.id, text, result.messageId]
    );
    const io = req.app.get("io");
    if (io) {
      io.emit("new_message", {
        ...msgResult.rows[0],
        contact_id: contact.id,
        contact_phone: contact.phone_number,
        contact_name: contact.name,
      });
    }
    res.status(201).json({ success: true, message: msgResult.rows[0] });
  } catch (err) {
    console.error("❌ send-to-phone error:", err);
    res.status(500).json({ error: err.message });
  }
});

router.get("/:contactId", async (req, res) => {
  try {
    const { contactId } = req.params;
    const { limit = 100, offset = 0 } = req.query;

    
    const contactResult = await db.query(`SELECT * FROM contacts WHERE id = $1`, [contactId]);
    if (contactResult.rows.length === 0) {
      return res.status(404).json({ error: "Contact not found" });
    }

    
    const messagesResult = await db.query(
      // Take the newest page, then show it oldest-first
      `SELECT * FROM (
         SELECT * FROM messages
         WHERE contact_id = $1
         ORDER BY timestamp DESC NULLS LAST, id DESC
         LIMIT $2 OFFSET $3
       ) latest
       ORDER BY timestamp ASC NULLS FIRST, id ASC`,
      [contactId, parseInt(limit), parseInt(offset)]
    );

    
    const lastInbound = await db.query(
      `SELECT timestamp FROM messages
       WHERE contact_id = $1 AND direction = 'inbound' AND timestamp IS NOT NULL
       ORDER BY timestamp DESC NULLS LAST
       LIMIT 1`,
      [contactId]
    );

    const lastInboundAt = lastInbound.rows[0]?.timestamp || null;
    const windowOpen = lastInboundAt
      ? new Date() - new Date(lastInboundAt) < 24 * 60 * 60 * 1000
      : false;

    res.json({
      contact: contactResult.rows[0],
      messages: messagesResult.rows,
      window: {
        open: windowOpen,
        last_inbound_at: lastInboundAt,
        expires_at: lastInboundAt
          ? new Date(new Date(lastInboundAt).getTime() + 24 * 60 * 60 * 1000)
          : null,
      },
    });
  } catch (err) {
    console.error("❌ Get messages error:", err);
    res.status(500).json({ error: err.message });
  }
});

// Mark messages as read for a contact
router.put("/:contactId/read", async (req, res) => {
  try {
    const { contactId } = req.params;
    
    // Update all inbound messages for this contact to 'read'
    const result = await db.query(
      `UPDATE messages 
       SET status = 'read' 
       WHERE contact_id = $1 AND direction = 'inbound' AND status != 'read'
       RETURNING id`,
      [contactId]
    );
    
    res.json({ success: true, updated_count: result.rowCount });
  } catch (err) {
    console.error("❌ Mark as read error:", err);
    res.status(500).json({ error: err.message });
  }
});





router.post("/:contactId", async (req, res) => {
  try {
    const { contactId } = req.params;
    const { message } = req.body;

    if (!message || !message.trim()) {
      return res.status(400).json({ error: "Message text is required" });
    }

    
    const contactResult = await db.query(`SELECT * FROM contacts WHERE id = $1`, [contactId]);
    if (contactResult.rows.length === 0) {
      return res.status(404).json({ error: "Contact not found" });
    }
    const contact = contactResult.rows[0];

    
    const lastInbound = await db.query(
      `SELECT timestamp FROM messages
       WHERE contact_id = $1 AND direction = 'inbound' AND timestamp IS NOT NULL
       ORDER BY timestamp DESC NULLS LAST
       LIMIT 1`,
      [contactId]
    );

    if (!lastInbound.rows[0]) {
      return res.status(403).json({
        error: "No inbound messages from this contact. Send a template to start the conversation.",
        window_closed: true,
      });
    }

    const lastInboundTime = new Date(lastInbound.rows[0].timestamp);
    const hoursSinceLastInbound = (new Date() - lastInboundTime) / (1000 * 60 * 60);

    if (hoursSinceLastInbound >= 24) {
      return res.status(403).json({
        error: "24-hour window closed. Send a template to restart chat.",
        window_closed: true,
        last_inbound_at: lastInbound.rows[0].timestamp,
        hours_ago: Math.round(hoursSinceLastInbound),
      });
    }

    
    const result = await sendTextMessage(contact.phone_number, message.trim());

    if (!result.success) {
      return res.status(502).json({
        error: "Failed to send message via Meta API",
        details: result.error,
      });
    }

    
    const msgResult = await db.query(
      `INSERT INTO messages (contact_id, direction, message_body, meta_message_id, status, timestamp)
       VALUES ($1, 'outbound', $2, $3, 'sent', NOW())
       RETURNING *`,
      [contactId, message.trim(), result.messageId]
    );

    const savedMessage = msgResult.rows[0];

    
    const io = req.app.get("io");
    if (io) {
      io.emit("new_message", {
        id: savedMessage.id,
        contact_id: contactId,
        contact_phone: contact.phone_number,
        contact_name: contact.name,
        direction: "outbound",
        message_body: message.trim(),
        meta_message_id: result.messageId,
        status: "sent",
        timestamp: savedMessage.timestamp,
      });
    }

    res.status(201).json(savedMessage);
  } catch (err) {
    console.error("❌ Send message error:", err);
    res.status(500).json({ error: err.message });
  }
});




router.post("/:contactId/template", async (req, res) => {
  try {
    const { contactId } = req.params;
    const { template_name, language_code = "en_US", components = [] } = req.body;

    if (!template_name) {
      return res.status(400).json({ error: "template_name is required" });
    }

    
    const contactResult = await db.query(`SELECT * FROM contacts WHERE id = $1`, [contactId]);
    if (contactResult.rows.length === 0) {
      return res.status(404).json({ error: "Contact not found" });
    }
    const contact = contactResult.rows[0];

    
    const result = await sendTemplateMessage(
      contact.phone_number,
      template_name,
      language_code,
      components
    );

    if (!result.success) {
      return res.status(502).json({
        error: "Failed to send template via Meta API",
        details: result.error,
      });
    }

    
    const msgResult = await db.query(
      `INSERT INTO messages (contact_id, direction, message_body, meta_message_id, status, timestamp)
       VALUES ($1, 'outbound', $2, $3, 'sent', NOW())
       RETURNING *`,
      [contactId, `[Template: ${template_name}]`, result.messageId]
    );

    const savedMessage = msgResult.rows[0];

    
    const io = req.app.get("io");
    if (io) {
      io.emit("new_message", {
        id: savedMessage.id,
        contact_id: contactId,
        contact_phone: contact.phone_number,
        contact_name: contact.name,
        direction: "outbound",
        message_body: `[Template: ${template_name}]`,
        meta_message_id: result.messageId,
        status: "sent",
        timestamp: savedMessage.timestamp,
      });
    }

    res.status(201).json(savedMessage);
  } catch (err) {
    console.error("❌ Send template error:", err);
    res.status(500).json({ error: err.message });
  }
});

router.delete("/:messageId", async (req, res) => {
  try {
    const { messageId } = req.params;
    const result = await db.query(
      "DELETE FROM messages WHERE id = $1 RETURNING id",
      [messageId]
    );
    if (result.rowCount === 0) {
      return res.status(404).json({ error: "Message not found" });
    }
    
    const io = req.app.get("io");
    if (io) {
      io.emit("message_deleted", { id: result.rows[0].id });
    }
    
    res.json({ success: true, id: result.rows[0].id });
  } catch (err) {
    console.error("❌ Delete message error:", err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;

router.post("/:contactId/media", upload.single("file"), async (req, res) => {
  try {
    const { contactId } = req.params;
    
    if (!req.file) {
      return res.status(400).json({ error: "No file provided" });
    }

    const contactResult = await db.query(`SELECT * FROM contacts WHERE id = $1`, [contactId]);
    if (contactResult.rows.length === 0) {
      return res.status(404).json({ error: "Contact not found" });
    }
    const contact = contactResult.rows[0];

    // Check 24 hour window
    const lastInbound = await db.query(
      `SELECT timestamp FROM messages
       WHERE contact_id = $1 AND direction = 'inbound' AND timestamp IS NOT NULL
       ORDER BY timestamp DESC NULLS LAST LIMIT 1`,
      [contactId]
    );

    if (!lastInbound.rows[0]) {
      return res.status(403).json({ error: "No inbound messages from this contact.", window_closed: true });
    }

    const hoursSinceLastInbound = (new Date() - new Date(lastInbound.rows[0].timestamp)) / (1000 * 60 * 60);
    if (hoursSinceLastInbound >= 24) {
      return res.status(403).json({ error: "24-hour window closed.", window_closed: true });
    }

    // Determine type
    let resourceType = "auto";
    let metaType = "image";
    let displayBody = "[Image]";
    
    if (req.file.mimetype.startsWith("image/")) { 
      resourceType = "image"; 
      metaType = "image"; 
      displayBody = "[Image]";
    } else if (req.file.mimetype.startsWith("video/")) { 
      resourceType = "video"; 
      metaType = "video"; 
      displayBody = "[Video]";
    } else if (req.file.mimetype.startsWith("audio/")) { 
      resourceType = "video"; 
      metaType = "audio"; 
      displayBody = "[Audio]";
    } else { 
      resourceType = "raw"; 
      metaType = "document"; 
      displayBody = "[Document]";
    }

    // Upload to Cloudinary
    const mediaUrl = await uploadFileToCloudinary(req.file.path, "wp_automation/direct", resourceType);

    // Send via Meta API using the URL
    const result = await sendMediaMessage(contact.phone_number, mediaUrl, metaType, req.file.originalname);

    if (!result.success) {
      return res.status(502).json({ error: "Failed to send media via Meta API", details: result.error });
    }

    // Save to database
    const msgResult = await db.query(
      `INSERT INTO messages (contact_id, direction, message_body, media_url, meta_message_id, status, timestamp)
       VALUES ($1, 'outbound', $2, $3, $4, 'sent', NOW()) RETURNING *`,
      [contactId, displayBody, mediaUrl, result.messageId]
    );

    const savedMessage = msgResult.rows[0];

    // Emit via Socket
    const io = req.app.get("io");
    if (io) {
      io.emit("new_message", {
        id: savedMessage.id,
        contact_id: contactId, // UUID, must not be parsed as a number
        contact_phone: contact.phone_number,
        contact_name: contact.name,
        direction: "outbound",
        message_body: displayBody,
        media_url: mediaUrl,
        meta_message_id: result.messageId,
        status: "sent",
        timestamp: savedMessage.timestamp,
      });
    }

    res.status(201).json(savedMessage);
  } catch (err) {
    console.error("❌ Send media error:", err);
    res.status(500).json({ error: err.message });
  } finally {
    if (req.file) fs.unlink(req.file.path, () => {});
  }
});
