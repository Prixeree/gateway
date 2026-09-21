import db from "./database.js";
import { delay } from "@whiskeysockets/baileys";

// In-memory conversation history buffer: key -> array of messages
// key: `${userId}:${fromJid}`
const conversationHistory = new Map();
const MAX_HISTORY = 10;

export class AIAgentService {
    /**
     * Process an incoming message and generate an AI reply if enabled
     */
    static async handleIncomingMessage(userId, msg, sock) {
        try {
            if (!msg.message || msg.key.fromMe) return;

            const fromJid = msg.key.remoteJid;
            const isGroup = fromJid.endsWith("@g.us");

            // Extract message text
            const userText = msg.message?.conversation ||
                             msg.message?.extendedTextMessage?.text ||
                             msg.message?.imageMessage?.caption ||
                             msg.message?.videoMessage?.caption ||
                             msg.message?.documentMessage?.caption || "";

            if (!userText.trim()) return;

            // Log inbound message to SQLite
            db.prepare(`
                INSERT INTO message_logs (user_id, from_jid, to_jid, direction, content, is_ai_reply)
                VALUES (?, ?, ?, 'INBOUND', ?, 0)
            `).run(userId, fromJid, sock?.user?.id || "", userText);

            // Fetch user's AI config
            const config = db.prepare("SELECT * FROM ai_configs WHERE user_id = ?").get(userId);
            if (!config || !config.is_enabled) {
                return;
            }

            // Check Scope
            if (config.scope === "ALL_PRIVATE" && isGroup) {
                return; // Ignore groups if scope is private chats only
            }

            if (config.scope === "KEYWORD_ONLY") {
                const trigger = (config.keyword_trigger || "").toLowerCase().trim();
                if (!trigger || !userText.toLowerCase().includes(trigger)) {
                    return; // Ignore if trigger keyword not found
                }
            }

            // Contact & Client Permission Check
            const pushName = msg.pushName || "";
            const cleanPhone = fromJid.split("@")[0].replace(/[^0-9]/g, "");
            let contact = db.prepare("SELECT * FROM contacts WHERE user_id = ? AND (jid = ? OR phone = ?)").get(userId, fromJid, cleanPhone);
            let contactInfoText = "";

            if (contact) {
                // Check if user has explicitly allowed AI to message this contact
                if (!contact.ai_allowed) {
                    console.log(`[AI Agent] Skipped: AI is disabled for contact "${contact.name || cleanPhone}"`);
                    return;
                }
                contactInfoText = `\n\n[Current Contact Context]\nName: ${contact.name || pushName}\nCategory: ${contact.category}\nNotes: ${contact.notes || "None"}`;
            } else {
                // Sender is an UNKNOWN number
                const replyToUnknown = config.reply_unknown !== 0;
                if (!replyToUnknown) {
                    console.log(`[AI Agent] Skipped: Incoming message from unknown number +${cleanPhone} (Auto-reply to unknown numbers is disabled)`);
                    return;
                }

                // Auto-register unknown number in contacts as a LEAD for user visibility
                try {
                    db.prepare(`
                        INSERT INTO contacts (user_id, jid, phone, name, category, ai_allowed)
                        VALUES (?, ?, ?, ?, 'LEAD', 1)
                        ON CONFLICT(user_id, jid) DO UPDATE SET updated_at = CURRENT_TIMESTAMP
                    `).run(userId, fromJid, cleanPhone, pushName || `+${cleanPhone}`);
                } catch { /* ignore */ }

                contactInfoText = `\n\n[Current Contact Context]\nNew Inquirer (Name: ${pushName || "Unknown"}, Phone: +${cleanPhone})`;
            }

            const apiKey = config.api_key?.trim() || process.env.GEMINI_API_KEY;
            if (!apiKey) {
                console.warn(`[AI Agent] User ${userId} has AI enabled but no Gemini API key configured.`);
                return;
            }

            // Retrieve or initialize conversation history
            const historyKey = `${userId}:${fromJid}`;
            let history = conversationHistory.get(historyKey) || [];

            // Add user message to history
            history.push({
                role: "user",
                parts: [{ text: userText }]
            });

            // Keep history within limit
            if (history.length > MAX_HISTORY) {
                history = history.slice(-MAX_HISTORY);
            }

            // Simulate typing presence
            await sock.sendPresenceUpdate("composing", fromJid);

            // Call Google Gemini API
            const modelName = config.model || "gemini-3.0-flash";
            const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${apiKey}`;

            const response = await fetch(endpoint, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    systemInstruction: {
                        parts: [{ text: (config.system_prompt || "You are a helpful WhatsApp AI assistant.") + contactInfoText }]
                    },
                    contents: history,
                    generationConfig: {
                        temperature: 0.7,
                        maxOutputTokens: 600
                    }
                })
            });

            if (!response.ok) {
                const errBody = await response.text();
                console.error(`[AI Agent Error] Gemini API responded with ${response.status}:`, errBody);
                await sock.sendPresenceUpdate("paused", fromJid);
                return;
            }

            const data = await response.json();
            const aiReply = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();

            if (!aiReply) {
                await sock.sendPresenceUpdate("paused", fromJid);
                return;
            }

            // Natural typing delay
            const replyDelay = config.reply_delay_ms || 1500;
            if (replyDelay > 0) {
                await delay(replyDelay);
            }

            // Send reply via WhatsApp
            const sendResult = await sock.sendMessage(fromJid, { text: aiReply });
            await sock.sendPresenceUpdate("paused", fromJid);

            console.log(`[AI Agent] Replied to ${fromJid} (User: ${userId}) | Model: ${modelName}`);

            // Append model response to conversation history
            history.push({
                role: "model",
                parts: [{ text: aiReply }]
            });
            conversationHistory.set(historyKey, history);

            // Log outbound AI reply to SQLite
            db.prepare(`
                INSERT INTO message_logs (user_id, from_jid, to_jid, direction, content, is_ai_reply)
                VALUES (?, ?, ?, 'OUTBOUND', ?, 1)
            `).run(userId, sock?.user?.id || "", fromJid, aiReply);

        } catch (err) {
            console.error("[AI Agent Execution Error]", err);
            try {
                if (sock && msg?.key?.remoteJid) {
                    await sock.sendPresenceUpdate("paused", msg.key.remoteJid);
                }
            } catch { /* ignore */ }
        }
    }

    /**
     * Clear conversational memory for a specific chat
     */
    static clearChatHistory(userId, fromJid) {
        conversationHistory.delete(`${userId}:${fromJid}`);
    }
}
