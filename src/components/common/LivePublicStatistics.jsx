import { useEffect, useState } from 'react';
import { Users, FileText } from 'lucide-react';
import { readPublicStatistics, STATISTICS_INTERVAL } from '../../services/publicStatistics';

const numberFormat = new Intl.NumberFormat('vi-VN');

export default function LivePublicStatistics() {
  const [data, setData] = useState(null);
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    let disposed = false;
    let controller = null;
    let timer;
    let nextAllowed = 0;
    const schedule = (ms) => {
      clearTimeout(timer);
      if (!disposed && document.visibilityState === 'visible') timer = setTimeout(refresh, ms);
    };
    async function refresh() {
      if (disposed || document.visibilityState !== 'visible' || controller) return;
      if (!navigator.onLine) { setUnavailable(true); return; }
      if (Date.now() < nextAllowed) { schedule(nextAllowed - Date.now()); return; }
      const current = new AbortController();
      controller = current;
      const timeout = setTimeout(() => current.abort(), 8000);
      const started = Date.now();
      try {
        const result = await readPublicStatistics(current.signal);
        if (!disposed) {
          setData(result);
          setUnavailable(false);
        }
        nextAllowed = started + STATISTICS_INTERVAL;
      } catch (error) {
        if (!disposed) setUnavailable(true);
        nextAllowed = Date.now() + (error.status === 429 ? 60_000 : STATISTICS_INTERVAL);
      } finally {
        clearTimeout(timeout);
        controller = null;
        schedule(Math.max(0, nextAllowed - Date.now()));
      }
    }
    const resume = () => {
      if (document.visibilityState === 'visible') refresh();
      else clearTimeout(timer);
    };
    const offline = () => setUnavailable(true);
    schedule(0);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('online', resume);
    window.addEventListener('offline', offline);
    return () => {
      disposed = true;
      clearTimeout(timer);
      controller?.abort();
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('online', resume);
      window.removeEventListener('offline', offline);
    };
  }, []);

  return (
    <section className="border-y border-hairline bg-white py-4 sm:py-5" aria-label="Thống kê UniFind">
      <div className="page-container">
        <div className="grid grid-cols-2 gap-2.5 sm:gap-5">
          {[
            { Icon: Users, value: data?.online, label: 'Đang online', online: true },
            { Icon: FileText, value: data?.posts, label: 'Tổng bài đăng', online: false },
          ].map(({ Icon, value, label, online }) => (
            <div key={label} className="flex min-w-0 items-center gap-2 rounded-xl border border-hairline bg-white px-2.5 py-3 sm:gap-4 sm:px-5">
              <div className={'relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg sm:h-11 sm:w-11 ' + (online ? 'bg-emerald-50 text-emerald-700' : 'bg-accent-tint text-accent')}>
                <Icon className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <p className="break-all text-lg font-bold leading-tight tabular-nums text-ink sm:text-2xl">{value == null ? '—' : numberFormat.format(value)}</p>
                <p className="text-xs leading-snug text-ink-muted sm:text-sm">{label}</p>
              </div>
            </div>
          ))}
        </div>
        <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] leading-snug text-ink-muted">
          <span title="Số phiên trình duyệt có hoạt động gần đây, không phải số tài khoản đăng ký.">Online: phiên hoạt động trong {data?.windowSeconds ?? 90} giây gần nhất</span>
          <span role="status">{unavailable ? (data ? 'Chưa cập nhật · dữ liệu gần nhất' : 'Không tải được thống kê') : data ? 'Cập nhật mỗi 10 giây' : 'Đang tải thống kê…'}</span>
        </div>
      </div>
    </section>
  );
}
