import type { VercelRequest, VercelResponse } from "@vercel/node";
import { createClient } from "@libsql/client";
import { put, del } from "@vercel/blob";
import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import crypto from "crypto";
import os from "os";
import path from "path";
import bcrypt from "bcryptjs";
import { kbIndex, selectRelevantUploadedDocs } from "../kbSearch";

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

const tursoUrl = process.env.TURSO_DATABASE_URL?.trim();
const tursoAuthToken = process.env.TURSO_AUTH_TOKEN?.trim();

let db = createClient({
  url: tursoUrl || `file:${path.join(os.tmpdir(), "local.db")}`,
  authToken: tursoUrl ? tursoAuthToken : undefined,
});

const ALLOWED_VOICES = new Set(["Kore", "Zephyr", "Aoede", "Puck", "Charon", "Fenrir"]);
function normalizeVoiceName(voice: unknown): string {
  if (typeof voice === "string" && ALLOWED_VOICES.has(voice)) {
    return voice;
  }
  return "Kore";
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
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);

  try {
    await db.execute("ALTER TABLE units ADD COLUMN voice_name TEXT DEFAULT 'Kore'");
  } catch {}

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

  const adminResult = await db.execute("SELECT COUNT(*) as count FROM admins");
  if ((adminResult.rows[0].count as number) === 0) {
    const hashedPassword = await bcrypt.hash("123456Aa@", 10);
    await db.execute({
      sql: "INSERT INTO admins (username, password) VALUES (?, ?)",
      args: ["admin", hashedPassword],
    });
    console.log("Da tao tai khoan admin mac dinh.");
  }

  const result = await db.execute("SELECT COUNT(*) as count FROM units");
  const count = result.rows[0].count as number;

  if (count === 0) {
    await db.execute({
      sql: `INSERT INTO units (subdomain, name, title, description, image_url, video_url, pdf_url, training_text, is_deployed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
      ],
    });
    console.log("Da tao don vi mau mac dinh.");
  }
}

let dbInitialized = false;
async function ensureDb() {
  if (dbInitialized) return;
  try {
    await initDatabase();
    dbInitialized = true;
    return;
  } catch (err) {
    console.warn("Primary DB failed in serverless handler, falling back to /tmp/local.db:", err);
  }
  db = createClient({ url: `file:${path.join(os.tmpdir(), "local.db")}` });
  await initDatabase();
  dbInitialized = true;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  const method = req.method;
  const url = new URL(req.url || "", `https://${req.headers.host}`);
  const pathname = url.pathname;

  try {
    if (pathname === "/api/health" && method === "GET") {
      return res.status(200).json({ ok: true });
    }

    await ensureDb();

    if (pathname === "/api/units" && method === "GET") {
      const result = await db.execute("SELECT * FROM units ORDER BY created_at DESC");
      return res.status(200).json(result.rows);
    }

    if (pathname.match(/^\/api\/units\/([^/]+)$/) && method === "GET") {
      const subdomain = pathname.split("/")[3];
      const result = await db.execute({
        sql: "SELECT * FROM units WHERE subdomain = ?",
        args: [subdomain],
      });
      if (result.rows.length === 0) {
        return res.status(404).json({ error: "Unit not found" });
      }
      return res.status(200).json(result.rows[0]);
    }

    if (pathname === "/api/units" && method === "POST") {
      const { subdomain, name, title, description, image_url, video_url, pdf_url, training_text, voice_name, is_deployed } = req.body;
      const selectedVoice = normalizeVoiceName(voice_name);
      const result = await db.execute({
        sql: `INSERT INTO units (subdomain, name, title, description, image_url, video_url, pdf_url, training_text, voice_name, is_deployed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [subdomain || "", name || "", title || "", description || "", image_url || "", video_url || "", pdf_url || "", training_text || "", selectedVoice, is_deployed ? 1 : 0],
      });
      return res.status(201).json({ id: Number(result.lastInsertRowid) });
    }

    if (pathname.match(/^\/api\/units\/(\d+)$/) && method === "PUT") {
      const id = pathname.split("/")[3];
      const { name, title, description, image_url, video_url, pdf_url, training_text, voice_name, is_deployed } = req.body;
      const selectedVoice = normalizeVoiceName(voice_name);
      await db.execute({
        sql: `UPDATE units SET name = ?, title = ?, description = ?, image_url = ?, video_url = ?, pdf_url = ?, training_text = ?, voice_name = ?, is_deployed = ? WHERE id = ?`,
        args: [name || "", title || "", description || "", image_url || "", video_url || "", pdf_url || "", training_text || "", selectedVoice, is_deployed ? 1 : 0, id],
      });
      return res.status(200).json({ success: true });
    }

    if (pathname.match(/^\/api\/units\/(\d+)$/) && method === "DELETE") {
      const id = pathname.split("/")[3];
      const unitResult = await db.execute({
        sql: "SELECT image_url, video_url, pdf_url FROM units WHERE id = ?",
        args: [id],
      });

      if (unitResult.rows.length > 0) {
        const unit = unitResult.rows[0] as any;
        const deletePromises: Promise<void>[] = [];
        if (unit.image_url?.includes("vercel-blob.com")) {
          deletePromises.push(del(unit.image_url).then(() => {}).catch(() => {}));
        }
        if (unit.video_url?.includes("vercel-blob.com")) {
          deletePromises.push(del(unit.video_url).then(() => {}).catch(() => {}));
        }
        if (unit.pdf_url?.includes("vercel-blob.com")) {
          deletePromises.push(del(unit.pdf_url).then(() => {}).catch(() => {}));
        }
        await Promise.all(deletePromises);
      }

      await db.execute({ sql: "DELETE FROM units WHERE id = ?", args: [id] });
      return res.status(200).json({ success: true });
    }

    if (pathname === "/api/documents" && method === "GET") {
      const result = await db.execute(`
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
      const result = await db.execute({ sql: "SELECT * FROM documents WHERE id = ?", args: [id] });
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
      const content = await extractDocumentText(fileName, fileData, fileType);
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
      return res.status(201).json(docRow.rows[0]);
    }

    if (pathname.match(/^\/api\/documents\/(\d+)$/) && method === "DELETE") {
      const id = pathname.split("/")[3];
      await db.execute({ sql: "DELETE FROM documents WHERE id = ?", args: [id] });
      return res.status(200).json({ success: true });
    }

    if (pathname === "/api/chat/stream" && method === "POST") {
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
      } catch {}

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

    if (pathname === "/api/tts" && method === "POST") {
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

        const memHit = ttsMemoryCache.get(cacheKey);
        if (memHit) {
          return res.status(200).json({ audioContent: memHit, mimeType: "audio/wav", cached: true });
        }

        try {
          const cachedRow = await db.execute({
            sql: "SELECT audio_base64 FROM tts_cache WHERE cache_key = ?",
            args: [cacheKey],
          });
          if (cachedRow.rows.length > 0 && cachedRow.rows[0].audio_base64) {
            const cachedAudio = String(cachedRow.rows[0].audio_base64);
            setMemoryTtsCache(cacheKey, cachedAudio);
            return res.status(200).json({ audioContent: cachedAudio, mimeType: "audio/wav", cached: true });
          }
        } catch {}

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
            await db.execute({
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

    if (pathname === "/api/speech-to-text" && method === "POST") {
      const { audioData, mimeType } = req.body || {};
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
        return res.status(200).json({ transcript });
      } catch (e: any) {
        console.error("Speech-to-text error:", e.message);
        return res.status(500).json({ error: "Loi nhan dang am thanh: " + e.message });
      }
    }

    // Settings - Get API Key (masked)
    if (pathname === "/api/settings/api-key" && method === "GET") {
      try {
        const key = await getGeminiApiKey();
        const masked = key ? key.substring(0, 10) + "..." + key.substring(key.length - 4) : "";
        return res.status(200).json({ hasKey: !!key, maskedKey: masked });
      } catch (e) {
        return res.status(500).json({ error: "Loi khi lay thong tin API key" });
      }
    }

    // Settings - Update API Key
    if (pathname === "/api/settings/api-key" && method === "PUT") {
      const { apiKey } = req.body || {};
      if (!apiKey || !apiKey.trim()) {
        return res.status(400).json({ error: "API key khong duoc de trong" });
      }
      try {
        await db.execute({
          sql: `INSERT INTO settings (key, value, updated_at) VALUES ('gemini_api_key', ?, CURRENT_TIMESTAMP)
                ON CONFLICT(key) DO UPDATE SET value = ?, updated_at = CURRENT_TIMESTAMP`,
          args: [apiKey.trim(), apiKey.trim()],
        });
        return res.status(200).json({ success: true });
      } catch (e) {
        console.error("Update API key error:", e);
        return res.status(500).json({ error: "Loi khi cap nhat API key" });
      }
    }

    if (pathname === "/api/upload" && method === "POST") {
      const { fileData, fileName, contentType, field } = req.body;
      if (!fileData || !fileName || !contentType) {
        return res.status(400).json({ error: "Thieu thong tin tep" });
      }
      const sizeInBytes = (fileData.length * 3) / 4;
      if (sizeInBytes > 30 * 1024 * 1024) {
        return res.status(400).json({ error: "Tep qua lon. Vui long chon tep nho hon 30MB." });
      }
      try {
        const buffer = Buffer.from(fileData, "base64");
        console.log(`Upload: ${fileName}, size: ${buffer.length} bytes`);
        const blob = await put(fileName, buffer, { contentType, access: "public" });
        return res.status(200).json({ url: blob.url });
      } catch (blobError: any) {
        console.error("Blob upload error:", blobError.message, blobError.stack);
        return res.status(500).json({ error: "Loi upload: " + blobError.message });
      }
    }

    // Login
    if (pathname === "/api/admins/login" && method === "POST") {
      const { username, password } = req.body || {};
      if (!username || !password) {
        return res.status(400).json({ error: "Thieu ten dang nhap hoac mat khau" });
      }
      try {
        const result = await db.execute({ sql: "SELECT * FROM admins WHERE username = ?", args: [username] });
        if (result.rows.length === 0) {
          return res.status(401).json({ error: "Ten dang nhap hoac mat khau khong dung" });
        }
        const admin = result.rows[0] as any;
        const valid = await bcrypt.compare(password, admin.password);
        if (!valid) {
          return res.status(401).json({ error: "Ten dang nhap hoac mat khau khong dung" });
        }
        return res.status(200).json({ id: admin.id, username: admin.username });
      } catch (e: any) {
        console.error("Admin login error:", e);
        return res.status(500).json({ error: "Loi khi dang nhap" });
      }
    }

    // List admins
    if (pathname === "/api/admins" && method === "GET") {
      try {
        const result = await db.execute("SELECT id, username, created_at FROM admins ORDER BY created_at DESC");
        return res.status(200).json(result.rows);
      } catch (e) {
        return res.status(500).json({ error: "Loi khi lay danh sach admin" });
      }
    }

    // Create admin
    if (pathname === "/api/admins" && method === "POST") {
      const { username, password } = req.body || {};
      if (!username || !password) {
        return res.status(400).json({ error: "Thieu ten dang nhap hoac mat khau" });
      }
      try {
        const hashed = await bcrypt.hash(password, 10);
        const result = await db.execute({ sql: "INSERT INTO admins (username, password) VALUES (?, ?)", args: [username, hashed] });
        return res.status(201).json({ id: Number(result.lastInsertRowid), username });
      } catch (e: any) {
        if (e.message?.includes("UNIQUE constraint failed")) {
          return res.status(400).json({ error: "Ten dang nhap da ton tai" });
        }
        return res.status(500).json({ error: "Loi khi tao tai khoan" });
      }
    }

    // Update admin password
    const adminMatch = pathname.match(/^\/api\/admins\/(\d+)$/);
    if (adminMatch && method === "PUT") {
      const { password } = req.body || {};
      if (!password) {
        return res.status(400).json({ error: "Thieu mat khau moi" });
      }
      try {
        const hashed = await bcrypt.hash(password, 10);
        await db.execute({ sql: "UPDATE admins SET password = ? WHERE id = ?", args: [hashed, adminMatch[1]] });
        return res.status(200).json({ success: true });
      } catch (e) {
        return res.status(500).json({ error: "Loi khi cap nhat tai khoan" });
      }
    }

    // Delete admin
    if (adminMatch && method === "DELETE") {
      try {
        const countResult = await db.execute("SELECT COUNT(*) as count FROM admins");
        if ((countResult.rows[0].count as number) <= 1) {
          return res.status(400).json({ error: "Khong the xoa tai khoan cuoi cung" });
        }
        await db.execute({ sql: "DELETE FROM admins WHERE id = ?", args: [adminMatch[1]] });
        return res.status(200).json({ success: true });
      } catch (e) {
        return res.status(500).json({ error: "Loi khi xoa tai khoan" });
      }
    }

    return res.status(404).json({ error: "Not found" });
  } catch (e: any) {
    console.error("API error:", e);
    if (e.message?.includes("UNIQUE constraint failed")) {
      return res.status(400).json({ error: "Subdomain da ton tai" });
    }
    // Return actual error message for debugging
    const errorMsg = e.message || String(e);
    console.error("Full error:", JSON.stringify(e));
    return res.status(500).json({ error: "Co loi xay ra tren may chu: " + errorMsg });
  }
}