export function clearApiKeyCache() {
  // No-op: API keys are managed strictly on the server.
}

export interface SpeechResult {
  audioData: string | null;
  error?: string;
  quotaExceeded?: boolean;
}

const clientTtsCache = new Map<string, string>();

export async function generateSpeechDetailed(
  text: string,
  voiceName: string = "Kore"
): Promise<SpeechResult> {
  const normalized = text.trim();
  if (!normalized) return { audioData: null };

  const cacheKey = `${voiceName}::${normalized}`;
  const cached = clientTtsCache.get(cacheKey);
  if (cached) {
    return { audioData: cached };
  }

  try {
    const response = await fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: normalized, voiceName }),
    });

    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      const isQuota =
        response.status === 429 ||
        err?.code === "QUOTA_EXCEEDED" ||
        String(err?.error || "").includes("429") ||
        String(err?.error || "").includes("RESOURCE_EXHAUSTED");

      if (isQuota) {
        console.warn("Gemini TTS quota exceeded (429).");
        return {
          audioData: null,
          quotaExceeded: true,
          error:
            err?.error ||
            "Đã hết hạn mức tạo giọng nói Gemini miễn phí trong ngày (Free Tier). Vui lòng chọn API key có bật thanh toán trong Settings > Secrets hoặc thử lại sau.",
        };
      }

      console.warn("TTS request failed:", err?.error || response.status);
      return {
        audioData: null,
        error: err?.error || "Không thể tạo giọng nói lúc này.",
      };
    }

    const data = await response.json();
    if (!data.audioContent) {
      return { audioData: null, error: "Không có dữ liệu âm thanh trả về." };
    }

    const mimeType = data.mimeType || "audio/wav";
    const dataUrl = `data:${mimeType};base64,${data.audioContent}`;

    if (clientTtsCache.size >= 30) {
      const firstKey = clientTtsCache.keys().next().value;
      if (firstKey) clientTtsCache.delete(firstKey);
    }
    clientTtsCache.set(cacheKey, dataUrl);

    return { audioData: dataUrl };
  } catch (error) {
    console.warn("Speech Generation network error:", error);
    return { audioData: null, error: "Không thể kết nối tới máy chủ tạo giọng nói." };
  }
}

export async function generateSpeech(text: string, voiceName: string = "Kore"): Promise<string | null> {
  const result = await generateSpeechDetailed(text, voiceName);
  return result.audioData;
}

export interface StreamSpeechCallbacks {
  onWav: (wavDataUrl: string) => Promise<void>;
  onPcmChunk: (base64Pcm: string, sampleRate: number) => void;
  signal?: AbortSignal;
}

export async function streamSpeechAudio(
  text: string,
  voiceName: string = "Kore",
  callbacks: StreamSpeechCallbacks
): Promise<{ played: boolean; quotaExceeded?: boolean; error?: string }> {
  const normalized = text.trim();
  if (!normalized) return { played: false };

  const cacheKey = `${voiceName}::${normalized}`;
  const cached = clientTtsCache.get(cacheKey);
  if (cached) {
    await callbacks.onWav(cached);
    return { played: true };
  }

  try {
    const response = await fetch("/api/tts/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: normalized, voiceName }),
      signal: callbacks.signal,
    });

    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      const isQuota =
        response.status === 429 ||
        err?.code === "QUOTA_EXCEEDED" ||
        String(err?.error || "").includes("429");
      return {
        played: false,
        quotaExceeded: isQuota,
        error: err?.error || `HTTP ${response.status}`,
      };
    }

    if (!response.body) {
      return { played: false, error: "Empty audio stream" };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let receivedAny = false;

    const handleLine = async (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) return;
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === "[DONE]") return;

      let parsed: { wav?: string; mimeType?: string; pcm?: string; sampleRate?: number; error?: string };
      try {
        parsed = JSON.parse(dataStr);
      } catch {
        return;
      }

      if (parsed.error) {
        throw new Error(parsed.error);
      }

      if (parsed.wav) {
        receivedAny = true;
        const dataUrl = `data:${parsed.mimeType || "audio/wav"};base64,${parsed.wav}`;
        if (clientTtsCache.size >= 30) {
          const firstKey = clientTtsCache.keys().next().value;
          if (firstKey) clientTtsCache.delete(firstKey);
        }
        clientTtsCache.set(cacheKey, dataUrl);
        await callbacks.onWav(dataUrl);
      } else if (parsed.pcm) {
        receivedAny = true;
        callbacks.onPcmChunk(parsed.pcm, parsed.sampleRate || 24000);
      }
    };

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        await handleLine(line);
      }
    }

    if (buffer.trim()) {
      await handleLine(buffer);
    }

    return { played: receivedAny };
  } catch (error: any) {
    if (error?.name === "AbortError") {
      return { played: true };
    }
    console.warn("Streaming TTS unavailable:", error?.message || error);
    return { played: false, error: error?.message };
  }
}

