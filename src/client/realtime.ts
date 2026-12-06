import { useEffect, useRef, useState } from 'react';
import type { RealtimeEventPayload, TransactionRecord } from '../shared/types';

export type SpeechEngineMode = 'hybrid' | 'cloud' | 'native';

export interface VoicePrefs {
  chimeEnabled: boolean;
  voiceEnabled: boolean;
  creditOnly: boolean;
  includeBank: boolean;
  includeOrder: boolean;
  rate: number;
  pitch: number;
  volume: number;
  voicePreset: string;
  engineMode: SpeechEngineMode;
  nativeVoiceURI: string;
}

const VOICE_PREFS_KEY = 'pp_voice_prefs';
export const VOICE_PREFS_EVENT = 'pp-voice-prefs-changed';

export const DEFAULT_VOICE_PREFS: VoicePrefs = {
  chimeEnabled: true,
  voiceEnabled: false,
  creditOnly: true,
  includeBank: true,
  includeOrder: false,
  rate: 1.0,
  pitch: 1.0,
  volume: 0.9,
  voicePreset: 'google-vi',
  engineMode: 'hybrid',
  nativeVoiceURI: '',
};

export function loadVoicePrefs(): VoicePrefs {
  try {
    const raw = window.localStorage.getItem(VOICE_PREFS_KEY);
    if (!raw) return { ...DEFAULT_VOICE_PREFS };
    const parsed = JSON.parse(raw) as Partial<VoicePrefs>;
    const engineMode: SpeechEngineMode =
      parsed.engineMode === 'native' || parsed.engineMode === 'cloud' || parsed.engineMode === 'hybrid'
        ? parsed.engineMode
        : 'hybrid';
    return {
      chimeEnabled: parsed.chimeEnabled !== false,
      voiceEnabled: Boolean(parsed.voiceEnabled),
      creditOnly: parsed.creditOnly !== false,
      includeBank: parsed.includeBank !== false,
      includeOrder: Boolean(parsed.includeOrder),
      rate: typeof parsed.rate === 'number' && parsed.rate >= 0.65 && parsed.rate <= 1.5 ? parsed.rate : 1.0,
      pitch: typeof parsed.pitch === 'number' && parsed.pitch >= 0.5 && parsed.pitch <= 1.5 ? parsed.pitch : 1.0,
      volume: typeof parsed.volume === 'number' && parsed.volume >= 0.1 && parsed.volume <= 1 ? parsed.volume : 0.9,
      voicePreset: typeof parsed.voicePreset === 'string' && parsed.voicePreset ? parsed.voicePreset : 'google-vi',
      engineMode,
      nativeVoiceURI: typeof parsed.nativeVoiceURI === 'string' ? parsed.nativeVoiceURI : '',
    };
  } catch {
    return { ...DEFAULT_VOICE_PREFS };
  }
}

export function saveVoicePrefs(next: VoicePrefs): void {
  try {
    window.localStorage.setItem(VOICE_PREFS_KEY, JSON.stringify(next));
    window.dispatchEvent(new CustomEvent<VoicePrefs>(VOICE_PREFS_EVENT, { detail: next }));
  } catch {
    // ignore storage errors
  }
}

export type RealtimeStatus = 'connecting' | 'live' | 'offline';

export function useRealtimeTransactions(
  enabled: boolean,
  onTransaction: (tx: TransactionRecord) => void,
  staffToken?: string,
  onTransactionUpdated?: (tx: TransactionRecord) => void,
): { status: RealtimeStatus; onlineCount: number } {
  const [status, setStatus] = useState<RealtimeStatus>('offline');
  const [onlineCount, setOnlineCount] = useState(0);
  const onTxRef = useRef(onTransaction);
  onTxRef.current = onTransaction;
  const onTxUpdatedRef = useRef(onTransactionUpdated);
  onTxUpdatedRef.current = onTransactionUpdated;
  const seenIdsRef = useRef<Set<number>>(new Set());

  useEffect(() => {
    if (!enabled || typeof window === 'undefined' || typeof WebSocket === 'undefined') {
      setStatus('offline');
      return;
    }

    let closed = false;
    let ws: WebSocket | null = null;
    let pingTimer: number | undefined;
    let reconnectTimer: number | undefined;
    let retryMs = 1500;

    const connect = () => {
      if (closed) return;
      setStatus('connecting');
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const qs = staffToken ? `?staff_token=${encodeURIComponent(staffToken)}` : '';
      const url = `${proto}//${window.location.host}/api/realtime/ws${qs}`;

      try {
        ws = new WebSocket(url);
      } catch {
        setStatus('offline');
        reconnectTimer = window.setTimeout(connect, retryMs);
        retryMs = Math.min(10000, Math.round(retryMs * 1.6));
        return;
      }

      ws.onopen = () => {
        if (closed) return;
        retryMs = 1500;
        setStatus('live');
        pingTimer = window.setInterval(() => {
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send('ping');
          }
        }, 28000);
      };

      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string' || ev.data === 'pong') return;
        try {
          const msg = JSON.parse(ev.data) as RealtimeEventPayload;
          if (msg.type === 'connected') {
            if (typeof msg.online === 'number') setOnlineCount(msg.online);
            if (Array.isArray(msg.recent)) {
              for (const t of msg.recent) {
                seenIdsRef.current.add(t.id);
              }
            }
          } else if (msg.type === 'transaction.created' && msg.transaction) {
            if (!seenIdsRef.current.has(msg.transaction.id)) {
              seenIdsRef.current.add(msg.transaction.id);
              if (seenIdsRef.current.size > 200) {
                const first = seenIdsRef.current.values().next().value;
                if (first !== undefined) seenIdsRef.current.delete(first);
              }
              onTxRef.current(msg.transaction);
            }
          } else if (msg.type === 'transaction.updated' && msg.transaction) {
            onTxUpdatedRef.current?.(msg.transaction);
          }
        } catch {
          // ignore malformed event
        }
      };

      ws.onclose = () => {
        if (pingTimer !== undefined) window.clearInterval(pingTimer);
        if (closed) return;
        setStatus('offline');
        reconnectTimer = window.setTimeout(connect, retryMs);
        retryMs = Math.min(10000, Math.round(retryMs * 1.6));
      };

      ws.onerror = () => {
        ws?.close();
      };
    };

    connect();

    return () => {
      closed = true;
      if (pingTimer !== undefined) window.clearInterval(pingTimer);
      if (reconnectTimer !== undefined) window.clearTimeout(reconnectTimer);
      ws?.close();
    };
  }, [enabled, staffToken]);

  return { status, onlineCount };
}
