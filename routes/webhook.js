const express = require("express");
const crypto = require("crypto");
const router = express.Router();
const db = require("../db");
const { downloadMediaFromMeta } = require("../services/metaApi");
const { uploadBufferToCloudinary } = require("../services/cloudinaryService");

let readAtColumnEnsured = false;
async function ensureReadAtColumn() {
  if (readAtColumnEnsured) return;
  try {
    await db.query("ALTER TABLE messages ADD COLUMN IF NOT EXISTS read_at TIMESTAMP WITH TIME ZONE");
    readAtColumnEnsured = true;
  } catch (err) {
    console.error("Failed to ensure read_at column:", err.message);
  }
}

// Status hierarchy — higher number = more progressed
const STATUS_PRIORITY = {
  failed: 0,
  sent: 1,
  delivered: 2,
  read: 3,
};



router.get("/", (req, res) => {
  const mode = req.query["hub.mode"];
  const token = req.query["hub.verify_token"];
  const challenge = req.query["hub.challenge"];

  if (mode === "subscribe" && token === process.env.WEBHOOK_VERIFY_TOKEN) {
    console.log("✅ Webhook verified successfully");
    return res.status(200).send(challenge);
  }

  console.warn("❌ Webhook verification failed");
  return res.status(403).json({ error: "Verification failed" });
});



