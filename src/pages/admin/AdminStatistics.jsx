import { useState, useEffect } from 'react';
import {
  ResponsiveContainer,
  BarChart,
  Bar,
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
import { BarChart3, PieChart as PieChartIcon, TrendingUp, MapPin, Tag } from 'lucide-react';
import LoadingSkeleton from '../../components/common/LoadingSkeleton';

const DNTU_PALETTE = ['#8F1725', '#D8B26A', '#26965C', '#527BA8', '#7C746E', '#A84350', '#E5C88F', '#46B379'];

export default function AdminStatistics() {
  const [monthlyData, setMonthlyData] = useState([]);
  const [postTypeData, setPostTypeData] = useState([]);
  const [categoryData, setCategoryData] = useState([]);
  const [locationData, setLocationData] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    const load = async () => {
      setLoading(true);
      setLoadError('');
      try {
        // Read-only aggregate statistics and content, never staff claim records.
        const [monthly, items, stats] = await Promise.all([
          adminService.getMonthlyStats(),
          adminService.getAllItems(),
          adminService.getStats(),
        ]);

        setMonthlyData(Array.isArray(monthly) ? monthly : []);
        setPostTypeData([
          { name: 'Báo mất', value: stats.lostItems, color: '#8F1725' },
          { name: 'Báo nhặt được', value: stats.foundItems, color: '#D8B26A' },
        ].filter(entry => entry.value > 0));

        // 2. Category distribution
        const catMap = {};
        (items || []).forEach(i => {
          const catName = i.category?.name || i.category || 'Khác';
          catMap[catName] = (catMap[catName] || 0) + 1;
        });
        const catSorted = Object.entries(catMap)
          .map(([name, value]) => ({ name, value }))
          .sort((a, b) => b.value - a.value)
          .slice(0, 7);

        setCategoryData(catSorted);

        // 3. Location distribution
        const locMap = {};
        (items || []).forEach(i => {
          const locName = i.location?.name || i.location || 'Khác';
          locMap[locName] = (locMap[locName] || 0) + 1;
        });
        const locSorted = Object.entries(locMap)
          .map(([name, value]) => ({ name, value }))
          .sort((a, b) => b.value - a.value)
          .slice(0, 6);

        setLocationData(locSorted);

      } catch (err) {
        console.error(err);
        setLoadError(err.message || 'Không thể tải số liệu thống kê.');
      } finally {
        setLoading(false);
      }
    };
    load();
  }, [reloadKey]);

  if (loading) {
    return (
      <div className="space-y-6">
        <h1 className="text-2xl font-bold text-text-dark">Báo cáo Thống kê Chuyên sâu</h1>
        <LoadingSkeleton type="statistics" count={4} />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-text-dark flex items-center gap-2">
          <BarChart3 className="w-6 h-6 text-burgundy-800" />
          Báo cáo & Thống kê Chuyên sâu
        </h1>
        <p className="text-sm text-warm-gray-500">
          Phân tích dữ liệu thất lạc, xu hướng theo tháng, phân bố danh mục và điểm nóng vị trí DNTU
        </p>
      </div>

      {loadError && (
        <div role="alert" className="flex flex-col gap-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800 sm:flex-row sm:items-center sm:justify-between">
          <span>{loadError}</span>
          <button type="button" onClick={() => setReloadKey(value => value + 1)} className="min-h-10 rounded-lg border border-red-300 bg-white px-3 font-semibold hover:bg-red-100">Thử lại</button>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* 1. Monthly Trends Bar Chart */}
        <div className="card p-5 flex flex-col justify-between">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h3 className="font-semibold text-text-dark flex items-center gap-2">
                <TrendingUp className="w-4 h-4 text-burgundy-800" />
                1. Bài đăng Báo mất & Nhặt được theo tháng
              </h3>
              <p className="text-xs text-warm-gray-500">So sánh số lượng tin báo mất vs tin nhặt được</p>
            </div>
          </div>
          <div className="h-72">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={monthlyData} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#E6E1DA" />
                <XAxis dataKey="month" stroke="#7C746E" fontSize={12} />
                <YAxis stroke="#7C746E" fontSize={12} />
                <Tooltip contentStyle={{ backgroundColor: '#FFF', borderRadius: '8px', border: '1px solid #E6E1DA' }} />
                <Legend wrapperStyle={{ fontSize: '12px' }} />
                <Bar dataKey="lost" name="Báo mất đồ" fill="#8F1725" radius={[4, 4, 0, 0]} />
                <Bar dataKey="found" name="Báo nhặt được" fill="#D8B26A" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        {/* 2. Aggregate post type distribution */}
        <div className="card p-5 flex flex-col justify-between">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h3 className="font-semibold text-text-dark flex items-center gap-2">
                <PieChartIcon className="w-4 h-4 text-emerald-700" />
                2. Phân bố Loại bài đăng
              </h3>
              <p className="text-xs text-warm-gray-500">Tỷ lệ bài báo mất và bài báo nhặt được</p>
            </div>
          </div>
          <div className="h-72 flex items-center justify-center">
            <ResponsiveContainer width="100%" height="100%">
              <PieChart>
                <Pie
                  data={postTypeData}
                  cx="50%"
                  cy="50%"
                  innerRadius={65}
                  outerRadius={95}
                  paddingAngle={4}
                  dataKey="value"
                  label={({ name, percent }) => `${name} (${(percent * 100).toFixed(0)}%)`}
                  labelLine={false}
                >
                  {postTypeData.map((entry, index) => (
                    <Cell key={`cell-${index}`} fill={entry.color || DNTU_PALETTE[index % DNTU_PALETTE.length]} />
                  ))}
                </Pie>
                <Tooltip formatter={(value) => [`${value} bài đăng`, 'Số lượng']} />
              </PieChart>
            </ResponsiveContainer>
          </div>
        </div>

        {/* 3. Category Distribution Bar Chart */}
        <div className="card p-5 flex flex-col justify-between">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h3 className="font-semibold text-text-dark flex items-center gap-2">
                <Tag className="w-4 h-4 text-amber-700" />
                3. Thống kê theo Loại vật phẩm thất lạc
              </h3>
              <p className="text-xs text-warm-gray-500">Top các đồ dùng hay bị rơi/quên nhất</p>
            </div>
          </div>
          <div className="h-72">
            {categoryData.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={categoryData} margin={{ top: 10, right: 10, left: -20, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#E6E1DA" />
                  <XAxis dataKey="name" stroke="#7C746E" fontSize={11} interval={0} />
                  <YAxis stroke="#7C746E" fontSize={12} />
                  <Tooltip contentStyle={{ backgroundColor: '#FFF', borderRadius: '8px', border: '1px solid #E6E1DA' }} />
                  <Bar dataKey="value" name="Số bài đăng" radius={[4, 4, 0, 0]}>
                    {categoryData.map((_, index) => (
                      <Cell key={`cell-${index}`} fill={DNTU_PALETTE[index % DNTU_PALETTE.length]} />
                    ))}
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <div className="h-full flex items-center justify-center text-warm-gray-400 text-sm">
                Chưa có dữ liệu danh mục
              </div>
            )}
          </div>
        </div>

        {/* 4. Top Location Horizontal Bar Chart */}
        <div className="card p-5 flex flex-col justify-between">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h3 className="font-semibold text-text-dark flex items-center gap-2">
                <MapPin className="w-4 h-4 text-blue-700" />
                4. Khu vực hay làm rơi đồ nhất DNTU
              </h3>
              <p className="text-xs text-warm-gray-500">Địa điểm ghi nhận tần suất thất lạc cao</p>
            </div>
          </div>
          <div className="h-72">
            {locationData.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={locationData} layout="vertical" margin={{ top: 10, right: 20, left: 20, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#E6E1DA" />
                  <XAxis type="number" stroke="#7C746E" fontSize={12} />
                  <YAxis dataKey="name" type="category" stroke="#7C746E" fontSize={11} width={110} />
                  <Tooltip contentStyle={{ backgroundColor: '#FFF', borderRadius: '8px', border: '1px solid #E6E1DA' }} />
                  <Bar dataKey="value" name="Lượt ghi nhận" fill="#527BA8" radius={[0, 4, 4, 0]} />
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <div className="h-full flex items-center justify-center text-warm-gray-400 text-sm">
                Chưa có dữ liệu địa điểm
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
