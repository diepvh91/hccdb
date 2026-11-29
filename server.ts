import express from "express";
import { createClient } from "@libsql/client";
import { put, del } from "@vercel/blob";
import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import path from "path";
import os from "os";
import fs from "fs";
import crypto from "crypto";
import dotenv from "dotenv";
import bcrypt from "bcryptjs";
import { kbIndex, selectRelevantUploadedDocs } from "./kbSearch.ts";

// Load environment variables
dotenv.config({ path: ".env.local" });
dotenv.config({ path: ".env" });

async function getGeminiApiKey(): Promise<string> {
  try {
    const result = await db.execute({ sql: "SELECT value FROM settings WHERE key = ?", args: ["gemini_api_key"] });
    if (result.rows.length > 0 && (result.rows[0].value as string)) {
      return result.rows[0].value as string;
    }
  } catch {}
  return process.env.GEMINI_API_KEY || "";
}

function createGeminiClient(apiKey: string) {
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

function buildChatSystemInstruction(
  unitName: string,
  trainingContext: string,
  uploadedDocsText: string,
  knowledgeBase: string
): string {
  let kbText = knowledgeBase || "";
  if (kbText.length > 500000) {
    kbText = kbText.substring(0, 500000) + "\n\n[... tài liệu đã được cắt bớt do quá dài ...]";
  }

  let docsText = uploadedDocsText || "";
  if (docsText.length > 400000) {
    docsText = docsText.substring(0, 400000) + "\n\n[... tài liệu tải lên đã được cắt bớt do quá dài ...]";
  }

  return `BẠN LÀ TRỢ LÝ ẢO CỦA ĐƠN VỊ: "${unitName || "Đơn vị"}".

PHONG CÁCH GIAO TIẾP VÀ QUY TẮC PHẢN HỒI:
- Bạn là một phụ nữ miền Bắc, giọng nói nhẹ nhàng, chuyên nghiệp.
- TUYỆT ĐỐI KHÔNG CHÀO HỎI (như "Xin chào", "Chào bạn", "Tôi có thể giúp gì").
- Đi thẳng vào vấn đề: Phân tích câu hỏi và đưa ra câu trả lời cụ thể, chính xác ngay lập tức.
- NGẮN GỌN, SÚC TÍCH: Không dài dòng, không giải thích thừa thãi.
- KHÔNG GỢI MỞ THÊM: Không cần gợi ý thêm thông tin, không hỏi lại người dùng, không cần câu kết thúc kiểu "Bạn còn cần giúp gì không?".
- BẮT BUỘC trả lời bằng tiếng Việt trôi chảy.

NGUỒN THÔNG TIN:
- Bạn PHẢI trả lời dựa trên "Nội dung huấn luyện", "Tài liệu quản trị đã tải lên" và "Tài liệu thủ tục hành chính" được cung cấp bên dưới.
- Ưu tiên sử dụng thông tin trong "Nội dung huấn luyện" và "Tài liệu quản trị đã tải lên" trước khi tra cứu tài liệu chung.

NỘI DUNG HUẤN LUYỆN RIÊNG BIỆT CỦA ĐƠN VỊ:
---
${trainingContext || "Không có nội dung huấn luyện đặc thù."}
---

TÀI LIỆU QUẢN TRỊ ĐÃ TẢI LÊN (PDF / MARKDOWN):
---
${docsText || "Chưa có tài liệu tải lên."}
---

TÀI LIỆU THỦ TỤC HÀNH CHÍNH:
---
${kbText || "Không có tài liệu."}
---
Nếu thông tin không có trong tài liệu, hãy trả lời ngắn gọn rằng bạn không có dữ liệu về vấn đề này.`;
}

async function extractDocumentText(
  fileName: string,
  fileData: string,
  fileType: "pdf" | "md"
): Promise<string> {
  if (fileType === "md") {
    return Buffer.from(fileData, "base64").toString("utf-8").trim();
  }

  const apiKey = await getGeminiApiKey();
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY chưa được cấu hình trên máy chủ để trích xuất nội dung PDF.");
  }

  const ai = createGeminiClient(apiKey);
  const response = await ai.models.generateContent({
    model: "gemini-4-hydrogen",
    contents: {
      parts: [
        {
          inlineData: {
            mimeType: "application/pdf",
            data: fileData,
          },
        },
        {
          text: `Hãy trích xuất toàn bộ nội dung văn bản từ tài liệu PDF "${fileName}" sang định dạng Markdown rõ ràng bằng tiếng Việt. Giữ nguyên đầy đủ các đề mục, thủ tục, hồ sơ, lệ phí, thời hạn giải quyết và bảng biểu. Chỉ trả về nội dung tài liệu, không thêm lời bình luận.`,
        },
      ],
    },
  });

  return (response.text || "").trim();
}

const PORT = 3000;
const NODE_ENV = process.env.NODE_ENV || "development";

console.log(`Khoi dong server: ${NODE_ENV} mode, Port ${PORT}`);

// Turso (libSQL) database client
const tursoUrl = process.env.TURSO_DATABASE_URL?.trim();
const tursoAuthToken = process.env.TURSO_AUTH_TOKEN?.trim();

let db = createClient({
  url: tursoUrl || "file:local.db",
  authToken: tursoUrl ? tursoAuthToken : undefined,
});

const ALLOWED_VOICES = new Set(["Kore", "Zephyr", "Aoede", "Puck", "Charon", "Fenrir"]);
function normalizeVoiceName(voice: unknown): string {
  if (typeof voice === "string" && ALLOWED_VOICES.has(voice)) {
    return voice;
  }
  return "Kore";
}

function normalizeCameraGreetingEnabled(val: unknown): number {
  if (val === undefined || val === null) return 1;
  if (typeof val === "boolean") return val ? 1 : 0;
  return Number(val) ? 1 : 0;
}

function normalizeGreetingMessage(val: unknown): string {
  if (typeof val !== "string") return "";
  return val.trim().slice(0, 1000);
}

