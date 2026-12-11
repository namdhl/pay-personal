import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ArrowLeft, Bug, Mail, RefreshCw, Search } from 'lucide-react';
import { DEFAULT_AUTHORIZED_EMAIL_SENDERS } from '../../shared/banks';
import { mailPreview, type StoredMail } from '../../shared/mail';
import type { InboundEventRecord } from '../../shared/types';
import { api } from '../api';
import { CopyButton, CopyChip } from '../components/Toast';
import { openBugReport } from '../error-tracker';
import { formatShortDateTime, isTrustedGoogleConfirmUrl, StatusBadge } from './DashboardView';

function matchesQuery(ev: InboundEventRecord, query: string): boolean {
  if (!query) return true;
  const haystack = [ev.sender, ev.recipient, ev.subject, ev.preview, ev.error_message]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(query);
}

export function MailboxView({
  refreshTrigger = 0,
  selectedId,
  onSelectMail,
  onInspectTransaction,
  onNavigate,
}: {
  refreshTrigger?: number;
  selectedId: number | null;
  onSelectMail: (id: number | null) => void;
  onInspectTransaction: (id: number) => void;
  onNavigate: (tab: string) => void;
}) {
  const [events, setEvents] = useState<InboundEventRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [category, setCategory] = useState('bank');
  const [status, setStatus] = useState('');
  const [detail, setDetail] = useState<InboundEventRecord | null>(null);
  const [mail, setMail] = useState<StoredMail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const loadMailbox = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listInboundEvents({ channel: 'email', view: 'summary', limit: 100 });
      setEvents(res.data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Không tải được hộp thư');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadMailbox();
  }, [loadMailbox, refreshTrigger]);

  useEffect(() => {
    if (selectedId === null) {
      setDetail(null);
      setMail(null);
      setDetailError(null);
      setDetailLoading(false);
      return;
    }
    let cancelled = false;
    setDetailLoading(true);
    setDetailError(null);
    void api
      .getInboundEvent(selectedId)
      .then((res) => {
        if (cancelled) return;
        setDetail(res.data);
        setMail(res.mail);
      })
      .catch((err) => {
        if (cancelled) return;
        setDetail(null);
        setMail(null);
        setDetailError(err instanceof Error ? err.message : 'Không đọc được thư này');
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  const normalizedQuery = query.trim().toLowerCase();
  const visible = useMemo(
    () => events.filter((ev) => {
      const sender = (ev.sender?.match(/<([^>]+)>/)?.[1] || ev.sender || '').trim().toLowerCase();
      const bankMail = !!ev.transaction_id || ev.status === 'processed' || ev.status === 'duplicate'
        || DEFAULT_AUTHORIZED_EMAIL_SENDERS.includes(sender);
      return (category === 'all' || (category === 'bank') === bankMail)
        && (!status || ev.status === status) && matchesQuery(ev, normalizedQuery);
    }),
    [events, category, status, normalizedQuery],
  );

  const bodyText = mail?.text?.trim() || detail?.preview?.trim() || '';
  const subject = mail?.subject || detail?.subject || '(Không có tiêu đề)';
  const from = mail?.from || detail?.sender || '—';
  const to = mail?.to || detail?.recipient || '—';
  const received = detail ? formatShortDateTime(detail.received_at) : null;
  const legacyPreviewOnly = Boolean(detail && !mail && !detail.has_body);

  return (
    <div>
      <header className="page-header">
        <div>
          <h1>Hộp thư đến</h1>
          <p>Đọc email ngân hàng và thư chuyển tiếp đã gửi vào cổng, kể cả thư bị chặn hoặc bỏ qua.</p>
        </div>
        <div className="header-actions">
          <button type="button" className="btn" onClick={() => onNavigate('inbound')}>
            <Mail size={15} aria-hidden="true" />
            <span>Cách chuyển tiếp Gmail</span>
          </button>
        </div>
      </header>

      <section className="panel mail-panel" aria-label="Hộp thư email gửi vào">
        <div className="mail-toolbar">
          <label className="mail-search">
            <Search size={15} aria-hidden="true" />
            <input
              className="input"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Tìm người gửi, tiêu đề, đoạn xem trước"
              aria-label="Tìm trong hộp thư"
            />
          </label>
          <select className="select" aria-label="Loại thư" value={category} onChange={(e) => setCategory(e.target.value)}>
            <option value="bank">Thư ngân hàng</option>
            <option value="other">Thư khác</option>
            <option value="all">Tất cả thư</option>
          </select>
          <select
            className="select"
            aria-label="Lọc trạng thái thư"
            value={status}
            onChange={(e) => setStatus(e.target.value)}
          >
            <option value="">Mọi trạng thái</option>
            <option value="processed">Đã ghi sổ</option>
            <option value="duplicate">Trùng lặp</option>
            <option value="forward_confirmation">Duyệt Gmail</option>
            <option value="rejected_spoof">Thư lạ bị chặn</option>
            <option value="skipped">Đã bỏ qua (không ghi sổ)</option>
          </select>
          <button type="button" className="btn btn-sm" onClick={() => void loadMailbox()} disabled={loading}>
            <RefreshCw size={13} className={loading ? 'spin-icon' : ''} aria-hidden="true" />
            <span>Làm mới</span>
          </button>
          <span className="mail-count">{loading ? 'Đang tải' : `${visible.length} thư`}</span>
        </div>

        {loading && !events.length ? (
          <div className="mail-loading" aria-busy="true" aria-live="polite">
            <div className="skeleton" style={{ height: 64 }} />
            <div className="skeleton" style={{ height: 64 }} />
            <div className="skeleton" style={{ height: 64 }} />
            <div className="skeleton" style={{ height: 64 }} />
          </div>
        ) : error ? (
          <div className="empty-state">
            <div className="empty-state-icon" aria-hidden="true">
              <Mail size={20} />
            </div>
            <h3>Không tải được hộp thư</h3>
            <p>{error}</p>
            <button type="button" className="btn" onClick={() => void loadMailbox()}>
              Thử lại
            </button>
          </div>
        ) : !events.length ? (
          <div className="empty-state">
            <div className="empty-state-icon" aria-hidden="true">
              <Mail size={20} />
            </div>
            <h3>Chưa có email nào gửi vào</h3>
            <p>
              Khi ngân hàng hoặc Gmail gửi thư vào hệ thống, hoặc bạn tải file thư mẫu lên, nội dung thư sẽ hiện ở đây để đọc lại.
            </p>
            <button type="button" className="btn btn-primary" onClick={() => onNavigate('inbound')}>
              Mở hướng dẫn nhận email
            </button>
          </div>
        ) : (
          <div className={`mail-shell${selectedId !== null ? ' is-reading' : ''}`}>
            <div className="mail-list" role="list" aria-label="Danh sách thư">
              {visible.length === 0 ? (
                <div className="empty-state" style={{ padding: '28px 16px' }}>
                  <h3>Không có thư khớp bộ lọc</h3>
                  <p>Thử từ khoá khác hoặc chọn Tất cả thư.</p>
                </div>
              ) : (
                visible.map((ev) => {
                  const dt = formatShortDateTime(ev.received_at);
                  const active = ev.id === selectedId;
                  return (
                    <button
                      key={ev.id}
                      type="button"
                      className={`mail-item${active ? ' is-active' : ''}`}
                      aria-current={active ? 'true' : undefined}
                      onClick={() => onSelectMail(ev.id)}
                    >
                      <div className="mail-item-top">
                        <strong>{ev.sender || 'Người gửi không rõ'}</strong>
                        <time dateTime={ev.received_at}>
                          {dt.date} {dt.time}
                        </time>
                      </div>
                      <div className="mail-item-subject">{ev.subject || mailPreview(ev)}</div>
                      <div className="mail-item-snippet">{mailPreview(ev)}</div>
                      <div className="mail-item-meta">
                        <StatusBadge status={ev.status} pendingLabel="Đang xử lý" />
                        {ev.transaction_id ? <span className="badge badge-success mono">GD #{ev.transaction_id}</span> : null}
                      </div>
                    </button>
                  );
                })
              )}
            </div>

            <article className="mail-reader" aria-live="polite">
              {selectedId === null ? (
                <div className="empty-state">
                  <div className="empty-state-icon" aria-hidden="true">
                    <Mail size={20} />
                  </div>
                  <h3>Chọn một thư để đọc</h3>
                  <p>Nội dung gốc của email gửi vào sẽ mở ở khung này.</p>
                </div>
              ) : detailLoading && !detail ? (
                <div className="mail-loading" aria-busy="true">
                  <div className="skeleton" style={{ height: 28, width: '70%' }} />
                  <div className="skeleton" style={{ height: 16, width: '46%' }} />
                  <div className="skeleton" style={{ height: 180 }} />
                </div>
              ) : detailError ? (
                <div className="empty-state">
                  <h3>Không đọc được thư</h3>
                  <p>{detailError}</p>
                  <button type="button" className="btn" onClick={() => onSelectMail(null)}>
                    Quay lại danh sách
                  </button>
                </div>
              ) : detail ? (
                <>
                  <div className="mail-reader-head">
                    <button type="button" className="btn btn-sm mail-back" onClick={() => onSelectMail(null)}>
                      <ArrowLeft size={14} aria-hidden="true" />
                      <span>Danh sách thư</span>
                    </button>
                    <h2>{subject}</h2>
                    <div className="mail-reader-people">
                      <div>
                        <span>Từ</span>
                        <strong>{from}</strong>
                      </div>
                      <div>
                        <span>Đến</span>
                        <strong>{to}</strong>
                      </div>
                      <div>
                        <span>Nhận lúc</span>
                        <strong>
                          {received ? `${received.date} ${received.time}` : '—'}
                        </strong>
                      </div>
                    </div>
                    <div className="mail-item-meta">
                      <StatusBadge status={detail.status} pendingLabel="Đang xử lý" />
                      {detail.transaction_id ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => onInspectTransaction(detail.transaction_id as number)}
                        >
                          Xem giao dịch #{detail.transaction_id}
                        </button>
                      ) : detail.status !== 'forward_confirmation' && detail.status !== 'duplicate' ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            openBugReport({
                              category: 'parser_mismatch',
                              title: `Không tách được email ngân hàng từ ${from}`,
                              sourceChannel: 'email',
                              sender: from,
                              sampleText: `Subject: ${subject}\n\n${bodyText}`,
                              parsedSummary: detail.error_message || `status=${detail.status}`,
                            })
                          }
                        >
                          <Bug size={13} aria-hidden="true" />
                          <span>Báo mẫu tin lỗi</span>
                        </button>
                      ) : null}
                    </div>
                    {detail.error_message ? <p className="mail-error">{detail.error_message}</p> : null}
                    {mail?.confirmation_code || mail?.requested_by ? (
                      <div className="notice notice-warning mail-confirm">
                        <div>
                          Cần xác nhận chuyển tiếp Gmail
                          {mail.requested_by ? ` từ ${mail.requested_by}` : ''}.
                        </div>
                        {mail.confirmation_code ? (
                          <div className="mail-confirm-row">
                            <span>Mã xác nhận</span>
                            <CopyChip value={mail.confirmation_code} label="mã xác nhận Gmail" />
                          </div>
                        ) : null}
                        {isTrustedGoogleConfirmUrl(mail.confirmation_link || undefined) ? (
                          <a href={mail.confirmation_link || undefined} target="_blank" rel="noopener noreferrer">
                            Mở liên kết xác nhận Google
                          </a>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  <div className="mail-reader-body">
                    {legacyPreviewOnly ? (
                      <p className="mail-note">Thư này được lưu trước khi có hộp thư, chỉ còn đoạn xem trước.</p>
                    ) : null}
                    {bodyText ? (
                      <pre className="mail-body">{bodyText}</pre>
                    ) : (
                      <p className="mail-note">Thư không có nội dung văn bản.</p>
                    )}
                    {mail?.text_truncated ? (
                      <p className="mail-note">Nội dung dài đã được cắt bớt khi lưu để vừa cơ sở dữ liệu.</p>
                    ) : null}
                  </div>
                  {bodyText ? (
                    <div className="mail-reader-foot">
                      <CopyButton value={bodyText} label="nội dung thư" text="Chép nội dung" size="sm" />
                    </div>
                  ) : null}
                </>
              ) : null}
            </article>
          </div>
        )}
      </section>
    </div>
  );
}
