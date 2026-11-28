import fs from "fs";
import path from "path";

interface IndexedEntry {
  id: number;
  title: string;
  titleNorm: string;
  code: string;
  raw: string;
  tokenCount: number;
}

const STOP_WORDS = new Set([
  "la", "va", "cua", "cho", "ve", "voi", "cac", "nhung", "mot", "trong",
  "duoc", "khong", "co", "de", "khi", "tai", "tu", "theo", "den", "hay",
  "toi", "minh", "ban", "anh", "chi", "em", "muon", "hoi", "xin", "giup",
  "lam", "sao", "nhu", "the", "nao", "can", "gi", "o", "dau", "bao", "nhieu",
  "thu", "tuc", "hanh", "chinh", "ho", "so", "quy", "dinh", "viec", "nay", "do",
]);

export function normalizeVietnamese(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/đ/g, "d")
    .replace(/[^a-z0-9.\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenize(normText: string, filterStopWords: boolean): string[] {
  const words = normText.split(" ").filter((w) => w.length >= 2);
  const filtered = filterStopWords ? words.filter((w) => !STOP_WORDS.has(w)) : words;
  const base = filtered.length > 0 ? filtered : words;

  const tokens: string[] = [...base];
  for (let i = 0; i < base.length - 1; i++) {
    tokens.push(`${base[i]}_${base[i + 1]}`);
  }
  return tokens;
}

class KnowledgeBaseIndex {
  private entries: IndexedEntry[] = [];
  private invertedIndex = new Map<string, Map<number, number>>();
  private titleIndex = new Map<string, Set<number>>();
  private loaded = false;

  private ensureLoaded() {
    if (this.loaded) return;
    this.loaded = true;

    const kbPath = path.join(process.cwd(), "public", "data", "knowledge_base.md");
    if (!fs.existsSync(kbPath)) {
      console.warn("knowledge_base.md not found at", kbPath);
      return;
    }

    const start = Date.now();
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
      const titleTokens = tokenize(titleNorm, true);
      const bodyTokens = tokenize(bodyNorm, true);

      const entry: IndexedEntry = {
        id,
        title,
        titleNorm,
        code,
        raw: trimmed.length > 3200 ? trimmed.slice(0, 3200) + "..." : trimmed,
        tokenCount: Math.max(bodyTokens.length, 1),
      };
      this.entries.push(entry);

      // Index title tokens
      for (const tok of titleTokens) {
        let set = this.titleIndex.get(tok);
        if (!set) {
          set = new Set();
          this.titleIndex.set(tok, set);
        }
        set.add(id);
      }

      // Index procedure code directly
      if (code) {
        const normCode = code.toLowerCase();
        let set = this.titleIndex.get(normCode);
        if (!set) {
          set = new Set();
          this.titleIndex.set(normCode, set);
        }
        set.add(id);
      }

      // Index body term frequencies
      const tf = new Map<string, number>();
      for (const tok of bodyTokens) {
        tf.set(tok, (tf.get(tok) || 0) + 1);
      }
      for (const [tok, freq] of tf) {
        let postings = this.invertedIndex.get(tok);
        if (!postings) {
          postings = new Map();
          this.invertedIndex.set(tok, postings);
        }
        postings.set(id, freq);
      }

      id++;
    }

    console.log(
      `Indexed ${this.entries.length} procedures from knowledge_base.md in ${Date.now() - start}ms`
    );
  }

  public search(query: string, topK = 7, maxTotalChars = 14000): string {
    this.ensureLoaded();
    if (this.entries.length === 0) return "";

    const normQuery = normalizeVietnamese(query);
    if (!normQuery) return "";

    const queryTokens = Array.from(new Set(tokenize(normQuery, true)));
    if (queryTokens.length === 0) return "";

    const totalDocs = this.entries.length;
    const scores = new Map<number, number>();

    for (const tok of queryTokens) {
      const isBigram = tok.includes("_");
      const postings = this.invertedIndex.get(tok);
      const titleHits = this.titleIndex.get(tok);

      if (postings) {
        const df = postings.size;
        const idf = Math.log(1 + (totalDocs - df + 0.5) / (df + 0.5));
        const weight = isBigram ? 2.6 : 1.0;

        for (const [docId, freq] of postings) {
          const entry = this.entries[docId];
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

    // Bonus for exact substring match of meaningful query phrase in title
    const cleanPhrase = normQuery
      .split(" ")
      .filter((w) => w.length >= 2 && !STOP_WORDS.has(w))
      .join(" ");

    const ranked = Array.from(scores.entries())
      .map(([docId, score]) => {
        const entry = this.entries[docId];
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
}

export const kbIndex = new KnowledgeBaseIndex();

export function selectRelevantUploadedDocs(
  query: string,
  docs: Array<{ filename: string; content: string }>,
  maxTotalChars = 24000
): string {
  if (!docs || docs.length === 0) return "";

  const fullCombined = docs
    .map((d) => `### Tài liệu: ${d.filename}\n${d.content}`)
    .join("\n\n---\n\n");

  if (fullCombined.length <= maxTotalChars) {
    return fullCombined;
  }

  // Split large uploaded docs into chunks and pick the most relevant ones
  const normQuery = normalizeVietnamese(query);
  const queryTokens = Array.from(new Set(tokenize(normQuery, true)));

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
      chunks.push({
        text: `### Tài liệu: ${doc.filename}\n${trimmed}`,
        score,
      });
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
