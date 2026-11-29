/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef } from 'react';
import { 
  Mic,
  Square,
  Send,
  Settings,
  Plus,
  Trash2,
  Edit2,
  LogOut,
  ChevronLeft,
  CheckCircle2,
  FileText,
  Video,
  Image as ImageIcon,
  Search,
  MessageSquare,
  User,
  Volume2,
  VolumeX,
  Building2,
  MapPin,
  Upload,
  Eye,
  X,
  Camera,
  CameraOff,
  Clock
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { getChatResponse, getChatResponseStream, generateSpeech, generateSpeechDetailed, streamSpeechAudio, clearApiKeyCache } from './services/gemini';

// --- Types ---
interface Unit {
  id: number;
  subdomain: string;
  name: string;
  title: string;
  description: string;
  image_url: string;
  video_url: string;
  pdf_url: string;
  training_text: string;
  voice_name?: string;
  is_deployed: number;
  camera_greeting_enabled?: number;
  greeting_message?: string;
  auto_clear_chat_enabled?: number;
  auto_clear_chat_seconds?: number;
  created_at: string;
}

const DEFAULT_GREETING_MESSAGE =
  'Xin chào, bạn cần hỏi về thủ tục hành chính nào? Để bắt đầu, hãy bấm nút Nói màu xanh trên màn hình.';

const isCameraGreetingEnabled = (unit?: Partial<Unit> | null) =>
  unit?.camera_greeting_enabled === undefined || unit?.camera_greeting_enabled === null
    ? true
    : Boolean(Number(unit.camera_greeting_enabled));

const getUnitGreetingMessage = (unit?: Partial<Unit> | null) =>
  unit?.greeting_message?.trim() || DEFAULT_GREETING_MESSAGE;

const isAutoClearChatEnabled = (unit?: Partial<Unit> | null) =>
  Boolean(Number(unit?.auto_clear_chat_enabled || 0));

const getAutoClearChatSeconds = (unit?: Partial<Unit> | null) => {
  const n = Number(unit?.auto_clear_chat_seconds);
  if (!Number.isFinite(n) || n <= 0) return 60;
  return Math.min(3600, Math.max(5, Math.round(n)));
};

const GEMINI_VOICES = [
  { id: 'Kore', label: 'Kore', gender: 'Nữ', description: 'Rõ ràng, dứt khoát, chuyên nghiệp' },
  { id: 'Zephyr', label: 'Zephyr', gender: 'Nữ', description: 'Tươi sáng, trong trẻo, thân thiện' },
  { id: 'Aoede', label: 'Aoede', gender: 'Nữ', description: 'Tự nhiên, nhẹ nhàng, dễ nghe' },
  { id: 'Puck', label: 'Puck', gender: 'Nam', description: 'Hoạt bát, tự nhiên, thân thiện' },
  { id: 'Charon', label: 'Charon', gender: 'Nam', description: 'Trầm ấm, điềm tĩnh, chuẩn mực' },
  { id: 'Fenrir', label: 'Fenrir', gender: 'Nam', description: 'Mạnh mẽ, rõ ràng, giàu năng lượng' },
] as const;

const getVoiceMeta = (voiceId?: string) =>
  GEMINI_VOICES.find(v => v.id === voiceId) || GEMINI_VOICES[0];

const DEFAULT_UNIT: Unit = {
  id: 1,
  subdomain: 'test',
  name: 'Đơn vị Mẫu',
  title: 'Hệ thống Trợ lý ảo AI',
  description: 'Mô tả đơn vị mẫu',
  image_url: 'https://images.unsplash.com/photo-1573496359142-b8d87734a5a2?auto=format&fit=crop&q=80&w=1000',
  video_url: 'https://assets.mixkit.co/videos/preview/mixkit-woman-smiling-at-the-camera-3132-large.mp4',
  pdf_url: '',
  training_text: 'Bạn là trợ lý ảo mẫu. Hãy trả lời thân thiện.',
  voice_name: 'Kore',
  is_deployed: 1,
  camera_greeting_enabled: 1,
  greeting_message: '',
  auto_clear_chat_enabled: 0,
  auto_clear_chat_seconds: 60,
  created_at: '',
};

interface UploadedDocument {
  id: number;
  filename: string;
  file_type: 'pdf' | 'md';
  file_size: number;
  unit_id: number | null;
  char_count: number;
  preview: string;
  content?: string;
  created_at: string;
}

interface Message {
  role: 'user' | 'ai';
  text: string;
}

// --- Admin Login Component ---
const AdminLogin = ({ onLogin, onBack }: { onLogin: () => void; onBack: () => void }) => {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');

    if (!username.trim() || !password.trim()) {
      setError('Vui lòng nhập tên đăng nhập và mật khẩu');
      return;
    }

    setIsLoading(true);
    try {
      const res = await fetch('/api/admins/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ username: username.trim(), password }),
      });

      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) {
        const rawText = await res.text().catch(() => '');
        const cleanSnippet = rawText.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
        if (res.status === 401 || res.status === 403 || res.redirected) {
          setError('Phiên truy cập bị chặn xác thực. Nếu đang mở link dev (ais-dev), vui lòng dùng link chia sẻ (ais-pre) hoặc đăng nhập tài khoản Google trước.');
        } else {
          setError(`Máy chủ API gặp lỗi (mã ${res.status}${cleanSnippet ? `: ${cleanSnippet}` : ''}). Vui lòng tải lại trang và thử lại.`);
        }
        return;
      }

      const data = await res.json();
      if (res.ok) {
        onLogin();
      } else {
        setError(data.error || 'Tên đăng nhập hoặc mật khẩu không đúng');
      }
    } catch {
      setError('Không thể kết nối tới máy chủ. Nếu bạn đang mở link xem trước (ais-dev) trên trình duyệt khác, hãy dùng link chia sẻ (ais-pre) hoặc đăng nhập Google trên trình duyệt đó.');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-100 flex items-center justify-center p-3 md:p-5 font-sans">
      <div className="w-full max-w-[500px]">
        <button
          onClick={onBack}
          className="mb-6 flex items-center gap-2 text-slate-500 hover:text-slate-700 transition-colors"
        >
          <ChevronLeft size={20} />
          <span className="text-sm font-medium">Quay lại trang chủ</span>
        </button>

        <div className="bg-white rounded-3xl shadow-2xl border border-slate-100 overflow-hidden">
          <div className="bg-gradient-to-br from-red-600 to-red-800 px-8 py-6 text-center">
            <div className="w-16 h-16 bg-white/20 rounded-2xl flex items-center justify-center mx-auto mb-3 shadow-lg">
              <Settings size={28} className="text-white" />
            </div>
            <h1 className="text-white text-xl font-bold">Đăng nhập Quản trị</h1>
            <p className="text-white/70 text-sm mt-1">Nhập thông tin để truy cập bảng điều khiển</p>
          </div>

          <form onSubmit={handleSubmit} className="p-8 space-y-5">
            <div>
              <label className="block text-sm font-semibold text-slate-700 mb-2">
                Tên đăng nhập
              </label>
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-slate-800 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-red-500 focus:border-transparent transition-all"
                placeholder="Nhập tên đăng nhập"
                autoComplete="username"
              />
            </div>

            <div>
              <label className="block text-sm font-semibold text-slate-700 mb-2">
                Mật khẩu
              </label>
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full px-4 py-3 bg-slate-50 border border-slate-200 rounded-xl text-slate-800 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-red-500 focus:border-transparent transition-all"
                placeholder="Nhập mật khẩu"
                autoComplete="current-password"
              />
            </div>

            {error && (
              <div className="px-4 py-3 bg-red-50 border border-red-200 rounded-xl text-red-600 text-sm">
                {error}
              </div>
            )}

            <button
              type="submit"
              className="w-full py-3 bg-gradient-to-r from-red-600 to-red-700 text-white font-bold rounded-xl hover:from-red-700 hover:to-red-800 transition-all shadow-lg shadow-red-500/20"
            >
              Đăng nhập
            </button>
          </form>
        </div>
      </div>
    </div>
  );
};

