import type { VercelRequest, VercelResponse } from "@vercel/node";
import { put, del } from "@vercel/blob";
import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import bcrypt from "bcryptjs";

// ============================================================
// Self-contained Vietnamese Knowledge Base Search (zero external local imports for Vercel ESM)
// ============================================================
const KB_STOP_WORDS = new Set([
  "la", "va", "cua", "cho", "ve", "voi", "cac", "nhung", "mot", "trong",
  "duoc", "khong", "co", "de", "khi", "tai", "tu", "theo", "den", "hay",
  "toi", "minh", "ban", "anh", "chi", "em", "muon", "hoi", "xin", "giup",
  "lam", "sao", "nhu", "the", "nao", "can", "gi", "o", "dau", "bao", "nhieu",
  "thu", "tuc", "hanh", "chinh", "ho", "so", "quy", "dinh", "viec", "nay", "do",
]);

function normalizeVietnamese(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/[^a-z0-9.\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenize(normText: string): string[] {
  const words = normText.split(" ").filter((w) => w.length >= 2);
  const filtered = words.filter((w) => !KB_STOP_WORDS.has(w));
  const base = filtered.length > 0 ? filtered : words;
  const tokens: string[] = [...base];
  for (let i = 0; i < base.length - 1; i++) {
    tokens.push(`${base[i]}_${base[i + 1]}`);
  }
  return tokens;
}

interface KbEntry {
  id: number;
  titleNorm: string;
  raw: string;
  tokenCount: number;
}

let kbLoaded = false;
const kbEntries: KbEntry[] = [];
const kbInvertedIndex = new Map<string, Map<number, number>>();
const kbTitleIndex = new Map<string, Set<number>>();

function ensureKbLoaded() {
  if (kbLoaded) return;
  kbLoaded = true;
  try {
    const candidates = [
      path.join(process.cwd(), "public", "data", "knowledge_base.md"),
      path.join(process.cwd(), "dist", "data", "knowledge_base.md"),
    ];
    const kbPath = candidates.find((p) => fs.existsSync(p));
    if (!kbPath) return;

    const rawContent = fs.readFileSync(kbPath, "utf-8");
    const sections = rawContent.split(/\n---\n/);
    let id = 0;
    for (const sec of sections) {
      const trimmed = sec.trim();
      if (!trimmed) continue;
      const headingMatch = trimmed.match(/^##\s+\d+\.\s*(.+)$/m);
      if (!headingMatch) continue;
      const title = headingMatch[1].trim();
      if (!title) continue;

      const codeMatch = trimmed.match(/\*\*Mã thủ tục:\*\*\s*`([^`]*)`/);
      const code = codeMatch ? codeMatch[1].trim() : "";

      const titleNorm = normalizeVietnamese(title);
      const bodyNorm = normalizeVietnamese(trimmed.slice(0, 2200));
      const titleTokens = tokenize(titleNorm);
      const bodyTokens = tokenize(bodyNorm);

      kbEntries.push({
        id,
        titleNorm,
        raw: trimmed.length > 3200 ? trimmed.slice(0, 3200) + "..." : trimmed,
        tokenCount: Math.max(bodyTokens.length, 1),
      });

      for (const tok of titleTokens) {
        let set = kbTitleIndex.get(tok);
        if (!set) {
          set = new Set();
          kbTitleIndex.set(tok, set);
        }
        set.add(id);
      }

      if (code) {
        const normCode = code.toLowerCase();
        let set = kbTitleIndex.get(normCode);
        if (!set) {
          set = new Set();
          kbTitleIndex.set(normCode, set);
        }
        set.add(id);
      }

      const tf = new Map<string, number>();
      for (const tok of bodyTokens) {
        tf.set(tok, (tf.get(tok) || 0) + 1);
      }
      for (const [tok, freq] of tf) {
        let postings = kbInvertedIndex.get(tok);
        if (!postings) {
          postings = new Map();
          kbInvertedIndex.set(tok, postings);
        }
        postings.set(id, freq);
      }
      id++;
    }
  } catch (err) {
    console.warn("KB load skipped:", err);
  }
}

function searchKnowledgeBase(query: string, topK = 7, maxTotalChars = 14000): string {
  ensureKbLoaded();
  if (kbEntries.length === 0) return "";

  const normQuery = normalizeVietnamese(query);
  if (!normQuery) return "";

  const queryTokens = Array.from(new Set(tokenize(normQuery)));
  if (queryTokens.length === 0) return "";

  const totalDocs = kbEntries.length;
  const scores = new Map<number, number>();

  for (const tok of queryTokens) {
    const isBigram = tok.includes("_");
    const postings = kbInvertedIndex.get(tok);
    const titleHits = kbTitleIndex.get(tok);

    if (postings) {
      const df = postings.size;
      const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
      const weight = isBigram ? 2.6 : 1.0;
      for (const [docId, freq] of postings) {
        const entry = kbEntries[docId];
        const tfNorm = (freq * 2.2) / (freq + 1.2 * (0.25 + 0.75 * (entry.tokenCount / 80)));
        scores.set(docId, (scores.get(docId) || 0) + idf * tfNorm * weight);
      }
    }

    if (titleHits) {
      const df = titleHits.size;
      const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
      const titleBoost = isBigram ? 5.5 : 3.0;
      for (const docId of titleHits) {
        scores.set(docId, (scores.get(docId) || 0) + idf * titleBoost);
      }
    }
  }

  if (scores.size === 0) return "";

  const cleanPhrase = normQuery
    .split(" ")
    .filter((w) => w.length >= 2 && !KB_STOP_WORDS.has(w))
    .join(" ");

  const ranked = Array.from(scores.entries())
    .map(([docId, score]) => {
      const entry = kbEntries[docId];
      let finalScore = score;
      if (cleanPhrase.length >= 5 && entry.titleNorm.includes(cleanPhrase)) {
        finalScore *= 1.8;
      }
      return { entry, score: finalScore };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  const parts: string[] = [];
  let totalLen = 0;
  for (const item of ranked) {
    if (totalLen + item.entry.raw.length > maxTotalChars && parts.length > 0) break;
    parts.push(item.entry.raw);
    totalLen += item.entry.raw.length;
  }
  return parts.join("\n\n---\n\n");
}

function selectRelevantUploadedDocs(
  query: string,
  docs: Array<{ filename: string; content: string }>,
  maxTotalChars = 24000
): string {
  if (!docs || docs.length === 0) return "";
  const fullCombined = docs
    .map((d) => `### Tài liệu: ${d.filename}\n${d.content}`)
    .join("\n\n---\n\n");
  if (fullCombined.length <= maxTotalChars) return fullCombined;

  const normQuery = normalizeVietnamese(query);
  const queryTokens = Array.from(new Set(tokenize(normQuery)));
  const chunks: Array<{ text: string; score: number }> = [];

  for (const doc of docs) {
    const rawChunks = doc.content.split(/\n(?=#{1,3}\s)|\n---\n|\n\n+/);
    let buffer = "";
    const flushChunk = (chunkText: string) => {
      const trimmed = chunkText.trim();
      if (!trimmed) return;
      const normChunk = normalizeVietnamese(trimmed);
      let score = 0;
      for (const tok of queryTokens) {
        const needle = tok.replace(/_/g, " ");
        if (normChunk.includes(needle)) {
          score += tok.includes("_") ? 4 : 1.5;
        }
      }
      chunks.push({ text: `### Tài liệu: ${doc.filename}\n${trimmed}`, score });
    };
    for (const part of rawChunks) {
      if (buffer.length + part.length > 2200 && buffer.length > 0) {
        flushChunk(buffer);
        buffer = part;
      } else {
        buffer = buffer ? `${buffer}\n\n${part}` : part;
      }
    }
    if (buffer) flushChunk(buffer);
  }

  chunks.sort((a, b) => b.score - a.score);
  const selected: string[] = [];
  let len = 0;
  for (const chunk of chunks) {
    if (len + chunk.text.length > maxTotalChars && selected.length > 0) break;
    selected.push(chunk.text);
    len += chunk.text.length;
  }
  return selected.join("\n\n---\n\n");
}

// ============================================================
// Database Layer with Lazy LibSQL + Safe In-Memory Fallback
// ============================================================
interface DbResult {
  rows: Array<Record<string, any>>;
  lastInsertRowid?: number | bigint;
}

interface DbLike {
  execute: (stmt: string | { sql: string; args?: any[] }) => Promise<DbResult>;
}

function createMemoryFallbackDb(defaultAdminHash: string): DbLike {
  let nextUnitId = 2;
  let nextAdminId = 2;
  let nextDocId = 1;
  const nowStr = () => new Date().toISOString().replace("T", " ").slice(0, 19);

  const state = {
    units: [
      {
        id: 1,
        subdomain: "test",
        name: "Đơn vị Mẫu",
        title: "Hệ thống Trợ lý ảo AI",
        description: "Mô tả đơn vị mẫu",
        image_url: "https://images.unsplash.com/photo-1573496359142-b8d87734a5a2?auto=format&fit=crop&q=80&w=1000",
        video_url: "https://assets.mixkit.co/videos/preview/mixkit-woman-smiling-at-the-camera-3132-large.mp4",
        pdf_url: "",
        training_text: "Bạn là trợ lý ảo mẫu. Hãy trả lời thân thiện.",
        voice_name: "Kore",
        is_deployed: 1,
        camera_greeting_enabled: 1,
        greeting_message: "",
        auto_clear_chat_enabled: 0,
        auto_clear_chat_seconds: 60,
        created_at: nowStr(),
      },
    ] as Array<Record<string, any>>,
    admins: [
      {
        id: 1,
        username: "admin",
        password: defaultAdminHash,
        created_at: nowStr(),
      },
    ] as Array<Record<string, any>>,
    settings: new Map<string, string>(),
    documents: [] as Array<Record<string, any>>,
    ttsCache: new Map<string, string>(),
  };

  return {
    async execute(stmt) {
      const sql = (typeof stmt === "string" ? stmt : stmt.sql).trim();
      const args = typeof stmt === "string" ? [] : stmt.args || [];
      const upper = sql.toUpperCase();

      if (upper.startsWith("CREATE TABLE") || upper.startsWith("ALTER TABLE")) {
        return { rows: [] };
      }

      // UNITS
      if (upper.includes("FROM UNITS") && upper.startsWith("SELECT COUNT")) {
        return { rows: [{ count: state.units.length }] };
      }
      if (upper.startsWith("SELECT") && upper.includes("FROM UNITS WHERE SUBDOMAIN = ?")) {
        return { rows: state.units.filter((u) => u.subdomain === String(args[0])) };
      }
      if (upper.startsWith("SELECT") && upper.includes("FROM UNITS WHERE ID = ?")) {
        return { rows: state.units.filter((u) => String(u.id) === String(args[0])) };
      }
      if (upper.startsWith("SELECT") && upper.includes("FROM UNITS")) {
        return { rows: [...state.units].reverse() };
      }
      if (upper.startsWith("INSERT INTO UNITS")) {
        const sub = String(args[0] || "");
        if (state.units.some((u) => u.subdomain === sub)) {
          throw new Error("UNIQUE constraint failed: units.subdomain");
        }
        const id = nextUnitId++;
        state.units.push({
          id,
          subdomain: sub,
          name: String(args[1] || ""),
          title: String(args[2] || ""),
          description: String(args[3] || ""),
          image_url: String(args[4] || ""),
          video_url: String(args[5] || ""),
          pdf_url: String(args[6] || ""),
          training_text: String(args[7] || ""),
          voice_name: String(args[8] || "Kore"),
          is_deployed: Number(args[9] || 0),
          camera_greeting_enabled: args[10] === undefined ? 1 : Number(args[10]) ? 1 : 0,
          greeting_message: String(args[11] || ""),
          auto_clear_chat_enabled: args[12] === undefined ? 0 : Number(args[12]) ? 1 : 0,
          auto_clear_chat_seconds: args[13] === undefined ? 60 : Number(args[13]) || 60,
          created_at: nowStr(),
        });
        return { rows: [], lastInsertRowid: id };
      }
      if (upper.startsWith("UPDATE UNITS")) {
        const targetId = String(args[13]);
        const unit = state.units.find((u) => String(u.id) === targetId);
        if (unit) {
          unit.name = String(args[0] || "");
          unit.title = String(args[1] || "");
          unit.description = String(args[2] || "");
          unit.image_url = String(args[3] || "");
          unit.video_url = String(args[4] || "");
          unit.pdf_url = String(args[5] || "");
          unit.training_text = String(args[6] || "");
          unit.voice_name = String(args[7] || "Kore");
          unit.is_deployed = Number(args[8] || 0);
          unit.camera_greeting_enabled = args[9] === undefined ? 1 : Number(args[9]) ? 1 : 0;
          unit.greeting_message = String(args[10] || "");
          unit.auto_clear_chat_enabled = args[11] === undefined ? 0 : Number(args[11]) ? 1 : 0;
          unit.auto_clear_chat_seconds = args[12] === undefined ? 60 : Number(args[12]) || 60;
        }
        return { rows: [] };
      }
      if (upper.startsWith("DELETE FROM UNITS")) {
        const idx = state.units.findIndex((u) => String(u.id) === String(args[0]));
        if (idx >= 0) state.units.splice(idx, 1);
        return { rows: [] };
      }

      // ADMINS
      if (upper.includes("FROM ADMINS") && upper.startsWith("SELECT COUNT")) {
        return { rows: [{ count: state.admins.length }] };
      }
      if (upper.startsWith("SELECT") && upper.includes("FROM ADMINS WHERE USERNAME = ?")) {
        return { rows: state.admins.filter((a) => a.username === String(args[0])) };
      }
      if (upper.startsWith("SELECT") && upper.includes("FROM ADMINS")) {
        return {
          rows: state.admins.map((a) => ({
            id: a.id,
            username: a.username,
            created_at: a.created_at,
          })),
        };
      }
      if (upper.startsWith("INSERT INTO ADMINS")) {
        const uname = String(args[0] || "");
        if (state.admins.some((a) => a.username === uname)) {
          throw new Error("UNIQUE constraint failed: admins.username");
        }
        const id = nextAdminId++;
        state.admins.push({ id, username: uname, password: String(args[1] || ""), created_at: nowStr() });
        return { rows: [], lastInsertRowid: id };
      }
      if (upper.startsWith("UPDATE ADMINS")) {
        const admin = state.admins.find((a) => String(a.id) === String(args[1]));
        if (admin) admin.password = String(args[0] || "");
        return { rows: [] };
      }
      if (upper.startsWith("DELETE FROM ADMINS")) {
        const idx = state.admins.findIndex((a) => String(a.id) === String(args[0]));
        if (idx >= 0) state.admins.splice(idx, 1);
        return { rows: [] };
      }

      // SETTINGS
      if (upper.startsWith("SELECT VALUE FROM SETTINGS")) {
        const val = state.settings.get(String(args[0]));
        return { rows: val !== undefined ? [{ value: val }] : [] };
      }
      if (upper.startsWith("INSERT INTO SETTINGS")) {
        state.settings.set("gemini_api_key", String(args[0] || ""));
        return { rows: [] };
      }

      // DOCUMENTS
      if (upper.startsWith("SELECT") && upper.includes("FROM DOCUMENTS WHERE ID = ?")) {
        const doc = state.documents.find((d) => String(d.id) === String(args[0]));
        if (!doc) return { rows: [] };
        return {
          rows: [
            {
              ...doc,
              char_count: String(doc.content || "").length,
              preview: String(doc.content || "").slice(0, 240),
            },
          ],
        };
      }
      if (upper.startsWith("SELECT") && upper.includes("FROM DOCUMENTS WHERE UNIT_ID IS NULL OR UNIT_ID = ?")) {
        return {
          rows: state.documents.filter((d) => d.unit_id === null || String(d.unit_id) === String(args[0])),
        };
      }
      if (upper.startsWith("SELECT") && upper.includes("FROM DOCUMENTS WHERE UNIT_ID IS NULL")) {
        return { rows: state.documents.filter((d) => d.unit_id === null) };
      }
      if (upper.startsWith("SELECT") && upper.includes("FROM DOCUMENTS")) {
        return {
          rows: [...state.documents].reverse().map((d) => ({
            id: d.id,
            filename: d.filename,
            file_type: d.file_type,
            file_size: d.file_size,
            unit_id: d.unit_id,
            char_count: String(d.content || "").length,
            preview: String(d.content || "").slice(0, 240),
            created_at: d.created_at,
          })),
        };
      }
      if (upper.startsWith("INSERT INTO DOCUMENTS")) {
        const id = nextDocId++;
        state.documents.push({
          id,
          filename: String(args[0] || ""),
          file_type: String(args[1] || "md"),
          file_size: Number(args[2] || 0),
          unit_id: args[3] ?? null,
          content: String(args[4] || ""),
          created_at: nowStr(),
        });
        return { rows: [], lastInsertRowid: id };
      }
      if (upper.startsWith("DELETE FROM DOCUMENTS")) {
        const idx = state.documents.findIndex((d) => String(d.id) === String(args[0]));
        if (idx >= 0) state.documents.splice(idx, 1);
        return { rows: [] };
      }

      // TTS CACHE
      if (upper.startsWith("SELECT AUDIO_BASE64 FROM TTS_CACHE")) {
        const audio = state.ttsCache.get(String(args[0]));
        return { rows: audio ? [{ audio_base64: audio }] : [] };
      }
      if (upper.startsWith("INSERT OR REPLACE INTO TTS_CACHE")) {
        state.ttsCache.set(String(args[0]), String(args[2] || ""));
        return { rows: [] };
      }

      return { rows: [] };
    },
  };
}

let db: DbLike | null = null;
let dbInitPromise: Promise<DbLike> | null = null;

async function initDatabaseSchema(client: DbLike) {
  await client.execute(`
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

  try {
    await client.execute("ALTER TABLE units ADD COLUMN voice_name TEXT DEFAULT 'Kore'");
  } catch {}
  try {
    await client.execute("ALTER TABLE units ADD COLUMN camera_greeting_enabled INTEGER DEFAULT 1");
  } catch {}
  try {
    await client.execute("ALTER TABLE units ADD COLUMN greeting_message TEXT DEFAULT ''");
  } catch {}
  try {
    await client.execute("ALTER TABLE units ADD COLUMN auto_clear_chat_enabled INTEGER DEFAULT 0");
  } catch {}
  try {
    await client.execute("ALTER TABLE units ADD COLUMN auto_clear_chat_seconds INTEGER DEFAULT 60");
  } catch {}

  await client.execute(`
    CREATE TABLE IF NOT EXISTS admins (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await client.execute(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await client.execute(`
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

  await client.execute(`
    CREATE TABLE IF NOT EXISTS tts_cache (
      cache_key TEXT PRIMARY KEY,
      voice_name TEXT NOT NULL,
      audio_base64 TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  const adminResult = await client.execute("SELECT COUNT(*) as count FROM admins");
  if ((adminResult.rows[0].count as number) === 0) {
    const hashedPassword = await bcrypt.hash("123456Aa@", 10);
    await client.execute({
      sql: "INSERT INTO admins (username, password) VALUES (?, ?)",
      args: ["admin", hashedPassword],
    });
  }

  const result = await client.execute("SELECT COUNT(*) as count FROM units");
  if ((result.rows[0].count as number) === 0) {
    await client.execute({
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
  }
}

async function ensureDb(): Promise<DbLike> {
  if (db) return db;
  if (!dbInitPromise) {
    dbInitPromise = (async () => {
      const tursoUrl = process.env.TURSO_DATABASE_URL?.trim();
      const tursoAuthToken = process.env.TURSO_AUTH_TOKEN?.trim();

      // 1. Try Turso over HTTP/WS via @libsql/client/web (no native binary required!)
      if (tursoUrl && (tursoUrl.startsWith("libsql://") || tursoUrl.startsWith("https://") || tursoUrl.startsWith("http://"))) {
        try {
          const libsqlWeb = await import("@libsql/client/web");
          const client = libsqlWeb.createClient({
            url: tursoUrl,
            authToken: tursoAuthToken,
          }) as unknown as DbLike;
          await initDatabaseSchema(client);
          db = client;
          return client;
        } catch (err) {
          console.warn("Turso DB connection failed, trying local SQLite fallback:", err);
        }
      }

      // 2. Try local /tmp SQLite if native libsql driver is available
      try {
        const libsql = await import("@libsql/client");
        const client = libsql.createClient({
          url: `file:${path.join(os.tmpdir(), "local.db")}`,
        }) as unknown as DbLike;
        await initDatabaseSchema(client);
        db = client;
        return client;
      } catch (err) {
        console.warn("Local SQLite unavailable in serverless runtime, using in-memory fallback:", err);
      }

      // 3. Guaranteed crash-proof in-memory fallback
      const defaultHash = await bcrypt.hash("123456Aa@", 10);
      const memDb = createMemoryFallbackDb(defaultHash);
      db = memDb;
      return memDb;
    })();
  }
  return dbInitPromise;
}

// ============================================================
// Gemini Helpers
// ============================================================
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

async function getGeminiApiKey(client: DbLike): Promise<string> {
  try {
    const result = await client.execute({ sql: "SELECT value FROM settings WHERE key = ?", args: ["gemini_api_key"] });
    if (result.rows.length > 0 && result.rows[0].value) {
      return String(result.rows[0].value);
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
${uploadedDocsText || "Chưa có tài liệu tải lên."}
---

TÀI LIỆU THỦ TỤC HÀNH CHÍNH:
---
${knowledgeBase || "Không có tài liệu."}
---
Nếu thông tin không có trong tài liệu, hãy trả lời ngắn gọn rằng bạn không có dữ liệu về vấn đề này.`;
}

async function extractDocumentText(
  client: DbLike,
  fileName: string,
  fileData: string,
  fileType: "pdf" | "md"
): Promise<string> {
  if (fileType === "md") {
    return Buffer.from(fileData, "base64").toString("utf-8").trim();
  }

  const apiKey = await getGeminiApiKey(client);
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

// ============================================================
// Main Serverless Handler
// ============================================================
export default async function handler(req: VercelRequest, res: VercelResponse) {
  const method = req.method || "GET";
  const host = req.headers.host || "localhost";
  const url = new URL(req.url || "/", `https://${host}`);
  const pathname = url.pathname;

  try {
    if (pathname === "/api/health" && method === "GET") {
      return res.status(200).json({ ok: true });
    }

    const dbClient = await ensureDb();

    // --- UNITS ---
    if (pathname === "/api/units" && method === "GET") {
      const result = await dbClient.execute("SELECT * FROM units ORDER BY created_at DESC");
      return res.status(200).json(result.rows);
    }

    if (pathname.match(/^\/api\/units\/([^/]+)$/) && method === "GET") {
      const subdomain = pathname.split("/")[3];
      const result = await dbClient.execute({
        sql: "SELECT * FROM units WHERE subdomain = ?",
        args: [subdomain],
      });
      if (result.rows.length === 0) {
        return res.status(404).json({ error: "Unit not found" });
      }
      return res.status(200).json(result.rows[0]);
    }

    if (pathname === "/api/units" && method === "POST") {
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
      } = req.body || {};
      const selectedVoice = normalizeVoiceName(voice_name);
      const cameraGreetingEnabled = normalizeCameraGreetingEnabled(camera_greeting_enabled);
      const greetingMessage = normalizeGreetingMessage(greeting_message);
      const autoClearChatEnabled = normalizeAutoClearChatEnabled(auto_clear_chat_enabled);
      const autoClearChatSeconds = normalizeAutoClearChatSeconds(auto_clear_chat_seconds);
      const result = await dbClient.execute({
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
      return res.status(201).json({ id: Number(result.lastInsertRowid) });
    }

    if (pathname.match(/^\/api\/units\/(\d+)$/) && method === "PUT") {
      const id = pathname.split("/")[3];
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
      } = req.body || {};
      const selectedVoice = normalizeVoiceName(voice_name);
      const cameraGreetingEnabled = normalizeCameraGreetingEnabled(camera_greeting_enabled);
      const greetingMessage = normalizeGreetingMessage(greeting_message);
      const autoClearChatEnabled = normalizeAutoClearChatEnabled(auto_clear_chat_enabled);
      const autoClearChatSeconds = normalizeAutoClearChatSeconds(auto_clear_chat_seconds);
      await dbClient.execute({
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
          id,
        ],
      });
      return res.status(200).json({ success: true });
    }

    if (pathname.match(/^\/api\/units\/(\d+)$/) && method === "DELETE") {
      const id = pathname.split("/")[3];
      const unitResult = await dbClient.execute({
        sql: "SELECT image_url, video_url, pdf_url FROM units WHERE id = ?",
        args: [id],
      });
      if (unitResult.rows.length > 0 && process.env.BLOB_READ_WRITE_TOKEN) {
        const unit = unitResult.rows[0] as any;
        const deletePromises: Promise<void>[] = [];
        for (const u of [unit.image_url, unit.video_url, unit.pdf_url]) {
          if (typeof u === "string" && u.includes("vercel-blob.com")) {
            deletePromises.push(del(u).then(() => {}).catch(() => {}));
          }
        }
        await Promise.all(deletePromises);
      }
      await dbClient.execute({ sql: "DELETE FROM units WHERE id = ?", args: [id] });
      return res.status(200).json({ success: true });
    }

    // --- DOCUMENTS ---
    if (pathname === "/api/documents" && method === "GET") {
      const result = await dbClient.execute(`
        SELECT id, filename, file_type, file_size, unit_id,
               LENGTH(content) as char_count,
               SUBSTR(content, 1, 240) as preview,
               created_at
        FROM documents
        ORDER BY created_at DESC
      `);
      return res.status(200).json(result.rows);
    }

    if (pathname.match(/^\/api\/documents\/(\d+)$/) && method === "GET") {
      const id = pathname.split("/")[3];
      const result = await dbClient.execute({ sql: "SELECT * FROM documents WHERE id = ?", args: [id] });
      if (result.rows.length === 0) {
        return res.status(404).json({ error: "Không tìm thấy tài liệu" });
      }
      return res.status(200).json(result.rows[0]);
    }

    if (pathname === "/api/documents/extract" && method === "POST") {
      const { fileName, fileData } = req.body || {};
      if (!fileName || !fileData || typeof fileName !== "string" || typeof fileData !== "string") {
        return res.status(400).json({ error: "Thiếu thông tin tệp tài liệu" });
      }
      const lower = fileName.toLowerCase();
      const fileType: "pdf" | "md" | null = lower.endsWith(".pdf") ? "pdf" : lower.endsWith(".md") ? "md" : null;
      if (!fileType) {
        return res.status(400).json({ error: "Chỉ hỗ trợ định dạng tệp .pdf hoặc .md" });
      }
      const sizeInBytes = Math.floor((fileData.length * 3) / 4);
      if (sizeInBytes > 20 * 1024 * 1024) {
        return res.status(400).json({ error: "Tệp quá lớn. Vui lòng chọn tệp nhỏ hơn 20MB." });
      }
      const content = await extractDocumentText(dbClient, fileName, fileData, fileType);
      if (!content) {
        return res.status(400).json({ error: "Không thể trích xuất nội dung văn bản từ tệp này." });
      }
      return res.status(200).json({ filename: fileName, file_type: fileType, file_size: sizeInBytes, content });
    }

    if (pathname === "/api/documents" && method === "POST") {
      const { fileName, fileData, unitId } = req.body || {};
      if (!fileName || !fileData || typeof fileName !== "string" || typeof fileData !== "string") {
        return res.status(400).json({ error: "Thiếu thông tin tệp tài liệu" });
      }
      const lower = fileName.toLowerCase();
      const fileType: "pdf" | "md" | null = lower.endsWith(".pdf") ? "pdf" : lower.endsWith(".md") ? "md" : null;
      if (!fileType) {
        return res.status(400).json({ error: "Chỉ hỗ trợ định dạng tệp .pdf hoặc .md" });
      }
      const sizeInBytes = Math.floor((fileData.length * 3) / 4);
      if (sizeInBytes > 20 * 1024 * 1024) {
        return res.status(400).json({ error: "Tệp quá lớn. Vui lòng chọn tệp nhỏ hơn 20MB." });
      }
      const content = await extractDocumentText(dbClient, fileName, fileData, fileType);
      if (!content) {
        return res.status(400).json({ error: "Không thể trích xuất nội dung văn bản từ tệp này." });
      }
      const parsedUnitId = unitId === null || unitId === undefined || unitId === "" ? null : Number(unitId);
      const result = await dbClient.execute({
        sql: `INSERT INTO documents (filename, file_type, file_size, unit_id, content) VALUES (?, ?, ?, ?, ?)`,
        args: [fileName, fileType, sizeInBytes, Number.isFinite(parsedUnitId) ? parsedUnitId : null, content],
      });
      const insertedId = Number(result.lastInsertRowid);
      const docRow = await dbClient.execute({
        sql: `SELECT id, filename, file_type, file_size, unit_id,
                     LENGTH(content) as char_count,
                     SUBSTR(content, 1, 240) as preview,
                     created_at
              FROM documents WHERE id = ?`,
        args: [insertedId],
      });
      return res.status(201).json(docRow.rows[0]);
    }

    if (pathname.match(/^\/api\/documents\/(\d+)$/) && method === "DELETE") {
      const id = pathname.split("/")[3];
      await dbClient.execute({ sql: "DELETE FROM documents WHERE id = ?", args: [id] });
      return res.status(200).json({ success: true });
    }

    // --- CHAT STREAM ---
    if (pathname === "/api/chat/stream" && method === "POST") {
      const { message, trainingContext = "", knowledgeBase = "", unitName = "Đơn vị", unitId } = req.body || {};
      if (!message || typeof message !== "string" || !message.trim()) {
        return res.status(400).json({ error: "Thieu noi dung tin nhan" });
      }
      const apiKey = await getGeminiApiKey(dbClient);
      if (!apiKey) {
        return res.status(500).json({ error: "GEMINI_API_KEY chưa được cấu hình trên máy chủ." });
      }
      let uploadedDocsText = "";
      try {
        const docsResult =
          unitId !== undefined && unitId !== null && Number.isFinite(Number(unitId))
            ? await dbClient.execute({
                sql: "SELECT filename, content FROM documents WHERE unit_id IS NULL OR unit_id = ? ORDER BY created_at DESC",
                args: [Number(unitId)],
              })
            : await dbClient.execute("SELECT filename, content FROM documents WHERE unit_id IS NULL ORDER BY created_at DESC");
        if (docsResult.rows.length > 0) {
          const docItems = docsResult.rows.map((row: any) => ({
            filename: String(row.filename || ""),
            content: String(row.content || ""),
          }));
          uploadedDocsText = selectRelevantUploadedDocs(message, docItems, 24000);
        }
      } catch {}

      const relevantKb = searchKnowledgeBase(message, 7, 14000) || String(knowledgeBase || "").slice(0, 14000);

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

      try {
        for await (const chunk of responseStream) {
          if (chunk.text) {
            res.write(`data: ${JSON.stringify({ text: chunk.text })}\n\n`);
          }
        }
        res.write("data: [DONE]\n\n");
        return res.end();
      } catch (streamErr: any) {
        res.write(`data: ${JSON.stringify({ error: streamErr?.message || "Loi ket noi Gemini API" })}\n\n`);
        return res.end();
      }
    }

    // --- TTS (UNARY) ---
    if (pathname === "/api/tts" && method === "POST") {
      try {
        const { text, voiceName } = req.body || {};
        if (!text || typeof text !== "string" || !text.trim()) {
          return res.status(400).json({ error: "Thieu noi dung van ban" });
        }
        const normalizedText = text.trim();
        const selectedVoice = normalizeVoiceName(voiceName);
        const cacheKey = crypto.createHash("sha256").update(`${selectedVoice}::${normalizedText}`).digest("hex");

        const memHit = ttsMemoryCache.get(cacheKey);
        if (memHit) {
          return res.status(200).json({ audioContent: memHit, mimeType: "audio/wav", cached: true });
        }

        try {
          const cachedRow = await dbClient.execute({
            sql: "SELECT audio_base64 FROM tts_cache WHERE cache_key = ?",
            args: [cacheKey],
          });
          if (cachedRow.rows.length > 0 && cachedRow.rows[0].audio_base64) {
            const cachedAudio = String(cachedRow.rows[0].audio_base64);
            setMemoryTtsCache(cacheKey, cachedAudio);
            return res.status(200).json({ audioContent: cachedAudio, mimeType: "audio/wav", cached: true });
          }
        } catch {}

        const apiKey = await getGeminiApiKey(dbClient);
        if (!apiKey) {
          return res.status(500).json({ error: "API key chua duoc cau hinh tren may chu" });
        }
        const ai = new GoogleGenAI({
          apiKey,
          apiVersion: "v1beta",
          httpOptions: { headers: { "User-Agent": "aistudio-build" } },
        });

        const now = Date.now();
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
              contents: [{ role: "user", parts: [{ text: normalizedText }] }],
              config: {
                responseModalities: ["AUDIO"],
                speechConfig: {
                  voiceConfig: { prebuiltVoiceConfig: { voiceName: selectedVoice } },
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

        setMemoryTtsCache(cacheKey, base64Audio);
        if (normalizedText.length <= 2000) {
          try {
            await dbClient.execute({
              sql: `INSERT OR REPLACE INTO tts_cache (cache_key, voice_name, audio_base64, created_at)
                    VALUES (?, ?, ?, CURRENT_TIMESTAMP)`,
              args: [cacheKey, selectedVoice, base64Audio],
            });
          } catch {}
        }

        return res.status(200).json({ audioContent: base64Audio, mimeType: "audio/wav" });
      } catch (ttsErr: any) {
        if (isQuotaError(ttsErr)) {
          return res.status(429).json({
            code: "QUOTA_EXCEEDED",
            error:
              "Đã hết hạn mức tạo giọng nói Gemini miễn phí trong ngày (Free Tier). Vui lòng chọn API key có bật thanh toán trong Settings > Secrets để tăng hạn mức, hoặc thử lại sau.",
          });
        }
        const status = typeof ttsErr?.status === "number" && ttsErr.status >= 400 && ttsErr.status < 600 ? ttsErr.status : 500;
        return res.status(status).json({ error: ttsErr?.message || "Loi khi tao giong noi" });
      }
    }

    // --- TTS (STREAMING PCM) ---
    if (pathname === "/api/tts/stream" && method === "POST") {
      try {
        const { text, voiceName } = req.body || {};
        if (!text || typeof text !== "string" || !text.trim()) {
          return res.status(400).json({ error: "Thieu noi dung van ban" });
        }
        const normalizedText = text.trim();
        const selectedVoice = normalizeVoiceName(voiceName);
        const cacheKey = crypto.createHash("sha256").update(`${selectedVoice}::${normalizedText}`).digest("hex");

        const sendCachedWav = (wavBase64: string) => {
          res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
          res.setHeader("Cache-Control", "no-cache, no-transform");
          res.setHeader("Connection", "keep-alive");
          res.write(`data: ${JSON.stringify({ wav: wavBase64, mimeType: "audio/wav", cached: true })}\n\n`);
          res.write("data: [DONE]\n\n");
          return res.end();
        };

        const memHit = ttsMemoryCache.get(cacheKey);
        if (memHit) return sendCachedWav(memHit);

        try {
          const cachedRow = await dbClient.execute({
            sql: "SELECT audio_base64 FROM tts_cache WHERE cache_key = ?",
            args: [cacheKey],
          });
          if (cachedRow.rows.length > 0 && cachedRow.rows[0].audio_base64) {
            const cachedAudio = String(cachedRow.rows[0].audio_base64);
            setMemoryTtsCache(cacheKey, cachedAudio);
            return sendCachedWav(cachedAudio);
          }
        } catch {}

        const apiKey = await getGeminiApiKey(dbClient);
        if (!apiKey) {
          return res.status(500).json({ error: "API key chua duoc cau hinh tren may chu" });
        }

        const ai = new GoogleGenAI({
          apiKey,
          apiVersion: "v1beta",
          httpOptions: { headers: { "User-Agent": "aistudio-build" } },
        });

        const now = Date.now();
        const orderedModels = [
          ...TTS_MODELS.filter((m) => (ttsModelCooldownUntil.get(m) || 0) <= now),
          ...TTS_MODELS.filter((m) => (ttsModelCooldownUntil.get(m) || 0) > now),
        ];

        let headersStarted = false;
        let streamedAny = false;
        let hitQuotaOnAll = true;
        let lastError: any = null;
        const pcmBuffers: Buffer[] = [];

        for (const model of orderedModels) {
          try {
            const responseStream = await ai.models.generateContentStream({
              model,
              contents: [{ role: "user", parts: [{ text: normalizedText }] }],
              config: {
                responseModalities: ["AUDIO"],
                speechConfig: {
                  voiceConfig: { prebuiltVoiceConfig: { voiceName: selectedVoice } },
                },
              },
            });

            for await (const chunk of responseStream) {
              const data = chunk.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
              if (data) {
                if (!headersStarted) {
                  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
                  res.setHeader("Cache-Control", "no-cache, no-transform");
                  res.setHeader("Connection", "keep-alive");
                  headersStarted = true;
                }
                streamedAny = true;
                pcmBuffers.push(Buffer.from(data, "base64"));
                res.write(`data: ${JSON.stringify({ pcm: data, sampleRate: 24000 })}\n\n`);
              }
            }

            if (streamedAny) {
              ttsModelCooldownUntil.delete(model);
              hitQuotaOnAll = false;
              break;
            }
            hitQuotaOnAll = false;
          } catch (err: any) {
            lastError = err;
            if (!headersStarted && isQuotaError(err)) {
              ttsModelCooldownUntil.set(model, Date.now() + 5 * 60 * 1000);
              continue;
            }
            hitQuotaOnAll = false;
            throw err;
          }
        }

        if (!streamedAny) {
          if (lastError && hitQuotaOnAll) {
            return res.status(429).json({
              code: "QUOTA_EXCEEDED",
              error:
                "Đã hết hạn mức tạo giọng nói Gemini miễn phí trong ngày (Free Tier). Vui lòng chọn API key có bật thanh toán trong Settings > Secrets để tăng hạn mức, hoặc thử lại sau.",
            });
          }
          return res.status(500).json({ error: "Khong co du lieu am thanh tra ve" });
        }

        res.write("data: [DONE]\n\n");
        res.end();

        if (pcmBuffers.length > 0) {
          const wavBase64 = pcmToWavBase64(pcmBuffers, 24000, 1, 16);
          setMemoryTtsCache(cacheKey, wavBase64);
          if (normalizedText.length <= 2000) {
            try {
              await dbClient.execute({
                sql: `INSERT OR REPLACE INTO tts_cache (cache_key, voice_name, audio_base64, created_at)
                      VALUES (?, ?, ?, CURRENT_TIMESTAMP)`,
                args: [cacheKey, selectedVoice, wavBase64],
              });
            } catch {}
          }
        }
        return;
      } catch (ttsErr: any) {
        if (!res.headersSent) {
          if (isQuotaError(ttsErr)) {
            return res.status(429).json({
              code: "QUOTA_EXCEEDED",
              error:
                "Đã hết hạn mức tạo giọng nói Gemini miễn phí trong ngày (Free Tier). Vui lòng chọn API key có bật thanh toán trong Settings > Secrets để tăng hạn mức, hoặc thử lại sau.",
            });
          }
          return res.status(500).json({ error: ttsErr?.message || "Loi khi tao giong noi" });
        }
        res.write(`data: ${JSON.stringify({ error: ttsErr?.message || "Loi khi tao giong noi" })}\n\n`);
        return res.end();
      }
    }

    // --- SPEECH TO TEXT ---
    if (pathname === "/api/speech-to-text" && method === "POST") {
      const { audioData, mimeType } = req.body || {};
      if (!audioData) {
        return res.status(400).json({ error: "Thieu du lieu am thanh" });
      }
      const currentKey = await getGeminiApiKey(dbClient);
      if (!currentKey) {
        return res.status(500).json({ error: "GEMINI_API_KEY chua duoc cau hinh tren may chu" });
      }
      const ai = createGeminiClient(currentKey);
      const result = await ai.models.generateContent({
        model: "gemini-3.5-transcribe",
        contents: {
          parts: [
            { inlineData: { mimeType: mimeType || "audio/webm", data: audioData } },
            { text: "Nghe âm thanh và chép lại chính xác nội dung lời nói bằng tiếng Việt, không thêm giải thích." },
          ],
        },
      });
      return res.status(200).json({ transcript: result.text?.trim() || "" });
    }

    // --- SETTINGS ---
    if (pathname === "/api/settings/api-key" && method === "GET") {
      const key = await getGeminiApiKey(dbClient);
      const masked = key ? key.substring(0, 10) + "..." + key.substring(key.length - 4) : "";
      return res.status(200).json({ hasKey: !!key, maskedKey: masked });
    }

    if (pathname === "/api/settings/api-key" && method === "PUT") {
      const { apiKey } = req.body || {};
      if (!apiKey || !String(apiKey).trim()) {
        return res.status(400).json({ error: "API key khong duoc de trong" });
      }
      await dbClient.execute({
        sql: `INSERT INTO settings (key, value, updated_at) VALUES ('gemini_api_key', ?, CURRENT_TIMESTAMP)
              ON CONFLICT(key) DO UPDATE SET value = ?, updated_at = CURRENT_TIMESTAMP`,
        args: [String(apiKey).trim(), String(apiKey).trim()],
      });
      return res.status(200).json({ success: true });
    }

    // --- UPLOAD ---
    if (pathname === "/api/upload" && method === "POST") {
      const { fileData, fileName, contentType } = req.body || {};
      if (!fileData || !fileName) {
        return res.status(400).json({ error: "Thieu thong tin tep" });
      }
      const sizeInBytes = (fileData.length * 3) / 4;
      if (sizeInBytes > 30 * 1024 * 1024) {
        return res.status(400).json({ error: "Tep qua lon. Vui long chon tep nho hon 30MB." });
      }
      const resolvedContentType = contentType || "application/octet-stream";
      const blobToken = process.env.BLOB_READ_WRITE_TOKEN?.trim();
      if (blobToken) {
        try {
          const buffer = Buffer.from(fileData, "base64");
          const blob = await put(fileName, buffer, {
            contentType: resolvedContentType,
            access: "public",
            token: blobToken,
          });
          return res.status(200).json({ url: blob.url });
        } catch (blobError: any) {
          console.warn("Vercel Blob upload error:", blobError?.message || blobError);
        }
      }
      // Fallback: return data URL for small assets when Vercel Blob token is not configured
      if (sizeInBytes <= 4 * 1024 * 1024) {
        return res.status(200).json({ url: `data:${resolvedContentType};base64,${fileData}` });
      }
      return res.status(500).json({ error: "Chưa cấu hình BLOB_READ_WRITE_TOKEN hợp lệ để lưu tệp dung lượng lớn trên Vercel." });
    }

    // --- ADMINS ---
    if (pathname === "/api/admins/login" && method === "POST") {
      const { username, password } = req.body || {};
      if (!username || !password) {
        return res.status(400).json({ error: "Thieu ten dang nhap hoac mat khau" });
      }
      const result = await dbClient.execute({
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
      return res.status(200).json({ id: admin.id, username: admin.username });
    }

    if (pathname === "/api/admins" && method === "GET") {
      const result = await dbClient.execute("SELECT id, username, created_at FROM admins ORDER BY created_at DESC");
      return res.status(200).json(result.rows);
    }

    if (pathname === "/api/admins" && method === "POST") {
      const { username, password } = req.body || {};
      if (!username || !password) {
        return res.status(400).json({ error: "Thieu ten dang nhap hoac mat khau" });
      }
      const hashed = await bcrypt.hash(String(password), 10);
      const result = await dbClient.execute({
        sql: "INSERT INTO admins (username, password) VALUES (?, ?)",
        args: [String(username).trim(), hashed],
      });
      return res.status(201).json({ id: Number(result.lastInsertRowid), username: String(username).trim() });
    }

    const adminMatch = pathname.match(/^\/api\/admins\/(\d+)$/);
    if (adminMatch && method === "PUT") {
      const { password } = req.body || {};
      if (!password) {
        return res.status(400).json({ error: "Thieu mat khau moi" });
      }
      const hashed = await bcrypt.hash(String(password), 10);
      await dbClient.execute({ sql: "UPDATE admins SET password = ? WHERE id = ?", args: [hashed, adminMatch[1]] });
      return res.status(200).json({ success: true });
    }

    if (adminMatch && method === "DELETE") {
      const countResult = await dbClient.execute("SELECT COUNT(*) as count FROM admins");
      if ((countResult.rows[0].count as number) <= 1) {
        return res.status(400).json({ error: "Khong the xoa tai khoan cuoi cung" });
      }
      await dbClient.execute({ sql: "DELETE FROM admins WHERE id = ?", args: [adminMatch[1]] });
      return res.status(200).json({ success: true });
    }

    return res.status(404).json({ error: "Not found" });
  } catch (e: any) {
    console.error("API error:", e);
    if (String(e?.message || "").includes("UNIQUE constraint failed")) {
      return res.status(400).json({ error: "Dữ liệu đã tồn tại" });
    }
    return res.status(500).json({ error: "Co loi xay ra tren may chu: " + (e?.message || String(e)) });
  }
}