export async function* getChatResponseStream(
  message: string,
  trainingContext: string,
  knowledgeBase: string = "",
  unitName: string = "Đơn vị",
  unitId?: number
): AsyncGenerator<string, void, unknown> {
  try {
    const response = await fetch("/api/chat/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message,
        trainingContext,
        unitName,
        unitId,
      }),
    });

    if (!response.ok) {
      const errData = await response.json().catch(() => ({}));
      const errMsg = errData?.error || `HTTP ${response.status}`;
      throw new Error(errMsg);
    }

    if (!response.body) {
      throw new Error("Empty response stream from server");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith("data:")) continue;
        const dataStr = line.slice(5).trim();
        if (!dataStr || dataStr === "[DONE]") continue;

        let parsed: { text?: string; error?: string };
        try {
          parsed = JSON.parse(dataStr);
        } catch {
          continue;
        }

        if (parsed.error) {
          throw new Error(parsed.error);
        }
        if (parsed.text) {
          yield parsed.text;
        }
      }
    }

    // Flush any remaining buffered SSE line
    const trailing = buffer.trim();
    if (trailing.startsWith("data:")) {
      const dataStr = trailing.slice(5).trim();
      if (dataStr && dataStr !== "[DONE]") {
        try {
          const parsed = JSON.parse(dataStr);
          if (parsed.error) {
            throw new Error(parsed.error);
          }
          if (parsed.text) {
            yield parsed.text;
          }
        } catch (err) {
          if (err instanceof Error && !err.message.includes("JSON")) {
            throw err;
          }
        }
      }
    }
  } catch (error: any) {
    console.error("Chat API Error:", error);

    let errorMessage = "Xin lỗi, tôi gặp sự cố khi kết nối. Vui lòng thử lại sau.";
    const msg = String(error?.message || "");

    if (msg.includes("API key") || msg.includes("API_KEY") || msg.includes("GEMINI_API_KEY")) {
      errorMessage = "❌ Lỗi: API key chưa được cấu hình hoặc không hợp lệ trên máy chủ.";
    } else if (msg.includes("401")) {
      errorMessage = "❌ Lỗi: API key sai hoặc đã hết hạn";
    } else if (msg.includes("403") || msg.includes("PERMISSION_DENIED")) {
      errorMessage = "❌ Lỗi: Không có quyền truy cập API";
    } else if (msg.includes("Failed to fetch") || msg.includes("Network")) {
      errorMessage = "❌ Lỗi: Không thể kết nối tới máy chủ";
    }

    yield errorMessage;
  }
}

export async function getChatResponse(
  message: string,
  trainingContext: string,
  knowledgeBase: string = "",
  unitName: string = "Đơn vị",
  unitId?: number
): Promise<string> {
  let fullText = "";
  const stream = getChatResponseStream(message, trainingContext, knowledgeBase, unitName, unitId);
  for await (const chunk of stream) {
    fullText += chunk;
  }
  return fullText;
}
