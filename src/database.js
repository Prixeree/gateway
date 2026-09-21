import Database from "better-sqlite3";
import bcrypt from "bcryptjs";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_DIR = path.join(__dirname, "../data");
if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

const db = new Database(path.join(DATA_DIR, "gateway.db"));

// Enable WAL mode for better concurrency
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

// Initialize Schema
db.exec(`
    CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        name TEXT,
        role TEXT DEFAULT 'USER',
        status TEXT DEFAULT 'ACTIVE',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS sessions (
        user_id INTEGER PRIMARY KEY,
        phone TEXT,
        status TEXT DEFAULT 'DISCONNECTED',
        qr TEXT,
        pairing_code TEXT,
        last_active DATETIME,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS ai_configs (
        user_id INTEGER PRIMARY KEY,
        is_enabled INTEGER DEFAULT 0,
        system_prompt TEXT DEFAULT 'You are a helpful and professional WhatsApp AI assistant. Reply concisely and politely.',
        model TEXT DEFAULT 'gemini-3.0-flash',
        api_key TEXT DEFAULT '',
        reply_delay_ms INTEGER DEFAULT 1500,
        scope TEXT DEFAULT 'ALL_PRIVATE',
        keyword_trigger TEXT DEFAULT '',
        reply_unknown INTEGER DEFAULT 1,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS contacts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        jid TEXT NOT NULL,
        phone TEXT NOT NULL,
        name TEXT,
        category TEXT DEFAULT 'CLIENT',
        ai_allowed INTEGER DEFAULT 1,
        notes TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, jid),
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS message_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        from_jid TEXT NOT NULL,
        to_jid TEXT,
        direction TEXT NOT NULL,
        content TEXT,
        is_ai_reply INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );
`);

// Safe column migrations
try {
    db.exec("ALTER TABLE ai_configs ADD COLUMN reply_unknown INTEGER DEFAULT 1");
} catch { /* column already exists */ }

// Seed default Admin if no users exist
const adminCount = db.prepare("SELECT COUNT(*) as count FROM users WHERE role = 'ADMIN'").get();
if (adminCount.count === 0) {
    const salt = bcrypt.genSaltSync(10);
    const hash = bcrypt.hashSync("admin123", salt);
    const insertAdmin = db.prepare(`
        INSERT INTO users (email, password_hash, name, role) 
        VALUES (?, ?, ?, 'ADMIN')
    `);
    const info = insertAdmin.run("admin@gateway.local", hash, "Super Admin");
    
    // Seed AI config for admin
    db.prepare(`
        INSERT INTO ai_configs (user_id, is_enabled, system_prompt) 
        VALUES (?, 0, 'You are an automated customer support assistant. Help the customer concisely and politely.')
    `).run(info.lastInsertRowid);

    console.log("✅ Seeded default admin: admin@gateway.local / admin123");
}

export default db;
