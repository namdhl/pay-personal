import React, { useEffect, useMemo, useRef, useState } from 'react';
import { X, RotateCw, Trash2, Clock, FileCode2, Send, ArrowRight, Printer, Volume2 } from 'lucide-react';
import type { TransactionRecord } from '../../shared/types';
import { formatVND } from '../../shared/vietqr';
import { buildTransactionTtsPrompt } from '../../shared/vn-speech';
import { api } from '../api';
import { speakVietnamese, unlockAudioEngine } from '../audio';
import { loadVoicePrefs } from '../realtime';
import { CopyButton, CopyChip, useToast } from './Toast';
import { BankBadge, formatShortDateTime, StatusBadge } from '../views/DashboardView';

interface TransactionDetailDrawerProps {
  transactionId: number | null;
  refreshTrigger?: number;
  onClose: () => void;
  onChanged: () => void;
  onNavigate?: (tab: string) => void;
  onPrintTransaction?: (tx: TransactionRecord) => void;
}

function formatPrettyPayload(raw: string | null): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.stringify(JSON.parse(trimmed), null, 2);
    } catch {
      return raw;
    }
  }
  return raw;
}

export function TransactionDetailDrawer({
  transactionId,
  refreshTrigger = 0,
  onClose,
  onChanged,
  onNavigate,
  onPrintTransaction,
}: TransactionDetailDrawerProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const prevTxIdRef = useRef<number | null>(null);
  const [tx, setTx] = useState<TransactionRecord | null>(null);
  const [loading, setLoading] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const { notify } = useToast();

  useEffect(() => {
    setConfirmDelete(false);
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (transactionId !== null) {
      if (!dlg.open) dlg.showModal();
      const isNewTx = prevTxIdRef.current !== transactionId;
      prevTxIdRef.current = transactionId;
      if (isNewTx) setLoading(true);
      let cancelled = false;
      void api
        .getTransaction(transactionId)
        .then((res) => {
          if (!cancelled) setTx(res.data);
        })
        .catch((err) => {
          if (!cancelled && isNewTx) {
            notify(err instanceof Error ? err.message : 'Lỗi tải chi tiết giao dịch', 'error');
          }
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
      return () => {
        cancelled = true;
      };
    } else {
      prevTxIdRef.current = null;
      if (dlg.open) dlg.close();
      setTx(null);
      setLoading(false);
    }
  }, [transactionId, refreshTrigger, notify]);

  const handleRetry = async () => {
    if (!tx) return;
    setRetrying(true);
    try {
      const res = await api.retryTransactionWebhook(tx.id);
      setTx(res.data);
      notify('Đã gửi báo đơn lại cho giao dịch này');
      onChanged();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Gửi lại thất bại', 'error');
    } finally {
      setRetrying(false);
    }
  };

  const handleDelete = async () => {
    if (!tx) return;
    setDeleting(true);
    try {
      await api.deleteTransaction(tx.id);
      notify(`Đã xoá giao dịch #${tx.id}`);
      onChanged();
      onClose();
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Xoá thất bại', 'error');
    } finally {
      setDeleting(false);
    }
  };

  const dt = tx ? formatShortDateTime(tx.transaction_date) : null;
  const createdDt = tx ? formatShortDateTime(tx.created_at) : null;
  const prettyRaw = useMemo(() => formatPrettyPayload(tx?.raw_data || null), [tx?.raw_data]);
  const hasInFlightDelivery = Boolean(
    tx?.deliveries?.some(
      (d) => d.status === 'pending' && d.attempt_number === 0 && Date.now() - Date.parse(d.created_at) < 30_000,
    ),
  );

  return (
    <dialog
      ref={dialogRef}
      className="drawer"
      aria-label={tx ? `Chi tiết giao dịch #${tx.id}` : 'Chi tiết giao dịch'}
      onClose={onClose}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div className="dialog-inner">
        <div className="dialog-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <h3>Chi tiết giao dịch {tx ? `#${tx.id}` : ''}</h3>
            {tx && (
              <span className={tx.transaction_type === 'debit' ? 'badge badge-danger' : 'badge badge-success'}>
                {tx.transaction_type === 'debit' ? 'Tiền ra (-)' : 'Tiền vào (+)'}
              </span>
            )}
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label="Đóng chi tiết">
            <X size={16} aria-hidden="true" />
          </button>
        </div>

        <div className="dialog-body">
          {loading || !tx ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="skeleton" style={{ height: 104 }} />
              <div className="skeleton" style={{ height: 168 }} />
              <div className="skeleton" style={{ height: 96 }} />
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
              {/* Receipt Summary Header */}
              <div className="receipt-banner">
                <div className="receipt-banner-top">
                  <div>
                    <div style={{ fontSize: '12px', color: 'var(--ink-muted)', fontWeight: 600 }}>
                      Số tiền giao dịch
                    </div>
                    <div
                      className={`receipt-amount ${tx.transaction_type === 'debit' ? 'amount-debit' : 'amount-credit'}`}
                    >
                      {tx.transaction_type === 'debit' ? '-' : '+'}
                      {formatVND(tx.amount)}
                    </div>
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 6 }}>
                    <BankBadge code={tx.bank_code} name={tx.bank_name} />
                    <StatusBadge status={tx.webhook_status} />
                  </div>
                </div>

                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    paddingTop: 8,
                    borderTop: '1px dashed var(--border-strong)',
                    fontSize: '12.5px',
                    color: 'var(--ink-secondary)',
                    flexWrap: 'wrap',
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }} className="mono">
                    <Clock size={13} aria-hidden="true" />
                    {dt?.date} · {dt?.time}
                  </span>
                  <span>
                    Nhận từ: <strong>{tx.source === 'email' ? 'Email ngân hàng' : 'Thông báo điện thoại'}</strong>
                  </span>
                </div>
              </div>

              {/* Full Parsed Ledger Fields */}
              <div>
                <div className="field-label" style={{ marginBottom: 7 }}>
                  Thông tin trích xuất tự động (bấm vào từng ô để sao chép)
                </div>
                <div className="ledger-table">
                  <div className="ledger-cell">
                    <span className="ledger-label">Mã đơn hàng</span>
                    <div className="ledger-val">
                      {tx.order_id ? (
                        <CopyChip value={tx.order_id} label="mã đơn hàng" />
                      ) : (
                        <span style={{ color: 'var(--ink-muted)', fontSize: '13px' }}>Không có mã đơn</span>
                      )}
                    </div>
                  </div>

                  <div className="ledger-cell">
                    <span className="ledger-label">Mã giao dịch ngân hàng</span>
                    <div className="ledger-val">
                      {tx.reference_code ? (
                        <CopyChip
                          value={tx.reference_code}
                          label="mã giao dịch"
                          className="code-chip-neutral"
                        />
                      ) : (
                        <span className="mono">—</span>
                      )}
                    </div>
                  </div>

                  <div className="ledger-cell">
                    <span className="ledger-label">Số tài khoản</span>
                    <div className="ledger-val">
                      {tx.account_number ? (
                        <CopyChip
                          value={tx.account_number}
                          label="số tài khoản"
                          className="code-chip-neutral"
                        />
                      ) : (
                        <span className="mono">—</span>
                      )}
                    </div>
                  </div>

                  <div className="ledger-cell">
                    <span className="ledger-label">Số dư sau giao dịch</span>
                    <div className="ledger-val mono">
                      {tx.balance_after !== null && tx.balance_after !== undefined
                        ? formatVND(tx.balance_after)
                        : '—'}
                    </div>
                  </div>

                  <div className="ledger-cell">
                    <span className="ledger-label">Người chuyển / Đối ứng</span>
                    <div className="ledger-val">{tx.sender_name || '—'}</div>
                  </div>

                  <div className="ledger-cell">
                    <span className="ledger-label">Lúc lưu vào sổ</span>
                    <div className="ledger-val mono" style={{ fontSize: '12.5px' }}>
                      {createdDt ? `${createdDt.date} ${createdDt.time}` : '—'}
                    </div>
                  </div>

                  <div className="ledger-cell span-2">
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                      <span className="ledger-label">Nội dung chuyển khoản</span>
                      {tx.description && (
                        <CopyButton
                          value={tx.description}
                          label="nội dung chuyển khoản"
                          text="Chép"
                          size="sm"
                          variant="ghost"
                        />
                      )}
                    </div>
                    <div className="ledger-val mono" style={{ fontSize: '13px', marginTop: 2 }}>
                      {tx.description || '—'}
                    </div>
                  </div>
                </div>
              </div>

              {/* Outbound Webhook Delivery Timeline */}
              <div>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginBottom: 8,
                    gap: 8,
                    flexWrap: 'wrap',
                  }}
                >
                  <span className="field-label" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <Send size={13} aria-hidden="true" />
                    <span>Lịch sử báo đơn sang Web / Nhóm chat ({tx.deliveries?.length || 0})</span>
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void handleRetry()}
                    disabled={retrying || hasInFlightDelivery}
                    title={hasInFlightDelivery ? 'Hệ thống đang gửi báo đơn lần đầu...' : undefined}
                  >
                    <RotateCw size={13} className={retrying ? 'spin-icon' : ''} aria-hidden="true" />
                    <span>{retrying ? 'Đang gửi lại...' : 'Gửi báo đơn lại'}</span>
                  </button>
                </div>

                {!tx.deliveries?.length ? (
                  <div className="flat-well" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    <span style={{ color: 'var(--ink-secondary)', fontSize: '13px' }}>
                      Giao dịch này đã lưu an toàn vào sổ, nhưng bạn chưa gắn địa chỉ Web bán hàng / Bot nào để bắn tiếp.
                    </span>
                    {onNavigate && (
                      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => {
                            onClose();
                            onNavigate('webhooks');
                          }}
                        >
                          <span>Gắn Web bán hàng / Bot</span>
                          <ArrowRight size={13} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="link-btn"
                          onClick={() => {
                            onClose();
                            onNavigate('settings');
                          }}
                        >
                          <span>Bật báo tin qua Telegram</span>
                          <ArrowRight size={13} aria-hidden="true" />
                        </button>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="delivery-timeline">
                    {tx.deliveries.map((d) => {
                      const is2xx = d.response_code !== null && d.response_code >= 200 && d.response_code < 300;
                      const isErr = d.status === 'failed' || d.status === 'dead' || (d.response_code !== null && d.response_code >= 400);
                      const isPendingInit =
                        d.response_code === null &&
                        !d.error_code &&
                        !d.error_message &&
                        d.status === 'pending' &&
                        d.attempt_number === 0;
                      const attemptDt = formatShortDateTime(d.last_attempt_at || d.created_at);

                      return (
                        <div key={d.id} className="timeline-item">
                          <div className="timeline-head">
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                              <StatusBadge status={d.status} attemptNumber={d.attempt_number} />
                              <strong style={{ fontSize: '13.5px' }}>{d.webhook_name}</strong>
                            </div>

                            <div className="timeline-metrics">
                              <span className={`http-pill${is2xx ? ' is-2xx' : isErr ? ' is-err' : ''}`}>
                                {d.response_code !== null
                                  ? is2xx
                                    ? `Thành công (${d.response_code})`
                                    : `Mã lỗi ${d.response_code}`
                                  : isPendingInit
                                    ? 'Đang gửi...'
                                    : 'Lỗi mạng'}
                              </span>
                              <span className="http-pill">{d.response_time_ms ?? 0} ms</span>
                              <span className="http-pill">Lần #{d.attempt_number}</span>
                            </div>
                          </div>

                          <div
                            style={{
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 8,
                              marginTop: 6,
                              flexWrap: 'wrap',
                            }}
                          >
                            <span
                              className="mono"
                              style={{
                                fontSize: '12px',
                                color: 'var(--ink-secondary)',
                                wordBreak: 'break-all',
                              }}
                            >
                              {d.url}
                            </span>
                            <span className="mono" style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                              {attemptDt.date} {attemptDt.time}
                            </span>
                          </div>

                          {(d.error_message || d.response_body) && (
                            <pre
                              className="code-block"
                              style={{ marginTop: 8, padding: '8px 10px', fontSize: '12px', maxHeight: 150 }}
                            >
                              {d.error_message ? `[${d.error_code || 'LỖI'}] ${d.error_message}\n` : ''}
                              {d.response_body || ''}
                            </pre>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Collapsible Raw Payload Viewer */}
              {tx.raw_data && (
                <details className="raw-details">
                  <summary>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      <FileCode2 size={14} aria-hidden="true" />
                      <span>Xem nội dung tin nhắn gốc</span>
                    </span>
                    <span className="mono" style={{ fontSize: '12px', color: 'var(--ink-muted)' }}>
                      {tx.raw_data.length.toLocaleString('vi-VN')} ký tự
                    </span>
                  </summary>
                  <div className="raw-details-body">
                    <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 6 }}>
                      <CopyButton
                        value={tx.raw_data}
                        label="tin nhắn gốc"
                        text="Sao chép"
                        size="sm"
                      />
                    </div>
                    <pre className="code-block" style={{ maxHeight: 240 }}>
                      {prettyRaw}
                    </pre>
                  </div>
                </details>
              )}
            </div>
          )}
        </div>

        <div className="dialog-foot">
          {tx && (
            <div style={{ marginRight: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
              {!confirmDelete ? (
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() => setConfirmDelete(true)}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  <span>Xoá giao dịch</span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    disabled={deleting}
                    onClick={() => void handleDelete()}
                  >
                    <Trash2 size={14} aria-hidden="true" />
                    <span>{deleting ? 'Đang xoá...' : 'Chắc chắn xoá?'}</span>
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={deleting}
                    onClick={() => setConfirmDelete(false)}
                  >
                    Huỷ
                  </button>
                </>
              )}
            </div>
          )}
          {tx && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  void unlockAudioEngine();
                  const prefs = loadVoicePrefs();
                  speakVietnamese(
                    buildTransactionTtsPrompt(tx, {
                      includeBank: prefs.includeBank,
                      includeOrder: prefs.includeOrder,
                    }),
                    {
                      rate: prefs.rate,
                      volume: prefs.volume,
                      voicePreset: prefs.voicePreset,
                      playChimeFirst: prefs.chimeEnabled,
                      interruptCurrent: true,
                    },
                  );
                }}
              >
                <Volume2 size={14} aria-hidden="true" />
                <span>Đọc số tiền</span>
              </button>
              {onPrintTransaction && (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => {
                    onClose();
                    onPrintTransaction(tx);
                  }}
                >
                  <Printer size={14} aria-hidden="true" />
                  <span>In Bill</span>
                </button>
              )}
            </div>
          )}
          <button type="button" className="btn" onClick={onClose}>
            Đóng
          </button>
        </div>
      </div>
    </dialog>
  );
}
