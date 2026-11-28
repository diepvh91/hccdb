export function clearApiKeyCache() {
  // No-op: API keys are managed strictly on the server.
}

export async function generateSpeech(text: string): Promise<string | null> {
  try {
    const response = await fetch("/api/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });

    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      console.error("TTS error:", err);
      return null;
    }

    const data = await response.json();
    if (!data.audioContent) {
      console.error("TTS: no audio content");
      return null;
    }

    const mimeType = data.mimeType || "audio/wav";
    return `data:${mimeType};base64,${data.audioContent}`;
  } catch (error) {
    console.error("Speech Generation Error:", error);
    return null;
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
        knowledgeBase,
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
