import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, RefreshCw, Server, ShieldCheck } from 'lucide-react';
import PageHeader from '../../components/common/PageHeader';
import Button from '../../components/common/Button';
import serverStatusService from '../../services/serverStatusService';

const time = value => value ? new Date(value).toLocaleString('vi-VN') : 'Chưa có dữ liệu';
function Status({ value = 'Unknown' }) {
  const color = ['Online', 'Connected'].includes(value) ? 'bg-green-50 text-green-800 border-green-200'
    : ['Error', 'Offline', 'Disconnected'].includes(value) ? 'bg-red-50 text-red-800 border-red-200'
      : 'bg-cream-100 text-warm-gray-700 border-cream-300';
  return <span className={`inline-flex rounded-full border px-3 py-1 text-sm font-semibold ${color}`}>{value}</span>;
}
function Row({ label, children }) {
  return <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-cream-200 py-3 last:border-0"><dt className="text-sm text-warm-gray-600">{label}</dt><dd className="max-w-full break-words text-sm text-text-dark">{children ?? 'Unknown'}</dd></div>;
}
function BackendCard({ title, data, secondary }) {
  return <section className="rounded-card border border-cream-300 bg-white p-5 shadow-card sm:p-6">
    <div className="mb-3 flex flex-wrap items-center justify-between gap-3"><h2 className="flex items-center gap-2 text-lg font-semibold text-text-dark"><Server className="h-5 w-5 text-burgundy-700" aria-hidden="true" />{title}</h2><Status value={data?.state} /></div>
    <dl>
      <Row label="Cơ sở dữ liệu"><Status value={data?.db} /></Row>
      {secondary && <><Row label="Tunnel"><Status value={data?.tunnel} /></Row><Row label="Đã đăng ký">{data?.registered == null ? 'Unknown' : data.registered ? 'Có' : 'Không'}</Row><Row label="Lease hết hạn">{time(data?.lease_expires_at)}</Row></>}
      <Row label="Probe RTT">{data?.latency_ms == null ? 'Unknown' : `${data.latency_ms} ms`}</Row>
      <Row label="Lần đo gần nhất">{time(data?.last_checked_at)}</Row>
      <Row label="Lý do">{data?.reason}</Row><Row label="Build">{data?.build}</Row>
    </dl>
  </section>;
}

