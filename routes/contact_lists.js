const express = require("express");
const router = express.Router();
const multer = require("multer");
const XLSX = require("xlsx");
const db = require("../db");
const { normalizePhone } = require("../utils/phone");
const { uploadExcelToSupabase } = require("../services/supabaseService");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, 
});


// Finds the Name / Mobile / City columns by their header text; falls back to the
// column that holds phone numbers and the text columns around it. Old format
// (S.No, Name, Mobile, City) keeps working.
function parseContactRows(rows) {
  const clean = (v) => String(v ?? "").trim();
  const isPhone = (v) => normalizePhone(v).length >= 10 && /^[+\d\s()-]+$/.test(clean(v));
  let headerIdx = rows.findIndex((r) => Array.isArray(r) && r.some((c) => /(mobile|phone|number|contact|मोबाइल|नंबर|नम्बर)/i.test(clean(c))));
  let iName = -1;
  let iPhone = -1;
  let iCity = -1;
  if (headerIdx >= 0) {
    const head = rows[headerIdx].map((c) => clean(c).toLowerCase());
    iPhone = head.findIndex((h) => /(mobile|phone|number|contact|मोबाइल|नंबर|नम्बर)/i.test(h) && !/(s\.?\s?no|sr|serial)/i.test(h));
    iName = head.findIndex((h) => /(name|naam|नाम)/i.test(h));
    iCity = head.findIndex((h) => /(city|village|gaon|address|शहर|गाँव|गांव|पता|place)/i.test(h));
  }
  const dataRows = rows.slice(headerIdx >= 0 ? headerIdx + 1 : 0).filter((r) => Array.isArray(r) && r.some((c) => clean(c)));
  if (iPhone < 0) {
    // Pick the column that most often holds a phone number
    const counts = {};
    dataRows.slice(0, 50).forEach((r) => r.forEach((c, i) => { if (isPhone(c)) counts[i] = (counts[i] || 0) + 1; }));
    const best = Object.entries(counts).sort((a, b) => b[1] - a[1])[0];
    iPhone = best ? Number(best[0]) : 2;
  }
  if (iName < 0) {
    // First text (non-number) column that is not the phone column
    const textCol = (r) => r.findIndex((c, i) => i !== iPhone && i !== iCity && clean(c) && !/^\d+$/.test(clean(c)));
    const sample = dataRows.find((r) => textCol(r) >= 0);
    iName = sample ? textCol(sample) : 1;
  }
  if (iCity < 0) {
    const sample = dataRows.find((r) => r.some((c, i) => i !== iPhone && i !== iName && clean(c) && !/^\d+$/.test(clean(c))));
    iCity = sample ? sample.findIndex((c, i) => i !== iPhone && i !== iName && clean(c) && !/^\d+$/.test(clean(c))) : -1;
  }
  const out = [];
  for (const r of dataRows) {
    const phone = normalizePhone(r[iPhone]);
    if (phone.length < 10) continue;
    out.push({ name: clean(r[iName]), phone, city: iCity >= 0 ? clean(r[iCity]) : "" });
  }
  return out;
}

router.get("/", async (req, res) => {
  try {
    const result = await db.query(
      `SELECT cl.*, COUNT(clm.contact_id) as member_count
       FROM contact_lists cl
       LEFT JOIN contact_list_members clm ON cl.id = clm.list_id
       GROUP BY cl.id
       ORDER BY cl.created_at DESC`
    );
    res.json(result.rows);
  } catch (err) {
    console.error("❌ List contact_lists error:", err);
    res.status(500).json({ error: err.message });
  }
});


