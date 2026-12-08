import { useState, useEffect } from 'react';
import { Link } from 'react-router-dom';
import { Package, Users, Clock, Eye, ArrowUpRight, ShieldCheck, AlertCircle, RefreshCw } from 'lucide-react';
import {
  ResponsiveContainer,
  LineChart,
  Line,
  PieChart,
  Pie,
  Cell,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend
} from 'recharts';
import adminService from '../../services/adminService';
import { readAdminPresence } from '../../services/publicStatistics';
import { useLiveStatistics } from '../../hooks/useLiveStatistics';
import StatCard from '../../components/common/StatCard';
import Badge from '../../components/common/Badge';
import { formatDateTime } from '../../utils';


export default function AdminDashboard() {
  const { data: presence, unavailable: presenceUnavailable } = useLiveStatistics(readAdminPresence);
  const [stats, setStats] = useState(null);
  const [monthlyData, setMonthlyData] = useState([]);
  const [recentLogs, setRecentLogs] = useState([]);
  const [claimsData, setClaimsData] = useState(null);
  const [errors, setErrors] = useState([]);
  const [reload, setReload] = useState(0);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setErrors([]);
    setStats(null); setMonthlyData([]); setRecentLogs([]); setClaimsData(null);
    const requests = [
      ['Tổng quan', () => adminService.getOverview(), setStats],
      ['Biểu đồ tháng', () => adminService.getMonthlyStats(), rows => setMonthlyData(rows.slice(-6))],
      ['Nhật ký', () => adminService.getAuditLogs(), rows => setRecentLogs(rows.slice(0,5))],
      ['Yêu cầu nhận lại', () => adminService.getClaimCounts(), setClaimsData],
    ];
    Promise.allSettled(requests.map(async ([name, read, save]) => {
      try { const value = await read(); if (active) save(value); }
      catch { if (active) setErrors(previous => [...previous, name]); }
    })).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [reload]);

  const totalClaimsCount = (claimsData || []).reduce((sum,c) => sum+c.value, 0);
  const returnedCount = (claimsData || []).filter(c => c.status === 'COMPLETED').reduce((sum,c) => sum+c.value,0);
  const rejectedCount = (claimsData || []).filter(c => ['REJECTED','CANCELLED'].includes(c.status)).reduce((sum,c) => sum+c.value,0);
  const pendingCount = totalClaimsCount - returnedCount - rejectedCount;
  const returnedPct = totalClaimsCount ? Math.round(returnedCount / totalClaimsCount * 100) : 0;
  const pendingPct = totalClaimsCount ? Math.round(pendingCount / totalClaimsCount * 100) : 0;
  const rejectedPct = totalClaimsCount ? Math.round(rejectedCount / totalClaimsCount * 100) : 0;
  const donutData = [
    { name: 'Đã hoàn trả', value: returnedCount, pct: returnedPct, color: '#26965C' },
    { name: 'Đang xử lý', value: pendingCount, pct: pendingPct, color: '#D8B26A' },
    { name: 'Từ chối', value: rejectedCount, pct: rejectedPct, color: '#8F1725' },
  ];

  if (loading) {
    return (
      <div className="space-y-6">
        <h1 className="page-title text-2xl font-serif text-[#1C2530]">Tổng quan hệ thống Quản trị</h1>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map(i => (
            <div key={i} className="h-28 surface animate-pulse" />
          ))}
        </div>
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
          <div className="lg:col-span-2 h-80 surface animate-pulse" />
          <div className="h-80 surface animate-pulse" />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <span className="label-micro text-[#AD222B]">Trung tâm Điều hành</span>
          <h1 className="page-title text-2xl sm:text-3xl text-[#1C2530] mt-0.5">Tổng quan hệ thống</h1>
          <p className="text-xs sm:text-sm text-[#5B6574]">Báo cáo hoạt động & chỉ số vận hành DNTU UniFind</p>
        </div>
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 px-3 py-1 bg-emerald-50 text-emerald-700 text-xs font-mono font-semibold rounded-full border border-emerald-200/80">
            <span className="w-2 h-2 rounded-full bg-emerald-500 animate-ping" />
            {errors.length ? 'Một số dữ liệu chưa tải được' : 'Dữ liệu đã tải'}
          </span>
        </div>
      </div>

      {errors.length > 0 && <div role="alert" className="surface p-4 text-sm text-red-700">Không tải được: {errors.join(', ')}. Số liệu chưa xác minh không hiển thị bằng 0. <button type="button" className="underline font-semibold" onClick={() => setReload(v => v+1)}>Thử lại</button></div>}
      {/* Top 4 Stat Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <StatCard
          title="Tổng bài đăng"
          value={stats?.totalItems ?? '—'}
          icon={Package}
          color="burgundy"
        />
        <StatCard
          title="Người dùng"
          value={stats?.totalUsers ?? '—'}
          icon={Users}
          color="green"
        />
        <StatCard
          title="Đang xử lý"
          value={claimsData ? pendingCount : '—'}
          icon={Clock}
          color="gold"
        />
        <StatCard
          title="Đã hoàn trả"
          value={stats?.returnedItems ?? '—'}
          icon={ShieldCheck}
          color="blue"
        />
      </div>

      <section className="surface p-4 sm:p-5 flex flex-wrap items-center gap-4" aria-label="Phiên online">
        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-emerald-50 text-emerald-700"><Users className="h-6 w-6" /></div>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-semibold text-ink">Đang online</p>
          <p className="text-xs text-ink-muted">Phiên trình duyệt hoạt động trong {presence?.windowSeconds ?? 90} giây gần nhất, bao gồm khách.</p>
          <p className="mt-1 text-xs text-ink-muted" role="status">{presenceUnavailable ? (presence ? 'Chưa cập nhật · dữ liệu gần nhất' : 'Không tải được dữ liệu') : presence ? 'Cập nhật mỗi 10 giây' : 'Đang tải…'}</p>
        </div>
        <p className="text-3xl font-bold tabular-nums text-ink">{presence ? new Intl.NumberFormat('vi-VN').format(presence.online) : '—'}</p>
      </section>

      {/* Grid 2 Biểu đồ (Recharts) */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Chart 1: Lượt bài đăng theo ngày / tháng */}
        <div className="lg:col-span-2 surface p-5 sm:p-6">
          <div className="flex items-center justify-between mb-4">
            <div>
              <span className="label-micro text-[#AD222B]">Biểu đồ phát sinh</span>
              <h3 className="font-serif font-semibold text-lg text-[#1C2530] mt-0.5">Lượt bài đăng gần đây</h3>
              <p className="text-xs text-[#5B6574]">Thống kê so sánh bài báo mất vs báo nhặt được</p>
            </div>
            <span className="text-xs font-mono font-medium text-[#5B6574] bg-[#FAF8F2] border border-[#E0E2E6] px-2.5 py-1 rounded-lg">6 tháng qua</span>
          </div>
          <div className="h-72">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={monthlyData} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#E6E1DA" />
                <XAxis dataKey="month" stroke="#7C746E" fontSize={12} />
                <YAxis stroke="#7C746E" fontSize={12} />
                <Tooltip
                  contentStyle={{ backgroundColor: '#FFF', borderRadius: '8px', border: '1px solid #E6E1DA' }}
                />
                <Legend wrapperStyle={{ fontSize: '12px', paddingTop: '10px' }} />
                <Line
                  type="monotone"
                  dataKey="lost"
                  name="Báo mất"
                  stroke="#8F1725"
                  strokeWidth={2.5}
                  dot={{ r: 4, fill: '#8F1725' }}
                  activeDot={{ r: 6 }}
                />
                <Line
                  type="monotone"
                  dataKey="found"
                  name="Báo nhặt được"
                  stroke="#D8B26A"
                  strokeWidth={2.5}
                  dot={{ r: 4, fill: '#D8B26A' }}
                  activeDot={{ r: 6 }}
                />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </div>

        {/* Chart 2: Tỷ lệ xử lý Donut PieChart */}
        <div className="surface p-5 sm:p-6 flex flex-col justify-between">
          <div className="flex items-center justify-between mb-2">
            <div>
              <span className="label-micro text-[#AD222B]">Chỉ số hoàn tất</span>
              <h3 className="font-serif font-semibold text-lg text-[#1C2530] mt-0.5">Tỷ lệ xử lý</h3>
            </div>
            <span className="text-xs font-mono font-semibold text-[#AD222B] bg-red-50 border border-red-200/80 px-2.5 py-1 rounded-lg">
              {claimsData && totalClaimsCount ? returnedPct + '%' : '—'}
            </span>
          </div>

          <div className="relative h-56 flex items-center justify-center">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie
                  data={donutData}
                  cx="50%"
                  cy="50%"
                  innerRadius={60}
                  outerRadius={82}
                  paddingAngle={4}
                  dataKey="value"
                >
                  {donutData.map((entry, index) => (
                    <Cell key={`cell-${index}`} fill={entry.color} />
                  ))}
                </Pie>
                <Tooltip formatter={(val) => [val, 'Số yêu cầu']} />
              </PieChart>
            </ResponsiveContainer>
            <div className="absolute inset-0 flex flex-col items-center justify-center pointer-events-none">
              <span className="text-3xl font-serif font-bold text-[#1C2530]">{claimsData && totalClaimsCount ? returnedPct + '%' : '—'}</span>
              <span className="text-xs text-[#5B6574] font-mono">Thành công</span>
            </div>
          </div>

          <div className="grid grid-cols-3 gap-2 pt-3 border-t border-[#E0E2E6] text-center">
            {donutData.map(d => (
              <div key={d.name}>
                <div className="flex items-center justify-center gap-1">
                  <span className="w-2 h-2 rounded-full" style={{ backgroundColor: d.color }} />
                  <span className="text-xs font-medium text-[#5B6574]">{d.name}</span>
                </div>
                <p className="text-sm font-mono font-bold text-[#1C2530] mt-0.5">{claimsData && totalClaimsCount ? d.pct + '%' : '—'}</p>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Recent Audit Activity Table */}
      <div className="surface overflow-hidden">
        <div className="px-6 py-4 border-b border-[#E0E2E6] flex items-center justify-between">
          <div>
            <h3 className="font-serif font-semibold text-lg text-[#1C2530]">Nhật ký hoạt động mới nhất</h3>
            <p className="text-xs text-[#5B6574]">Các thao tác gần đây của người dùng & quản trị viên</p>
          </div>
          <Link
            to="/admin/audit-logs"
            className="text-xs font-mono font-bold text-[#AD222B] hover:text-[#8A1A22] flex items-center gap-1"
          >
            Xem tất cả <ArrowUpRight className="w-3.5 h-3.5" />
          </Link>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs text-[#5B6574]">
            <thead className="bg-[#FAF8F2] border-b border-[#E0E2E6] text-[#5B6574] uppercase font-mono font-semibold">
              <tr>
                <th className="px-6 py-3">Thời gian</th>
                <th className="px-6 py-3">Người thực hiện</th>
                <th className="px-6 py-3">Hành động</th>
                <th className="px-6 py-3">Đối tượng</th>
                <th className="px-6 py-3">Mô tả</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E0E2E6]">
              {recentLogs.length > 0 ? (
                recentLogs.map((log) => {
                  let badgeVariant = 'default';
                  if (log.action === 'CREATE') badgeVariant = 'success';
                  if (log.action === 'UPDATE') badgeVariant = 'info';
                  if (log.action === 'DELETE') badgeVariant = 'danger';
                  if (log.action === 'APPROVE') badgeVariant = 'success';
                  if (log.action === 'REJECT') badgeVariant = 'warning';
                  if (log.action === 'HANDOVER') badgeVariant = 'burgundy';

                  return (
                    <tr key={log.id} className="hover:bg-[#FAF8F2]/60 transition-colors">
                      <td className="px-6 py-3.5 font-mono text-[#8C95A3] whitespace-nowrap">
                        {formatDateTime(log.createdAt)}
                      </td>
                      <td className="px-6 py-3.5 font-medium text-[#1C2530] whitespace-nowrap">
                        {log.userName}
                      </td>
                      <td className="px-6 py-3.5 whitespace-nowrap">
                        <Badge variant={badgeVariant}>{log.action}</Badge>
                      </td>
                      <td className="px-6 py-3.5 font-mono text-[#8C95A3] whitespace-nowrap">
                        {log.entity} ({log.entityId})
                      </td>
                      <td className="px-6 py-3.5 text-[#1C2530] max-w-xs truncate">
                        {log.description}
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={5} className="px-6 py-8 text-center text-[#8C95A3]">
                    {errors.includes('Nhật ký') ? 'Không tải được nhật ký.' : 'Chưa có nhật ký hoạt động nào.'}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