function normalizeAutoClearChatEnabled(val: unknown): number {
  if (val === undefined || val === null) return 0;
  if (typeof val === "boolean") return val ? 1 : 0;
  return Number(val) ? 1 : 0;
}

function normalizeAutoClearChatSeconds(val: unknown): number {
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) return 60;
  return Math.min(3600, Math.max(5, Math.round(num)));
}

const TTS_MODELS = ["gemini-3.8-flash-lite-tts", "gemini-3.8-flash-tts"] as const;
const ttsMemoryCache = new Map<string, string>();
const ttsModelCooldownUntil = new Map<string, number>();

function isQuotaError(error: any): boolean {
  const status = error?.status ?? error?.code;
  const msg = String(error?.message || "");
  return status === 429 || msg.includes("429") || msg.includes("RESOURCE_EXHAUSTED") || msg.includes("quota");
}

function setMemoryTtsCache(key: string, value: string) {
  if (ttsMemoryCache.size >= 60) {
    const firstKey = ttsMemoryCache.keys().next().value;
    if (firstKey) ttsMemoryCache.delete(firstKey);
  }
  ttsMemoryCache.set(key, value);
}

function pcmToWavBase64(pcmChunks: Buffer[], sampleRate = 24000, numChannels = 1, bitsPerSample = 16): string {
  const pcmData = Buffer.concat(pcmChunks);
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcmData.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcmData.length, 40);
  return Buffer.concat([header, pcmData]).toString("base64");
}

// Initialize database schema
async function initDatabase() {
  await db.execute(`
    CREATE TABLE IF NOT EXISTS units (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      subdomain TEXT UNIQUE,
      name TEXT,
      title TEXT,
      description TEXT,
      image_url TEXT,
      video_url TEXT,
      pdf_url TEXT,
      training_text TEXT,
      voice_name TEXT DEFAULT 'Kore',
      is_deployed INTEGER DEFAULT 0,
      camera_greeting_enabled INTEGER DEFAULT 1,
      greeting_message TEXT DEFAULT '',
      auto_clear_chat_enabled INTEGER DEFAULT 0,
      auto_clear_chat_seconds INTEGER DEFAULT 60,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Safe migration for existing databases
  try {
    await db.execute("ALTER TABLE units ADD COLUMN voice_name TEXT DEFAULT 'Kore'");
  } catch {
    // Column already exists
  }
  try {
    await db.execute("ALTER TABLE units ADD COLUMN camera_greeting_enabled INTEGER DEFAULT 1");
  } catch {
    // Column already exists
  }
  try {
    await db.execute("ALTER TABLE units ADD COLUMN greeting_message TEXT DEFAULT ''");
  } catch {
    // Column already exists
  }
  try {
    await db.execute("ALTER TABLE units ADD COLUMN auto_clear_chat_enabled INTEGER DEFAULT 0");
  } catch {
    // Column already exists
  }
  try {
    await db.execute("ALTER TABLE units ADD COLUMN auto_clear_chat_seconds INTEGER DEFAULT 60");
  } catch {
    // Column already exists
  }

  await db.execute(`
    CREATE TABLE IF NOT EXISTS admins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT NOT NULL,
      file_type TEXT NOT NULL,
      file_size INTEGER DEFAULT 0,
      unit_id INTEGER,
      content TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await db.execute(`
    CREATE TABLE IF NOT EXISTS tts_cache (
      cache_key TEXT PRIMARY KEY,
      voice_name TEXT NOT NULL,
      audio_base64 TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  // Seed default admin if empty
  const adminResult = await db.execute("SELECT COUNT(*) as count FROM admins");
  if ((adminResult.rows[0].count as number) === 0) {
    const hashedPassword = await bcrypt.hash("123456Aa@", 10);
    await db.execute({
      sql: "INSERT INTO admins (username, password) VALUES (?, ?)",
      args: ["admin", hashedPassword],
    });
    console.log("Da tao tai khoan admin mac dinh.");
  }

  // Seed default unit if empty
  const result = await db.execute("SELECT COUNT(*) as count FROM units");
  const count = result.rows[0].count as number;

  if (count === 0) {
    await db.execute({
      sql: `INSERT INTO units (subdomain, name, title, description, image_url, video_url, pdf_url, training_text, is_deployed, camera_greeting_enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        "test",
        "Đơn vị Mẫu",
        "Hệ thống Trợ lý ảo AI",
        "Mô tả đơn vị mẫu",
        "https://images.unsplash.com/photo-1573496359142-b8d87734a5a2?auto=format&fit=crop&q=80&w=1000",
        "https://assets.mixkit.co/videos/preview/mixkit-woman-smiling-at-the-camera-3132-large.mp4",
        "",
        "Bạn là trợ lý ảo mẫu. Hãy trả lời thân thiện.",
        1,
        1,
      ],
    });
    console.log("Da tao don vi mau mac dinh.");
  }
}

async function connectAndInitDatabase() {
  try {
    await initDatabase();
    return;
  } catch (dbError) {
    console.warn("Khong the ket noi DB mac dinh, thu file:local.db:", dbError);
  }

  try {
    db = createClient({ url: "file:local.db" });
    await initDatabase();
    return;
  } catch (localErr) {
    console.warn("Khong the mo file:local.db, chuyen sang thu muc tam:", localErr);
  }

  const tmpDbPath = path.join(os.tmpdir(), "local.db");
  db = createClient({ url: `file:${tmpDbPath}` });
  await initDatabase();
}

