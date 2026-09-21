import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import qrcode from "qrcode";
import pino from "pino";
import makeWASocket, {
    DisconnectReason,
    useMultiFileAuthState,
    fetchLatestBaileysVersion,
    Browsers,
    delay
} from "@whiskeysockets/baileys";
import db from "./database.js";
import { AIAgentService } from "./ai-agent.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const AUTH_BASE_DIR = path.join(__dirname, "../auth_info");
if (!fs.existsSync(AUTH_BASE_DIR)) {
    fs.mkdirSync(AUTH_BASE_DIR, { recursive: true });
}

// Map of active sockets: userId -> SessionObject
const activeSessions = new Map();

// Helper: Format recipient to valid WhatsApp JID
export function formatJid(target, countryCode = "") {
    if (!target) return "";
    let clean = target.toString().trim();

    if (clean.includes("@s.whatsapp.net") || clean.includes("@g.us")) {
        return clean;
    }

    clean = clean.replace(/[^0-9]/g, "");
    if (clean.startsWith("0")) {
        clean = clean.replace(/^0+/, "");
    }

    if (countryCode) {
        const cleanCode = countryCode.toString().replace(/[^0-9]/g, "");
        if (cleanCode && !clean.startsWith(cleanCode)) {
            clean = `${cleanCode}${clean}`;
        }
    }

    return `${clean}@s.whatsapp.net`;
}

// Helper: Detect media type
function detectMediaType(mimetype, fileName = "") {
    const ext = path.extname(fileName).toLowerCase();
    if (mimetype.startsWith("image/") || [".jpg", ".jpeg", ".png", ".webp", ".gif"].includes(ext)) {
        return "image";
    }
    if (mimetype.startsWith("video/") || [".mp4", ".mov", ".mkv", ".avi"].includes(ext)) {
        return "video";
    }
    if (mimetype.startsWith("audio/") || [".mp3", ".ogg", ".wav", ".m4a"].includes(ext)) {
        return "audio";
    }
    return "document";
}

export class WhatsAppMultiManager {
    /**
     * Get or initialize a user's WhatsApp socket
     */
    static async getSession(userId) {
        if (activeSessions.has(userId)) {
            return activeSessions.get(userId);
        }
        return await this.initUserSession(userId);
    }

