import { Users, FileText, ShieldCheck, Percent } from 'lucide-react';
import { readPublicStatistics } from '../../services/publicStatistics';
import { useLiveStatistics } from '../../hooks/useLiveStatistics';

const numberFormat = new Intl.NumberFormat('vi-VN');
const percentFormat = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 1 });

export default function LivePublicStatistics() {
  const { data, unavailable } = useLiveStatistics(readPublicStatistics);
  return (
    <section className="border-y border-hairline bg-white py-4 sm:py-5" aria-label="Thống kê UniFind">
      <div className="page-container">
        <div className="grid grid-cols-2 gap-x-3 gap-y-5 lg:grid-cols-4 lg:gap-8">
          {[
            { Icon: Users, value: data?.members, label: 'Thành viên cộng đồng' },
            { Icon: FileText, value: data?.posts, label: 'Tổng bài đăng' },
            { Icon: ShieldCheck, value: data?.returned, label: 'Đã hoàn trả' },
            { Icon: Percent, value: data?.rate, label: 'Tỷ lệ hoàn trả', percent: true },
          ].map(({ Icon, value, label, percent }) => (
            <div key={label} className="flex min-w-0 items-center gap-2 sm:gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-accent-tint text-accent">
                <Icon className="h-5 w-5" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <p className="break-all text-xl font-bold leading-tight tabular-nums text-ink sm:text-2xl">{value == null ? '—' : percent ? percentFormat.format(value) + '%' : numberFormat.format(value)}</p>
                <p className="text-xs leading-snug text-ink-muted sm:text-sm">{label}</p>
              </div>
            </div>
          ))}
        </div>
        <p className="mt-3 text-right text-[11px] text-ink-muted" role="status">{unavailable ? (data ? 'Chưa cập nhật · dữ liệu gần nhất' : 'Không tải được thống kê') : data ? 'Cập nhật mỗi 10 giây' : 'Đang tải thống kê…'}</p>
      </div>
    </section>
  );
}
