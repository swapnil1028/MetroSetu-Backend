// server/controllers/ai.controller.js
const { handleAssistantQuery } = require("../services/aiAssistantService");

exports.chatWithAssistant = async (req, res) => {
  try {
    if (!req.user?.id || req.user.role === "admin") {
      return res.status(403).json({ error: "Please sign in as a commuter to use MetroSathi AI." });
    }
    const { message, context } = req.body || {};
    if (!message || !String(message).trim()) {
      return res.status(400).json({ error: "message is required" });
    }
    const result = await handleAssistantQuery({
      userId: req.user.id,
      message,
      context: context || {},
    });
    res.json(result);
  } catch (err) {
    console.error("MetroSathi AI error:", err.message);
    res.status(500).json({ error: err.message || "AI assistant error" });
  }
};