    /**
     * Initialize WhatsApp connection for a specific user
     */
    static async initUserSession(userId) {
        const userAuthDir = path.join(AUTH_BASE_DIR, `user_${userId}`);
        if (!fs.existsSync(userAuthDir)) {
            fs.mkdirSync(userAuthDir, { recursive: true });
        }

        const sessionObj = {
            userId,
            socket: null,
            qr: null,
            status: "CONNECTING",
            phone: null,
            reconnectTimer: null
        };
        activeSessions.set(userId, sessionObj);

        // Update DB
        db.prepare(`
            INSERT INTO sessions (user_id, status) VALUES (?, 'CONNECTING')
            ON CONFLICT(user_id) DO UPDATE SET status = 'CONNECTING'
        `).run(userId);

        const { state, saveCreds } = await useMultiFileAuthState(userAuthDir);
        const { version } = await fetchLatestBaileysVersion();

        const sock = makeWASocket({
            version,
            auth: state,
            printQRInTerminal: false,
            logger: pino({ level: "silent" }),
            browser: Browsers.macOS("Desktop"),
            syncFullHistory: false,
            markOnlineOnConnect: true,
            generateHighQualityLinkPreview: true,
        });

        sessionObj.socket = sock;

        sock.ev.on("creds.update", saveCreds);

        sock.ev.on("connection.update", async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                sessionObj.qr = await qrcode.toDataURL(qr, { scale: 8 });
                sessionObj.status = "QR_READY";

                db.prepare(`
                    UPDATE sessions SET status = 'QR_READY', qr = ? WHERE user_id = ?
                `).run(sessionObj.qr, userId);
            }

            if (connection === "open") {
                sessionObj.status = "CONNECTED";
                sessionObj.qr = null;
                const phone = sock.user?.id?.split(":")[0] || sock.user?.id?.split("@")[0] || "Unknown";
                sessionObj.phone = phone;

                db.prepare(`
                    UPDATE sessions SET status = 'CONNECTED', phone = ?, qr = NULL, last_active = CURRENT_TIMESTAMP 
                    WHERE user_id = ?
                `).run(phone, userId);

                console.log(`[WhatsApp Manager] User ${userId} connected as +${phone}`);
            }

            if (connection === "close") {
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

                sessionObj.status = "DISCONNECTED";
                sessionObj.qr = null;

                db.prepare(`
                    UPDATE sessions SET status = 'DISCONNECTED', qr = NULL WHERE user_id = ?
                `).run(userId);

                console.log(`[WhatsApp Manager] User ${userId} disconnected. Reason: ${statusCode || "unknown"}`);

                if (shouldReconnect) {
                    if (sessionObj.reconnectTimer) clearTimeout(sessionObj.reconnectTimer);
                    sessionObj.reconnectTimer = setTimeout(() => {
                        console.log(`[WhatsApp Manager] Auto-reconnecting User ${userId}...`);
                        this.initUserSession(userId);
                    }, 4000);
                } else {
                    console.log(`[WhatsApp Manager] User ${userId} logged out. Clearing auth.`);
                    activeSessions.delete(userId);
                    if (fs.existsSync(userAuthDir)) {
                        fs.rmSync(userAuthDir, { recursive: true, force: true });
                    }
                }
            }
        });

        // Inbound message routing to AI Agent
        sock.ev.on("messages.upsert", async ({ messages, type }) => {
            if (type !== "notify") return;
            for (const msg of messages) {
                if (msg.key.fromMe) continue;
                await AIAgentService.handleIncomingMessage(userId, msg, sock);
            }
        });

        return sessionObj;
    }

    /**
     * Request pairing code for user's phone
     */
    static async requestPairingCode(userId, rawPhone, countryCode = "") {
        const session = await this.getSession(userId);
        if (!session.socket) {
            throw new Error("WhatsApp socket not ready yet. Please wait.");
        }
        if (session.status === "CONNECTED") {
            throw new Error("Already connected to WhatsApp");
        }

        let cleanPhone = rawPhone.toString().replace(/[^0-9]/g, "");
        if (cleanPhone.startsWith("0")) cleanPhone = cleanPhone.replace(/^0+/, "");
        if (countryCode) {
            const cleanCode = countryCode.toString().replace(/[^0-9]/g, "");
            if (cleanCode && !cleanPhone.startsWith(cleanCode)) {
                cleanPhone = `${cleanCode}${cleanPhone}`;
            }
        }

        const code = await session.socket.requestPairingCode(cleanPhone);
        const formatted = code ? code.match(/.{1,4}/g)?.join("-") : code;

        db.prepare(`UPDATE sessions SET pairing_code = ? WHERE user_id = ?`).run(formatted, userId);
        return { pairingCode: formatted, phone: cleanPhone };
    }

    /**
     * Send text message on behalf of user
     */
    static async sendTextMessage(userId, to, text, countryCode = "", typingDelay = 1000) {
        const session = await this.getSession(userId);
        if (!session.socket || session.status !== "CONNECTED") {
            throw new Error("WhatsApp is not connected for this user.");
        }

        const jid = formatJid(to, countryCode);
        let targetJid = jid;

        if (!jid.endsWith("@g.us")) {
            const results = await session.socket.onWhatsApp(jid);
            const check = results && results[0];
            if (!check || !check.exists) {
                throw new Error(`Number +${jid.split("@")[0]} is not registered on WhatsApp.`);
            }
            targetJid = check.jid;
        }

        if (typingDelay > 0) {
            await session.socket.sendPresenceUpdate("composing", targetJid);
            await delay(typingDelay);
            await session.socket.sendPresenceUpdate("paused", targetJid);
        }

        const result = await session.socket.sendMessage(targetJid, { text });

        // Log to DB
        db.prepare(`
            INSERT INTO message_logs (user_id, from_jid, to_jid, direction, content, is_ai_reply)
            VALUES (?, ?, ?, 'OUTBOUND', ?, 0)
        `).run(userId, session.phone || "", targetJid, text);

        return { success: true, messageId: result.key.id, to: targetJid };
    }

    /**
     * Send file/document/media on behalf of user
     */
    static async sendFile(userId, { to, fileUrl, filePath, base64, fileName = "file", caption = "", mimetype = "", countryCode = "" }) {
        const session = await this.getSession(userId);
        if (!session.socket || session.status !== "CONNECTED") {
            throw new Error("WhatsApp is not connected for this user.");
        }

        const jid = formatJid(to, countryCode);
        let targetJid = jid;

        if (!jid.endsWith("@g.us")) {
            const results = await session.socket.onWhatsApp(jid);
            const check = results && results[0];
            if (!check || !check.exists) {
                throw new Error(`Number +${jid.split("@")[0]} is not registered on WhatsApp.`);
            }
            targetJid = check.jid;
        }

        let mediaPayload = null;
        if (fileUrl) {
            mediaPayload = { url: fileUrl };
        } else if (filePath) {
            if (!fs.existsSync(filePath)) throw new Error(`File not found: ${filePath}`);
            mediaPayload = fs.readFileSync(filePath);
        } else if (base64) {
            const clean = base64.replace(/^data:.*?;base64,/, "");
            mediaPayload = Buffer.from(clean, "base64");
        } else {
            throw new Error("No file content provided");
        }

        const inferredMime = mimetype || "application/octet-stream";
        const mediaType = detectMediaType(inferredMime, fileName);

        let messageContent = {};
        if (mediaType === "image") messageContent = { image: mediaPayload, caption };
        else if (mediaType === "video") messageContent = { video: mediaPayload, caption };
        else if (mediaType === "audio") messageContent = { audio: mediaPayload, mimetype: inferredMime };
        else messageContent = { document: mediaPayload, mimetype: inferredMime, fileName, caption };

        const result = await session.socket.sendMessage(targetJid, messageContent);

        // Log to DB
        db.prepare(`
            INSERT INTO message_logs (user_id, from_jid, to_jid, direction, content, is_ai_reply)
            VALUES (?, ?, ?, 'OUTBOUND', ?, 0)
        `).run(userId, session.phone || "", targetJid, `[File: ${fileName}] ${caption}`);

        return { success: true, messageId: result.key.id, to: targetJid, type: mediaType };
    }

    /**
     * Disconnect and clear user session
     */
    static async logoutUser(userId) {
        const session = activeSessions.get(userId);
        if (session && session.socket) {
            try {
                await session.socket.logout();
            } catch { /* ignore */ }
        }

        activeSessions.delete(userId);
        const userAuthDir = path.join(AUTH_BASE_DIR, `user_${userId}`);
        if (fs.existsSync(userAuthDir)) {
            fs.rmSync(userAuthDir, { recursive: true, force: true });
        }

        db.prepare(`UPDATE sessions SET status = 'DISCONNECTED', qr = NULL, pairing_code = NULL WHERE user_id = ?`).run(userId);
        return { success: true };
    }

    /**
     * Boot all existing user sessions on server startup
     */
    static async bootExistingSessions() {
        if (!fs.existsSync(AUTH_BASE_DIR)) return;
        const entries = fs.readdirSync(AUTH_BASE_DIR);

        for (const entry of entries) {
            if (entry.startsWith("user_")) {
                const userId = parseInt(entry.replace("user_", ""), 10);
                if (!isNaN(userId)) {
                    console.log(`[WhatsApp Manager] Restoring existing session for User ${userId}...`);
                    this.initUserSession(userId).catch(err => {
                        console.error(`[WhatsApp Manager] Failed to restore session for User ${userId}:`, err.message);
                    });
                }
            }
        }
    }
}
