import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import QRCode from 'qrcode';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Download,
  ExternalLink,
  Receipt,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  Smartphone,
  Sparkles,
  XCircle,
} from 'lucide-react';
import type { BankAppDeeplinkSpec } from '../../shared/deeplinks';
import {
  BANK_APP_DEEPLINKS,
  buildAndroidIntentUri,
  buildIosLaunchUri,
  findBankDeeplink,
  getBankAppLogo,
  getOrderedBankDeeplinks,
} from '../../shared/deeplinks';
import { findBank } from '../../shared/banks';
import { DEFAULT_RECEIPT_STYLE } from '../../shared/catalog';
import type {
  PublicPaymentCheckout,
  RealtimeEventPayload,
  TransactionRecord,
} from '../../shared/types';
import { formatVND, generateVietQRPayload } from '../../shared/vietqr';
import { amountToVietnameseWords } from '../../shared/vn-speech';
import { api } from '../api';
import { CopyChip, useToast } from '../components/Toast';
import { renderStyledReceiptBlob } from '../receipt-templates';
import { formatShortDateTime } from './DashboardView';

const LAST_BANK_STORAGE_KEY = 'pp_last_bank_app';

function normalizeSearch(s: string): string {
  return String(s || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .trim();
}

function readPreferredBankId(): string | null {
  try {
    return window.localStorage.getItem(LAST_BANK_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function PublicCheckoutView({ slug }: { slug: string }) {
  const [checkout, setCheckout] = useState<PublicPaymentCheckout | null>(null);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [qrUrl, setQrUrl] = useState('');
  const [countdownLabel, setCountdownLabel] = useState('');
  const [showAllBanks, setShowAllBanks] = useState(false);
  const [bankSearch, setBankSearch] = useState('');
  const [lastBankId, setLastBankId] = useState<string | null>(() => readPreferredBankId());
  const [busyReceipt, setBusyReceipt] = useState(false);
  const [busyShare, setBusyShare] = useState(false);
  const autoLaunchedAppRef = useRef(false);
  const { notify } = useToast();

  const requestedAppParam = useMemo(() => {
    try {
      return new URLSearchParams(window.location.search).get('app');
    } catch {
      return null;
    }
  }, []);

  const requestedBankSpec = useMemo(
    () => findBankDeeplink(requestedAppParam),
    [requestedAppParam],
  );

  const loadCheckout = useCallback(async () => {
    try {
      const res = await api.getPublicPayLink(slug);
      setCheckout(res.data);
      setNotFound(false);
    } catch {
      if (!checkout) setNotFound(true);
    } finally {
      setLoading(false);
    }
  }, [slug, checkout]);

  useEffect(() => {
    void loadCheckout();
  }, [slug]);

  useEffect(() => {
    document.title = checkout
      ? `${checkout.title} — ${checkout.app_title}`
      : 'Thanh toán chuyển khoản — Pay Personal';
  }, [checkout]);

  const isTerminal =
    checkout?.status === 'paid' ||
    checkout?.status === 'overpaid' ||
    checkout?.status === 'expired' ||
    checkout?.status === 'cancelled';

  const [wsLive, setWsLive] = useState(false);

  useEffect(() => {
    if (!checkout || isTerminal) {
      setWsLive(false);
      return;
    }
    if (typeof window === 'undefined' || typeof WebSocket === 'undefined') return;

    let disposed = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;
    let pingTimer: number | null = null;
    let attempt = 0;

    const connect = () => {
      if (disposed) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socketUrl = `${proto}//${window.location.host}/api/public/pay/${encodeURIComponent(slug)}/ws`;
      try {
        ws = new WebSocket(socketUrl);
      } catch {
        setWsLive(false);
        return;
      }
      ws.onopen = () => {
        if (disposed) return;
        attempt = 0;
        setWsLive(true);
        if (pingTimer !== null) window.clearInterval(pingTimer);
        pingTimer = window.setInterval(() => {
          if (ws?.readyState === WebSocket.OPEN) {
            ws.send('ping');
          }
        }, 25000);
      };
      ws.onmessage = (event) => {
        if (disposed || typeof event.data !== 'string' || event.data === 'pong') return;
        try {
          const msg = JSON.parse(event.data) as RealtimeEventPayload;
          if (msg.type === 'payment_link.updated' && msg.payment_link && msg.payment_link.slug === slug.toLowerCase()) {
            const snap = msg.payment_link;
            setCheckout((prev) => {
              if (!prev) return prev;
              return {
                ...prev,
                status: snap.status,
                paid_amount: snap.paid_amount,
                remaining_amount: snap.remaining_amount,
                paid_at: snap.paid_at,
              };
            });
            if (snap.status === 'paid' || snap.status === 'overpaid' || snap.status === 'expired') {
              void loadCheckout();
            }
          }
        } catch {
          // ignore malformed frames
        }
      };
      ws.onclose = () => {
        setWsLive(false);
        if (pingTimer !== null) {
          window.clearInterval(pingTimer);
          pingTimer = null;
        }
        if (disposed) return;
        const delay = Math.min(15000, 2000 * Math.pow(1.6, attempt));
        attempt += 1;
        reconnectTimer = window.setTimeout(connect, delay);
      };
      ws.onerror = () => {
        setWsLive(false);
      };
    };

    connect();
    return () => {
      disposed = true;
      setWsLive(false);
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (pingTimer !== null) window.clearInterval(pingTimer);
      try {
        ws?.close(1000, 'Checkout unmount');
      } catch {
        // ignore
      }
    };
  }, [slug, Boolean(checkout), isTerminal, loadCheckout]);

  useEffect(() => {
    if (!checkout || isTerminal) return;
    const intervalMs = wsLive ? 30000 : 3000;
    const timer = window.setInterval(() => {
      void loadCheckout();
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [checkout, isTerminal, wsLive, loadCheckout]);

  useEffect(() => {
    if (!checkout?.expires_at || isTerminal) {
      setCountdownLabel('');
      return;
    }
    const updateTimer = () => {
      const diffSec = Math.max(0, Math.floor((new Date(checkout.expires_at!).getTime() - Date.now()) / 1000));
      if (diffSec <= 0) {
        setCountdownLabel('Đã hết hạn');
        void loadCheckout();
        return;
      }
      const m = Math.floor(diffSec / 60);
      const s = diffSec % 60;
      setCountdownLabel(`${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`);
    };
    updateTimer();
    const id = window.setInterval(updateTimer, 1000);
    return () => window.clearInterval(id);
  }, [checkout?.expires_at, isTerminal, loadCheckout]);

  const amountToTransfer = useMemo(() => {
    if (!checkout) return 0;
    if (checkout.expected_amount <= 0) return 0;
    return checkout.status === 'underpaid' ? checkout.remaining_amount : checkout.expected_amount;
  }, [checkout]);

  const emvPayload = useMemo(() => {
    if (!checkout) return '';
    try {
      return generateVietQRPayload({
        bin: checkout.bank_bin,
        accountNumber: checkout.account_number,
        amount: amountToTransfer > 0 ? amountToTransfer : undefined,
        addInfo: checkout.order_code,
      });
    } catch {
      return '';
    }
  }, [checkout, amountToTransfer]);

  useEffect(() => {
    if (!emvPayload) {
      setQrUrl('');
      return;
    }
    let cancelled = false;
    void QRCode.toDataURL(emvPayload, {
      margin: 1,
      width: 320,
      color: { dark: '#0b1426', light: '#ffffff' },
    }).then((url) => {
      if (!cancelled) setQrUrl(url);
    });
    return () => {
      cancelled = true;
    };
  }, [emvPayload]);

  const orderedBanks = useMemo(
    () => getOrderedBankDeeplinks([requestedBankSpec?.appId, lastBankId, checkout?.bank_code]),
    [requestedBankSpec?.appId, lastBankId, checkout?.bank_code],
  );

  const featuredBanks = useMemo(() => orderedBanks.slice(0, 8), [orderedBanks]);
  const extraBanks = useMemo(() => {
    const q = normalizeSearch(bankSearch);
    const pool = q ? orderedBanks : orderedBanks.slice(8);
    if (!q) return pool;
    return pool.filter((b) =>
      normalizeSearch(`${b.appName} ${b.bankName} ${b.bankCode} ${b.appId}`).includes(q),
    );
  }, [orderedBanks, bankSearch]);

  const launchBankApp = useCallback(
    (spec: BankAppDeeplinkSpec) => {
      try {
        window.localStorage.setItem(LAST_BANK_STORAGE_KEY, spec.appId);
        setLastBankId(spec.appId);
      } catch {
        // ignore storage errors
      }
      const ua = navigator.userAgent || '';
      const isAndroid = /Android/i.test(ua);
      const isIos = /iPhone|iPad|iPod/i.test(ua);
      const targetUri = isAndroid
        ? buildAndroidIntentUri(spec, window.location.href)
        : buildIosLaunchUri(spec);

      if (!targetUri) {
        notify(`${spec.appName} chưa hỗ trợ mở trực tiếp trên thiết bị này. Hãy tải ảnh QR để quét nhé.`, 'info');
        return;
      }

      if (checkout?.order_code && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(checkout.order_code).catch(() => {});
      }

      if (isAndroid || isIos) {
        notify(`Đang mở ${spec.appName}... Chọn Quét QR -> Chọn ảnh từ Thư viện nếu cần`);
        window.location.href = targetUri;
      } else {
        notify(`Trên máy tính: hãy dùng app ${spec.appName} trên điện thoại để quét mã QR ở trên`, 'info');
      }
    },
    [checkout?.order_code, notify],
  );

  useEffect(() => {
    if (
      autoLaunchedAppRef.current ||
      !checkout ||
      !requestedBankSpec ||
      (checkout.status !== 'pending' && checkout.status !== 'underpaid')
    ) {
      return;
    }
    const isMobile = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
    if (!isMobile) return;
    autoLaunchedAppRef.current = true;
    const t = window.setTimeout(() => launchBankApp(requestedBankSpec), 400);
    return () => window.clearTimeout(t);
  }, [checkout, requestedBankSpec, launchBankApp]);

  const handleDownloadQr = () => {
    if (!qrUrl || !checkout) return;
    const a = document.createElement('a');
    a.href = qrUrl;
    a.download = `vietqr-${checkout.order_code.toLowerCase()}.png`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    notify('Đã tải ảnh QR về máy — mở App ngân hàng và chọn ảnh này để quét nhanh');
  };

  const handleShareQrZalo = async () => {
    if (!checkout) return;
    setBusyShare(true);
    try {
      const shareText = `Đơn ${checkout.order_code}${amountToTransfer > 0 ? ` - Số tiền ${formatVND(amountToTransfer)}` : ''}\n${checkout.bank_name} STK ${checkout.account_number} (${checkout.account_holder})\nLink thanh toán: ${window.location.href}`;
      if (navigator.share && qrUrl) {
        const res = await fetch(qrUrl);
        const blob = await res.blob();
        const file = new File([blob], `vietqr-${checkout.order_code.toLowerCase()}.png`, { type: 'image/png' });
        if (!navigator.canShare || navigator.canShare({ files: [file] })) {
          await navigator.share({
            title: `Thanh toán ${checkout.order_code}`,
            text: shareText,
            files: [file],
          });
          return;
        }
        await navigator.share({
          title: `Thanh toán ${checkout.order_code}`,
          text: shareText,
          url: window.location.href,
        });
        return;
      }

      if (qrUrl && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        const res = await fetch(qrUrl);
        const blob = await res.blob();
        await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
        notify('Đã chép ảnh QR! Đang mở Zalo — bạn chỉ cần bấm Dán (Ctrl+V) vào khung chat');
        window.open('https://chat.zalo.me/', '_blank', 'noopener,noreferrer');
        return;
      }

      await navigator.clipboard?.writeText(shareText);
      notify('Đã chép thông tin thanh toán — mở Zalo để gửi');
      window.open('https://chat.zalo.me/', '_blank', 'noopener,noreferrer');
    } catch {
      // user cancelled or clipboard blocked
    } finally {
      setBusyShare(false);
    }
  };

  const handleDownloadPaidReceipt = async () => {
    if (!checkout) return;
    setBusyReceipt(true);
    try {
      const baseStyle = {
        ...(checkout.receipt_style || DEFAULT_RECEIPT_STYLE),
        stamp_label: 'ĐÃ THANH TOÁN',
      };
      const paidIso = checkout.paid_at || new Date().toISOString();
      const paidDt = formatShortDateTime(paidIso);
      const hasItems = checkout.items && checkout.items.length > 0;
      const subtotal = hasItems
        ? checkout.items.reduce((s, it) => s + it.qty * it.price, 0)
        : checkout.expected_amount || checkout.paid_amount;

      const syntheticTx: TransactionRecord | null = hasItems
        ? null
        : {
            id: 0,
            order_id: checkout.order_code,
            reference_code: checkout.order_code,
            amount: checkout.paid_amount || checkout.expected_amount,
            bank_code: checkout.bank_code,
            bank_name: checkout.bank_name,
            account_number: checkout.account_number,
            sender_name: checkout.customer_name,
            transaction_type: 'credit',
            transaction_date: paidIso,
            description: checkout.title,
            balance_after: null,
            source: 'webhook',
            webhook_status: 'delivered',
            raw_data: null,
            created_at: paidIso,
          };

      const blob = await renderStyledReceiptBlob({
        mode: hasItems ? 'custom' : 'transaction',
        paperSize: 'k80',
        appTitle: checkout.app_title,
        shop: {
          shopName: checkout.app_title,
          address: checkout.shop_address || '',
          phone: checkout.shop_phone || '',
          footerNote: checkout.receipt_footer || 'Cảm ơn Quý khách và hẹn gặp lại!',
        },
        style: baseStyle,
        logoDataUrl: checkout.receipt_logo || '',
        activeTx: syntheticTx,
        txFormattedDt: paidDt,
        billNumber: checkout.order_code,
        nowFormattedDt: paidDt,
        customerName: checkout.customer_name || '',
        items: (checkout.items || []).map((it, idx) => ({
          id: String(idx),
          name: it.name,
          qty: it.qty,
          price: it.price,
        })),
        subtotal,
        discount: checkout.discount || 0,
        grandTotal: checkout.paid_amount || checkout.expected_amount,
        includeQrOnBill: false,
        chosenAccount: null,
        billQrDataUrl: '',
      });

      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `bien-lai-${checkout.order_code.toLowerCase()}.png`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      notify('Đã tải ảnh biên lai xác nhận');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Không thể xuất ảnh biên lai', 'error');
    } finally {
      setBusyReceipt(false);
    }
  };

  if (loading) {
    return (
      <main className="public-shell">
        <div className="public-card">
          <div className="skeleton" style={{ height: 32, width: '60%', marginBottom: 16 }} />
          <div className="skeleton" style={{ height: 280, width: '100%' }} />
        </div>
      </main>
    );
  }

  if (notFound || !checkout) {
    return (
      <main className="public-shell">
        <div className="public-card" style={{ textAlign: 'center', padding: 36 }}>
          <XCircle size={40} style={{ color: 'var(--danger)', marginBottom: 10 }} aria-hidden="true" />
          <h1 style={{ margin: '0 0 8px', fontSize: '20px' }}>Liên kết thanh toán không tồn tại</h1>
          <p style={{ color: 'var(--ink-secondary)', margin: 0 }}>
            Link thanh toán này đã bị xoá hoặc đường dẫn không chính xác. Vui lòng liên hệ người bán để nhận lại mã mới.
          </p>
        </div>
      </main>
    );
  }

  const bankInfo = findBank(checkout.bank_code);
  const itemsSubtotal = (checkout.items || []).reduce((s, it) => s + it.qty * it.price, 0);

  return (
    <main className="public-shell">
      <div className="public-card">
        <div className="public-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <span className="brand-mark" aria-hidden="true">
              <ShieldCheck size={18} />
            </span>
            <div>
              <div style={{ fontWeight: 700, fontSize: '15px', color: '#ffffff' }}>{checkout.app_title}</div>
              <div style={{ fontSize: '12px', color: '#94a3b8' }}>Quét mã ngân hàng — xác nhận tự động 24/7</div>
            </div>
          </div>
          {countdownLabel && (
            <span className="badge badge-warning mono">
              <Clock size={12} aria-hidden="true" />
              <span>{countdownLabel}</span>
            </span>
          )}
        </div>

        <div className="public-body">
          <div style={{ textAlign: 'center', marginBottom: 14 }}>
            <h1 style={{ margin: 0, fontSize: '19px', fontWeight: 700 }}>{checkout.title}</h1>
            <div style={{ fontSize: '13px', color: 'var(--ink-muted)', marginTop: 4 }}>
              Mã đơn: <strong className="mono">{checkout.order_code}</strong>
              {checkout.customer_name ? ` · Khách hàng: ${checkout.customer_name}` : ''}
            </div>
          </div>

          {checkout.items && checkout.items.length > 0 && (
            <section className="checkout-items-card" aria-label="Chi tiết đơn hàng">
              <div className="checkout-items-title">Chi tiết đơn hàng ({checkout.items.length} mục)</div>
              <table className="checkout-items-table">
                <thead>
                  <tr>
                    <th>Sản phẩm / Dịch vụ</th>
                    <th style={{ textAlign: 'center', width: 48 }}>SL</th>
                    <th style={{ textAlign: 'right' }}>Thành tiền</th>
                  </tr>
                </thead>
                <tbody>
                  {checkout.items.map((it, idx) => (
                    <tr key={`${it.name}-${idx}`}>
                      <td>
                        <div>{it.name}</div>
                        <div className="checkout-item-unit mono">{formatVND(it.price)}</div>
                      </td>
                      <td className="mono" style={{ textAlign: 'center' }}>{it.qty}</td>
                      <td className="mono" style={{ textAlign: 'right', fontWeight: 600 }}>
                        {formatVND(it.qty * it.price)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {(checkout.discount > 0 || itemsSubtotal !== checkout.expected_amount) && (
                <div className="checkout-items-summary">
                  <div>
                    <span>Tạm tính:</span>
                    <span className="mono">{formatVND(itemsSubtotal)}</span>
                  </div>
                  {checkout.discount > 0 && (
                    <div>
                      <span>Giảm giá:</span>
                      <span className="mono">-{formatVND(checkout.discount)}</span>
                    </div>
                  )}
                </div>
              )}
              <div style={{ marginTop: 8, fontSize: '12px', color: 'var(--ink-muted)', lineHeight: 1.45 }}>
                {checkout.checkout_tax_note?.trim() ||
                  'Tổng tiền thanh toán do cửa hàng cung cấp; vui lòng liên hệ cửa hàng để xác nhận thuế VAT, hoá đơn điện tử hoặc phí vận chuyển (nếu có).'}
              </div>
            </section>
          )}

          {(checkout.status === 'paid' || checkout.status === 'overpaid') && (
            <div className="kiosk-paid-banner" style={{ borderRadius: 12 }}>
              <div className="kiosk-paid-icon">
                <CheckCircle2 size={46} aria-hidden="true" />
              </div>
              <div className="kiosk-paid-title">
                {checkout.status === 'overpaid' ? 'ĐÃ THANH TOÁN (CHUYỂN DƯ)' : 'THANH TOÁN THÀNH CÔNG'}
              </div>
              <div className="kiosk-paid-amount mono">+{formatVND(checkout.paid_amount)}</div>
              <div className="kiosk-paid-words">{amountToVietnameseWords(checkout.paid_amount)}</div>
              {checkout.status === 'overpaid' && checkout.expected_amount > 0 && (
                <div className="badge badge-info">
                  Số tiền đơn: {formatVND(checkout.expected_amount)} · Chuyển dư:{' '}
                  {formatVND(checkout.paid_amount - checkout.expected_amount)}
                </div>
              )}
              <div style={{ marginTop: 14 }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busyReceipt}
                  onClick={() => void handleDownloadPaidReceipt()}
                >
                  <Receipt size={15} aria-hidden="true" />
                  <span>{busyReceipt ? 'Đang tạo biên lai...' : 'Tải ảnh biên lai xác nhận'}</span>
                </button>
              </div>
            </div>
          )}

          {(checkout.status === 'expired' || checkout.status === 'cancelled') && (
            <div className="notice notice-danger" style={{ flexDirection: 'column', alignItems: 'center', textAlign: 'center' }}>
              <XCircle size={28} aria-hidden="true" />
              <strong>
                {checkout.status === 'expired' ? 'Đơn thanh toán đã hết hạn' : 'Đơn thanh toán đã bị huỷ'}
              </strong>
              <span style={{ fontSize: '13px' }}>Vui lòng liên hệ cửa hàng nếu bạn vẫn muốn hoàn tất thanh toán.</span>
            </div>
          )}

          {(checkout.status === 'pending' || checkout.status === 'underpaid') && (
            <>
              {requestedBankSpec && (
                <div className="checkout-pinned-app">
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 13.5 }}>
                      Mở nhanh bằng {requestedBankSpec.appName}
                    </div>
                    <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
                      {requestedBankSpec.autofill
                        ? 'Hỗ trợ mở app & điền nhanh thông tin chuyển khoản'
                        : 'Chuyển thẳng tới ứng dụng ngân hàng để quét mã'}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => launchBankApp(requestedBankSpec)}
                  >
                    <ExternalLink size={13} aria-hidden="true" />
                    <span>Mở ngay</span>
                  </button>
                </div>
              )}

              {checkout.status === 'underpaid' && (
                <div className="notice notice-warning" style={{ marginBottom: 14 }}>
                  <AlertTriangle size={18} style={{ flexShrink: 0 }} aria-hidden="true" />
                  <div style={{ fontSize: '13px' }}>
                    <strong>Đã nhận một phần: {formatVND(checkout.paid_amount)}</strong>
                    <div>
                      Vui lòng chuyển bổ sung đúng số tiền còn thiếu{' '}
                      <strong className="mono">{formatVND(checkout.remaining_amount)}</strong> bên dưới để hoàn tất đơn.
                    </div>
                  </div>
                </div>
              )}

              <div className="public-qr-center">
                <div className="vietqr-bank-bar" style={{ marginBottom: 10 }}>
                  {bankInfo?.logo && (
                    <img
                      src={bankInfo.logo}
                      alt=""
                      aria-hidden="true"
                      onError={(e) => {
                        e.currentTarget.style.display = 'none';
                      }}
                    />
                  )}
                  <span>{checkout.bank_name}</span>
                </div>

                <div className="kiosk-qr-box">
                  {qrUrl && (
                    <img
                      src={qrUrl}
                      alt={`Mã VietQR ${checkout.order_code}`}
                      width={240}
                      height={240}
                      style={{ display: 'block' }}
                    />
                  )}
                </div>

                <div style={{ marginTop: 12 }}>
                  <div className="kiosk-amount-num mono" style={{ fontSize: '26px' }}>
                    {amountToTransfer > 0 ? formatVND(amountToTransfer) : 'Nhập số tiền tuỳ ý'}
                  </div>
                  {amountToTransfer > 0 && (
                    <div className="kiosk-amount-words">({amountToVietnameseWords(amountToTransfer)})</div>
                  )}
                </div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'center', gap: 8, marginTop: 14, flexWrap: 'wrap' }}>
                <button type="button" className="btn btn-sm" onClick={handleDownloadQr}>
                  <Download size={13} aria-hidden="true" />
                  <span>Tải ảnh QR</span>
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={busyShare}
                  onClick={() => void handleShareQrZalo()}
                >
                  <Send size={13} aria-hidden="true" />
                  <span>{busyShare ? 'Đang chia sẻ...' : 'Gửi / Chia sẻ sang Zalo'}</span>
                </button>
                <button type="button" className="btn btn-sm" onClick={() => void loadCheckout()}>
                  <RefreshCw size={13} aria-hidden="true" />
                  <span>Kiểm tra tiền về</span>
                </button>
              </div>

              <div className="checkout-tip-box">
                <Smartphone size={16} style={{ flexShrink: 0, color: 'var(--accent)' }} aria-hidden="true" />
                <span>
                  <strong>Mẹo trên điện thoại:</strong> 1) Bấm <strong>Tải ảnh QR</strong> ở trên · 2) Chọn App Ngân hàng bên dưới → <strong>Quét QR → Chọn ảnh từ Thư viện</strong>.
                </span>
              </div>

              <section className="checkout-deeplinks" aria-label="Mở nhanh ứng dụng ngân hàng">
                <div className="checkout-deeplinks-head">
                  <span>Mở ứng dụng Ngân hàng trên máy ({BANK_APP_DEEPLINKS.length} app)</span>
                  <span style={{ fontSize: 11.5, color: 'var(--ink-muted)' }}>
                    <Sparkles size={11} aria-hidden="true" /> Tự điền: MB, BIDV, VietinBank, ACB, OCB
                  </span>
                </div>

                <div className="deeplink-grid">
                  {featuredBanks.map((spec) => (
                    <button
                      key={spec.appId}
                      type="button"
                      className={`deeplink-btn${spec.appId === lastBankId ? ' is-pinned' : ''}`}
                      onClick={() => launchBankApp(spec)}
                    >
                      <img
                        src={getBankAppLogo(spec)}
                        alt=""
                        aria-hidden="true"
                        onError={(e) => {
                          e.currentTarget.style.display = 'none';
                        }}
                      />
                      <span className="deeplink-btn-name">{spec.appName}</span>
                      {spec.autofill && <span className="deeplink-autofill-tag">Tự điền</span>}
                    </button>
                  ))}
                </div>

                <div style={{ marginTop: 10 }}>
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{ width: '100%' }}
                    aria-expanded={showAllBanks}
                    onClick={() => setShowAllBanks((prev) => !prev)}
                  >
                    {showAllBanks ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
                    <span>
                      {showAllBanks
                        ? 'Thu gọn danh sách ngân hàng'
                        : `Mở rộng thêm ${Math.max(0, orderedBanks.length - 8)} ngân hàng khác`}
                    </span>
                  </button>

                  {showAllBanks && (
                    <div className="deeplink-drawer">
                      <div className="input-search-wrap" style={{ marginBottom: 10 }}>
                        <Search size={14} aria-hidden="true" />
                        <input
                          className="input"
                          placeholder="Tìm nhanh tên ngân hàng (TPBank, Techcombank, VIB, Cake...)"
                          value={bankSearch}
                          onChange={(e) => setBankSearch(e.target.value)}
                        />
                      </div>
                      <div className="deeplink-grid">
                        {extraBanks.map((spec) => (
                          <button
                            key={spec.appId}
                            type="button"
                            className="deeplink-btn"
                            onClick={() => launchBankApp(spec)}
                          >
                            <img
                              src={getBankAppLogo(spec)}
                              alt=""
                              aria-hidden="true"
                              onError={(e) => {
                                e.currentTarget.style.display = 'none';
                              }}
                            />
                            <span className="deeplink-btn-name">{spec.appName}</span>
                            {spec.autofill && <span className="deeplink-autofill-tag">Tự điền</span>}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </section>

              <div className="kiosk-meta-grid" style={{ maxWidth: 'none', marginTop: 14 }}>
                <div className="kiosk-meta-item">
                  <span>Ngân hàng</span>
                  <strong>{checkout.bank_name}</strong>
                </div>
                <div className="kiosk-meta-item">
                  <span>Số tài khoản</span>
                  <CopyChip value={checkout.account_number} label="số tài khoản" className="code-chip-neutral" />
                </div>
                <div className="kiosk-meta-item">
                  <span>Chủ tài khoản</span>
                  <strong>{checkout.account_holder}</strong>
                </div>
                {amountToTransfer > 0 && (
                  <div className="kiosk-meta-item">
                    <span>Số tiền</span>
                    <CopyChip value={String(amountToTransfer)} label="số tiền" className="code-chip-neutral" />
                  </div>
                )}
                <div className="kiosk-meta-item">
                  <span>Nội dung CK (bắt buộc)</span>
                  <CopyChip value={checkout.order_code} label="nội dung chuyển khoản" />
                </div>
              </div>

              <div style={{ display: 'flex', justifyContent: 'center', marginTop: 14 }}>
                <span className="kiosk-wait-foot">
                  <span className="pulse-dot" aria-hidden="true" />
                  <span>Trang tự động cập nhật ngay khi ngân hàng báo nhận tiền</span>
                </span>
              </div>
            </>
          )}
        </div>

        <footer
          style={{
            borderTop: '1px solid var(--border-subtle)',
            padding: '12px 20px 16px',
            fontSize: '12px',
            color: 'var(--ink-muted)',
            lineHeight: 1.55,
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            textAlign: 'center',
          }}
        >
          <div>
            <strong>{checkout.app_title}</strong>
            {checkout.shop_tax_id ? ` · MST: ${checkout.shop_tax_id}` : ''}
            {checkout.shop_address ? ` · ${checkout.shop_address}` : ''}
            {checkout.shop_phone ? ` · ĐT: ${checkout.shop_phone}` : ''}
            {checkout.shop_email ? ` · Email: ${checkout.shop_email}` : ''}
          </div>
          {checkout.shop_refund_policy?.trim() && (
            <div>Chính sách đổi trả / hoàn tiền: {checkout.shop_refund_policy.trim()}</div>
          )}
          <div style={{ display: 'flex', justifyContent: 'center', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            <a
              href="/chinh-sach-bao-mat"
              target="_blank"
              rel="noopener noreferrer"
              style={{ color: 'var(--accent)', fontWeight: 600, textDecoration: 'underline' }}
            >
              Chính sách bảo vệ dữ liệu &amp; Khiếu nại
            </a>
            <span aria-hidden="true">·</span>
            <span>Biên lai xác nhận tham khảo — không thay thế hoá đơn điện tử</span>
          </div>
        </footer>
      </div>
    </main>
  );
}
