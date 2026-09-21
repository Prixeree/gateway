import express from "express";
import cors from "cors";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import db from "./src/database.js";
import { WhatsAppMultiManager } from "./src/whatsapp-manager.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = parseInt(process.env.PORT || "4000", 10);
const JWT_SECRET = process.env.JWT_SECRET || "gateway-jwt-super-secret-key-2026";

const app = express();
app.use(cors());
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ extended: true, limit: "50mb" }));
app.use(express.static(path.join(__dirname, "public")));

// -------------------------------------------------------------
// AUTHENTICATION MIDDLEWARES
// -------------------------------------------------------------
function authenticateToken(req, res, next) {
    const authHeader = req.headers["authorization"];
    const token = authHeader && authHeader.split(" ")[1];

    if (!token) {
        return res.status(401).json({ error: "Access token required" });
    }

    jwt.verify(token, JWT_SECRET, (err, user) => {
        if (err) return res.status(403).json({ error: "Invalid or expired token" });
        req.user = user;
        next();
    });
}

function requireAdmin(req, res, next) {
    if (req.user?.role !== "ADMIN") {
        return res.status(403).json({ error: "Admin access required" });
    }
    next();
}

// -------------------------------------------------------------
// PUBLIC & AUTH ROUTES
// -------------------------------------------------------------
app.post("/api/auth/login", (req, res) => {
    try {
        const { email, password } = req.body;
        if (!email || !password) {
            return res.status(400).json({ error: "Email and password are required" });
        }

        const user = db.prepare("SELECT * FROM users WHERE email = ?").get(email.toLowerCase().trim());
        if (!user) {
            return res.status(401).json({ error: "Invalid email or password" });
        }

        const validPassword = bcrypt.compareSync(password, user.password_hash);
        if (!validPassword) {
            return res.status(401).json({ error: "Invalid email or password" });
        }

        const token = jwt.sign(
            { id: user.id, email: user.email, name: user.name, role: user.role },
            JWT_SECRET,
            { expiresIn: "7d" }
        );

        res.json({
            token,
            user: {
                id: user.id,
                email: user.email,
                name: user.name,
                role: user.role
            }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post("/api/auth/register", (req, res) => {
    try {
        const { name, email, password } = req.body;
        if (!email || !password) {
            return res.status(400).json({ error: "Email and password are required" });
        }
        if (password.length < 6) {
            return res.status(400).json({ error: "Password must be at least 6 characters long" });
        }

        const cleanEmail = email.toLowerCase().trim();
        const existing = db.prepare("SELECT id FROM users WHERE email = ?").get(cleanEmail);
        if (existing) {
            return res.status(400).json({ error: "An account with this email already exists. Please log in." });
        }

        const hash = bcrypt.hashSync(password, 10);
        const insertUser = db.prepare(`
            INSERT INTO users (email, password_hash, name, role)
            VALUES (?, ?, ?, 'USER')
        `);
        const result = insertUser.run(cleanEmail, hash, name?.trim() || "User");
        const newUserId = result.lastInsertRowid;

        // Initialize AI config for the new user
        db.prepare(`
            INSERT INTO ai_configs (user_id, is_enabled, system_prompt)
            VALUES (?, 0, 'You are an automated WhatsApp customer service assistant. Reply helpfully, concisely, and politely.')
        `).run(newUserId);

        // Sign JWT for immediate login
        const token = jwt.sign(
            { id: newUserId, email: cleanEmail, name: name?.trim() || "User", role: "USER" },
            JWT_SECRET,
            { expiresIn: "7d" }
        );

        res.json({
            success: true,
            token,
            user: {
                id: newUserId,
                email: cleanEmail,
                name: name?.trim() || "User",
                role: "USER"
            }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get("/api/auth/me", authenticateToken, (req, res) => {
    const user = db.prepare("SELECT id, email, name, role, created_at FROM users WHERE id = ?").get(req.user.id);
    if (!user) return res.status(404).json({ error: "User not found" });
    res.json({ user });
});

// -------------------------------------------------------------
// ADMIN ROUTES (Admin Only)
// -------------------------------------------------------------
app.get("/api/admin/metrics", authenticateToken, requireAdmin, (req, res) => {
    try {
        const totalUsers = db.prepare("SELECT COUNT(*) as count FROM users").get().count;
        const activeSessions = db.prepare("SELECT COUNT(*) as count FROM sessions WHERE status = 'CONNECTED'").get().count;
        const totalAiMessages = db.prepare("SELECT COUNT(*) as count FROM message_logs WHERE is_ai_reply = 1").get().count;
        const totalMessages = db.prepare("SELECT COUNT(*) as count FROM message_logs").get().count;

        res.json({
            totalUsers,
            activeSessions,
            totalAiMessages,
            totalMessages
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get("/api/admin/users", authenticateToken, requireAdmin, (req, res) => {
    try {
        const users = db.prepare(`
            SELECT 
                u.id, u.email, u.name, u.role, u.status as user_status, u.created_at,
                s.phone, s.status as session_status, s.last_active,
                a.is_enabled as ai_enabled, a.model as ai_model
            FROM users u
            LEFT JOIN sessions s ON u.id = s.user_id
            LEFT JOIN ai_configs a ON u.id = a.user_id
            ORDER BY u.id DESC
        `).all();
        res.json({ users });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post("/api/admin/users", authenticateToken, requireAdmin, (req, res) => {
    try {
        const { email, password, name, role = "USER" } = req.body;
        if (!email || !password) {
            return res.status(400).json({ error: "Email and password are required" });
        }

        const existing = db.prepare("SELECT id FROM users WHERE email = ?").get(email.toLowerCase().trim());
        if (existing) {
            return res.status(400).json({ error: "A user with this email already exists" });
        }

        const hash = bcrypt.hashSync(password, 10);
        const insertUser = db.prepare(`
            INSERT INTO users (email, password_hash, name, role)
            VALUES (?, ?, ?, ?)
        `);
        const result = insertUser.run(email.toLowerCase().trim(), hash, name || "User", role);
        const newUserId = result.lastInsertRowid;

        // Initialize AI config
        db.prepare(`
            INSERT INTO ai_configs (user_id, is_enabled, system_prompt)
            VALUES (?, 0, 'You are an automated WhatsApp customer service assistant. Reply helpfully, concisely, and politely.')
        `).run(newUserId);

        res.json({
            success: true,
            user: { id: newUserId, email, name, role }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete("/api/admin/users/:id", authenticateToken, requireAdmin, async (req, res) => {
    try {
        const targetId = parseInt(req.params.id, 10);
        if (targetId === req.user.id) {
            return res.status(400).json({ error: "You cannot delete your own admin account" });
        }

        await WhatsAppMultiManager.logoutUser(targetId);
        db.prepare("DELETE FROM users WHERE id = ?").run(targetId);

        res.json({ success: true, message: `User ${targetId} deleted successfully` });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get("/api/admin/logs", authenticateToken, requireAdmin, (req, res) => {
    try {
        const logs = db.prepare(`
            SELECT 
                l.id, l.user_id, u.email as user_email, u.name as user_name,
                l.from_jid, l.to_jid, l.direction, l.content, l.is_ai_reply, l.created_at
            FROM message_logs l
            LEFT JOIN users u ON l.user_id = u.id
            ORDER BY l.id DESC
            LIMIT 50
        `).all();
        res.json({ logs });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// -------------------------------------------------------------
// USER ROUTES (For Logged In Users)
// -------------------------------------------------------------
app.get("/api/user/session", authenticateToken, async (req, res) => {
    try {
        const session = await WhatsAppMultiManager.getSession(req.user.id);
        const row = db.prepare("SELECT * FROM sessions WHERE user_id = ?").get(req.user.id);

        res.json({
            status: session.status || row?.status || "DISCONNECTED",
            connected: session.status === "CONNECTED",
            phone: session.phone || row?.phone || null,
            qr: session.qr || row?.qr || null,
            pairingCode: row?.pairing_code || null
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post("/api/user/pair", authenticateToken, async (req, res) => {
    try {
        const { phone, countryCode = "" } = req.body;
        if (!phone) {
            return res.status(400).json({ error: "Phone number is required" });
        }

        const result = await WhatsAppMultiManager.requestPairingCode(req.user.id, phone, countryCode);
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get("/api/user/ai-config", authenticateToken, (req, res) => {
    try {
        let config = db.prepare("SELECT * FROM ai_configs WHERE user_id = ?").get(req.user.id);
        if (!config) {
            db.prepare(`
                INSERT INTO ai_configs (user_id, is_enabled) VALUES (?, 0)
            `).run(req.user.id);
            config = db.prepare("SELECT * FROM ai_configs WHERE user_id = ?").get(req.user.id);
        }
        res.json({ config });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post("/api/user/ai-config", authenticateToken, (req, res) => {
    try {
        const { is_enabled, system_prompt, model, api_key, reply_delay_ms, scope, keyword_trigger, reply_unknown } = req.body;

        db.prepare(`
            INSERT INTO ai_configs (user_id, is_enabled, system_prompt, model, api_key, reply_delay_ms, scope, keyword_trigger, reply_unknown)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET
                is_enabled = excluded.is_enabled,
                system_prompt = excluded.system_prompt,
                model = excluded.model,
                api_key = excluded.api_key,
                reply_delay_ms = excluded.reply_delay_ms,
                scope = excluded.scope,
                keyword_trigger = excluded.keyword_trigger,
                reply_unknown = excluded.reply_unknown
        `).run(
            req.user.id,
            is_enabled ? 1 : 0,
            system_prompt || "",
            model || "gemini-3.0-flash",
            api_key || "",
            parseInt(reply_delay_ms || "1500", 10),
            scope || "ALL_PRIVATE",
            keyword_trigger || "",
            reply_unknown !== false && reply_unknown !== 0 ? 1 : 0
        );

        res.json({ success: true, message: "AI Configuration saved successfully" });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// -------------------------------------------------------------
// CONTACTS & PER-CONTACT AI MANAGEMENT
// -------------------------------------------------------------
app.get("/api/user/contacts", authenticateToken, (req, res) => {
    try {
        const contacts = db.prepare(`
            SELECT * FROM contacts WHERE user_id = ? ORDER BY id DESC
        `).all(req.user.id);
        res.json({ contacts });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post("/api/user/contacts", authenticateToken, (req, res) => {
    try {
        const { phone, name, category = "CLIENT", ai_allowed = 1, notes = "", countryCode = "" } = req.body;
        if (!phone) return res.status(400).json({ error: "Phone number is required" });

        let clean = phone.toString().replace(/[^0-9]/g, "");
        if (clean.startsWith("0")) clean = clean.replace(/^0+/, "");
        if (countryCode) {
            const code = countryCode.toString().replace(/[^0-9]/g, "");
            if (code && !clean.startsWith(code)) clean = `${code}${clean}`;
        }
        const jid = `${clean}@s.whatsapp.net`;

        db.prepare(`
            INSERT INTO contacts (user_id, jid, phone, name, category, ai_allowed, notes)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(user_id, jid) DO UPDATE SET
                name = excluded.name,
                category = excluded.category,
                ai_allowed = excluded.ai_allowed,
                notes = excluded.notes,
                updated_at = CURRENT_TIMESTAMP
        `).run(
            req.user.id,
            jid,
            clean,
            name?.trim() || `+${clean}`,
            category || "CLIENT",
            ai_allowed ? 1 : 0,
            notes || ""
        );

        res.json({ success: true, message: "Contact saved successfully" });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.patch("/api/user/contacts/:id/toggle-ai", authenticateToken, (req, res) => {
    try {
        const contactId = parseInt(req.params.id, 10);
        const { ai_allowed } = req.body;

        db.prepare(`
            UPDATE contacts SET ai_allowed = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ? AND user_id = ?
        `).run(ai_allowed ? 1 : 0, contactId, req.user.id);

        res.json({ success: true, message: "AI permission updated" });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete("/api/user/contacts/:id", authenticateToken, (req, res) => {
    try {
        const contactId = parseInt(req.params.id, 10);
        db.prepare("DELETE FROM contacts WHERE id = ? AND user_id = ?").run(contactId, req.user.id);
        res.json({ success: true, message: "Contact deleted" });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post("/api/user/send-text", authenticateToken, async (req, res) => {
    try {
        const { to, text, countryCode = "", typingDelay = 1000 } = req.body;
        if (!to || !text) {
            return res.status(400).json({ error: "Recipient ('to') and 'text' are required" });
        }

        const result = await WhatsAppMultiManager.sendTextMessage(req.user.id, to, text, countryCode, typingDelay);
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post("/api/user/send-file", authenticateToken, async (req, res) => {
    try {
        const { to, fileUrl, filePath, base64, fileName, caption, mimetype, countryCode } = req.body;
        if (!to || (!fileUrl && !filePath && !base64)) {
            return res.status(400).json({ error: "Recipient ('to') and file source are required" });
        }

        const result = await WhatsAppMultiManager.sendFile(req.user.id, {
            to, fileUrl, filePath, base64, fileName, caption, mimetype, countryCode
        });
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post("/api/user/logout", authenticateToken, async (req, res) => {
    try {
        await WhatsAppMultiManager.logoutUser(req.user.id);
        res.json({ success: true, message: "Logged out and WhatsApp session cleared" });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// -------------------------------------------------------------
// START SERVER
// -------------------------------------------------------------
app.listen(PORT, async () => {
    console.log(`\n======================================================`);
    console.log(`🚀 Multi-Tenant WhatsApp Gateway & AI Service`);
    console.log(`🌐 Dashboard & API: http://localhost:${PORT}`);
    console.log(`🔑 Default Admin: admin@gateway.local / admin123`);
    console.log(`======================================================\n`);

    // Restore existing user sessions
    await WhatsAppMultiManager.bootExistingSessions();
});
