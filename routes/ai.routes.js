// server/routes/ai.routes.js
const express = require("express");
const router = express.Router();
const { protect } = require("../middleware/authMiddleware");
const { chatWithAssistant } = require("../controllers/ai.controller");

router.post("/chat", protect, chatWithAssistant);

module.exports = router;