router.post("/", upload.single("file"), async (req, res) => {
  try {
    const { name } = req.body;

    if (!name) {
      return res.status(400).json({ error: "List name is required" });
    }

    if (!req.file) {
      return res.status(400).json({ error: "Excel/CSV file is required" });
    }

    
    const workbook = XLSX.read(req.file.buffer, { type: "buffer" });
    const sheetName = workbook.SheetNames[0];
    
    
    let fileUrl = null;
    try {
      const filename = `${Date.now()}-${req.file.originalname.replace(/[^a-zA-Z0-9.-]/g, "_")}`;
      fileUrl = await uploadExcelToSupabase(req.file.buffer, filename);
    } catch (uploadErr) {
      console.error("Failed to upload Excel to Supabase, continuing without URL:", uploadErr);
    }
    const sheet = workbook.Sheets[sheetName];
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1 });

    const contactsToSave = parseContactRows(rows);

    if (contactsToSave.length === 0) {
      return res.status(400).json({ error: "No valid phone numbers found. Please ensure the sheet has Name, Mobile Number and City columns." });
    }

    const uniqueMap = new Map();
    for (const c of contactsToSave) {
      if (!uniqueMap.has(c.phone)) {
        uniqueMap.set(c.phone, c);
      }
    }
    const uniqueContacts = Array.from(uniqueMap.values());

    
    const listResult = await db.query(
      `INSERT INTO contact_lists (name, file_url) VALUES ($1, $2) RETURNING *`,
      [name, fileUrl]
    );
    const list = listResult.rows[0];

    
    // A number that is already in another list is not added again (it stays in its first list)
    const existing = await db.query(
      `SELECT c.phone_number, cl.name AS list_name
         FROM contact_list_members clm
         JOIN contacts c ON c.id = clm.contact_id
         JOIN contact_lists cl ON cl.id = clm.list_id
        WHERE c.phone_number = ANY($1::text[])`,
      [uniqueContacts.map((c) => c.phone)]
    );
    const inOtherList = new Map(existing.rows.map((r) => [r.phone_number, r.list_name]));
    const duplicates = [];

    let addedCount = 0;
    for (const contact of uniqueContacts) {
      if (inOtherList.has(contact.phone)) {
        duplicates.push({ phone: contact.phone, name: contact.name, list: inOtherList.get(contact.phone) });
        // Still refresh the saved name/city so Live Chat shows the latest name from the sheet
        await db.query(
          `UPDATE contacts SET name = COALESCE(NULLIF($2, ''), name), city = COALESCE(NULLIF($3, ''), city) WHERE phone_number = $1`,
          [contact.phone, contact.name, contact.city]
        );
        continue;
      }
      const contactResult = await db.query(
        `INSERT INTO contacts (phone_number, name, city)
         VALUES ($1, $2, $3)
         ON CONFLICT (phone_number) DO UPDATE SET 
           name = COALESCE(NULLIF(EXCLUDED.name, ''), contacts.name),
           city = COALESCE(NULLIF(EXCLUDED.city, ''), contacts.city)
         RETURNING id`,
        [contact.phone, contact.name, contact.city]
      );
      
      const contactId = contactResult.rows[0].id;
      
      try {
        await db.query(
          `INSERT INTO contact_list_members (list_id, contact_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
          [list.id, contactId]
        );
        addedCount++;
      } catch (e) {
        
      }
    }

    res.status(201).json({
      message: duplicates.length
        ? `Contact list saved. ${duplicates.length} number(s) were already in another list and were not added again.`
        : "Contact list saved successfully",
      duplicates,
      list: {
        id: list.id,
        name: list.name,
        member_count: addedCount,
        created_at: list.created_at,
      },
    });
  } catch (err) {
    console.error("❌ Contact list creation error:", err);
    res.status(500).json({ error: err.message });
  }
});


router.post("/manual", express.json(), async (req, res) => {
  try {
    const { name } = req.body;
    if (!name) {
      return res.status(400).json({ error: "List name is required" });
    }
    
    const listResult = await db.query(
      `INSERT INTO contact_lists (name) VALUES ($1) RETURNING *`,
      [name]
    );
    
    res.status(201).json({
      message: "Empty contact list created successfully",
      list: {
        id: listResult.rows[0].id,
        name: listResult.rows[0].name,
        member_count: 0,
        created_at: listResult.rows[0].created_at,
      },
    });
  } catch (err) {
    console.error("❌ Manual list creation error:", err);
    res.status(500).json({ error: err.message });
  }
});

router.get("/:id/contacts", async (req, res) => {
  try {
    const { id } = req.params;
    const result = await db.query(
      `SELECT c.id, c.phone_number, c.name, c.city, c.created_at,
        (SELECT EXISTS (
          SELECT 1 FROM messages m 
          WHERE m.contact_id = c.id 
          AND m.status = 'failed' 
          AND m.error_message ILIKE '%undeliverable%'
        )) as not_on_wp
       FROM contact_list_members clm
       JOIN contacts c ON clm.contact_id = c.id
       WHERE clm.list_id = $1
       ORDER BY c.created_at DESC`,
      [id]
    );
    res.json(result.rows);
  } catch (err) {
    console.error("❌ List contacts error:", err);
    res.status(500).json({ error: err.message });
  }
});

router.post("/:id/contacts", async (req, res) => {
  try {
    const { id: list_id } = req.params;
    const { name, phone_number, city } = req.body;
    
    if (!phone_number) {
      return res.status(400).json({ error: "Phone number is required" });
    }
    const cleanedPhone = normalizePhone(phone_number);
    if (cleanedPhone.length < 10) {
      return res.status(400).json({ error: "Valid 10-digit mobile number is required" });
    }
    const dup = await db.query(
      `SELECT cl.id, cl.name FROM contact_list_members clm
         JOIN contacts c ON c.id = clm.contact_id
         JOIN contact_lists cl ON cl.id = clm.list_id
        WHERE c.phone_number = $1 LIMIT 1`,
      [cleanedPhone]
    );
    if (dup.rows.length) {
      const sameList = String(dup.rows[0].id) === String(list_id);
      return res.status(409).json({
        error: sameList
          ? "यह नंबर इसी लिस्ट में पहले से है।"
          : `यह नंबर पहले से "${dup.rows[0].name}" लिस्ट में है। चाहें तो उसे इस लिस्ट में ट्रांसफर करें।`,
        existingListId: dup.rows[0].id,
        existingListName: dup.rows[0].name,
      });
    }
    
    const contactResult = await db.query(
      `INSERT INTO contacts (phone_number, name, city)
       VALUES ($1, $2, $3)
       ON CONFLICT (phone_number) DO UPDATE SET 
         name = COALESCE(NULLIF(EXCLUDED.name, ''), contacts.name),
         city = COALESCE(NULLIF(EXCLUDED.city, ''), contacts.city)
       RETURNING id`,
      [cleanedPhone, name || "", city || ""]
    );
    const contactId = contactResult.rows[0].id;
    
    await db.query(
      `INSERT INTO contact_list_members (list_id, contact_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [list_id, contactId]
    );

    res.status(201).json({ message: "Contact added to list successfully" });
  } catch (err) {
    console.error("❌ Add contact to list error:", err);
    res.status(500).json({ error: err.message });
  }
});

// Search a number or name across all lists
router.get("/search/all", async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    if (q.length < 2) return res.json([]);
    const digits = q.replace(/\D/g, "");
    const result = await db.query(
      `SELECT c.id, c.phone_number, c.name, c.city, cl.id AS list_id, cl.name AS list_name
         FROM contact_list_members clm
         JOIN contacts c ON c.id = clm.contact_id
         JOIN contact_lists cl ON cl.id = clm.list_id
        WHERE c.name ILIKE $1 OR c.city ILIKE $1 ${digits.length >= 3 ? "OR c.phone_number LIKE $2" : ""}
        ORDER BY c.name LIMIT 100`,
      digits.length >= 3 ? [`%${q}%`, `%${digits}%`] : [`%${q}%`]
    );
    res.json(result.rows);
  } catch (err) {
    console.error("❌ Contact search error:", err);
    res.status(500).json({ error: err.message });
  }
});