export default function AdminServerStatus() {
  const [snapshot, setSnapshot] = useState(null);
  const [error, setError] = useState(null);
  const [busy, setBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const request = useRef(null);
  const refresh = useCallback(async () => {
    if (request.current) return request.current;
    setBusy(true);
    const task = serverStatusService.getStatus().then(data => {
      setSnapshot(data);
      setError(null);
    }).catch(err => {
      setError(err.status === 403 ? 'Bạn không có quyền system.configure để xem trạng thái máy chủ.'
        : err.status === 401 ? 'Phiên đăng nhập không còn hợp lệ. Vui lòng xác minh lại.'
          : 'Giám sát tạm thời không khả dụng. Không thể suy ra máy chủ đang ngủ hay đã dừng. Hệ thống sẽ tự thử lại.');
      return false;
    }).finally(() => { request.current = null; setBusy(false); });
    request.current = task;
    return task;
  }, []);

  useEffect(() => {
    let stopped = false;
    let timer;
    let failures = 0;
    const poll = async () => {
      if (document.visibilityState !== 'hidden') {
        const result = await refresh();
        failures = result === false ? failures + 1 : 0;
      }
      if (!stopped) timer = setTimeout(poll, Math.min(60000, 10000 * 2 ** Math.min(failures, 3)));
    };
    const reconnect = () => { if (document.visibilityState !== 'hidden') refresh(); };
    poll();
    const clock = setInterval(() => setNow(Date.now()), 1000);
    window.addEventListener('online', reconnect);
    window.addEventListener('focus', reconnect);
    document.addEventListener('visibilitychange', reconnect);
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearInterval(clock);
      window.removeEventListener('online', reconnect);
      window.removeEventListener('focus', reconnect);
      document.removeEventListener('visibilitychange', reconnect);
    };
  }, [refresh]);

  const age = snapshot ? Math.max(0, Math.floor((now - Date.parse(snapshot.observed_at)) / 1000)) : null;
  const stale = Boolean(error) || age > 30;
  const workerMode = snapshot?.topology === 'worker-d1';
  return <div className="space-y-6">
    <PageHeader title="Trạng thái máy chủ" subtitle="Giám sát chỉ đọc từ gateway — không thay đổi cấu hình hoặc chuyển backend thủ công." />
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-sm text-warm-gray-700">{workerMode ? <>Hạ tầng: <strong>Cloudflare Workers và D1</strong></> : <>Môi trường: <strong>{snapshot?.environment || 'Unknown'}</strong></>} · Tự kiểm tra khi kết nối phục hồi</p>
      <div className="flex flex-wrap gap-2"><Button type="button" variant="outline" icon={RefreshCw} disabled={busy} onClick={refresh}>Làm mới</Button><Button type="button" icon={Activity} loading={busy} loadingText="Đang kiểm tra" onClick={refresh}>Kiểm tra kết nối</Button></div>
    </div>
    {error && <div role="alert" className="rounded-card border border-red-200 bg-red-50 p-4 text-sm text-red-800">{error}</div>}
    {workerMode ? <section className="rounded-card border border-cream-300 bg-white p-5 shadow-card sm:p-6" aria-busy={busy}>
      <h2 className="flex items-center gap-2 text-lg font-semibold"><ShieldCheck className="h-5 w-5 text-burgundy-700" aria-hidden="true" />Kết nối Worker và cơ sở dữ liệu</h2>
      <p role="status" className="mt-2 text-sm text-warm-gray-700">{stale ? 'Dữ liệu cũ — không xác nhận trạng thái hiện tại.' : 'Kết quả truy vấn D1 từ Worker.'}</p>
      <dl><Row label="Cơ sở dữ liệu"><Status value={stale ? 'Unknown' : snapshot.database.state} /></Row>
        <Row label="Thời gian truy vấn">{snapshot.latency_ms} ms</Row><Row label="Lần đo gần nhất">{time(snapshot.observed_at)}</Row></dl>
      <p className="mt-3 text-sm text-warm-gray-600">Số đo này không xác nhận trạng thái Firebase, Gemini hoặc hạn mức Cloudflare.</p>
    </section> : <>
    <section className="rounded-card border border-cream-300 bg-white p-5 shadow-card sm:p-6" aria-busy={busy}>
      <h2 className="flex items-center gap-2 text-lg font-semibold"><ShieldCheck className="h-5 w-5 text-burgundy-700" aria-hidden="true" />Định tuyến & độ mới dữ liệu</h2>
      <p role="status" className="mt-2 text-sm text-warm-gray-700">{!snapshot ? 'Chưa có số đo xác thực.' : stale ? 'Dữ liệu cũ — không xác nhận trạng thái hiện tại.' : 'Số đo gần nhất từ gateway.'}</p>
      <dl><Row label="Backend phục vụ (số đo)">{snapshot?.selected}</Row><Row label="Thời điểm quan sát">{time(snapshot?.observed_at)}</Row><Row label="Tuổi số đo">{age == null ? 'Unknown' : `${age} giây`}</Row><Row label="Chuyển trạng thái gần nhất">{snapshot?.last_transition ? `${snapshot.last_transition.from} → ${snapshot.last_transition.to} · ${time(snapshot.last_transition.at)}` : 'Chưa ghi nhận'}</Row><Row label="Lý do chuyển">{snapshot?.last_transition?.reason}</Row><Row label="Database chung"><Status value={snapshot?.database.state} /></Row><Row label="Cùng nguồn dữ liệu">{snapshot?.database.same_source == null ? 'Unknown' : snapshot.database.same_source ? 'Có' : 'Không'}</Row><Row label="Control"><Status value={snapshot?.control.state} /></Row></dl>
    </section>
    <div className="grid grid-cols-1 gap-6 xl:grid-cols-2"><BackendCard title="Render · Primary" data={snapshot?.primary} /><BackendCard title="Docker · Secondary" data={snapshot?.secondary} secondary /></div>
    <p className="text-sm text-warm-gray-600">Online / Error / Unknown là kết quả đo, không phải cam kết luôn sẵn sàng. Timeout không chứng minh origin đang ngủ; không hiển thị địa chỉ origin hoặc thông tin bí mật.</p>
    </>}
  </div>;
}