// --- Admin Dashboard ---
const AdminDashboard = ({ onBack }: { onBack: () => void }) => {
  const [units, setUnits] = useState<Unit[]>([]);
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingUnit, setEditingUnit] = useState<Partial<Unit> | null>(null);
  const [search, setSearch] = useState('');

  const [isUploading, setIsUploading] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [previews, setPreviews] = useState<{ [key: string]: string }>({});

  // Admin account management
  const [admins, setAdmins] = useState<{ id: number; username: string; created_at: string }[]>([]);
  const [isAdminModalOpen, setIsAdminModalOpen] = useState(false);
  const [editingAdmin, setEditingAdmin] = useState<{ id?: number; username?: string; password?: string } | null>(null);
  const [isAdminSaving, setIsAdminSaving] = useState(false);
  const [adminError, setAdminError] = useState('');

  // API Key settings
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [apiKeyInfo, setApiKeyInfo] = useState<{ hasKey: boolean; maskedKey: string }>({ hasKey: false, maskedKey: '' });
  const [isApiKeySaving, setIsApiKeySaving] = useState(false);
  const [apiKeyMsg, setApiKeyMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Knowledge Documents (PDF / MD)
  const [documents, setDocuments] = useState<UploadedDocument[]>([]);
  const [selectedDocUnitId, setSelectedDocUnitId] = useState<string>('');
  const [isDocUploading, setIsDocUploading] = useState(false);
  const [docUploadStatus, setDocUploadStatus] = useState('');
  const [docMsg, setDocMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [isDraggingDoc, setIsDraggingDoc] = useState(false);
  const [previewDoc, setPreviewDoc] = useState<UploadedDocument | null>(null);
  const [isLoadingPreview, setIsLoadingPreview] = useState(false);
  const [confirmDeleteDocId, setConfirmDeleteDocId] = useState<number | null>(null);
  const [isExtractingUnitDoc, setIsExtractingUnitDoc] = useState(false);
  const [unitDocMsg, setUnitDocMsg] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [previewingVoice, setPreviewingVoice] = useState<string | null>(null);
  const [voicePreviewError, setVoicePreviewError] = useState<string | null>(null);
  const voicePreviewAudioRef = useRef<HTMLAudioElement | null>(null);

  const stopVoicePreview = () => {
    if (voicePreviewAudioRef.current) {
      voicePreviewAudioRef.current.pause();
      voicePreviewAudioRef.current = null;
    }
    setPreviewingVoice(null);
  };

  const handlePreviewVoice = async (voiceId: string, customText?: string, previewKey?: string) => {
    const key = previewKey || voiceId;
    if (previewingVoice === key) {
      stopVoicePreview();
      return;
    }
    stopVoicePreview();
    setVoicePreviewError(null);
    setPreviewingVoice(key);
    try {
      const result = await generateSpeechDetailed(
        customText || 'Xin chào, tôi là trợ lý ảo AI hỗ trợ giải đáp thủ tục hành chính.',
        voiceId
      );
      if (!result.audioData) {
        setPreviewingVoice(null);
        setVoicePreviewError(result.error || 'Không thể phát giọng nghe thử lúc này.');
        return;
      }
      const audioSrc = result.audioData.startsWith('data:') ? result.audioData : `data:audio/wav;base64,${result.audioData}`;
      const audio = new Audio(audioSrc);
      voicePreviewAudioRef.current = audio;
      audio.onended = () => {
        if (voicePreviewAudioRef.current === audio) {
          voicePreviewAudioRef.current = null;
          setPreviewingVoice(null);
        }
      };
      audio.onerror = () => {
        if (voicePreviewAudioRef.current === audio) {
          voicePreviewAudioRef.current = null;
          setPreviewingVoice(null);
        }
      };
      await audio.play();
    } catch {
      setPreviewingVoice(null);
      setVoicePreviewError('Không thể phát âm thanh nghe thử trên trình duyệt.');
    }
  };

  useEffect(() => {
    fetchUnits();
    fetchAdmins();
    fetchApiKey();
    fetchDocuments();
    // Cleanup object URLs and preview audio on unmount
    return () => {
      stopVoicePreview();
      Object.values(previews).forEach((url: any) => {
        if (url) URL.revokeObjectURL(url);
      });
    };
  }, []);

  const fetchDocuments = async () => {
    try {
      const res = await fetch('/api/documents');
      if (res.ok) {
        const data = await res.json();
        setDocuments(Array.isArray(data) ? data : []);
      }
    } catch (error) {
      console.error("Error fetching documents:", error);
    }
  };

  const readFileAsBase64 = (file: File): Promise<string> => {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const result = reader.result as string;
        const base64 = result.includes(',') ? result.split(',')[1] : result;
        resolve(base64);
      };
      reader.onerror = () => reject(new Error('Không thể đọc tệp'));
      reader.readAsDataURL(file);
    });
  };

  const formatFileSize = (bytes: number) => {
    if (!bytes) return '0 KB';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  };

  const handleDocumentFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    setDocMsg(null);
    setIsDocUploading(true);

    let successCount = 0;
    const errors: string[] = [];

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const lower = file.name.toLowerCase();
      if (!lower.endsWith('.pdf') && !lower.endsWith('.md')) {
        errors.push(`${file.name}: chỉ hỗ trợ file .pdf hoặc .md`);
        continue;
      }
      if (file.size > 20 * 1024 * 1024) {
        errors.push(`${file.name}: vượt quá giới hạn 20MB`);
        continue;
      }

      setDocUploadStatus(
        lower.endsWith('.pdf')
          ? `Đang trích xuất PDF (${i + 1}/${files.length}): ${file.name}...`
          : `Đang tải lên (${i + 1}/${files.length}): ${file.name}...`
      );

      try {
        const fileData = await readFileAsBase64(file);
        const res = await fetch('/api/documents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: file.name,
            fileData,
            unitId: selectedDocUnitId ? Number(selectedDocUnitId) : null,
          }),
        });
        const data = await res.json();
        if (res.ok) {
          successCount++;
        } else {
          errors.push(`${file.name}: ${data.error || 'Lỗi không xác định'}`);
        }
      } catch {
        errors.push(`${file.name}: không thể kết nối tới máy chủ`);
      }
    }

    setIsDocUploading(false);
    setDocUploadStatus('');
    await fetchDocuments();

    if (successCount > 0 && errors.length === 0) {
      setDocMsg({ type: 'success', text: `Đã tải lên thành công ${successCount} tài liệu. Trợ lý AI có thể sử dụng ngay lập tức.` });
    } else if (successCount > 0 && errors.length > 0) {
      setDocMsg({ type: 'error', text: `Thành công ${successCount} tệp. Lỗi: ${errors.join('; ')}` });
    } else if (errors.length > 0) {
      setDocMsg({ type: 'error', text: errors.join('; ') });
    }
  };

  const handlePreviewDocument = async (id: number) => {
    setIsLoadingPreview(true);
    try {
      const res = await fetch(`/api/documents/${id}`);
      if (res.ok) {
        const data = await res.json();
        setPreviewDoc(data);
      }
    } catch (error) {
      console.error('Error loading document preview:', error);
    } finally {
      setIsLoadingPreview(false);
    }
  };

  const handleDeleteDocument = async (id: number) => {
    try {
      const res = await fetch(`/api/documents/${id}`, { method: 'DELETE' });
      if (res.ok) {
        setConfirmDeleteDocId(null);
        setDocuments(prev => prev.filter(d => d.id !== id));
        if (previewDoc?.id === id) setPreviewDoc(null);
        setDocMsg({ type: 'success', text: 'Đã xóa tài liệu khỏi hệ thống.' });
      }
    } catch (error) {
      console.error('Delete document error:', error);
      setDocMsg({ type: 'error', text: 'Không thể xóa tài liệu.' });
    }
  };

  const handleExtractUnitDocument = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    const lower = file.name.toLowerCase();
    if (!lower.endsWith('.pdf') && !lower.endsWith('.md')) {
      setUnitDocMsg({ type: 'error', text: 'Chỉ hỗ trợ tệp định dạng .pdf hoặc .md' });
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      setUnitDocMsg({ type: 'error', text: 'Tệp quá lớn. Vui lòng chọn tệp dưới 20MB.' });
      return;
    }

    setIsExtractingUnitDoc(true);
    setUnitDocMsg(null);
    try {
      const fileData = await readFileAsBase64(file);
      const res = await fetch('/api/documents/extract', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileName: file.name, fileData }),
      });
      const data = await res.json();
      if (res.ok && data.content) {
        setEditingUnit(prev => {
          const existing = prev?.training_text?.trim();
          const separator = existing ? '\n\n---\n\n' : '';
          return {
            ...prev,
            pdf_url: file.name,
            training_text: `${existing || ''}${separator}# ${file.name}\n\n${data.content}`,
          };
        });
        setUnitDocMsg({ type: 'success', text: `Đã trích xuất nội dung từ ${file.name} vào nội dung huấn luyện.` });
      } else {
        setUnitDocMsg({ type: 'error', text: data.error || 'Không thể trích xuất nội dung tệp.' });
      }
    } catch {
      setUnitDocMsg({ type: 'error', text: 'Không thể kết nối tới máy chủ.' });
    } finally {
      setIsExtractingUnitDoc(false);
    }
  };

  const fetchUnits = async () => {
    try {
      const res = await fetch('/api/units');
      const data = await res.json();
      setUnits(data);
    } catch (error) {
      console.error("Error fetching units:", error);
    }
  };

  const fetchAdmins = async () => {
    try {
      const res = await fetch('/api/admins');
      const data = await res.json();
      setAdmins(data);
    } catch (error) {
      console.error("Error fetching admins:", error);
    }
  };

  const fetchApiKey = async () => {
    try {
      const res = await fetch('/api/settings/api-key');
      const data = await res.json();
      setApiKeyInfo(data);
    } catch (error) {
      console.error("Error fetching API key info:", error);
    }
  };

  const handleSaveApiKey = async () => {
    if (!apiKeyInput.trim()) {
      setApiKeyMsg({ type: 'error', text: 'Vui lòng nhập API key' });
      return;
    }
    setIsApiKeySaving(true);
    setApiKeyMsg(null);
    try {
      const res = await fetch('/api/settings/api-key', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: apiKeyInput.trim() }),
      });
      const data = await res.json();
      if (res.ok) {
        setApiKeyMsg({ type: 'success', text: 'Cập nhật API key thành công!' });
        setApiKeyInput('');
        clearApiKeyCache();
        fetchApiKey();
      } else {
        setApiKeyMsg({ type: 'error', text: data.error || 'Có lỗi xảy ra' });
      }
    } catch {
      setApiKeyMsg({ type: 'error', text: 'Không thể kết nối tới máy chủ' });
    } finally {
      setIsApiKeySaving(false);
    }
  };

  const handleSaveAdmin = async (e: React.FormEvent) => {
    e.preventDefault();
    setAdminError('');
    if (!editingAdmin?.username?.trim() || !editingAdmin?.password) {
      setAdminError('Vui lòng nhập đầy đủ thông tin');
      return;
    }
    if (editingAdmin.password.length < 6) {
      setAdminError('Mật khẩu phải có ít nhất 6 ký tự');
      return;
    }
    setIsAdminSaving(true);
    try {
      const method = editingAdmin.id ? 'PUT' : 'POST';
      const url = editingAdmin.id ? `/api/admins/${editingAdmin.id}` : '/api/admins';
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: editingAdmin.username.trim(), password: editingAdmin.password }),
      });
      const data = await res.json();
      if (res.ok) {
        setIsAdminModalOpen(false);
        setEditingAdmin(null);
        fetchAdmins();
      } else {
        setAdminError(data.error || 'Có lỗi xảy ra');
      }
    } catch {
      setAdminError('Không thể kết nối tới máy chủ');
    } finally {
      setIsAdminSaving(false);
    }
  };

  const handleDeleteAdmin = async (id: number) => {
    if (!confirm('Bạn có chắc muốn xóa tài khoản này?')) return;
    try {
      const res = await fetch(`/api/admins/${id}`, { method: 'DELETE' });
      const data = await res.json();
      if (res.ok) {
        fetchAdmins();
      } else {
        alert(data.error || 'Có lỗi xảy ra');
      }
    } catch {
      alert('Không thể kết nối tới máy chủ');
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isUploading) {
      alert("Vui lòng đợi quá trình tải tệp hoàn tất");
      return;
    }

    setIsSaving(true);
    const method = editingUnit?.id ? 'PUT' : 'POST';
    const url = editingUnit?.id ? `/api/units/${editingUnit.id}` : '/api/units';
    
    try {
      const payload = JSON.stringify(editingUnit);
      console.log(`Sending payload size: ${(payload.length / 1024 / 1024).toFixed(2)} MB`);

      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: payload
      });
      
      const contentType = res.headers.get("content-type");
      if (contentType && contentType.indexOf("application/json") !== -1) {
        const data = await res.json();
        if (res.ok) {
          setIsModalOpen(false);
          setEditingUnit(null);
          setPreviews({});
          fetchUnits();
        } else {
          alert(data.error || "Có lỗi xảy ra khi lưu dữ liệu");
        }
      } else {
        if (res.status === 413) {
          alert("Tệp quá lớn! Máy chủ hoặc hệ thống mạng đã từ chối yêu cầu này. Vui lòng sử dụng tệp nhỏ hơn (dưới 20MB để đảm bảo ổn định).");
        } else {
          alert(`Lỗi hệ thống (${res.status}). Vui lòng thử lại với tệp dung lượng thấp hơn.`);
        }
      }
    } catch (error) {
      console.error("Save error:", error);
      alert("Không thể kết nối tới máy chủ. Có thể do tệp quá lớn làm gián đoạn kết nối.");
    } finally {
      setIsSaving(false);
    }
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>, field: 'image_url' | 'video_url' | 'pdf_url') => {
    const file = e.target.files?.[0];
    if (!file) return;

    setUploadError(null);

    // Limit to 30MB for better stability
    if (file.size > 30 * 1024 * 1024) {
      setUploadError("Tệp quá lớn. Để đảm bảo lưu trữ thành công, vui lòng chọn tệp dưới 30MB.");
      return;
    }

    setIsUploading(field);

    // Create preview URL for immediate display (local blob URL)
    const objectUrl = URL.createObjectURL(file);
    setPreviews(prev => {
      if (prev[field]) URL.revokeObjectURL(prev[field]);
      return { ...prev, [field]: objectUrl };
    });

    const reader = new FileReader();
    reader.onloadend = async () => {
      try {
        const base64Data = (reader.result as string).split(",")[1];
        const contentType = file.type || "application/octet-stream";

        const res = await fetch("/api/upload", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            fileData: base64Data,
            fileName: `${field}_${Date.now()}_${file.name}`,
            contentType,
            field,
          }),
        });

        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          setUploadError(err.error || "Lỗi khi tải tệp lên");
          setIsUploading(null);
          return;
        }

        const { url } = await res.json();
        setEditingUnit(prev => ({ ...prev, [field]: url }));
        setUploadError(null);
        console.log(`Uploaded ${field}:`, url);
      } catch (err) {
        console.error("Upload error:", err);
        setUploadError("Lỗi khi tải tệp lên. Vui lòng thử lại.");
      } finally {
        setIsUploading(null);
      }
    };
    reader.onerror = () => {
      setUploadError("Lỗi khi đọc tệp");
      setIsUploading(null);
    };
    reader.readAsDataURL(file);
  };

  const handleDelete = async (id: number) => {
    if (confirm('Bạn có chắc chắn muốn xóa đơn vị này?')) {
      await fetch(`/api/units/${id}`, { method: 'DELETE' });
      fetchUnits();
    }
  };

  const handleToggleCameraGreeting = async (unit: Unit) => {
    const nextValue = isCameraGreetingEnabled(unit) ? 0 : 1;
    // Optimistically update UI
    setUnits(prev => prev.map(u => (u.id === unit.id ? { ...u, camera_greeting_enabled: nextValue } : u)));
    try {
      const res = await fetch(`/api/units/${unit.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...unit,
          camera_greeting_enabled: nextValue,
        }),
      });
      if (!res.ok) {
        fetchUnits();
      }
    } catch (error) {
      console.error('Toggle camera greeting error:', error);
      fetchUnits();
    }
  };

  const filteredUnits = units.filter(u => 
    u.name.toLowerCase().includes(search.toLowerCase()) || 
    u.subdomain.toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div className="min-h-screen bg-slate-50 p-6">
      <div className="max-w-7xl mx-auto">
        <header className="flex justify-between items-center mb-8">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 bg-blue-600 rounded-lg flex items-center justify-center text-white font-bold">S</div>
            <h1 className="text-xl font-bold text-slate-800">AI Video Assistant - Admin</h1>
          </div>
          <div className="flex gap-3">
            <button onClick={onBack} className="px-4 py-2 bg-red-50 text-red-600 hover:bg-red-100 rounded-lg flex items-center gap-2 transition-colors">
              <LogOut size={18} /> Đăng xuất
            </button>
          </div>
        </header>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-8">
          <div className="bg-white p-6 rounded-2xl shadow-sm border border-slate-100">
            <p className="text-slate-500 text-sm mb-1">Tổng đơn vị</p>
            <h2 className="text-4xl font-bold text-slate-800">{units.length}</h2>
          </div>
          <div className="bg-white p-6 rounded-2xl shadow-sm border border-slate-100">
            <p className="text-slate-500 text-sm mb-1">Đã triển khai</p>
            <h2 className="text-4xl font-bold text-slate-800">{units.filter(u => u.is_deployed).length}</h2>
          </div>
          <div className="bg-white p-6 rounded-2xl shadow-sm border border-slate-100">
            <p className="text-slate-500 text-sm mb-1">Tài liệu kiến thức (PDF / MD)</p>
            <h2 className="text-4xl font-bold text-slate-800">{documents.length}</h2>
          </div>
        </div>

        {/* Documents Upload Section (PDF / Markdown) */}
        <div className="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden mb-6">
          <div className="p-4 border-b border-slate-100 flex flex-wrap justify-between items-center gap-3 bg-slate-50/50">
            <div>
              <h3 className="font-bold text-slate-800 flex items-center gap-2">
                <FileText size={18} className="text-red-600" /> Tài liệu kiến thức AI (PDF / Markdown)
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Tải lên tài liệu thủ tục hành chính dạng .pdf hoặc .md để trợ lý AI tra cứu và trả lời ngay lập tức.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <label className="text-xs font-medium text-slate-600">Phạm vi áp dụng:</label>
              <select
                value={selectedDocUnitId}
                onChange={(e) => setSelectedDocUnitId(e.target.value)}
                disabled={isDocUploading}
                className="px-3 py-1.5 bg-white border border-slate-200 rounded-lg text-sm text-slate-700 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              >
                <option value="">Tất cả đơn vị (Dùng chung)</option>
                {units.map(u => (
                  <option key={u.id} value={u.id}>{u.name} ({u.subdomain})</option>
                ))}
              </select>
            </div>
          </div>

          <div className="p-5 space-y-4">
            <label
              onDragOver={(e) => { e.preventDefault(); setIsDraggingDoc(true); }}
              onDragLeave={() => setIsDraggingDoc(false)}
              onDrop={(e) => {
                e.preventDefault();
                setIsDraggingDoc(false);
                if (!isDocUploading && e.dataTransfer.files?.length) {
                  handleDocumentFiles(e.dataTransfer.files);
                }
              }}
              className={`flex flex-col items-center justify-center gap-2 p-6 border-2 border-dashed rounded-2xl transition-all cursor-pointer ${
                isDocUploading
                  ? 'border-blue-400 bg-blue-50/60 cursor-wait'
                  : isDraggingDoc
                    ? 'border-blue-500 bg-blue-50'
                    : 'border-slate-200 hover:border-blue-400 hover:bg-slate-50/70'
              }`}
            >
              <input
                type="file"
                accept=".pdf,.md,application/pdf,text/markdown"
                multiple
                disabled={isDocUploading}
                className="hidden"
                onChange={(e) => {
                  if (e.target.files?.length) {
                    handleDocumentFiles(e.target.files);
                  }
                  e.target.value = '';
                }}
              />
              <div className="w-12 h-12 rounded-xl bg-blue-50 text-blue-600 flex items-center justify-center">
                {isDocUploading ? (
                  <div className="w-6 h-6 border-2 border-blue-600 border-t-transparent rounded-full animate-spin" />
                ) : (
                  <Upload size={22} />
                )}
              </div>
              <p className="text-sm font-semibold text-slate-700 text-center">
                {isDocUploading ? docUploadStatus : 'Kéo thả hoặc nhấn để chọn file PDF / Markdown (.pdf, .md)'}
              </p>
              <p className="text-xs text-slate-400 text-center">
                Hỗ trợ chọn nhiều tệp cùng lúc · Tối đa 20MB mỗi tệp · Tự động trích xuất nội dung PDF tiếng Việt
              </p>
            </label>

            {docMsg && (
              <div className={`px-4 py-2.5 rounded-xl text-sm flex items-center justify-between ${
                docMsg.type === 'success'
                  ? 'bg-green-50 border border-green-200 text-green-700'
                  : 'bg-red-50 border border-red-200 text-red-600'
              }`}>
                <span>{docMsg.text}</span>
                <button type="button" onClick={() => setDocMsg(null)} className="ml-3 opacity-60 hover:opacity-100">
                  <X size={16} />
                </button>
              </div>
            )}

            {documents.length === 0 ? (
              <div className="text-center py-6 text-sm text-slate-400">
                Chưa có tài liệu nào được tải lên. Hãy tải file .pdf hoặc .md ở khung phía trên.
              </div>
            ) : (
              <div className="overflow-x-auto border border-slate-100 rounded-xl">
                <table className="w-full text-left">
                  <thead>
                    <tr className="text-slate-400 text-xs uppercase tracking-wider border-b border-slate-100 bg-slate-50/50">
                      <th className="px-4 py-3 font-semibold">Tên tài liệu</th>
                      <th className="px-4 py-3 font-semibold">Loại</th>
                      <th className="px-4 py-3 font-semibold">Áp dụng cho</th>
                      <th className="px-4 py-3 font-semibold">Dung lượng / Ký tự</th>
                      <th className="px-4 py-3 font-semibold">Ngày tải</th>
                      <th className="px-4 py-3 font-semibold text-right">Thao tác</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {documents.map(doc => {
                      const matchedUnit = doc.unit_id ? units.find(u => u.id === doc.unit_id) : null;
                      return (
                        <tr key={doc.id} className="hover:bg-slate-50/60 transition-colors">
                          <td className="px-4 py-3">
                            <div className="flex items-center gap-2.5">
                              <FileText size={16} className={doc.file_type === 'pdf' ? 'text-red-500 shrink-0' : 'text-blue-500 shrink-0'} />
                              <div className="min-w-0">
                                <p className="text-sm font-medium text-slate-800 truncate max-w-xs" title={doc.filename}>
                                  {doc.filename}
                                </p>
                              </div>
                            </div>
                          </td>
                          <td className="px-4 py-3">
                            <span className={`inline-flex px-2 py-0.5 rounded-md text-xs font-bold uppercase ${
                              doc.file_type === 'pdf'
                                ? 'bg-red-50 text-red-600 border border-red-100'
                                : 'bg-blue-50 text-blue-600 border border-blue-100'
                            }`}>
                              {doc.file_type}
                            </span>
                          </td>
                          <td className="px-4 py-3 text-sm text-slate-600">
                            {matchedUnit ? matchedUnit.name : 'Tất cả đơn vị'}
                          </td>
                          <td className="px-4 py-3 text-xs text-slate-500">
                            {formatFileSize(doc.file_size)} · {Number(doc.char_count || 0).toLocaleString('vi-VN')} ký tự
                          </td>
                          <td className="px-4 py-3 text-xs text-slate-500">
                            {new Date(doc.created_at).toLocaleDateString('vi-VN')}
                          </td>
                          <td className="px-4 py-3 text-right">
                            <div className="flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => handlePreviewDocument(doc.id)}
                                disabled={isLoadingPreview}
                                className="px-2.5 py-1.5 text-xs font-medium text-blue-600 hover:bg-blue-50 rounded-lg inline-flex items-center gap-1 transition-colors"
                              >
                                <Eye size={14} /> Xem
                              </button>
                              {confirmDeleteDocId === doc.id ? (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => handleDeleteDocument(doc.id)}
                                    className="px-2.5 py-1.5 text-xs font-semibold bg-red-600 text-white hover:bg-red-700 rounded-lg transition-colors"
                                  >
                                    Xác nhận xóa
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteDocId(null)}
                                    className="px-2 py-1.5 text-xs text-slate-500 hover:bg-slate-100 rounded-lg transition-colors"
                                  >
                                    Hủy
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteDocId(doc.id)}
                                  className="px-2.5 py-1.5 text-xs font-medium text-red-600 hover:bg-red-50 rounded-lg inline-flex items-center gap-1 transition-colors"
                                >
                                  <Trash2 size={14} /> Xóa
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>

        {/* API Key Settings */}
        <div className="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden mb-6">
          <div className="p-4 border-b border-slate-100 flex justify-between items-center bg-slate-50/50">
            <h3 className="font-bold text-slate-800 flex items-center gap-2">
              <Settings size={18} className="text-slate-500" /> Cài đặt API Key
            </h3>
            {apiKeyInfo.hasKey && (
              <span className="text-sm text-green-600 bg-green-50 px-3 py-1 rounded-full">
                Đang sử dụng: {apiKeyInfo.maskedKey}
              </span>
            )}
          </div>
          <div className="p-4">
            <p className="text-sm text-slate-500 mb-3">
              Dán API key của Google Gemini vào đây. Key sẽ được lưu và sử dụng ngay lập tức.
            </p>
            <div className="flex gap-3">
              <input
                type="password"
                value={apiKeyInput}
                onChange={(e) => { setApiKeyInput(e.target.value); setApiKeyMsg(null); }}
                placeholder="Dán API key tại đây (ví dụ: AIzaSy...)"
                className="flex-1 px-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-slate-800 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent font-mono text-sm"
              />
              <button
                onClick={handleSaveApiKey}
                disabled={isApiKeySaving || !apiKeyInput.trim()}
                className="px-6 py-2.5 bg-blue-600 text-white hover:bg-blue-700 rounded-xl font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap"
              >
                {isApiKeySaving ? 'Đang lưu...' : 'Cập nhật'}
              </button>
            </div>
            {apiKeyMsg && (
              <div className={`mt-3 px-4 py-2.5 rounded-xl text-sm ${apiKeyMsg.type === 'success' ? 'bg-green-50 border border-green-200 text-green-600' : 'bg-red-50 border border-red-200 text-red-600'}`}>
                {apiKeyMsg.text}
              </div>
            )}
          </div>
        </div>

        {/* Admin Accounts Section */}
        <div className="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden mb-6">
          <div className="p-4 border-b border-slate-100 flex justify-between items-center bg-slate-50/50">
            <h3 className="font-bold text-slate-800">Tài khoản Quản trị</h3>
            <button
              onClick={() => { setEditingAdmin({}); setAdminError(''); setIsAdminModalOpen(true); }}
              className="px-4 py-2 bg-red-600 text-white hover:bg-red-700 rounded-lg flex items-center gap-2 transition-colors font-medium text-sm"
            >
              <Plus size={16} /> Thêm tài khoản
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="text-left text-sm text-slate-500 border-b border-slate-100">
                  <th className="px-6 py-3 font-medium">Tên đăng nhập</th>
                  <th className="px-6 py-3 font-medium">Ngày tạo</th>
                  <th className="px-6 py-3 font-medium text-right">Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {admins.map(admin => (
                  <tr key={admin.id} className="border-b border-slate-50 hover:bg-slate-50/50">
                    <td className="px-6 py-3 text-slate-800 font-medium">{admin.username}</td>
                    <td className="px-6 py-3 text-slate-500 text-sm">{new Date(admin.created_at).toLocaleDateString('vi-VN')}</td>
                    <td className="px-6 py-3 text-right">
                      <button
                        onClick={() => { setEditingAdmin({ id: admin.id, username: admin.username }); setAdminError(''); setIsAdminModalOpen(true); }}
                        className="px-3 py-1 text-sm text-blue-600 hover:bg-blue-50 rounded-lg mr-2"
                      >
                        Đổi mật khẩu
                      </button>
                      <button
                        onClick={() => handleDeleteAdmin(admin.id)}
                        className="px-3 py-1 text-sm text-red-600 hover:bg-red-50 rounded-lg"
                      >
                        Xóa
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        <div className="bg-white rounded-2xl shadow-sm border border-slate-100 overflow-hidden">
          <div className="p-4 border-bottom border-slate-100 flex justify-between items-center bg-slate-50/50">
            <h3 className="font-bold text-slate-800">Danh sách đơn vị</h3>
            <div className="flex gap-4">
              <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" size={18} />
                <input 
                  type="text" 
                  placeholder="Tìm kiếm..." 
                  className="pl-10 pr-4 py-2 bg-white border border-slate-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500/20 w-64"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
              <button 
                onClick={() => { stopVoicePreview(); setVoicePreviewError(null); setUploadError(null); setUnitDocMsg(null); setEditingUnit({ voice_name: 'Kore', camera_greeting_enabled: 1, greeting_message: '', auto_clear_chat_enabled: 0, auto_clear_chat_seconds: 60 }); setIsModalOpen(true); }}
                className="px-4 py-2 bg-blue-600 text-white hover:bg-blue-700 rounded-lg flex items-center gap-2 transition-colors font-medium"
              >
                <Plus size={18} /> Thêm đơn vị mới
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left">
              <thead>
                <tr className="text-slate-400 text-xs uppercase tracking-wider border-b border-slate-100">
                  <th className="px-6 py-4 font-semibold">Subdomain</th>
                  <th className="px-6 py-4 font-semibold">Tên đơn vị</th>
                  <th className="px-6 py-4 font-semibold">Tiêu đề</th>
                  <th className="px-6 py-4 font-semibold">Giọng nói</th>
                  <th className="px-6 py-4 font-semibold text-center">Chào qua Camera</th>
                  <th className="px-6 py-4 font-semibold text-center">Ảnh</th>
                  <th className="px-6 py-4 font-semibold text-center">Video</th>
                  <th className="px-6 py-4 font-semibold">Ngày triển khai</th>
                  <th className="px-6 py-4 font-semibold">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {filteredUnits.map(unit => {
                  const voice = getVoiceMeta(unit.voice_name);
                  const camEnabled = isCameraGreetingEnabled(unit);
                  return (
                  <tr key={unit.id} className="hover:bg-slate-50 transition-colors group">
                    <td className="px-6 py-4 text-blue-600 font-medium">{unit.subdomain}</td>
                    <td className="px-6 py-4 text-slate-700">{unit.name}</td>
                    <td className="px-6 py-4 text-slate-500 text-sm">{unit.title}</td>
                    <td className="px-6 py-4 text-sm">
                      <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium ${
                        voice.gender === 'Nam'
                          ? 'bg-sky-50 text-sky-700 border border-sky-100'
                          : 'bg-rose-50 text-rose-700 border border-rose-100'
                      }`}>
                        <Volume2 size={13} />
                        {voice.label} ({voice.gender})
                      </span>
                    </td>
                    <td className="px-6 py-4 text-center">
                      <button
                        type="button"
                        onClick={() => handleToggleCameraGreeting(unit)}
                        title={camEnabled ? 'Đang bật tự động chào khi camera thấy chuyển động (nhấn để tắt)' : 'Đang tắt tự động chào qua camera (nhấn để bật)'}
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold border transition-colors ${
                          camEnabled
                            ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                            : 'bg-slate-100 text-slate-500 border-slate-200 hover:bg-slate-200'
                        }`}
                      >
                        {camEnabled ? <Camera size={13} /> : <CameraOff size={13} />}
                        {camEnabled ? 'Bật' : 'Tắt'}
                      </button>
                    </td>
                    <td className="px-6 py-4 text-center">
                      {(unit.image_url && unit.image_url.length > 0) ? <CheckCircle2 className="inline text-green-500" size={18} /> : '-'}
                    </td>
                    <td className="px-6 py-4 text-center">
                      {(unit.video_url && unit.video_url.length > 0) ? <CheckCircle2 className="inline text-green-500" size={18} /> : '-'}
                    </td>
                    <td className="px-6 py-4 text-slate-500 text-sm">
                      {unit.is_deployed ? <span className="text-green-600">Đã triển khai</span> : '-'}
                    </td>
                    <td className="px-6 py-4">
                      <div className="flex gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
                        <button 
                          onClick={() => { stopVoicePreview(); setVoicePreviewError(null); setUploadError(null); setUnitDocMsg(null); setEditingUnit({ ...unit, voice_name: unit.voice_name || 'Kore', camera_greeting_enabled: isCameraGreetingEnabled(unit) ? 1 : 0, greeting_message: unit.greeting_message || '', auto_clear_chat_enabled: isAutoClearChatEnabled(unit) ? 1 : 0, auto_clear_chat_seconds: getAutoClearChatSeconds(unit) }); setIsModalOpen(true); }}
                          className="p-2 text-slate-600 hover:bg-slate-200 rounded-lg transition-colors"
                        >
                          <Edit2 size={16} />
                        </button>
                        <button 
                          onClick={() => handleDelete(unit.id)}
                          className="p-2 text-red-600 hover:bg-red-50 rounded-lg transition-colors"
                        >
                          <Trash2 size={16} />
                        </button>
                      </div>
                    </td>
                  </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Modal Chỉnh sửa */}
      <AnimatePresence>
        {isModalOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => { stopVoicePreview(); setIsModalOpen(false); }}
              className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
            />
            <motion.div 
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className="relative bg-white w-full max-w-2xl rounded-2xl shadow-2xl overflow-hidden max-h-[90vh] flex flex-col"
            >
              <div className="p-6 border-b border-slate-100 flex justify-between items-center">
                <h3 className="text-lg font-bold text-slate-800">{editingUnit?.id ? 'Chỉnh sửa đơn vị' : 'Thêm đơn vị mới'}</h3>
                <button onClick={() => { stopVoicePreview(); setIsModalOpen(false); }} className="text-slate-400 hover:text-slate-600">
                  <Square size={20} className="rotate-45" />
                </button>
              </div>
              
              <form onSubmit={handleSave} className="p-6 overflow-y-auto space-y-6">
                <div className="grid grid-cols-2 gap-4">
                  <div className="space-y-2">
                    <label className="text-sm font-semibold text-slate-700">Subdomain</label>
                    <input 
                      required
                      className="w-full px-4 py-2 border border-slate-200 rounded-lg focus:ring-2 focus:ring-blue-500/20 outline-none"
                      value={editingUnit?.subdomain || ''}
                      onChange={e => setEditingUnit({...editingUnit, subdomain: e.target.value})}
                      placeholder="ví dụ: motcua"
                    />
                  </div>
                  <div className="space-y-2">
                    <label className="text-sm font-semibold text-slate-700">Tên đơn vị</label>
                    <input 
                      required
                      className="w-full px-4 py-2 border border-slate-200 rounded-lg focus:ring-2 focus:ring-blue-500/20 outline-none"
                      value={editingUnit?.name || ''}
                      onChange={e => setEditingUnit({...editingUnit, name: e.target.value})}
                      placeholder="UBND Xã..."
                    />
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="text-sm font-semibold text-slate-700">Tiêu đề hiển thị</label>
                  <input 
                    className="w-full px-4 py-2 border border-slate-200 rounded-lg focus:ring-2 focus:ring-blue-500/20 outline-none"
                    value={editingUnit?.title || ''}
                    onChange={e => setEditingUnit({...editingUnit, title: e.target.value})}
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                   <div className="space-y-2 p-3.5 rounded-xl border border-slate-200 bg-slate-50/50">
                    <label className="text-sm font-semibold text-slate-700">Trạng thái triển khai</label>
                    <label className="flex items-center gap-2.5 cursor-pointer pt-1">
                      <input 
                        type="checkbox"
                        checked={!!editingUnit?.is_deployed}
                        onChange={e => setEditingUnit({...editingUnit, is_deployed: e.target.checked ? 1 : 0})}
                        className="w-4 h-4 rounded text-blue-600"
                      />
                      <span className="text-sm text-slate-600">Đã triển khai (hiển thị chính)</span>
                    </label>
                  </div>

                  <div className="space-y-2 p-3.5 rounded-xl border border-slate-200 bg-slate-50/50">
                    <div className="flex items-center justify-between gap-3">
                      <label className="text-sm font-semibold text-slate-700 flex items-center gap-1.5">
                        {isCameraGreetingEnabled(editingUnit) ? (
                          <Camera size={15} className="text-emerald-600" />
                        ) : (
                          <CameraOff size={15} className="text-slate-400" />
                        )}
                        Tự động chào qua Camera
                      </label>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={isCameraGreetingEnabled(editingUnit)}
                        onClick={() =>
                          setEditingUnit(prev => ({
                            ...prev,
                            camera_greeting_enabled: isCameraGreetingEnabled(prev) ? 0 : 1,
                          }))
                        }
                        className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500/30 ${
                          isCameraGreetingEnabled(editingUnit) ? 'bg-emerald-600' : 'bg-slate-300'
                        }`}
                      >
                        <span
                          className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
                            isCameraGreetingEnabled(editingUnit) ? 'translate-x-6' : 'translate-x-1'
                          }`}
                        />
                      </button>
                    </div>
                    <p className="text-xs text-slate-500 leading-relaxed">
                      {isCameraGreetingEnabled(editingUnit)
                        ? 'Đang bật: Camera phát hiện chuyển động sẽ tự động nhắn và đọc lời chào.'
                        : 'Đang tắt: Không bật camera cảm biến và không tự động nhắn lời chào.'}
                    </p>
                  </div>
                </div>

                <div className={`space-y-2 p-4 rounded-xl border transition-colors ${
                  isCameraGreetingEnabled(editingUnit)
                    ? 'border-emerald-200/80 bg-emerald-50/30'
                    : 'border-slate-200 bg-slate-50/50 opacity-75'
                }`}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-sm font-semibold text-slate-700 flex items-center gap-1.5">
                      <MessageSquare size={15} className="text-emerald-600" />
                      Lời chào khi camera phát hiện chuyển động
                    </label>
                    <div className="flex items-center gap-2">
                      {editingUnit?.greeting_message?.trim() && (
                        <button
                          type="button"
                          onClick={() => setEditingUnit(prev => ({ ...prev, greeting_message: '' }))}
                          className="px-2.5 py-1 rounded-lg text-xs font-medium text-slate-600 bg-white border border-slate-200 hover:bg-slate-100 transition-colors"
                        >
                          Dùng mặc định
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          handlePreviewVoice(
                            editingUnit?.voice_name || 'Kore',
                            getUnitGreetingMessage(editingUnit),
                            '__greeting__'
                          )
                        }
                        className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-semibold transition-colors ${
                          previewingVoice === '__greeting__'
                            ? 'bg-red-100 text-red-600 hover:bg-red-200'
                            : 'bg-white text-slate-700 border border-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        {previewingVoice === '__greeting__' ? <VolumeX size={13} /> : <Volume2 size={13} />}
                        {previewingVoice === '__greeting__' ? 'Dừng nghe thử' : 'Nghe thử lời chào'}
                      </button>
                    </div>
                  </div>
                  <textarea
                    rows={2}
                    maxLength={1000}
                    className="w-full px-3.5 py-2 bg-white border border-slate-200 rounded-lg focus:ring-2 focus:ring-blue-500/20 outline-none text-sm text-slate-800"
                    value={editingUnit?.greeting_message || ''}
                    onChange={e => setEditingUnit(prev => ({ ...prev, greeting_message: e.target.value }))}
                    placeholder={DEFAULT_GREETING_MESSAGE}
                  />
                  <p className="text-xs text-slate-500">
                    Để trống để sử dụng lời chào mặc định. {!isCameraGreetingEnabled(editingUnit) && 'Hiện chế độ chào qua camera đang tắt — lời chào này sẽ áp dụng khi bạn bật lại.'}
                  </p>
                </div>

                <div className={`space-y-3 p-4 rounded-xl border transition-colors ${
                  isAutoClearChatEnabled(editingUnit)
                    ? 'border-blue-200 bg-blue-50/30'
                    : 'border-slate-200 bg-slate-50/50'
                }`}>
                  <div className="flex items-center justify-between gap-3">
                    <div className="space-y-0.5">
                      <label className="text-sm font-semibold text-slate-700 flex items-center gap-1.5">
                        <Clock size={15} className={isAutoClearChatEnabled(editingUnit) ? 'text-blue-600' : 'text-slate-400'} />
                        Tự động xóa lịch sử trò chuyện
                      </label>
                      <p className="text-xs text-slate-500">
                        Tự động làm mới khung chat sau khi kết thúc cuộc trò chuyện hoặc không phát hiện người trên camera.
                      </p>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={isAutoClearChatEnabled(editingUnit)}
                      onClick={() =>
                        setEditingUnit(prev => ({
                          ...prev,
                          auto_clear_chat_enabled: isAutoClearChatEnabled(prev) ? 0 : 1,
                          auto_clear_chat_seconds: getAutoClearChatSeconds(prev),
                        }))
                      }
                      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-blue-500/30 ${
                        isAutoClearChatEnabled(editingUnit) ? 'bg-blue-600' : 'bg-slate-300'
                      }`}
                    >
                      <span
                        className={`inline-block h-4 w-4 transform rounded-full bg-white shadow transition-transform ${
                          isAutoClearChatEnabled(editingUnit) ? 'translate-x-6' : 'translate-x-1'
                        }`}
                      />
                    </button>
                  </div>

                  {isAutoClearChatEnabled(editingUnit) && (
                    <div className="pt-2 border-t border-blue-100/80 space-y-2.5">
                      <div className="flex flex-wrap items-center gap-3">
                        <label className="text-xs font-semibold text-slate-700">
                          Thời gian chờ tự động xóa (giây):
                        </label>
                        <input
                          type="number"
                          min={5}
                          max={3600}
                          value={editingUnit?.auto_clear_chat_seconds ?? 60}
                          onChange={e =>
                            setEditingUnit(prev => ({
                              ...prev,
                              auto_clear_chat_seconds: Math.max(5, Math.min(3600, Number(e.target.value) || 5)),
                            }))
                          }
                          className="w-24 px-3 py-1.5 bg-white border border-slate-200 rounded-lg text-sm font-semibold text-slate-800 focus:ring-2 focus:ring-blue-500/20 outline-none"
                        />
                        <div className="flex flex-wrap items-center gap-1.5">
                          {[
                            { label: '15 giây', value: 15 },
                            { label: '30 giây', value: 30 },
                            { label: '1 phút', value: 60 },
                            { label: '2 phút', value: 120 },
                            { label: '5 phút', value: 300 },
                          ].map(preset => {
                            const active = getAutoClearChatSeconds(editingUnit) === preset.value;
                            return (
                              <button
                                key={preset.value}
                                type="button"
                                onClick={() =>
                                  setEditingUnit(prev => ({
                                    ...prev,
                                    auto_clear_chat_seconds: preset.value,
                                  }))
                                }
                                className={`px-2.5 py-1 rounded-lg text-xs font-medium transition-colors border ${
                                  active
                                    ? 'bg-blue-600 text-white border-blue-600'
                                    : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100'
                                }`}
                              >
                                {preset.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                      <p className="text-xs text-slate-500">
                        Khung chat sẽ tự động xóa sau {getAutoClearChatSeconds(editingUnit)} giây kể từ khi kết thúc cuộc trò chuyện hoặc không phát hiện người trước camera (không xóa khi đang nhập, nghe hoặc AI đang trả lời).
                      </p>
                    </div>
                  )}
                </div>

                <div className="space-y-2">
                  <label className="text-sm font-semibold text-slate-700">Mô tả đơn vị</label>
                  <input 
                    className="w-full px-4 py-2 border border-slate-200 rounded-lg focus:ring-2 focus:ring-blue-500/20 outline-none"
                    value={editingUnit?.description || ''}
                    onChange={e => setEditingUnit({...editingUnit, description: e.target.value})}
                    placeholder="Mô tả ngắn gọn về đơn vị..."
                  />
                </div>

                <div className="space-y-3">
                  <label className="text-sm font-semibold text-slate-700 flex items-center gap-1.5">
                    <Volume2 size={16} className="text-blue-600" /> Giọng nói trợ lý AI (Gemini)
                  </label>
                  {(['Nữ', 'Nam'] as const).map(genderGroup => (
                    <div key={genderGroup} className="space-y-2">
                      <div className="flex items-center gap-2">
                        <span className={`px-2 py-0.5 rounded text-[11px] font-bold ${
                          genderGroup === 'Nam'
                            ? 'bg-sky-100 text-sky-700'
                            : 'bg-rose-100 text-rose-700'
                        }`}>
                          Giọng {genderGroup}
                        </span>
                        <div className="h-px flex-1 bg-slate-100" />
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        {GEMINI_VOICES.filter(v => v.gender === genderGroup).map(voice => {
                          const isSelected = (editingUnit?.voice_name || 'Kore') === voice.id;
                          const isPlayingThis = previewingVoice === voice.id;
                          return (
                            <div
                              key={voice.id}
                              onClick={() => setEditingUnit(prev => ({ ...prev, voice_name: voice.id }))}
                              className={`p-3 rounded-xl border-2 cursor-pointer transition-all flex flex-col justify-between gap-2.5 ${
                                isSelected
                                  ? 'border-blue-600 bg-blue-50/50 shadow-sm'
                                  : 'border-slate-200 hover:border-slate-300 bg-white'
                              }`}
                            >
                              <div className="flex items-start justify-between gap-2">
                                <div>
                                  <div className="flex items-center gap-1.5">
                                    <span className="font-bold text-sm text-slate-800">{voice.label}</span>
                                    <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                      voice.gender === 'Nam'
                                        ? 'bg-sky-100 text-sky-700'
                                        : 'bg-rose-100 text-rose-700'
                                    }`}>
                                      {voice.gender}
                                    </span>
                                  </div>
                                  <p className="text-xs text-slate-500 mt-1 leading-snug">{voice.description}</p>
                                </div>
                                <input
                                  type="radio"
                                  name="unit_voice_name"
                                  checked={isSelected}
                                  onChange={() => setEditingUnit(prev => ({ ...prev, voice_name: voice.id }))}
                                  className="mt-0.5 accent-blue-600"
                                />
                              </div>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handlePreviewVoice(voice.id);
                                }}
                                className={`w-full py-1.5 px-2.5 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors ${
                                  isPlayingThis
                                    ? 'bg-red-100 text-red-600 hover:bg-red-200'
                                    : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                                }`}
                              >
                                {isPlayingThis ? <VolumeX size={13} /> : <Volume2 size={13} />}
                                {isPlayingThis ? 'Dừng nghe thử' : 'Nghe thử'}
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                  {voicePreviewError && (
                    <div className="px-3.5 py-2.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 text-xs leading-relaxed">
                      {voicePreviewError} Bạn vẫn có thể chọn và lưu giọng nói này cho đơn vị.
                    </div>
                  )}
                </div>

                {uploadError && (
                  <div className="px-3.5 py-2.5 rounded-xl bg-red-50 border border-red-200 text-red-600 text-xs font-medium">
                    {uploadError}
                  </div>
                )}

                <div className="space-y-2">
                  <label className="text-sm font-semibold text-slate-700">Ảnh đại diện</label>
                  <div className="flex flex-col gap-2">
                    <div className={`flex items-center gap-4 p-4 border-2 border-dashed rounded-xl transition-colors cursor-pointer relative ${isUploading === 'image_url' ? 'border-blue-400 bg-blue-50' : 'border-slate-200 hover:border-blue-400'}`}>
                      <input 
                        type="file" 
                        accept="image/*"
                        disabled={!!isUploading}
                        className="absolute inset-0 opacity-0 cursor-pointer disabled:cursor-not-allowed"
                        onChange={(e) => handleFileUpload(e, 'image_url')}
                      />
                      <div className="w-12 h-12 bg-blue-50 rounded-lg flex items-center justify-center text-blue-600">
                        {isUploading === 'image_url' ? <div className="w-6 h-6 border-2 border-blue-600 border-t-transparent rounded-full animate-spin" /> : <ImageIcon size={24} />}
                      </div>
                      <div className="flex-1">
                        <p className="text-sm font-medium text-slate-700">{isUploading === 'image_url' ? 'Đang xử lý ảnh...' : 'Click để chọn ảnh (JPG, PNG)'}</p>
                        <p className="text-xs text-slate-400">{editingUnit?.image_url ? 'Đã có ảnh đại diện' : 'Chưa có ảnh'}</p>
                      </div>
                      {editingUnit?.image_url && !isUploading && <CheckCircle2 className="text-green-500" size={20} />}
                    </div>
                    { (previews.image_url || editingUnit?.image_url) && (
                      <div className="relative w-24 h-24 rounded-lg overflow-hidden border border-slate-200 shadow-sm">
                        <img src={previews.image_url || editingUnit?.image_url} className="w-full h-full object-cover" />
                        <button 
                          type="button"
                          onClick={() => {
                            setEditingUnit(prev => ({ ...prev, image_url: '' }));
                            if (previews.image_url) URL.revokeObjectURL(previews.image_url);
                            setPreviews(prev => ({ ...prev, image_url: '' }));
                          }}
                          className="absolute top-0 right-0 bg-red-500 text-white p-1.5 rounded-bl-lg hover:bg-red-600 transition-colors"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                <div className="space-y-2">
                  <label className="text-sm font-semibold text-slate-700">Video nói (AI)</label>
                  <div className="flex flex-col gap-2">
                    <div className={`flex items-center gap-4 p-4 border-2 border-dashed rounded-xl transition-colors cursor-pointer relative ${isUploading === 'video_url' ? 'border-red-400 bg-red-50' : 'border-slate-200 hover:border-blue-400'}`}>
                      <input 
                        type="file" 
                        accept="video/*"
                        disabled={!!isUploading}
                        className="absolute inset-0 opacity-0 cursor-pointer disabled:cursor-not-allowed"
                        onChange={(e) => handleFileUpload(e, 'video_url')}
                      />
                      <div className="w-12 h-12 bg-red-50 rounded-lg flex items-center justify-center text-red-600">
                        {isUploading === 'video_url' ? <div className="w-6 h-6 border-2 border-red-600 border-t-transparent rounded-full animate-spin" /> : <Video size={24} />}
                      </div>
                      <div className="flex-1">
                        <p className="text-sm font-medium text-slate-700">{isUploading === 'video_url' ? 'Đang xử lý video...' : 'Click để chọn video (MP4, WebM)'}</p>
                        <p className="text-xs text-slate-400">{(previews.video_url || editingUnit?.video_url) ? 'Đã có video AI' : 'Chưa có video'}</p>
                      </div>
                      {(previews.video_url || editingUnit?.video_url) && !isUploading && <CheckCircle2 className="text-green-500" size={20} />}
                    </div>
                    {(previews.video_url || editingUnit?.video_url) && (
                      <div className="space-y-2">
                        <div className="relative aspect-video w-48 rounded-lg overflow-hidden border border-slate-200 shadow-sm bg-black">
                          <video src={previews.video_url || editingUnit?.video_url} className="w-full h-full object-contain" controls />
                          <button 
                            type="button"
                            onClick={() => {
                              setEditingUnit(prev => ({ ...prev, video_url: '' }));
                              if (previews.video_url) URL.revokeObjectURL(previews.video_url);
                              setPreviews(prev => ({ ...prev, video_url: '' }));
                            }}
                            className="absolute top-0 right-0 bg-red-500 text-white p-1.5 rounded-bl-lg hover:bg-red-600 transition-colors z-10"
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                        <div className="flex items-center gap-2 p-2 bg-slate-50 rounded-lg border border-slate-100">
                          <Video size={14} className="text-slate-400" />
                          <span className="text-[10px] text-slate-500 font-medium">Video đã sẵn sàng</span>
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-sm font-semibold text-slate-700">Nội dung huấn luyện AI</label>
                    <label className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                      isExtractingUnitDoc
                        ? 'bg-blue-50 text-blue-600 cursor-wait'
                        : 'bg-slate-100 text-slate-700 hover:bg-blue-50 hover:text-blue-600'
                    }`}>
                      <input
                        type="file"
                        accept=".pdf,.md,application/pdf,text/markdown"
                        disabled={isExtractingUnitDoc}
                        className="hidden"
                        onChange={handleExtractUnitDocument}
                      />
                      {isExtractingUnitDoc ? (
                        <>
                          <div className="w-3.5 h-3.5 border-2 border-blue-600 border-t-transparent rounded-full animate-spin" />
                          Đang trích xuất...
                        </>
                      ) : (
                        <>
                          <Upload size={14} /> Nhập từ file PDF / MD
                        </>
                      )}
                    </label>
                  </div>
                  {unitDocMsg && (
                    <div className={`px-3 py-2 rounded-lg text-xs ${
                      unitDocMsg.type === 'success'
                        ? 'bg-green-50 border border-green-200 text-green-700'
                        : 'bg-red-50 border border-red-200 text-red-600'
                    }`}>
                      {unitDocMsg.text}
                    </div>
                  )}
                  <textarea 
                    className="w-full px-4 py-2 border border-slate-200 rounded-lg focus:ring-2 focus:ring-blue-500/20 outline-none min-h-[140px]"
                    value={editingUnit?.training_text || ''}
                    onChange={e => setEditingUnit({...editingUnit, training_text: e.target.value})}
                    placeholder="Nhập các quy tắc, thông tin đặc thù của đơn vị hoặc tải lên file .pdf / .md..."
                  />
                </div>

                <div className="flex justify-end gap-3 pt-4 border-t border-slate-100">
                  <button 
                    type="button"
                    onClick={() => setIsModalOpen(false)}
                    className="px-6 py-2 text-slate-600 hover:bg-slate-100 rounded-lg transition-colors"
                  >
                    Hủy
                  </button>
                  <button 
                    type="submit"
                    disabled={isSaving || !!isUploading}
                    className="px-6 py-2 bg-blue-600 text-white hover:bg-blue-700 rounded-lg font-bold transition-colors shadow-lg shadow-blue-500/20 disabled:opacity-50 disabled:cursor-not-allowed flex items-center gap-2"
                  >
                    {isSaving ? (
                      <>
                        <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
                        Đang lưu...
                      </>
                    ) : 'Lưu đơn vị'}
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Admin Account Modal */}
      <AnimatePresence>
        {isAdminModalOpen && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setIsAdminModalOpen(false)}
              className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
            />
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className="relative bg-white w-full max-w-md rounded-2xl shadow-2xl overflow-hidden"
            >
              <div className="p-6 border-b border-slate-100 flex justify-between items-center">
                <h3 className="text-lg font-bold text-slate-800">
                  {editingAdmin?.id ? 'Đổi mật khẩu' : 'Thêm tài khoản mới'}
                </h3>
                <button onClick={() => setIsAdminModalOpen(false)} className="text-slate-400 hover:text-slate-600">
                  <Square size={20} className="rotate-45" />
                </button>
              </div>

              <form onSubmit={handleSaveAdmin} className="p-6 space-y-4">
                <div>
                  <label className="block text-sm font-semibold text-slate-700 mb-1.5">Tên đăng nhập</label>
                  <input
                    type="text"
                    value={editingAdmin?.username || ''}
                    onChange={(e) => setEditingAdmin(prev => prev ? { ...prev, username: e.target.value } : { username: e.target.value })}
                    disabled={!!editingAdmin?.id}
                    className="w-full px-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-slate-800 focus:outline-none focus:ring-2 focus:ring-red-500 focus:border-transparent disabled:opacity-60 disabled:cursor-not-allowed"
                    placeholder="Nhập tên đăng nhập"
                  />
                </div>
                <div>
                  <label className="block text-sm font-semibold text-slate-700 mb-1.5">
                    {editingAdmin?.id ? 'Mật khẩu mới' : 'Mật khẩu'}
                  </label>
                  <input
                    type="password"
                    value={editingAdmin?.password || ''}
                    onChange={(e) => setEditingAdmin(prev => prev ? { ...prev, password: e.target.value } : { password: e.target.value })}
                    className="w-full px-4 py-2.5 bg-slate-50 border border-slate-200 rounded-xl text-slate-800 focus:outline-none focus:ring-2 focus:ring-red-500 focus:border-transparent"
                    placeholder="Nhập mật khẩu (ít nhất 6 ký tự)"
                  />
                </div>

                {adminError && (
                  <div className="px-4 py-2.5 bg-red-50 border border-red-200 rounded-xl text-red-600 text-sm">
                    {adminError}
                  </div>
                )}

                <div className="flex justify-end gap-3 pt-2">
                  <button
                    type="button"
                    onClick={() => setIsAdminModalOpen(false)}
                    className="px-5 py-2 text-slate-600 hover:bg-slate-100 rounded-lg transition-colors"
                  >
                    Hủy
                  </button>
                  <button
                    type="submit"
                    disabled={isAdminSaving}
                    className="px-5 py-2 bg-red-600 text-white hover:bg-red-700 rounded-lg font-bold transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    {isAdminSaving ? 'Đang lưu...' : 'Lưu'}
                  </button>
                </div>
              </form>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* Document Preview Modal */}
      <AnimatePresence>
        {previewDoc && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setPreviewDoc(null)}
              className="absolute inset-0 bg-slate-900/40 backdrop-blur-sm"
            />
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className="relative bg-white w-full max-w-3xl rounded-2xl shadow-2xl overflow-hidden max-h-[85vh] flex flex-col"
            >
              <div className="p-5 border-b border-slate-100 flex justify-between items-center gap-3">
                <div className="min-w-0">
                  <h3 className="text-base font-bold text-slate-800 truncate">{previewDoc.filename}</h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    {previewDoc.file_type.toUpperCase()} · {formatFileSize(previewDoc.file_size)} · {(previewDoc.content?.length || 0).toLocaleString('vi-VN')} ký tự
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setPreviewDoc(null)}
                  className="p-2 text-slate-400 hover:text-slate-600 hover:bg-slate-100 rounded-lg transition-colors"
                >
                  <X size={18} />
                </button>
              </div>
              <div className="p-5 overflow-y-auto flex-1 bg-slate-50">
                <pre className="whitespace-pre-wrap break-words font-sans text-sm text-slate-700 leading-relaxed bg-white p-5 rounded-xl border border-slate-200">
                  {previewDoc.content}
                </pre>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </div>
  );
};

const ChatInterface = ({
  unit,
  isSpeaking,
  setIsSpeaking,
  onAdminClick,
  greetFnRef,
  recordActivityRef,
  clearChatFnRef,
  isChatBusyRef,
  hasMessagesRef,
}: {
  unit: Unit;
  isSpeaking: boolean;
  setIsSpeaking: (s: boolean) => void;
  onAdminClick: () => void;
  greetFnRef: React.MutableRefObject<() => Promise<void>>;
  recordActivityRef: React.MutableRefObject<() => void>;
  clearChatFnRef: React.MutableRefObject<() => void>;
  isChatBusyRef: React.MutableRefObject<() => boolean>;
  hasMessagesRef: React.MutableRefObject<() => boolean>;
}) => {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [isAiThinking, setIsAiThinking] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [volume, setVolume] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const recognitionRef = useRef<any>(null);
  const audioContextRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const ttsAbortRef = useRef<AbortController | null>(null);
  const pcmAudioCtxRef = useRef<AudioContext | null>(null);
  const pcmSourcesRef = useRef<AudioBufferSourceNode[]>([]);

  const playGreeting = async () => {
    const greeting = getUnitGreetingMessage(unit);
    try {
      setMessages(prev => [...prev, { role: 'ai', text: greeting }]);
      setIsSpeaking(true);
      const audioData = await generateSpeech(greeting, unit.voice_name || 'Kore');
      if (audioData) {
        const audioSrc = audioData.startsWith('data:') ? audioData : `data:audio/wav;base64,${audioData}`;
        const audio = new Audio(audioSrc);
        audio.playbackRate = 1.0;
        await audio.play();
        await new Promise(resolve => { audio.onended = resolve; audio.onerror = resolve; });
      } else {
        await fallbackToSystemTTS(greeting);
      }
    } catch (e) {
      console.warn("Greeting TTS fallback:", e);
      try {
        await fallbackToSystemTTS(greeting);
      } catch {}
    } finally {
      setIsSpeaking(false);
    }
  };

  // Wire up greeting, busy status, and clear-chat refs
  useEffect(() => {
    greetFnRef.current = playGreeting;
  }, [playGreeting, greetFnRef]);

  useEffect(() => {
    isChatBusyRef.current = () => isListening || isAiThinking || input.trim().length > 0;
  }, [isListening, isAiThinking, input, isChatBusyRef]);

  useEffect(() => {
    hasMessagesRef.current = () => messages.length > 0;
  }, [messages.length, hasMessagesRef]);

  // Refresh activity timestamp when AI finishes thinking or mic stops listening
  useEffect(() => {
    if (!isAiThinking && !isListening && messages.length > 0) {
      recordActivityRef.current();
    }
  }, [isAiThinking, isListening]);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const speechQueueRef = useRef<string[]>([]);
  const isProcessingQueueRef = useRef(false);
  const currentSourceRef = useRef<AudioBufferSourceNode | null>(null);

  const isAiSpeakingRef = useRef(false);
  const currentRequestIdRef = useRef<number>(0);

  useEffect(() => {
    isAiSpeakingRef.current = isSpeaking;
  }, [isSpeaking]);

  useEffect(() => {
    const resumeAudio = () => {
      if (audioContextRef.current && audioContextRef.current.state === 'suspended') {
        audioContextRef.current.resume().catch(console.error);
      }
    };
    window.addEventListener('click', resumeAudio);
    window.addEventListener('touchstart', resumeAudio);
    return () => {
      window.removeEventListener('click', resumeAudio);
      window.removeEventListener('touchstart', resumeAudio);
    };
  }, []);

  const cleanTextForDisplay = (text: string) => {
    return text
      .replace(/[#*`_~]/g, '') // Remove markdown symbols
      .replace(/[^\p{L}\p{N}\s.,?!:;()\-/"'\n]/gu, '') // Keep letters, numbers, spaces, punctuation, and newlines
      .trim();
  };

  const stripMarkdown = (text: string) => {
    return cleanTextForDisplay(text)
      .replace(/\n+/g, ' ') // Replace newlines with spaces for smoother speaking
      .trim();
  };

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages]);

  // Keyboard shortcut for Micro
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.code === 'Space' && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA') {
        e.preventDefault();
        toggleListening();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isListening]);

  const toggleListening = () => {
    if (isListening) {
      stopListening();
    } else {
      startListening();
    }
  };

  // Hybrid approach: SpeechRecognition (desktop) + MediaRecorder fallback (mobile)
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const audioStreamRef = useRef<MediaStream | null>(null);
  const autoStopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const isMobileBrowser = () => {
    return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
  };

  const startListening = () => {
    // Stop AI speaking if it is
    stopSpeaking();

    const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;

    // Desktop: use SpeechRecognition API (works reliably)
    if (SpeechRecognition) {
      startSpeechRecognition(SpeechRecognition);
      return;
    }

    // Mobile fallback: use MediaRecorder + server STT
    startMediaRecorder();
  };

  const startSpeechRecognition = (SpeechRecognition: any) => {
    const recognition = new SpeechRecognition();
    recognitionRef.current = recognition;
    recognition.lang = 'vi-VN';
    recognition.continuous = false;
    recognition.interimResults = false;

    // Set up volume meter using getUserMedia
    let volumeStream: MediaStream | null = null;
    (async () => {
      try {
        volumeStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        const audioContext = new (window.AudioContext || (window as any).webkitAudioContext)();
        audioContextRef.current = audioContext;
        const analyser = audioContext.createAnalyser();
        analyserRef.current = analyser;
        const source = audioContext.createMediaStreamSource(volumeStream);
        source.connect(analyser);
        analyser.fftSize = 256;
        const bufferLength = analyser.frequencyBinCount;
        const dataArray = new Uint8Array(bufferLength);
        const updateVolume = () => {
          if (!analyserRef.current || !isListening) return;
          analyserRef.current.getByteFrequencyData(dataArray);
          let sum = 0;
          for (let i = 0; i < bufferLength; i++) sum += dataArray[i];
          setVolume(sum / bufferLength);
          if (isListening) requestAnimationFrame(updateVolume);
        };
        updateVolume();
      } catch {
        // Volume meter optional - ignore errors
      }
    })();

    recognition.onstart = () => {
      setIsListening(true);
      recordActivityRef.current();
    };

    recognition.onresult = (event: any) => {
      const transcript = event.results[0][0].transcript;
      setInput(transcript);
      handleSend(transcript);
    };

    recognition.onerror = (event: any) => {
      console.error("SpeechRecognition error:", event.error);
      // Fallback to MediaRecorder on any error
      if (volumeStream) volumeStream.getTracks().forEach(t => t.stop());
      if (event.error !== 'aborted') {
        startMediaRecorder();
      }
    };

    recognition.onend = () => {
      stopListening();
    };

    recognition.start();
  };

  const startMediaRecorder = () => {
    (async () => {
      try {
        // Clear previous state
        if (autoStopTimerRef.current) clearTimeout(autoStopTimerRef.current);

        const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        audioStreamRef.current = stream;

        // Volume meter
        const audioContext = new (window.AudioContext || (window as any).webkitAudioContext)();
        audioContextRef.current = audioContext;
        const analyser = audioContext.createAnalyser();
        analyserRef.current = analyser;
        const source = audioContext.createMediaStreamSource(stream);
        source.connect(analyser);
        analyser.fftSize = 256;
        const bufferLength = analyser.frequencyBinCount;
        const dataArray = new Uint8Array(bufferLength);
        const updateVolume = () => {
          if (!analyserRef.current || !isListening) return;
          analyserRef.current.getByteFrequencyData(dataArray);
          let sum = 0;
          for (let i = 0; i < bufferLength; i++) sum += dataArray[i];
          setVolume(sum / bufferLength);
          if (isListening) requestAnimationFrame(updateVolume);
        };

        const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
          ? 'audio/webm;codecs=opus'
          : MediaRecorder.isTypeSupported('audio/webm')
          ? 'audio/webm'
          : 'audio/mp4';
        const mediaRecorder = new MediaRecorder(stream, { mimeType });
        mediaRecorderRef.current = mediaRecorder;

        const chunks: Blob[] = [];
        mediaRecorder.ondataavailable = (e) => {
          if (e.data.size > 0) chunks.push(e.data);
        };

        mediaRecorder.onstop = async () => {
          const blob = new Blob(chunks, { type: mimeType });
          chunks.length = 0;
          if (blob.size < 1000) return;
          const reader = new FileReader();
          reader.onloadend = async () => {
            const base64 = (reader.result as string).split(",")[1];
            try {
              const res = await fetch("/api/speech-to-text", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ audioData: base64, mimeType }),
              });
              if (res.ok) {
                const data = await res.json();
                if (data.transcript?.trim()) {
                  setInput(data.transcript);
                  setTimeout(() => handleSend(data.transcript), 500);
                }
              } else {
                console.error("STT error:", await res.text());
              }
            } catch (e) {
              console.error("STT fetch error:", e);
            }
          };
          reader.readAsDataURL(blob);
        };

        setIsListening(true);
        recordActivityRef.current();
        updateVolume();
        mediaRecorder.start();

        // Auto-stop after 15 seconds
        autoStopTimerRef.current = setTimeout(() => {
          if (mediaRecorderRef.current?.state === "recording") {
            stopListening();
          }
        }, 15000);
      } catch (err) {
        console.error("MediaRecorder error:", err);
        alert("Không thể truy cập micro. Vui lòng kiểm tra quyền micro trong cài đặt trình duyệt.");
      }
    })();
  };

  const stopListening = () => {
    if (autoStopTimerRef.current) {
      clearTimeout(autoStopTimerRef.current);
      autoStopTimerRef.current = null;
    }
    if (mediaRecorderRef.current?.state === "recording") {
      mediaRecorderRef.current.stop();
    }
    if (recognitionRef.current) {
      try { recognitionRef.current.stop(); } catch {}
    }
    if (audioStreamRef.current) {
      audioStreamRef.current.getTracks().forEach(track => track.stop());
      audioStreamRef.current = null;
    }
    if (audioContextRef.current) {
      audioContextRef.current.close();
      audioContextRef.current = null;
    }
    analyserRef.current = null;
    setIsListening(false);
    setVolume(0);
  };

  const processSpeechQueue = async (requestId: number) => {
    if (isProcessingQueueRef.current || speechQueueRef.current.length === 0) return;
    
    isProcessingQueueRef.current = true;
    
    while (speechQueueRef.current.length > 0) {
      if (requestId !== currentRequestIdRef.current) break;
      
      const text = speechQueueRef.current.shift();
      if (text) {
        try {
          await speakText(text, requestId);
        } catch (e) {
          console.error("Speech queue error:", e);
        }
      }
    }
    
    isProcessingQueueRef.current = false;
  };

  const speakText = async (text: string, requestId: number) => {
    const cleanText = stripMarkdown(text);
    if (!cleanText || requestId !== currentRequestIdRef.current) return;

    const controller = new AbortController();
    ttsAbortRef.current = controller;

    let pcmCtx: AudioContext | null = null;
    let nextPlayTime = 0;
    let scheduledCount = 0;
    let endedCount = 0;
    let streamFinished = false;
    let usedPcmStream = false;
    let resolvePcmPlayback: (() => void) | null = null;

    const maybeFinishPcm = () => {
      if (streamFinished && endedCount >= scheduledCount && resolvePcmPlayback) {
        const done = resolvePcmPlayback;
        resolvePcmPlayback = null;
        setIsSpeaking(false);
        done();
      }
    };

    try {
      const pcmDonePromise = new Promise<void>((resolve) => {
        resolvePcmPlayback = resolve;
      });

      const result = await streamSpeechAudio(cleanText, unit.voice_name || 'Kore', {
        signal: controller.signal,
        onWav: async (wavDataUrl) => {
          if (requestId !== currentRequestIdRef.current) return;
          await playMp3Audio(wavDataUrl);
        },
        onPcmChunk: (base64Pcm, sampleRate) => {
          if (requestId !== currentRequestIdRef.current || controller.signal.aborted) return;

          if (!pcmCtx) {
            const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
            pcmCtx = new AudioCtx({ sampleRate });
            pcmAudioCtxRef.current = pcmCtx;
            nextPlayTime = pcmCtx.currentTime + 0.04;
            setIsSpeaking(true);
            usedPcmStream = true;
          }

          if (pcmCtx.state === 'suspended') {
            pcmCtx.resume().catch(() => {});
          }

          // Decode base64 raw 16-bit signed little-endian PCM to Float32
          const binary = atob(base64Pcm);
          const byteLen = binary.length;
          const bytes = new Uint8Array(byteLen);
          for (let i = 0; i < byteLen; i++) {
            bytes[i] = binary.charCodeAt(i);
          }
          const sampleCount = Math.floor(byteLen / 2);
          if (sampleCount <= 0) return;

          const dataView = new DataView(bytes.buffer, bytes.byteOffset, sampleCount * 2);
          const float32 = new Float32Array(sampleCount);
          for (let i = 0; i < sampleCount; i++) {
            float32[i] = dataView.getInt16(i * 2, true) / 32768;
          }

          const audioBuffer = pcmCtx.createBuffer(1, sampleCount, sampleRate);
          audioBuffer.copyToChannel(float32, 0);

          const source = pcmCtx.createBufferSource();
          source.buffer = audioBuffer;
          source.connect(pcmCtx.destination);

          const startAt = Math.max(pcmCtx.currentTime + 0.02, nextPlayTime);
          nextPlayTime = startAt + audioBuffer.duration;
          scheduledCount++;
          pcmSourcesRef.current.push(source);

          source.onended = () => {
            endedCount++;
            pcmSourcesRef.current = pcmSourcesRef.current.filter((s) => s !== source);
            maybeFinishPcm();
          };
          source.start(startAt);
        },
      });

      streamFinished = true;

      if (usedPcmStream) {
        maybeFinishPcm();
        await pcmDonePromise;
        if (pcmCtx && pcmAudioCtxRef.current === pcmCtx) {
          pcmCtx.close().catch(() => {});
          pcmAudioCtxRef.current = null;
        }
        return;
      }

      if (!result.played && requestId === currentRequestIdRef.current) {
        console.warn("Gemini TTS unavailable, falling back to system TTS");
        await fallbackToSystemTTS(cleanText);
      }
    } catch (error) {
      if (pcmCtx && pcmAudioCtxRef.current === pcmCtx) {
        pcmCtx.close().catch(() => {});
        pcmAudioCtxRef.current = null;
      }
      if (requestId === currentRequestIdRef.current) {
        console.warn("Gemini TTS failed, falling back to system TTS:", error);
        try {
          await fallbackToSystemTTS(cleanText);
        } catch (e) {
          console.error("System TTS also failed:", e);
        }
      }
    } finally {
      if (ttsAbortRef.current === controller) {
        ttsAbortRef.current = null;
      }
    }
  };

  const playMp3Audio = (base64Data: string) => {
    return new Promise<void>((resolve, reject) => {
      const audioSrc = base64Data.startsWith('data:') ? base64Data : `data:audio/wav;base64,${base64Data}`;
      const audio = new Audio(audioSrc);
      audio.playbackRate = 1.0;
      audioRef.current = audio;
      audio.onplay = () => setIsSpeaking(true);
      audio.onended = () => {
        audioRef.current = null;
        setIsSpeaking(false);
        resolve();
      };
      audio.onerror = (e) => {
        console.error("MP3 playback error:", e);
        audioRef.current = null;
        setIsSpeaking(false);
        reject(new Error("Playback failed"));
      };
      audio.play().catch(reject);
    });
  };

  const fallbackToSystemTTS = (text: string) => {
    return new Promise<void>((resolve) => {
      if (!window.speechSynthesis) {
        console.error("System TTS not supported");
        resolve();
        return;
      }

      console.log("Using system TTS fallback");

      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = 'vi-VN';
      utterance.rate = 1.0;
      utterance.pitch = 1.0;

      // Tìm giọng nữ Việt Nam
      const selectVoice = (allVoices: SpeechSynthesisVoice[]) => {
        const viFemale = allVoices.find(v =>
          (v.lang === 'vi-VN' || v.lang.startsWith('vi')) &&
          (v.name.toLowerCase().includes('female') ||
           v.name.toLowerCase().includes('woman') ||
           v.name.toLowerCase().includes('viet') ||
           v.name.toLowerCase().includes('nữ'))
        );
        if (viFemale) return viFemale;

        const viAny = allVoices.find(v =>
          v.lang === 'vi-VN' || v.lang.startsWith('vi')
        );
        if (viAny) return viAny;

        // Fallback: giọng nào có sẵn
        return allVoices[0] || null;
      };

      const allVoices = window.speechSynthesis!.getVoices();

      if (allVoices.length === 0) {
        // Chưa load xong → đợi event
        const onVoicesChanged = () => {
          window.speechSynthesis!.removeEventListener('voiceschanged', onVoicesChanged);
          const voices = window.speechSynthesis!.getVoices();
          const voice = selectVoice(voices);
          if (voice) {
            utterance.voice = voice;
            console.log("System TTS voice:", voice.name, voice.lang);
          } else {
            console.warn("Không tìm thấy giọng phù hợp, dùng default");
          }
          window.speechSynthesis!.speak(utterance);
        };
        window.speechSynthesis!.addEventListener('voiceschanged', onVoicesChanged);
      } else {
        const voice = selectVoice(allVoices);
        if (voice) {
          utterance.voice = voice;
          console.log("System TTS voice:", voice.name, voice.lang);
        }
        window.speechSynthesis!.speak(utterance);
      }

      utterance.onstart = () => setIsSpeaking(true);
      utterance.onend = () => {
        setIsSpeaking(false);
        resolve();
      };
      utterance.onerror = () => {
        setIsSpeaking(false);
        resolve();
      };
    });
  };

  const stopSpeaking = () => {
    // Abort any in-flight TTS stream
    if (ttsAbortRef.current) {
      ttsAbortRef.current.abort();
      ttsAbortRef.current = null;
    }
    // Stop all scheduled streaming PCM audio sources
    if (pcmSourcesRef.current.length > 0) {
      for (const src of pcmSourcesRef.current) {
        try { src.stop(); } catch {}
      }
      pcmSourcesRef.current = [];
    }
    if (pcmAudioCtxRef.current) {
      pcmAudioCtxRef.current.close().catch(() => {});
      pcmAudioCtxRef.current = null;
    }
    // Cancel all Web Speech API utterances first
    if (window.speechSynthesis) {
      window.speechSynthesis.cancel();
    }
    // Stop and clear the primary audio element
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
      audioRef.current = null;
    }
    // Stop Web Audio API source
    if (currentSourceRef.current) {
      try {
        currentSourceRef.current.stop();
      } catch (e) { /* ignore */ }
      currentSourceRef.current = null;
    }
    // Clear the speech queue
    speechQueueRef.current = [];
    isProcessingQueueRef.current = false;
    // Immediately update state to stop video — no need to wait for onended
    setIsSpeaking(false);
  };

  const handleSend = async (overrideInput?: string) => {
    // Ensure textToSend is a string. If overrideInput is a MouseEvent (from onClick={handleSend}), use input.
    const rawText = (typeof overrideInput === 'string' ? overrideInput : input) || '';
    if (!rawText.trim()) return;
    
    const textToSend = cleanTextForDisplay(rawText);
    if (!textToSend) return;

    // Increment request ID to cancel any previous streams/speech
    const requestId = ++currentRequestIdRef.current;

    const userMsg: Message = { role: 'user', text: textToSend };
    setMessages(prev => [...prev, userMsg]);
    setInput('');
    recordActivityRef.current();
    setIsAiThinking(true);
    
    // Stop any current speaking and clear queue
    stopSpeaking();

    // Add an empty AI message that we will fill with stream chunks
    setMessages(prev => [...prev, { role: 'ai', text: '' }]);
    
    let fullAiResponse = '';

    try {
      const stream = getChatResponseStream(textToSend, unit.training_text, '', unit.name, unit.id);
      
      setIsAiThinking(false); // Hide thinking indicator once stream starts

      for await (const chunk of stream) {
        // Check if this request is still valid
        if (requestId !== currentRequestIdRef.current) break;

        fullAiResponse += chunk;
        
        setMessages(prev => {
          const newMessages = [...prev];
          const lastMsg = newMessages[newMessages.length - 1];
          if (lastMsg && lastMsg.role === 'ai') {
            lastMsg.text = cleanTextForDisplay(fullAiResponse);
          }
          return newMessages;
        });
      }

      // Speak the FULL response at once for seamless audio and consistent voice
      if (requestId === currentRequestIdRef.current && fullAiResponse.trim()) {
        const textToSpeak = stripMarkdown(fullAiResponse);
        if (textToSpeak) {
          speechQueueRef.current.push(textToSpeak);
          processSpeechQueue(requestId);
        }
      }
    } catch (error) {
      if (requestId === currentRequestIdRef.current) {
        console.error("Streaming error:", error);
        fullAiResponse = "Xin lỗi, tôi gặp sự cố khi kết nối. Vui lòng thử lại sau.";
        setMessages(prev => {
          const newMessages = [...prev];
          const lastMsg = newMessages[newMessages.length - 1];
          if (lastMsg && lastMsg.role === 'ai') {
            lastMsg.text = fullAiResponse;
          }
          return newMessages;
        });
      }
    } finally {
      if (requestId === currentRequestIdRef.current) {
        setIsAiThinking(false);
      }
    }
  };

  useEffect(() => {
    clearChatFnRef.current = () => {
      stopSpeaking();
      setMessages([]);
      setInput('');
    };
  });

  return (
    <div className="flex flex-col h-full bg-white rounded-2xl shadow-xl border border-slate-100 overflow-hidden">
      <div className="p-4 border-b border-slate-50 bg-slate-50/50" />
      <div ref={scrollRef} className="flex-1 overflow-y-auto p-6 space-y-4">
        {messages.length === 0 && (
          <div className="h-full flex flex-col items-center justify-center text-slate-400 space-y-4">
            <MessageSquare size={64} strokeWidth={1} className="opacity-20" />
            <div className="text-center">
              <p className="font-bold text-slate-500">Bắt đầu cuộc trò chuyện</p>
              <p className="text-sm">Nhấn nút micro bên dưới và đặt câu hỏi của bạn</p>
            </div>
          </div>
        )}
        {messages.map((msg, i) => (
          <motion.div 
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            key={i} 
            className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}
          >
            <div className={`max-w-[80%] p-4 rounded-2xl ${
              msg.role === 'user' 
                ? 'bg-blue-600 text-white rounded-tr-none' 
                : 'bg-slate-100 text-slate-800 rounded-tl-none'
            }`}>
              {msg.text}
            </div>
          </motion.div>
        ))}
        {isAiThinking && (
          <div className="flex justify-start">
            <div className="bg-slate-100 p-4 rounded-2xl rounded-tl-none flex gap-1">
              <span className="w-2 h-2 bg-slate-400 rounded-full animate-bounce" />
              <span className="w-2 h-2 bg-slate-400 rounded-full animate-bounce [animation-delay:0.2s]" />
              <span className="w-2 h-2 bg-slate-400 rounded-full animate-bounce [animation-delay:0.4s]" />
            </div>
          </div>
        )}
      </div>

      <div className="p-6 bg-slate-50/50 border-t border-slate-100 space-y-4">
        {isListening && (
          <motion.div 
            initial={{ opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
            className="flex flex-col items-center gap-2 py-2"
          >
            <div className="flex items-end gap-1 h-8">
              {[...Array(12)].map((_, i) => (
                <motion.div
                  key={i}
                  animate={{ 
                    height: isListening ? Math.max(4, (volume / 100) * 32 * Math.random() + 4) : 4 
                  }}
                  className="w-1.5 bg-blue-500 rounded-full"
                />
              ))}
            </div>
            <span className="text-[10px] font-bold text-blue-600 uppercase tracking-widest animate-pulse">Đang lắng nghe...</span>
          </motion.div>
        )}

        <div className="relative">
          <input 
            type="text"
            value={input}
            onChange={e => {
              setInput(e.target.value);
              recordActivityRef.current();
            }}
            onKeyPress={e => e.key === 'Enter' && handleSend()}
            placeholder="Nhập câu hỏi hoặc nhấn micro để nói..."
            className="w-full pl-6 pr-14 py-4 bg-white border border-slate-200 rounded-xl focus:ring-4 focus:ring-blue-500/10 outline-none shadow-sm transition-all"
          />
          <button 
            onClick={() => handleSend()}
            className="absolute right-3 top-1/2 -translate-y-1/2 w-10 h-10 bg-blue-600 text-white rounded-lg flex items-center justify-center hover:bg-blue-700 transition-colors"
          >
            <Send size={18} />
          </button>
        </div>

        <div className="grid grid-cols-2 gap-4">
          <button 
            onClick={stopSpeaking}
            className={`flex items-center justify-center gap-2 py-4 rounded-xl font-bold transition-all shadow-lg active:scale-95 ${
              isSpeaking 
                ? 'bg-red-500 text-white shadow-red-500/20 hover:bg-red-600' 
                : 'bg-slate-200 text-slate-400 cursor-not-allowed'
            }`}
            disabled={!isSpeaking}
          >
            {isSpeaking ? <VolumeX size={20} /> : <Volume2 size={20} />}
            {isSpeaking ? 'Dừng nói' : 'Im lặng'}
          </button>
          <button 
            onClick={toggleListening}
            className={`flex items-center justify-center gap-2 py-4 rounded-xl font-bold transition-all shadow-lg active:scale-95 ${
              isListening 
                ? 'bg-red-500 text-white shadow-red-500/20 animate-pulse' 
                : 'bg-blue-600 text-white shadow-blue-500/20 hover:bg-blue-700'
            }`}
          >
            <Mic size={20} /> {isListening ? 'Đang nghe...' : 'Nói'}
          </button>
        </div>
        <p className="text-center text-[10px] text-slate-400 uppercase tracking-widest">Nhấn <span className="bg-slate-200 px-1 rounded">Space</span> để bật/tắt micro</p>
      </div>
    </div>
  );
};

// --- Visitor Presence Detection Hook (1 greeting per visitor, ignores leaning/tilting) ---
const useVisitorPresenceDetection = (
  videoRef: React.RefObject<HTMLVideoElement | null>,
  onVisitorArrived: () => void,
  isInteractingRef: React.RefObject<() => boolean>,
  onPresenceChange?: (isPresent: boolean, absentSince: number) => void
) => {
  const onVisitorArrivedRef = useRef(onVisitorArrived);
  onVisitorArrivedRef.current = onVisitorArrived;
  const onPresenceChangeRef = useRef(onPresenceChange);
  onPresenceChangeRef.current = onPresenceChange;

  useEffect(() => {
    let animationId = 0;
    let lastCheck = 0;

    const WIDTH = 80;
    const HEIGHT = 60;
    const PIXELS = WIDTH * HEIGHT;
    const CHECK_INTERVAL_MS = 350;
    const WARMUP_FRAMES = 4;
    const ABSENCE_CONFIRM_MS = 8000; // Must leave frame continuously for 8s before next visitor can be greeted
    const HARD_IDLE_RESET_MS = 3 * 60 * 1000; // Safety reset after 3 mins of complete stillness & zero interaction
    const MIN_GREETING_COOLDOWN_MS = 15000;

    const canvas = document.createElement('canvas');
    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    const currGray = new Float32Array(PIXELS);
    const prevGray = new Float32Array(PIXELS);
    const bgGray = new Float32Array(PIXELS);

    let frameCount = 0;
    let bgMean = 0;
    let prevMean = 0;

    // Presence state machine:
    // IDLE -> waiting for a new visitor to enter frame
    // OCCUPIED -> current visitor has already been greeted; leaning/tilting/pausing NEVER triggers another greeting
    let presenceState: 'IDLE' | 'OCCUPIED' = 'IDLE';
    let arrivedWithForeground = false;
    let arrivalStreak = 0;
    let lastActivitySeenAt = 0;
    let lastGreetingAt = 0;
    let emptySince = 0;
    let departedStillSince = 0;

    const detect = () => {
      const video = videoRef.current;
      const now = Date.now();

      if (!video || !video.videoWidth || !ctx) {
        animationId = requestAnimationFrame(detect);
        return;
      }

      if (now - lastCheck < CHECK_INTERVAL_MS) {
        animationId = requestAnimationFrame(detect);
        return;
      }
      lastCheck = now;

      try {
        ctx.drawImage(video, 0, 0, WIDTH, HEIGHT);
        const data = ctx.getImageData(0, 0, WIDTH, HEIGHT).data;

        let sum = 0;
        for (let p = 0, i = 0; p < PIXELS; p++, i += 4) {
          const luma = (data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 8;
          currGray[p] = luma;
          sum += luma;
        }
        const currMean = sum / PIXELS;

        // Warmup frames: let camera auto-exposure settle and build initial background snapshot
        if (frameCount < WARMUP_FRAMES) {
          if (frameCount === 0) {
            bgGray.set(currGray);
            bgMean = currMean;
          } else {
            const alpha = 1 / (frameCount + 1);
            for (let p = 0; p < PIXELS; p++) {
              bgGray[p] = bgGray[p] * (1 - alpha) + currGray[p] * alpha;
            }
            bgMean = bgMean * (1 - alpha) + currMean * alpha;
          }
          prevGray.set(currGray);
          prevMean = currMean;
          frameCount++;
          animationId = requestAnimationFrame(detect);
          return;
        }

        // Mean-normalized frame-to-frame motion and background foreground difference
        // (immune to global lighting / auto-exposure brightness shifts)
        const motionMeanShift = currMean - prevMean;
        const bgMeanShift = currMean - bgMean;
        let motionPixels = 0;
        let fgPixels = 0;

        for (let p = 0; p < PIXELS; p++) {
          if (Math.abs(currGray[p] - prevGray[p] - motionMeanShift) > 22) {
            motionPixels++;
          }
          if (Math.abs(currGray[p] - bgGray[p] - bgMeanShift) > 26) {
            fgPixels++;
          }
        }

        const motionRatio = motionPixels / PIXELS;
        const fgRatio = fgPixels / PIXELS;

        prevGray.set(currGray);
        prevMean = currMean;

        const userInteracting = Boolean(isInteractingRef.current?.());

        if (presenceState === 'IDLE') {
          // If the user is already interacting (typing/speaking), mark occupied without re-greeting
          if (userInteracting) {
            presenceState = 'OCCUPIED';
            arrivedWithForeground = fgRatio > 0.14;
            lastActivitySeenAt = now;
            arrivalStreak = 0;
            emptySince = 0;
            departedStillSince = 0;
            onPresenceChangeRef.current?.(true, 0);
          } else if (motionRatio < 0.025 && fgRatio < 0.12) {
            // Calm empty scene: slowly adapt background to lighting changes
            for (let p = 0; p < PIXELS; p++) {
              bgGray[p] = bgGray[p] * 0.95 + currGray[p] * 0.05;
            }
            bgMean = bgMean * 0.95 + currMean * 0.05;
            arrivalStreak = 0;
          } else if (
            now - lastGreetingAt >= MIN_GREETING_COOLDOWN_MS &&
            (motionRatio > 0.05 || (fgRatio > 0.15 && motionRatio > 0.02))
          ) {
            arrivalStreak++;
            if (arrivalStreak >= 2) {
              presenceState = 'OCCUPIED';
              arrivedWithForeground = fgRatio > 0.14;
              lastActivitySeenAt = now;
              lastGreetingAt = now;
              arrivalStreak = 0;
              emptySince = 0;
              departedStillSince = 0;
              onPresenceChangeRef.current?.(true, 0);
              onVisitorArrivedRef.current();
            }
          } else {
            arrivalStreak = 0;
          }
        } else {
          // OCCUPIED: Visitor has already been greeted — NEVER greet again until they truly leave
          if (userInteracting || motionRatio > 0.018) {
            // Visitor is chatting, listening, or simply tilting/leaning/shifting -> still the same visitor
            lastActivitySeenAt = now;
            emptySince = 0;
            departedStillSince = 0;
          } else if (arrivedWithForeground) {
            // Kiosk started empty -> visitor walked in.
            // Only consider them gone if the scene matches the empty background continuously for 8s.
            if (fgRatio < 0.07) {
              if (emptySince === 0) emptySince = now;
              if (now - emptySince >= ABSENCE_CONFIRM_MS) {
                const leftAt = emptySince;
                presenceState = 'IDLE';
                emptySince = 0;
                departedStillSince = 0;
                bgGray.set(currGray);
                bgMean = currMean;
                onPresenceChangeRef.current?.(false, leftAt);
              }
            } else {
              // Person is still sitting/standing right in front of the camera (even if motionless)
              emptySince = 0;
            }
          } else {
            // Visitor was already seated when the page loaded.
            // When they stand up and leave, the empty chair/background differs strongly from startup snapshot and stays still.
            if (fgRatio > 0.14) {
              if (departedStillSince === 0) departedStillSince = now;
              if (now - departedStillSince >= ABSENCE_CONFIRM_MS) {
                const leftAt = departedStillSince;
                presenceState = 'IDLE';
                departedStillSince = 0;
                emptySince = 0;
                bgGray.set(currGray);
                bgMean = currMean;
                onPresenceChangeRef.current?.(false, leftAt);
              }
            } else {
              departedStillSince = 0;
            }
          }

          // Safety fallback: after 3 minutes of zero motion AND zero chat/voice activity, reset cleanly
          if (
            presenceState === 'OCCUPIED' &&
            !userInteracting &&
            now - lastActivitySeenAt >= HARD_IDLE_RESET_MS &&
            (!arrivedWithForeground || fgRatio < 0.07)
          ) {
            presenceState = 'IDLE';
            emptySince = 0;
            departedStillSince = 0;
            bgGray.set(currGray);
            bgMean = currMean;
            onPresenceChangeRef.current?.(false, now);
          }
        }
      } catch {
        // Ignore transient canvas errors
      }

      animationId = requestAnimationFrame(detect);
    };

    animationId = requestAnimationFrame(detect);
    return () => cancelAnimationFrame(animationId);
  }, [videoRef, isInteractingRef]);
};

// --- User Webcam Component ---
const UserWebcam = ({
  onVisitorArrived,
  isInteractingRef,
  onPresenceChange,
}: {
  onVisitorArrived: () => void;
  isInteractingRef: React.RefObject<() => boolean>;
  onPresenceChange?: (isPresent: boolean, absentSince: number) => void;
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    let cancelled = false;
    let stream: MediaStream | null = null;
    const videoEl = videoRef.current;

    const startCamera = async () => {
      if (!navigator.mediaDevices?.getUserMedia) return;
      try {
        const mediaStream = await navigator.mediaDevices.getUserMedia({
          video: { width: { ideal: 320 }, height: { ideal: 240 }, facingMode: 'user' },
          audio: false,
        });

        if (cancelled) {
          mediaStream.getTracks().forEach(track => track.stop());
          return;
        }

        stream = mediaStream;
        const video = videoRef.current;
        if (!video) {
          mediaStream.getTracks().forEach(track => track.stop());
          return;
        }

        video.srcObject = mediaStream;
        try {
          await video.play();
        } catch (playErr: any) {
          if (playErr?.name !== 'AbortError' && !cancelled) {
            console.error("Camera error:", playErr);
          }
        }
      } catch (err) {
        if (!cancelled) {
          console.error("Camera error:", err);
        }
      }
    };

    startCamera();

    return () => {
      cancelled = true;
      if (stream) {
        stream.getTracks().forEach(track => track.stop());
      }
      if (videoEl && videoEl.srcObject === stream) {
        videoEl.srcObject = null;
      }
    };
  }, []);

  useVisitorPresenceDetection(videoRef, onVisitorArrived, isInteractingRef, onPresenceChange);

  return (
    <div className="absolute top-4 right-4 w-20 h-20 md:w-28 md:h-28 rounded-full overflow-hidden shadow-2xl border-4 border-white/50 z-10">
      <video
        ref={videoRef}
        autoPlay
        playsInline
        muted
        className="w-full h-full object-cover scale-x-[-1]"
      />
      <div className="absolute bottom-1 right-1">
        <div className="w-2.5 h-2.5 bg-red-500 rounded-full animate-pulse border-2 border-white" />
      </div>
    </div>
  );
};

export default function App() {
  const [adminView, setAdminView] = useState<'closed' | 'login' | 'dashboard'>('closed');
  const [currentUnit, setCurrentUnit] = useState<Unit | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isSpeaking, setIsSpeaking] = useState(false);

  // Synchronous interaction, presence & greeting guards
  const isSpeakingRef = useRef(false);
  const isGreetingRef = useRef(false);
  const lastInteractionAtRef = useRef<number>(0);
  const visitorPresentRef = useRef<boolean>(false);
  const visitorAbsentSinceRef = useRef<number>(0);
  const greetFnRef = useRef<() => Promise<void>>(async () => {});
  const recordActivityRef = useRef<() => void>(() => {});
  const clearChatFnRef = useRef<() => void>(() => {});
  const isChatBusyRef = useRef<() => boolean>(() => false);
  const hasMessagesRef = useRef<() => boolean>(() => false);

  useEffect(() => {
    const wasSpeaking = isSpeakingRef.current;
    isSpeakingRef.current = isSpeaking;
    if (isSpeaking || wasSpeaking) {
      lastInteractionAtRef.current = Date.now();
    }
  }, [isSpeaking]);

  const recordActivity = () => {
    lastInteractionAtRef.current = Date.now();
  };

  useEffect(() => {
    recordActivityRef.current = recordActivity;
  });

  const isInteractingRef = useRef<() => boolean>(() => false);
  isInteractingRef.current = () =>
    isSpeakingRef.current ||
    isGreetingRef.current ||
    isChatBusyRef.current() ||
    (lastInteractionAtRef.current > 0 && Date.now() - lastInteractionAtRef.current < 20000);

  const cameraGreetingEnabled = isCameraGreetingEnabled(currentUnit);
  const cameraGreetingEnabledRef = useRef(cameraGreetingEnabled);
  cameraGreetingEnabledRef.current = cameraGreetingEnabled;

  const autoClearChatEnabled = isAutoClearChatEnabled(currentUnit);
  const autoClearChatSeconds = getAutoClearChatSeconds(currentUnit);

  const handlePresenceChange = (isPresent: boolean, absentSince: number) => {
    visitorPresentRef.current = isPresent;
    visitorAbsentSinceRef.current = isPresent ? 0 : absentSince || Date.now();
  };

  // Triggered strictly ONCE per visitor arrival; will not repeat while the same person stays/tilts/leans
  const handleVisitorArrived = () => {
    if (!cameraGreetingEnabledRef.current) return;
    if (isGreetingRef.current || isSpeakingRef.current) return;
    isGreetingRef.current = true;
    visitorPresentRef.current = true;
    visitorAbsentSinceRef.current = 0;
    lastInteractionAtRef.current = Date.now();
    Promise.resolve(greetFnRef.current())
      .catch(() => {})
      .finally(() => {
        isGreetingRef.current = false;
        lastInteractionAtRef.current = Date.now();
      });
  };

  // Auto-clear chat history after conversation ends OR after no person detected on camera for configured duration
  useEffect(() => {
    if (!autoClearChatEnabled || adminView !== 'closed') return;
    const timeoutMs = autoClearChatSeconds * 1000;

    const timer = setInterval(() => {
      if (!hasMessagesRef.current()) return;
      if (isSpeakingRef.current || isGreetingRef.current || isChatBusyRef.current()) return;

      const now = Date.now();
      const shouldClearByInactivity =
        lastInteractionAtRef.current > 0 && now - lastInteractionAtRef.current >= timeoutMs;
      const shouldClearByCameraAbsence =
        cameraGreetingEnabledRef.current &&
        !visitorPresentRef.current &&
        visitorAbsentSinceRef.current > 0 &&
        now - visitorAbsentSinceRef.current >= timeoutMs;

      if (shouldClearByInactivity || shouldClearByCameraAbsence) {
        clearChatFnRef.current();
        lastInteractionAtRef.current = 0;
        visitorAbsentSinceRef.current = 0;
      }
    }, 1000);

    return () => clearInterval(timer);
  }, [autoClearChatEnabled, autoClearChatSeconds, adminView]);

  const fetchUnits = () => {
    setIsLoading(true);
    fetch('/api/units')
      .then(async res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const ct = res.headers.get('content-type') || '';
        if (!ct.includes('application/json')) throw new Error('Non-JSON response');
        return res.json();
      })
      .then(data => {
        if (Array.isArray(data) && data.length > 0) {
          // Prefer deployed units, otherwise take the first one
          const deployedUnit = data.find((u: Unit) => u.is_deployed === 1);
          setCurrentUnit(deployedUnit || data[0]);
        } else {
          setCurrentUnit(DEFAULT_UNIT);
        }
        setIsLoading(false);
      })
      .catch(err => {
        console.warn("Using default unit fallback:", err);
        setCurrentUnit(DEFAULT_UNIT);
        setIsLoading(false);
      });
  };

  useEffect(() => {
    fetchUnits();
  }, []);

  if (adminView === 'dashboard') {
    return <AdminDashboard onBack={() => { setAdminView('closed'); fetchUnits(); }} />;
  }

  if (adminView === 'login') {
    return <AdminLogin onLogin={() => setAdminView('dashboard')} onBack={() => setAdminView('closed')} />;
  }

  if (isLoading) {
    return (
      <div className="min-h-screen bg-slate-100 flex items-center justify-center p-3 md:p-5">
        <div className="w-full max-w-[1600px] flex items-center justify-center" style={{ height: 'calc(100vh - 40px)' }}>
          <div className="animate-pulse flex flex-col items-center gap-4">
            <div className="w-12 h-12 bg-blue-600 rounded-xl flex items-center justify-center text-white font-bold text-xl">S</div>
            <p className="text-slate-400 font-medium">Đang tải dữ liệu hệ thống...</p>
          </div>
        </div>
      </div>
    );
  }

  if (!currentUnit) {
    return (
      <div className="min-h-screen bg-slate-100 flex items-center justify-center p-3 md:p-5">
        <div className="w-full max-w-[1600px] flex items-center justify-center" style={{ height: 'calc(100vh - 40px)' }}>
          <div className="bg-white p-8 rounded-3xl shadow-xl border border-slate-100 max-w-md text-center">
            <Settings size={48} className="mx-auto text-slate-300 mb-4" />
            <h2 className="text-xl font-bold text-slate-800 mb-2">Chưa có dữ liệu đơn vị</h2>
            <p className="text-slate-500 mb-6">Hệ thống hiện chưa có đơn vị nào được khởi tạo. Vui lòng đăng nhập vào quản trị để thêm đơn vị mới.</p>
            <button
              onClick={() => setAdminView('login')}
              className="w-full py-3 bg-blue-600 text-white rounded-xl font-bold hover:bg-blue-700 transition-all shadow-lg shadow-blue-500/20"
            >
              Đăng nhập Quản trị
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-100 flex items-center justify-center p-3 md:p-5 font-sans">
      <div className="w-full max-w-[1600px] flex flex-col lg:flex-row gap-4 md:gap-5" style={{ height: 'calc(100vh - 40px)' }}>
        {/* Left Column: AI Character View — on mobile: side-by-side with chat */}
        <div className="relative w-full md:w-[40%] lg:w-[40%] h-[45vh] lg:h-full bg-slate-200 rounded-3xl overflow-hidden shadow-2xl border-4 border-white group flex items-center justify-center order-1">
          <AnimatePresence mode="wait">
            {isSpeaking ? (
              <motion.video
                key="video"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                src={currentUnit.video_url || 'https://assets.mixkit.co/videos/preview/mixkit-woman-smiling-at-the-camera-3132-large.mp4'}
                autoPlay
                loop
                muted
                className="w-full h-full object-cover"
              />
            ) : (
              <motion.img
                key="image"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                src={currentUnit.image_url || 'https://images.unsplash.com/photo-1573496359142-b8d87734a5a2?auto=format&fit=crop&q=80&w=1000'}
                className="w-full h-full object-cover"
                referrerPolicy="no-referrer"
              />
            )}
          </AnimatePresence>

          <div className="absolute top-4 left-4">
            <div className="px-3 py-1 bg-slate-900/80 backdrop-blur-md text-white text-[10px] font-bold rounded-full flex items-center gap-1.5 uppercase tracking-wider border border-white/10">
              <span className={`w-1.5 h-1.5 rounded-full ${isSpeaking ? 'bg-red-500 animate-pulse' : 'bg-green-500'}`} />
              AI
            </div>
          </div>

          {cameraGreetingEnabled && (
            <UserWebcam
              onVisitorArrived={handleVisitorArrived}
              isInteractingRef={isInteractingRef}
              onPresenceChange={handlePresenceChange}
            />
          )}
        </div>

        {/* Right Column: Unit Info + Chat */}
        <div className="w-full md:w-[60%] lg:w-[60%] flex flex-col gap-4 md:gap-5 order-2">
          {/* Header: Unit Info + Admin Button */}
          <div className="relative bg-gradient-to-br from-red-600 to-red-800 rounded-3xl overflow-hidden shadow-2xl border-4 border-white/20 px-6 py-4 flex items-center">
            <div className="flex items-center gap-3 flex-1 min-w-0">
              <div className="w-10 h-10 bg-white/20 rounded-2xl flex items-center justify-center shadow-lg shrink-0">
                <Building2 size={20} className="text-white" />
              </div>
              <div className="min-w-0">
                <h2 className="text-white font-bold text-base md:text-lg leading-tight truncate">{currentUnit.name}</h2>
                {currentUnit.description && (
                  <p className="text-white/80 text-xs md:text-sm leading-relaxed truncate">{currentUnit.description}</p>
                )}
              </div>
            </div>
            <button
              onClick={() => setAdminView('login')}
              className="shrink-0 ml-4 px-4 py-2 bg-white/20 hover:bg-white/30 backdrop-blur-md text-white text-xs font-bold uppercase tracking-wider rounded-xl border border-white/30 transition-all"
            >
              Quản trị
            </button>
          </div>

          {/* Chat Frame */}
          <div className="flex-1 min-h-0">
            <ChatInterface
              unit={currentUnit}
              isSpeaking={isSpeaking}
              setIsSpeaking={setIsSpeaking}
              onAdminClick={() => setAdminView('login')}
              greetFnRef={greetFnRef}
              recordActivityRef={recordActivityRef}
              clearChatFnRef={clearChatFnRef}
              isChatBusyRef={isChatBusyRef}
              hasMessagesRef={hasMessagesRef}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