// Move a contact from this list to another list (chat history stays with the contact)
router.post("/:id/contacts/:contactId/move", async (req, res) => {
  try {
    const { id, contactId } = req.params;
    const { toListId } = req.body || {};
    if (!toListId) return res.status(400).json({ error: "toListId is required" });
    const target = await db.query(`SELECT id, name FROM contact_lists WHERE id = $1`, [toListId]);
    if (!target.rows.length) return res.status(404).json({ error: "Target list not found" });
    await db.query(`INSERT INTO contact_list_members (list_id, contact_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [toListId, contactId]);
    if (String(toListId) !== String(id)) {
      await db.query(`DELETE FROM contact_list_members WHERE list_id = $1 AND contact_id = $2`, [id, contactId]);
    }
    res.json({ message: `Contact moved to ${target.rows[0].name}` });
  } catch (err) {
    console.error("❌ Move contact error:", err);
    res.status(500).json({ error: err.message });
  }
});

// Remove a contact from a list only (the contact and its chats stay saved)
router.delete("/:id/contacts/:contactId", async (req, res) => {
  try {
    await db.query(`DELETE FROM contact_list_members WHERE list_id = $1 AND contact_id = $2`, [req.params.id, req.params.contactId]);
    res.json({ message: "Contact removed from list" });
  } catch (err) {
    console.error("❌ Remove contact from list error:", err);
    res.status(500).json({ error: err.message });
  }
});

// Edit a saved contact's name / city from the list screen
router.put("/:id/contacts/:contactId", async (req, res) => {
  try {
    const { name, city } = req.body || {};
    const r = await db.query(
      `UPDATE contacts SET name = COALESCE($2, name), city = COALESCE($3, city) WHERE id = $1 RETURNING id, phone_number, name, city`,
      [req.params.contactId, name ?? null, city ?? null]
    );
    res.json(r.rows[0] || {});
  } catch (err) {
    console.error("❌ Update contact error:", err);
    res.status(500).json({ error: err.message });
  }
});

router.delete("/:id", async (req, res) => {
  try {
    const { id } = req.params;
    
    // First remove all members of this list
    await db.query(`DELETE FROM contact_list_members WHERE list_id = $1`, [id]);
    
    // Then delete the list itself
    await db.query(`DELETE FROM contact_lists WHERE id = $1`, [id]);
    
    res.json({ message: "Contact list deleted successfully" });
  } catch (err) {
    console.error("❌ Delete contact list error:", err);
    res.status(500).json({ error: "Failed to delete list. It might be in use." });
  }
});

module.exports = router;