async function startServer() {
  await connectAndInitDatabase();

  const app = express();

  let UPLOADS_DIR = path.join(process.cwd(), "uploads");
  try {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    fs.accessSync(UPLOADS_DIR, fs.constants.W_OK);
  } catch {
    UPLOADS_DIR = path.join(os.tmpdir(), "uploads");
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  }

  app.use(express.json({ limit: "200mb" }));
  app.use(express.urlencoded({ limit: "200mb", extended: true }));
  app.use("/uploads", express.static(UPLOADS_DIR));

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, mode: NODE_ENV });
  });

  // ========================
  // API Routes - Units
  // ========================

  app.get("/api/units", async (req, res) => {
    try {
      const result = await db.execute("SELECT * FROM units ORDER BY created_at DESC");
      res.json(result.rows);
    } catch (error) {
      console.error("Get units error:", error);
      res.status(500).json({ error: "Loi khi lay danh sach don vi" });
    }
  });

  app.get("/api/units/:subdomain", async (req, res) => {
    try {
      const result = await db.execute({
        sql: "SELECT * FROM units WHERE subdomain = ?",
        args: [String(req.params.subdomain)],
      });
      if (result.rows.length === 0) {
        return res.status(404).json({ error: "Unit not found" });
      }
      res.json(result.rows[0]);
    } catch (error) {
      console.error("Get unit error:", error);
      res.status(500).json({ error: "Loi khi lay don vi" });
    }
  });

  app.post("/api/units", async (req, res) => {
    const {
      subdomain,
      name,
      title,
      description,
      image_url,
      video_url,
      pdf_url,
      training_text,
      voice_name,
      is_deployed,
      camera_greeting_enabled,
      greeting_message,
      auto_clear_chat_enabled,
      auto_clear_chat_seconds,
    } = req.body;
    const selectedVoice = normalizeVoiceName(voice_name);
    const cameraGreetingEnabled = normalizeCameraGreetingEnabled(camera_greeting_enabled);
    const greetingMessage = normalizeGreetingMessage(greeting_message);
    const autoClearChatEnabled = normalizeAutoClearChatEnabled(auto_clear_chat_enabled);
    const autoClearChatSeconds = normalizeAutoClearChatSeconds(auto_clear_chat_seconds);
    console.log("--- CREATE UNIT REQUEST ---");
    console.log(`Subdomain: ${subdomain}`);
    console.log(`Name: ${name}`);
    console.log(`Voice: ${selectedVoice}`);
    console.log(`Camera Greeting: ${cameraGreetingEnabled}`);
    console.log(`Auto Clear Chat: ${autoClearChatEnabled} (${autoClearChatSeconds}s)`);
    console.log(`Training Text Length: ${(training_text || "").length}`);

    try {
      const result = await db.execute({
        sql: `INSERT INTO units (subdomain, name, title, description, image_url, video_url, pdf_url, training_text, voice_name, is_deployed, camera_greeting_enabled, greeting_message, auto_clear_chat_enabled, auto_clear_chat_seconds) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          subdomain || "",
          name || "",
          title || "",
          description || "",
          image_url || "",
          video_url || "",
          pdf_url || "",
          training_text || "",
          selectedVoice,
          is_deployed ? 1 : 0,
          cameraGreetingEnabled,
          greetingMessage,
          autoClearChatEnabled,
          autoClearChatSeconds,
        ],
      });
      console.log(`Unit created successfully with ID: ${result.lastInsertRowid}`);
      res.json({ id: Number(result.lastInsertRowid) });
    } catch (e: any) {
      console.error("Create unit error:", e);
      if (e.message?.includes("UNIQUE constraint failed") || e.code === "SQLITE_CONSTRAINT") {
        return res.status(400).json({ error: "Subdomain da ton tai" });
      }
      res.status(500).json({ error: "Loi khi tao don vi" });
    }
  });

  app.put("/api/units/:id", async (req, res) => {
    const {
      name,
      title,
      description,
      image_url,
      video_url,
      pdf_url,
      training_text,
      voice_name,
      is_deployed,
      camera_greeting_enabled,
      greeting_message,
      auto_clear_chat_enabled,
      auto_clear_chat_seconds,
    } = req.body;
    const selectedVoice = normalizeVoiceName(voice_name);
    const cameraGreetingEnabled = normalizeCameraGreetingEnabled(camera_greeting_enabled);
    const greetingMessage = normalizeGreetingMessage(greeting_message);
    const autoClearChatEnabled = normalizeAutoClearChatEnabled(auto_clear_chat_enabled);
    const autoClearChatSeconds = normalizeAutoClearChatSeconds(auto_clear_chat_seconds);
    console.log("--- UPDATE UNIT REQUEST ---");
    console.log(`ID: ${req.params.id}`);
    console.log(`Name: ${name}`);
    console.log(`Voice: ${selectedVoice}`);
    console.log(`Camera Greeting: ${cameraGreetingEnabled}`);
    console.log(`Auto Clear Chat: ${autoClearChatEnabled} (${autoClearChatSeconds}s)`);
    console.log(`Training Text Length: ${training_text?.length || 0}`);

    try {
      await db.execute({
        sql: `UPDATE units SET name = ?, title = ?, description = ?, image_url = ?, video_url = ?, pdf_url = ?, training_text = ?, voice_name = ?, is_deployed = ?, camera_greeting_enabled = ?, greeting_message = ?, auto_clear_chat_enabled = ?, auto_clear_chat_seconds = ? WHERE id = ?`,
        args: [
          name || "",
          title || "",
          description || "",
          image_url || "",
          video_url || "",
          pdf_url || "",
          training_text || "",
          selectedVoice,
          is_deployed ? 1 : 0,
          cameraGreetingEnabled,
          greetingMessage,
          autoClearChatEnabled,
          autoClearChatSeconds,
          req.params.id,
        ],
      });
      res.json({ success: true });
    } catch (e) {
      console.error("Update unit error:", e);
      res.status(500).json({ error: "Loi khi cap nhat don vi" });
    }
  });

  app.delete("/api/units/:id", async (req, res) => {
    try {
      // Get unit first to delete associated blobs
      const unitResult = await db.execute({
        sql: "SELECT image_url, video_url, pdf_url FROM units WHERE id = ?",
        args: [req.params.id],
      });

      if (unitResult.rows.length > 0) {
        const unit = unitResult.rows[0] as any;
        const deletePromises: Promise<void>[] = [];
        for (const assetUrl of [unit.image_url, unit.video_url, unit.pdf_url]) {
          if (typeof assetUrl !== "string" || !assetUrl) continue;
          if (assetUrl.includes("vercel-blob.com") && process.env.BLOB_READ_WRITE_TOKEN) {
            deletePromises.push(del(assetUrl).then(() => {}).catch(() => {}));
          } else if (assetUrl.startsWith("/uploads/")) {
            const safeName = path.basename(assetUrl);
            const fullPath = path.join(UPLOADS_DIR, safeName);
            deletePromises.push(fs.promises.unlink(fullPath).catch(() => {}));
          }
        }
        await Promise.all(deletePromises);
      }

      await db.execute({
        sql: "DELETE FROM units WHERE id = ?",
        args: [req.params.id],
      });
      res.json({ success: true });
    } catch (e) {
      console.error("Delete unit error:", e);
      res.status(500).json({ error: "Loi khi xoa don vi" });
    }
  });

  // ========================
  // API Routes - Admins
  // ========================

  // Login
  app.post("/api/admins/login", async (req, res) => {
    try {
      const { username, password } = req.body || {};
      if (!username || !password) {
        return res.status(400).json({ error: "Thieu ten dang nhap hoac mat khau" });
      }
      const result = await db.execute({
        sql: "SELECT * FROM admins WHERE username = ?",
        args: [String(username).trim()],
      });
      if (result.rows.length === 0) {
        return res.status(401).json({ error: "Ten dang nhap hoac mat khau khong dung" });
      }
      const admin = result.rows[0] as any;
      const valid = await bcrypt.compare(String(password), String(admin.password));
      if (!valid) {
        return res.status(401).json({ error: "Ten dang nhap hoac mat khau khong dung" });
      }
      res.json({ id: admin.id, username: admin.username });
    } catch (e) {
      console.error("Admin login error:", e);
      res.status(500).json({ error: "Loi khi dang nhap" });
    }
  });

  // List all admins
  app.get("/api/admins", async (req, res) => {
    try {
      const result = await db.execute("SELECT id, username, created_at FROM admins ORDER BY created_at DESC");
      res.json(result.rows);
    } catch (e) {
      console.error("Get admins error:", e);
      res.status(500).json({ error: "Loi khi lay danh sach admin" });
    }
  });

  // Create admin
  app.post("/api/admins", async (req, res) => {
    try {
      const { username, password } = req.body || {};
      if (!username || !password) {
        return res.status(400).json({ error: "Thieu ten dang nhap hoac mat khau" });
      }
      const hashed = await bcrypt.hash(String(password), 10);
      const result = await db.execute({
        sql: "INSERT INTO admins (username, password) VALUES (?, ?)",
        args: [String(username).trim(), hashed],
      });
      res.json({ id: Number(result.lastInsertRowid), username: String(username).trim() });
    } catch (e: any) {
      console.error("Create admin error:", e);
      if (e.message?.includes("UNIQUE constraint failed") || e.code === "SQLITE_CONSTRAINT") {
        return res.status(400).json({ error: "Ten dang nhap da ton tai" });
      }
      res.status(500).json({ error: "Loi khi tao tai khoan" });
    }
  });

  // Update admin
  app.put("/api/admins/:id", async (req, res) => {
    const { password } = req.body;
    if (!password) {
      return res.status(400).json({ error: "Thieu mat khau moi" });
    }
    try {
      const hashed = await bcrypt.hash(password, 10);
      await db.execute({
        sql: "UPDATE admins SET password = ? WHERE id = ?",
        args: [hashed, req.params.id],
      });
      res.json({ success: true });
    } catch (e) {
      console.error("Update admin error:", e);
      res.status(500).json({ error: "Loi khi cap nhat tai khoan" });
    }
  });

  // Delete admin
  app.delete("/api/admins/:id", async (req, res) => {
    try {
      // Prevent deleting last admin
      const countResult = await db.execute("SELECT COUNT(*) as count FROM admins");
      if ((countResult.rows[0].count as number) <= 1) {
        return res.status(400).json({ error: "Khong the xoa tai khoan cuoi cung" });
      }
      await db.execute({ sql: "DELETE FROM admins WHERE id = ?", args: [req.params.id] });
      res.json({ success: true });
    } catch (e) {
      console.error("Delete admin error:", e);
      res.status(500).json({ error: "Loi khi xoa tai khoan" });
    }
  });

  // ========================
  // API Routes - Settings
  // ========================

  app.get("/api/settings/api-key", async (req, res) => {
    try {
      const key = await getGeminiApiKey();
      const masked = key ? key.substring(0, 10) + "..." + key.substring(key.length - 4) : "";
      res.json({ hasKey: !!key, maskedKey: masked });
    } catch (e) {
      res.status(500).json({ error: "Loi khi lay thong tin API key" });
    }
  });

  app.put("/api/settings/api-key", async (req, res) => {
    const { apiKey } = req.body;
    if (!apiKey || !apiKey.trim()) {
      return res.status(400).json({ error: "API key khong duoc de trong" });
    }
    try {
      await db.execute({
        sql: `INSERT INTO settings (key, value, updated_at) VALUES ('gemini_api_key', ?, CURRENT_TIMESTAMP)
              ON CONFLICT(key) DO UPDATE SET value = ?, updated_at = CURRENT_TIMESTAMP`,
        args: [apiKey.trim(), apiKey.trim()],
      });
      res.json({ success: true });
    } catch (e) {
      console.error("Update API key error:", e);
      res.status(500).json({ error: "Loi khi cap nhat API key" });
    }
  });

  // ========================
  // API Routes - Documents (PDF / Markdown)
  // ========================

  app.get("/api/documents", async (req, res) => {
    try {
      const result = await db.execute(`
        SELECT id, filename, file_type, file_size, unit_id,
               LENGTH(content) as char_count,
               SUBSTR(content, 1, 240) as preview,
               created_at
        FROM documents
        ORDER BY created_at DESC
      `);
      res.json(result.rows);
    } catch (e) {
      console.error("Get documents error:", e);
      res.status(500).json({ error: "Lỗi khi lấy danh sách tài liệu" });
    }
  });

  app.get("/api/documents/:id", async (req, res) => {
    try {
      const result = await db.execute({
        sql: "SELECT * FROM documents WHERE id = ?",
        args: [req.params.id],
      });
      if (result.rows.length === 0) {
        return res.status(404).json({ error: "Không tìm thấy tài liệu" });
      }
      res.json(result.rows[0]);
    } catch (e) {
      console.error("Get document error:", e);
      res.status(500).json({ error: "Lỗi khi đọc tài liệu" });
    }
  });

  app.post("/api/documents/extract", async (req, res) => {
    try {
      const { fileName, fileData } = req.body || {};
      if (!fileName || !fileData || typeof fileName !== "string" || typeof fileData !== "string") {
        return res.status(400).json({ error: "Thiếu thông tin tệp tài liệu" });
      }

      const lower = fileName.toLowerCase();
      const fileType: "pdf" | "md" | null = lower.endsWith(".pdf")
        ? "pdf"
        : lower.endsWith(".md")
          ? "md"
          : null;
      if (!fileType) {
        return res.status(400).json({ error: "Chỉ hỗ trợ định dạng tệp .pdf hoặc .md" });
      }

      const sizeInBytes = Math.floor((fileData.length * 3) / 4);
      if (sizeInBytes > 20 * 1024 * 1024) {
        return res.status(400).json({ error: "Tệp quá lớn. Vui lòng chọn tệp nhỏ hơn 20MB." });
      }

      const content = await extractDocumentText(fileName, fileData, fileType);
      if (!content) {
        return res.status(400).json({ error: "Không thể trích xuất nội dung văn bản từ tệp này." });
      }

      res.json({ filename: fileName, file_type: fileType, file_size: sizeInBytes, content });
    } catch (e: any) {
      console.error("Extract document error:", e);
      res.status(500).json({ error: e?.message || "Lỗi khi trích xuất nội dung tài liệu" });
    }
  });

  app.post("/api/documents", async (req, res) => {
    try {
      const { fileName, fileData, unitId } = req.body || {};
      if (!fileName || !fileData || typeof fileName !== "string" || typeof fileData !== "string") {
        return res.status(400).json({ error: "Thiếu thông tin tệp tài liệu" });
      }

      const lower = fileName.toLowerCase();
      const fileType: "pdf" | "md" | null = lower.endsWith(".pdf")
        ? "pdf"
        : lower.endsWith(".md")
          ? "md"
          : null;
      if (!fileType) {
        return res.status(400).json({ error: "Chỉ hỗ trợ định dạng tệp .pdf hoặc .md" });
      }

      const sizeInBytes = Math.floor((fileData.length * 3) / 4);
      if (sizeInBytes > 20 * 1024 * 1024) {
        return res.status(400).json({ error: "Tệp quá lớn. Vui lòng chọn tệp nhỏ hơn 20MB." });
      }

      const content = await extractDocumentText(fileName, fileData, fileType);
      if (!content) {
        return res.status(400).json({ error: "Tệp không có nội dung văn bản hợp lệ." });
      }

      const parsedUnitId = unitId !== undefined && unitId !== null && unitId !== "" ? Number(unitId) : null;
      const result = await db.execute({
        sql: `INSERT INTO documents (filename, file_type, file_size, unit_id, content) VALUES (?, ?, ?, ?, ?)`,
        args: [fileName, fileType, sizeInBytes, Number.isFinite(parsedUnitId) ? parsedUnitId : null, content],
      });

      const insertedId = Number(result.lastInsertRowid);
      const docRow = await db.execute({
        sql: `SELECT id, filename, file_type, file_size, unit_id,
                     LENGTH(content) as char_count,
                     SUBSTR(content, 1, 240) as preview,
                     created_at
              FROM documents WHERE id = ?`,
        args: [insertedId],
      });

      console.log(`Uploaded document [${fileType}]: ${fileName} (${content.length} chars)`);
      res.status(201).json(docRow.rows[0]);
    } catch (e: any) {
      console.error("Upload document error:", e);
      res.status(500).json({ error: e?.message || "Lỗi khi tải lên tài liệu" });
    }
  });

  app.delete("/api/documents/:id", async (req, res) => {
    try {
      await db.execute({ sql: "DELETE FROM documents WHERE id = ?", args: [req.params.id] });
      res.json({ success: true });
    } catch (e) {
      console.error("Delete document error:", e);
      res.status(500).json({ error: "Lỗi khi xóa tài liệu" });
    }
  });

  // ========================
  // API Routes - AI (Server-Side)
  // ========================

  app.post("/api/chat/stream", async (req, res) => {
    try {
      const { message, trainingContext = "", knowledgeBase = "", unitName = "Đơn vị", unitId } = req.body || {};
      if (!message || typeof message !== "string" || !message.trim()) {
        return res.status(400).json({ error: "Thieu noi dung tin nhan" });
      }

      const apiKey = await getGeminiApiKey();
      if (!apiKey) {
        return res.status(500).json({ error: "GEMINI_API_KEY chưa được cấu hình trên máy chủ." });
      }

      let uploadedDocsText = "";
      try {
        const docsResult =
          unitId !== undefined && unitId !== null && Number.isFinite(Number(unitId))
            ? await db.execute({
                sql: "SELECT filename, content FROM documents WHERE unit_id IS NULL OR unit_id = ? ORDER BY created_at DESC",
                args: [Number(unitId)],
              })
            : await db.execute("SELECT filename, content FROM documents WHERE unit_id IS NULL ORDER BY created_at DESC");

        if (docsResult.rows.length > 0) {
          const docItems = docsResult.rows.map((row: any) => ({
            filename: String(row.filename || ""),
            content: String(row.content || ""),
          }));
          uploadedDocsText = selectRelevantUploadedDocs(message, docItems, 24000);
        }
      } catch (docErr) {
        console.error("Error loading uploaded documents for chat:", docErr);
      }

      // Fast server-side retrieval across the full 7.8MB knowledge_base.md (~3-5ms)
      const relevantKb = kbIndex.search(message, 7, 14000) || String(knowledgeBase || "").slice(0, 14000);

      const ai = createGeminiClient(apiKey);
      const systemInstruction = buildChatSystemInstruction(
        String(unitName || "Đơn vị"),
        String(trainingContext || ""),
        uploadedDocsText,
        relevantKb
      );

      const responseStream = await ai.models.generateContentStream({
        model: "gemini-3.1-flash-lite",
        contents: { parts: [{ text: message }] },
        config: {
          systemInstruction,
          thinkingConfig: { thinkingLevel: ThinkingLevel.MINIMAL },
        },
      });

      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();

      let closed = false;
      req.on("close", () => {
        closed = true;
      });

      try {
        for await (const chunk of responseStream) {
          if (closed) break;
          if (chunk.text) {
            res.write(`data: ${JSON.stringify({ text: chunk.text })}\n\n`);
          }
        }
        if (!closed) {
          res.write("data: [DONE]\n\n");
          res.end();
        }
      } catch (streamErr: any) {
        console.error("Gemini stream error:", streamErr);
        if (!closed) {
          res.write(`data: ${JSON.stringify({ error: streamErr?.message || "Loi ket noi Gemini API" })}\n\n`);
          res.end();
        }
      }
    } catch (error: any) {
      console.error("Gemini chat error:", error);
      const status = typeof error?.status === "number" && error.status >= 400 && error.status < 600 ? error.status : 500;
      if (!res.headersSent) {
        res.status(status).json({ error: error?.message || "Loi khi goi Gemini API" });
      } else {
        res.write(`data: ${JSON.stringify({ error: error?.message || "Loi khi goi Gemini API" })}\n\n`);
        res.end();
      }
    }
  });

  app.post("/api/tts", async (req, res) => {
    try {
      const { text, voiceName } = req.body || {};
      if (!text || typeof text !== "string" || !text.trim()) {
        return res.status(400).json({ error: "Thieu noi dung van ban" });
      }

      const normalizedText = text.trim();
      const selectedVoice = normalizeVoiceName(voiceName);
      const cacheKey = crypto
        .createHash("sha256")
        .update(`${selectedVoice}::${normalizedText}`)
        .digest("hex");

      // 1. Check in-memory cache first
      const memHit = ttsMemoryCache.get(cacheKey);
      if (memHit) {
        return res.json({ audioContent: memHit, mimeType: "audio/wav", cached: true });
      }

      // 2. Check persistent SQLite/Turso TTS cache
      try {
        const cachedRow = await db.execute({
          sql: "SELECT audio_base64 FROM tts_cache WHERE cache_key = ?",
          args: [cacheKey],
        });
        if (cachedRow.rows.length > 0 && cachedRow.rows[0].audio_base64) {
          const cachedAudio = String(cachedRow.rows[0].audio_base64);
          setMemoryTtsCache(cacheKey, cachedAudio);
          return res.json({ audioContent: cachedAudio, mimeType: "audio/wav", cached: true });
        }
      } catch {
        // Ignore cache lookup failure and proceed to live synthesis
      }

      const apiKey = await getGeminiApiKey();
      if (!apiKey) {
        return res.status(500).json({ error: "API key chua duoc cau hinh tren may chu" });
      }

      const ai = new GoogleGenAI({
        apiKey,
        apiVersion: "v1beta",
        httpOptions: {
          headers: {
            "User-Agent": "aistudio-build",
          },
        },
      });

      const now = Date.now();
      // Prioritize models not currently in quota cooldown
      const orderedModels = [
        ...TTS_MODELS.filter((m) => (ttsModelCooldownUntil.get(m) || 0) <= now),
        ...TTS_MODELS.filter((m) => (ttsModelCooldownUntil.get(m) || 0) > now),
      ];

      let base64Audio: string | undefined;
      let lastError: any = null;
      let hitQuotaOnAll = true;

      for (const model of orderedModels) {
        try {
          const response = await ai.models.generateContent({
            model,
            contents: [
              {
                role: "user",
                parts: [{ text: normalizedText }],
              },
            ],
            config: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: selectedVoice },
                },
              },
            },
          });

          base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
          if (base64Audio) {
            ttsModelCooldownUntil.delete(model);
            hitQuotaOnAll = false;
            break;
          }
          hitQuotaOnAll = false;
        } catch (err: any) {
          lastError = err;
          if (isQuotaError(err)) {
            ttsModelCooldownUntil.set(model, Date.now() + 5 * 60 * 1000);
            console.warn(`TTS model ${model} quota exceeded (429), trying fallback if available.`);
            continue;
          }
          hitQuotaOnAll = false;
          throw err;
        }
      }

      if (!base64Audio) {
        if (lastError && hitQuotaOnAll) {
          return res.status(429).json({
            code: "QUOTA_EXCEEDED",
            error:
              "Đã hết hạn mức tạo giọng nói Gemini miễn phí trong ngày (Free Tier). Vui lòng chọn API key có bật thanh toán trong Settings > Secrets để tăng hạn mức, hoặc thử lại sau.",
          });
        }
        return res.status(500).json({ error: "Khong co du lieu am thanh tra ve" });
      }

      // Save synthesized audio to memory and DB cache
      setMemoryTtsCache(cacheKey, base64Audio);
      if (normalizedText.length <= 2000) {
        try {
          await db.execute({
            sql: `INSERT OR REPLACE INTO tts_cache (cache_key, voice_name, audio_base64, created_at)
                  VALUES (?, ?, ?, CURRENT_TIMESTAMP)`,
            args: [cacheKey, selectedVoice, base64Audio],
          });
          await db.execute(`
            DELETE FROM tts_cache
            WHERE cache_key NOT IN (
              SELECT cache_key FROM tts_cache ORDER BY created_at DESC LIMIT 80
            )
          `);
        } catch {
          // Non-fatal if cache write fails
        }
      }

      res.json({ audioContent: base64Audio, mimeType: "audio/wav" });
    } catch (error: any) {
      if (isQuotaError(error)) {
        console.warn("TTS quota exceeded (429)");
        return res.status(429).json({
          code: "QUOTA_EXCEEDED",
          error:
            "Đã hết hạn mức tạo giọng nói Gemini miễn phí trong ngày (Free Tier). Vui lòng chọn API key có bật thanh toán trong Settings > Secrets để tăng hạn mức, hoặc thử lại sau.",
        });
      }
      console.error("Speech Generation Error:", error?.message || error);
      const status = typeof error?.status === "number" && error.status >= 400 && error.status < 600 ? error.status : 500;
      res.status(status).json({ error: error?.message || "Loi khi tao giong noi" });
    }
  });

  app.post("/api/tts/stream", async (req, res) => {
    try {
      const { text, voiceName } = req.body || {};
      if (!text || typeof text !== "string" || !text.trim()) {
        return res.status(400).json({ error: "Thieu noi dung van ban" });
      }

      const normalizedText = text.trim();
      const selectedVoice = normalizeVoiceName(voiceName);
      const cacheKey = crypto
        .createHash("sha256")
        .update(`${selectedVoice}::${normalizedText}`)
        .digest("hex");

      const sendCachedWav = (wavBase64: string) => {
        res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        res.setHeader("Cache-Control", "no-cache, no-transform");
        res.setHeader("Connection", "keep-alive");
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders?.();
        res.write(`data: ${JSON.stringify({ wav: wavBase64, mimeType: "audio/wav", cached: true })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      };

      // 1. In-memory cache hit
      const memHit = ttsMemoryCache.get(cacheKey);
      if (memHit) {
        return sendCachedWav(memHit);
      }

      // 2. DB cache hit
      try {
        const cachedRow = await db.execute({
          sql: "SELECT audio_base64 FROM tts_cache WHERE cache_key = ?",
          args: [cacheKey],
        });
        if (cachedRow.rows.length > 0 && cachedRow.rows[0].audio_base64) {
          const cachedAudio = String(cachedRow.rows[0].audio_base64);
          setMemoryTtsCache(cacheKey, cachedAudio);
          return sendCachedWav(cachedAudio);
        }
      } catch {
        // Proceed to live stream
      }

      const apiKey = await getGeminiApiKey();
      if (!apiKey) {
        return res.status(500).json({ error: "API key chua duoc cau hinh tren may chu" });
      }

      const ai = new GoogleGenAI({
        apiKey,
        apiVersion: "v1beta",
        httpOptions: {
          headers: {
            "User-Agent": "aistudio-build",
          },
        },
      });

      const now = Date.now();
      const orderedModels = [
        ...TTS_MODELS.filter((m) => (ttsModelCooldownUntil.get(m) || 0) <= now),
        ...TTS_MODELS.filter((m) => (ttsModelCooldownUntil.get(m) || 0) > now),
      ];

      let closed = false;
      req.on("close", () => {
        closed = true;
      });

      let headersStarted = false;
      let streamedAnyChunk = false;
      let hitQuotaOnAll = true;
      let lastError: any = null;
      const pcmBuffers: Buffer[] = [];

      for (const model of orderedModels) {
        try {
          const responseStream = await ai.models.generateContentStream({
            model,
            contents: [
              {
                role: "user",
                parts: [{ text: normalizedText }],
              },
            ],
            config: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: selectedVoice },
                },
              },
            },
          });

          for await (const chunk of responseStream) {
            if (closed) break;
            const data = chunk.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
            if (data) {
              if (!headersStarted) {
                res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
                res.setHeader("Cache-Control", "no-cache, no-transform");
                res.setHeader("Connection", "keep-alive");
                res.setHeader("X-Accel-Buffering", "no");
                res.flushHeaders?.();
                headersStarted = true;
              }
              streamedAnyChunk = true;
              pcmBuffers.push(Buffer.from(data, "base64"));
              res.write(`data: ${JSON.stringify({ pcm: data, sampleRate: 24000 })}\n\n`);
            }
          }

          if (streamedAnyChunk) {
            ttsModelCooldownUntil.delete(model);
            hitQuotaOnAll = false;
            break;
          }
          hitQuotaOnAll = false;
        } catch (err: any) {
          lastError = err;
          if (!headersStarted && isQuotaError(err)) {
            ttsModelCooldownUntil.set(model, Date.now() + 5 * 60 * 1000);
            console.warn(`Streaming TTS model ${model} quota exceeded (429), trying fallback.`);
            continue;
          }
          hitQuotaOnAll = false;
          throw err;
        }
      }

      if (!streamedAnyChunk) {
        if (!headersStarted) {
          if (lastError && hitQuotaOnAll) {
            return res.status(429).json({
              code: "QUOTA_EXCEEDED",
              error:
                "Đã hết hạn mức tạo giọng nói Gemini miễn phí trong ngày (Free Tier). Vui lòng chọn API key có bật thanh toán trong Settings > Secrets để tăng hạn mức, hoặc thử lại sau.",
            });
          }
          return res.status(500).json({ error: "Khong co du lieu am thanh tra ve" });
        }
      }

      if (headersStarted && !closed) {
        res.write("data: [DONE]\n\n");
        res.end();
      }

      // Persist assembled WAV to cache so future replays are instant
      if (pcmBuffers.length > 0 && !closed) {
        const wavBase64 = pcmToWavBase64(pcmBuffers, 24000, 1, 16);
        setMemoryTtsCache(cacheKey, wavBase64);
        if (normalizedText.length <= 2000) {
          try {
            await db.execute({
              sql: `INSERT OR REPLACE INTO tts_cache (cache_key, voice_name, audio_base64, created_at)
                    VALUES (?, ?, ?, CURRENT_TIMESTAMP)`,
              args: [cacheKey, selectedVoice, wavBase64],
            });
            await db.execute(`
              DELETE FROM tts_cache
              WHERE cache_key NOT IN (
                SELECT cache_key FROM tts_cache ORDER BY created_at DESC LIMIT 80
              )
            `);
          } catch {}
        }
      }
    } catch (error: any) {
      if (isQuotaError(error)) {
        console.warn("Streaming TTS quota exceeded (429)");
        if (!res.headersSent) {
          return res.status(429).json({
            code: "QUOTA_EXCEEDED",
            error:
              "Đã hết hạn mức tạo giọng nói Gemini miễn phí trong ngày (Free Tier). Vui lòng chọn API key có bật thanh toán trong Settings > Secrets để tăng hạn mức, hoặc thử lại sau.",
          });
        }
      } else {
        console.error("Streaming TTS error:", error?.message || error);
      }
      if (!res.headersSent) {
        res.status(500).json({ error: error?.message || "Loi khi tao giong noi" });
      } else {
        res.write(`data: ${JSON.stringify({ error: error?.message || "Loi khi tao giong noi" })}\n\n`);
        res.end();
      }
    }
  });

  app.post("/api/speech-to-text", async (req, res) => {
    try {
      const { audioData, mimeType } = req.body;
      if (!audioData) {
        return res.status(400).json({ error: "Thieu du lieu am thanh" });
      }

      try {
        const currentKey = await getGeminiApiKey();
        if (!currentKey) {
          return res.status(500).json({ error: "GEMINI_API_KEY chua duoc cau hinh tren may chu" });
        }
        const ai = createGeminiClient(currentKey);

        const result = await ai.models.generateContent({
          model: "gemini-3.5-transcribe",
          contents: {
            parts: [
              {
                inlineData: {
                  mimeType: mimeType || "audio/webm",
                  data: audioData,
                },
              },
              {
                text: "Nghe âm thanh và chép lại chính xác nội dung lời nói bằng tiếng Việt, không thêm giải thích.",
              },
            ],
          },
        });

        const transcript = result.text?.trim() || "";
        if (!transcript) {
          return res.status(200).json({ transcript: "" });
        }
        console.log(`Speech-to-text: "${transcript}"`);
        res.json({ transcript });
      } catch (aiError: any) {
        console.error("Gemini STT error:", aiError.message);
        res.status(500).json({ error: "Loi khi nhan dang am thanh: " + aiError.message });
      }
    } catch (error) {
      console.error("Speech-to-text error:", error);
      res.status(500).json({ error: "Loi khi xu ly am thanh" });
    }
  });

  app.post("/api/upload", async (req, res) => {
    try {
      const { fileData, fileName, contentType, field } = req.body || {};

      if (!fileData || !fileName) {
        return res.status(400).json({ error: "Thieu thong tin tep" });
      }

      // Check file size (limit 30MB)
      const sizeInBytes = (fileData.length * 3) / 4; // Approximate base64 decoded size
      if (sizeInBytes > 30 * 1024 * 1024) {
        return res.status(400).json({ error: "Tep qua lon. Vui long chon tep nho hon 30MB." });
      }

      const resolvedContentType = contentType || "application/octet-stream";
      const buffer = Buffer.from(fileData, "base64");

      // Sanitize file name for safe storage
      const ext = path.extname(String(fileName)).replace(/[^a-zA-Z0-9.]/g, "").slice(0, 12);
      const base = path
        .basename(String(fileName), path.extname(String(fileName)))
        .replace(/[^a-zA-Z0-9_-]/g, "_")
        .slice(0, 60);
      const uniqueName = `${base || "file"}_${crypto.randomBytes(4).toString("hex")}${ext}`;

      // Try Vercel Blob only when token is configured; fall back to local storage on access error
      const blobToken = process.env.BLOB_READ_WRITE_TOKEN?.trim();
      if (blobToken) {
        try {
          const blob = await put(uniqueName, buffer, {
            contentType: resolvedContentType,
            access: "public",
            token: blobToken,
          });
          console.log(`Uploaded ${field} to Vercel Blob: ${blob.url}`);
          return res.json({ url: blob.url });
        } catch (blobError: any) {
          console.warn(
            `Vercel Blob upload unavailable (${blobError?.message || "access denied"}), falling back to local /uploads storage.`
          );
        }
      }

      const targetPath = path.join(UPLOADS_DIR, uniqueName);
      await fs.promises.writeFile(targetPath, buffer);
      const localUrl = `/uploads/${encodeURIComponent(uniqueName)}`;
      console.log(`Uploaded ${field} locally: ${localUrl}`);
      res.json({ url: localUrl });
    } catch (error: any) {
      console.error("Upload error:", error?.message || error);
      res.status(500).json({ error: "Loi khi tai tep len" });
    }
  });

  // Ensure unmatched /api/* routes always return JSON
  app.all("/api/*", (_req, res) => {
    res.status(404).json({ error: "API route not found" });
  });

  // Express error handlers (must be registered AFTER routes)
  app.use((err: any, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err?.type === "entity.too.large") {
      console.error("Loi: Tep tai len qua lon:", err.message);
      return res.status(413).json({ error: "Tep tai len qua lon. Gioi han he thong la 200MB." });
    }
    next(err);
  });

  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error("Loi khong xac dinh:", err);
    if (!res.headersSent) {
      res.status(500).json({ error: "Co loi xay ra tren may chu. Vui long thu lai sau." });
    }
  });

  const distDir = path.join(process.cwd(), "dist");
  const isProduction =
    NODE_ENV === "production" ||
    (process.env.npm_lifecycle_event === "start" && fs.existsSync(path.join(distDir, "index.html")));

  // Vite middleware for development, static dist for production / Shared App
  if (!isProduction) {
    const { createServer: createViteServer } = await import("vite");
    const { default: viteConfigExport } = await import("./vite.config.ts");
    const userConfig =
      typeof viteConfigExport === "function"
        ? await viteConfigExport({ mode: NODE_ENV, command: "serve", isSsrBuild: false, isPreview: false })
        : viteConfigExport;
    const vite = await createViteServer({
      ...userConfig,
      configFile: false,
      cacheDir: path.join(os.tmpdir(), "vite-cache"),
      server: {
        ...(userConfig?.server || {}),
        middlewareMode: true,
      },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distDir));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server chay thanh cong: http://localhost:${PORT}`);
    // Warm up knowledge base search index asynchronously after server starts
    setImmediate(() => {
      try {
        kbIndex.search("thu tuc", 1, 500);
      } catch (err) {
        console.warn("KB warmup warning:", err);
      }
    });
  });
}

startServer().catch((error) => {
  console.error("Loi khoi dong server:", error);
  process.exit(1);
});