router.post("/", async (req, res) => {
  // Verify Meta X-Hub-Signature-256 before acknowledging or processing
  const appSecret = process.env.META_APP_SECRET || process.env.APP_SECRET || process.env.WHATSAPP_APP_SECRET;
  if (appSecret) {
    const signatureHeader = req.headers["x-hub-signature-256"];
    if (!signatureHeader || !req.rawBody) {
      console.warn("❌ Webhook rejected: Missing X-Hub-Signature-256 header or raw body");
      return res.status(403).json({ error: "Invalid webhook signature" });
    }
    const expectedSignature =
      "sha256=" + crypto.createHmac("sha256", appSecret).update(req.rawBody).digest("hex");
    const sigBuf = Buffer.from(String(signatureHeader), "utf8");
    const expectedBuf = Buffer.from(expectedSignature, "utf8");
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      console.warn("❌ Webhook rejected: Signature mismatch");
      return res.status(403).json({ error: "Invalid webhook signature" });
    }
  } else {
    console.warn("⚠️ META_APP_SECRET not configured — skipping webhook signature verification");
  }

  // Always respond 200 immediately to Meta after signature verification
  res.status(200).json({ status: "received" });

  await ensureReadAtColumn();

  try {
    const body = req.body;

    // Log the entire webhook payload for debugging
    try {
      await db.query('INSERT INTO webhook_logs (payload) VALUES ($1)', [JSON.stringify(body)]);
    } catch (logErr) {
      console.error("Failed to insert webhook log:", logErr);
    }

    if (!body.object || !body.entry) {
      return;
    }

    // Process ALL entries and ALL changes (not just the first one)
    for (const entry of body.entry) {
      if (!entry.changes) continue;

      for (const change of entry.changes) {
        const value = change.value;
        if (!value) continue;

        // ─── Handle incoming messages ───
        if (value.messages && value.messages.length > 0) {
          for (const message of value.messages) {
            try {
              const from = message.from;
              const wamid = message.id;

              // Meta re-delivers webhooks; skip messages already stored
              if (wamid) {
                const duplicate = await db.query(
                  `SELECT 1 FROM messages WHERE meta_message_id = $1 LIMIT 1`,
                  [wamid]
                );
                if (duplicate.rows.length > 0) continue;
              }
              const suppliedTimestamp = Number(message.timestamp);
              const timestamp =
                Number.isFinite(suppliedTimestamp) && suppliedTimestamp > 0
                  ? suppliedTimestamp >= 1e12
                    ? suppliedTimestamp / 1000
                    : suppliedTimestamp
                  : Date.now() / 1000;

              if (!Number.isFinite(suppliedTimestamp) || suppliedTimestamp <= 0) {
                console.warn(`⚠️ Invalid inbound timestamp for ${wamid}; using webhook receive time`);
              }

              let messageBody = "";
              let mediaUrl = null;
              let mediaIdToDownload = null;
              let resourceType = "auto";

              if (message.type === "text" && message.text) {
                messageBody = message.text.body;
              } else if (message.type === "image") {
                messageBody = "[Image]";
                mediaIdToDownload = message.image.id;
                resourceType = "image";
              } else if (message.type === "video") {
                messageBody = "[Video]";
                mediaIdToDownload = message.video.id;
                resourceType = "video";
              } else if (message.type === "audio") {
                messageBody = "[Audio]";
                mediaIdToDownload = message.audio.id;
                resourceType = "video";
              } else if (message.type === "document") {
                messageBody = "[Document]";
                mediaIdToDownload = message.document.id;
                resourceType = "raw";
              } else if (message.type === "location") {
                messageBody = "[Location]";
              } else if (message.type === "sticker") {
                messageBody = "[Sticker]";
                mediaIdToDownload = message.sticker.id;
                resourceType = "image";
              } else if (message.type === "interactive") {
                if (message.interactive.type === "button_reply") {
                  messageBody = message.interactive.button_reply.title;
                } else if (message.interactive.type === "list_reply") {
                  messageBody = message.interactive.list_reply.title;
                } else {
                  messageBody = "[Interactive Response]";
                }
              } else if (message.type === "reaction") {
                messageBody = message.reaction?.emoji || "👍";
              } else {
                messageBody = `[${message.type || "Unknown"}]`;
              }

              // Download & upload media if present
              if (mediaIdToDownload) {
                try {
                  const mediaData = await downloadMediaFromMeta(mediaIdToDownload);
                  if (mediaData && mediaData.buffer) {
                    mediaUrl = await uploadBufferToCloudinary(mediaData.buffer, "wp_automation/inbound", resourceType);
                  }
                } catch (mediaErr) {
                  console.error("❌ Failed to process inbound media:", mediaErr);
                }
              }

              // Get contact name from webhook payload
              let contactName = null;
              if (value.contacts && value.contacts.length > 0) {
                const contactInfo = value.contacts.find((c) => c.wa_id === from);
                if (contactInfo && contactInfo.profile) {
                  contactName = contactInfo.profile.name;
                }
              }

              // Upsert contact
              const contactResult = await db.query(
                `INSERT INTO contacts (phone_number, name)
                 VALUES ($1, $2)
                 ON CONFLICT (phone_number)
                 DO UPDATE SET name = COALESCE(NULLIF(NULLIF(contacts.name, ''), 'Unknown'), $2, contacts.name)
                 RETURNING id, phone_number, name`,
                [from, contactName]
              );
              const contact = contactResult.rows[0];

              // Save the message
              const msgResult = await db.query(
                `INSERT INTO messages (contact_id, direction, message_body, media_url, meta_message_id, status, timestamp)
                 VALUES ($1, 'inbound', $2, $3, $4, 'delivered', to_timestamp($5::numeric))
                 RETURNING *`,
                [contact.id, messageBody, mediaUrl, wamid, timestamp]
              );

              const savedMessage = msgResult.rows[0];

              // Emit via Socket.IO
              const io = req.app.get("io");
              if (io) {
                io.emit("new_message", {
                  id: savedMessage.id,
                  contact_id: contact.id,
                  contact_phone: contact.phone_number,
                  contact_name: contact.name,
                  direction: "inbound",
                  message_body: messageBody,
                  media_url: mediaUrl,
                  meta_message_id: wamid,
                  status: "delivered",
                  timestamp: savedMessage.timestamp,
                });
              }

              console.log(`📥 Inbound message from ${from}: "${messageBody.substring(0, 50)}"`);
            } catch (msgErr) {
              console.error("❌ Error processing individual inbound message:", msgErr);
            }
          }
        }

        // ─── Handle status updates (sent / delivered / read / failed) ───
        if (value.statuses && value.statuses.length > 0) {
          for (const status of value.statuses) {
            try {
              const metaMessageId = status.id;
              const newStatus = status.status;
              const recipientId = status.recipient_id;

              if (!["sent", "delivered", "read", "failed"].includes(newStatus)) {
                console.log(`⚠️ Unknown status "${newStatus}" for ${metaMessageId}, skipping`);
                continue;
              }

              // Only upgrade status, never downgrade
              // e.g., don't go from "read" back to "delivered"
              const existing = await db.query(
                `SELECT status FROM messages WHERE meta_message_id = $1`,
                [metaMessageId]
              );

              if (existing.rows.length === 0) {
                console.log(`⚠️ No message found for wamid ${metaMessageId} (status: ${newStatus})`);
                continue;
              }

              const currentStatus = existing.rows[0].status;
              const currentPriority = STATUS_PRIORITY[currentStatus] ?? -1;
              const newPriority = STATUS_PRIORITY[newStatus] ?? -1;

              // Special case: "failed" always overrides
              if (newStatus !== "failed" && newPriority <= currentPriority) {
                console.log(`ℹ️ Skipping status downgrade: ${currentStatus} → ${newStatus} for ${metaMessageId}`);
                continue;
              }

              // Extract error message if failed
              let errorMsg = null;
              if (newStatus === "failed" && status.errors && status.errors.length > 0) {
                errorMsg = status.errors[0].message || status.errors[0].title || "Unknown error";
              }

              const suppliedStatusTs = Number(status.timestamp);
              const readTimestampSec =
                Number.isFinite(suppliedStatusTs) && suppliedStatusTs > 0
                  ? suppliedStatusTs >= 1e12
                    ? suppliedStatusTs / 1000
                    : suppliedStatusTs
                  : Date.now() / 1000;

              const updatedStatusRes = await db.query(
                `UPDATE messages
                 SET status = $1::message_status,
                     error_message = COALESCE($3, error_message),
                     read_at = CASE WHEN $1 = 'read' THEN COALESCE(read_at, to_timestamp($4::numeric)) ELSE read_at END
                 WHERE meta_message_id = $2
                 RETURNING read_at`,
                [newStatus, metaMessageId, errorMsg, readTimestampSec]
              );

              console.log(`📊 Status updated: ${currentStatus} → ${newStatus} for ${recipientId} (${metaMessageId})${errorMsg ? ` [${errorMsg}]` : ''}`);

              // Emit via Socket.IO for real-time tick updates
              const io = req.app.get("io");
              if (io) {
                io.emit("message_status", {
                  meta_message_id: metaMessageId,
                  status: newStatus,
                  recipient: recipientId,
                  read_at: updatedStatusRes.rows[0]?.read_at || null,
                });
              }
            } catch (statusErr) {
              console.error("❌ Error processing individual status update:", statusErr);
            }
          }
        }
      }
    }
  } catch (err) {
    console.error("❌ Webhook processing error:", err);
  }
});


module.exports = router;
