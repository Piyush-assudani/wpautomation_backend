const express = require("express");
const multer = require("multer");
const router = express.Router();
const { getTemplates, createTemplate, uploadTemplateSampleMedia } = require("../services/metaApi");

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 16 * 1024 * 1024 },
});

router.get("/", async (req, res) => {
  try {
    const templates = await getTemplates();
    res.json(templates);
  } catch (err) {
    console.error("❌ Fetch templates error:", err);
    res.status(500).json({ error: err.message || "Failed to fetch templates" });
  }
});

router.post("/", upload.single("headerFile"), async (req, res) => {
  try {
    const { name, language, category, text, headerType = "NONE", headerText, footerText } = req.body;
    let buttons = req.body.buttons;

    if (typeof buttons === "string") {
      try {
        buttons = JSON.parse(buttons);
      } catch {
        buttons = [];
      }
    }

    if (!name || !language || !category || !text) {
      return res.status(400).json({ error: "Missing required fields: name, language, category, text" });
    }

    let headerHandle = null;
    if (["IMAGE", "VIDEO", "DOCUMENT"].includes(headerType)) {
      if (!req.file) {
        return res.status(400).json({
          error: `Please upload a sample ${headerType.toLowerCase()} file for the template header.`,
        });
      }
      headerHandle = await uploadTemplateSampleMedia(
        req.file.buffer,
        req.file.originalname,
        req.file.mimetype,
        req.file.size
      );
    }

    const result = await createTemplate(
      name,
      language,
      category,
      text,
      headerType,
      headerText,
      footerText,
      buttons,
      headerHandle
    );
    res.json({ success: true, data: result });
  } catch (err) {
    console.error("❌ Create template error:", err);
    res.status(500).json({ error: err.message || "Failed to create template" });
  }
});

module.exports = router;
