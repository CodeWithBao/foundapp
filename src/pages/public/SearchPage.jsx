import { useState, useEffect, useMemo, useRef } from 'react';
import { useSearchParams, useNavigate, useNavigationType, useLocation } from 'react-router-dom';
import {
  Search, SlidersHorizontal, PackageSearch, LayoutGrid, List,
  RotateCcw, ChevronLeft, ChevronRight, X, Loader2
} from 'lucide-react';
import itemService from '../../services/itemService';
import adminService from '../../services/adminService';
import { useAuth } from '../../context/AuthContext';
import { isFirebaseAuth } from '../../services/firebaseConfig';
import { mockLocations, resolveLocationMapKey } from '../../data/locations';
import scrollRestorationService from '../../services/scrollRestorationService';
import ItemCard from '../../components/common/ItemCard';
import CategoryIcon from '../../components/common/CategoryIcon';
import EmptyState from '../../components/common/EmptyState';
import LoadingSkeleton from '../../components/common/LoadingSkeleton';

const POPULAR_SEARCH_TAGS = [
  'iPhone', 'Ví', 'Thẻ sinh viên', 'AirPods', 'Balo', 'Chìa khóa', 'Laptop', 'Mũ bảo hiểm', 'Sổ tay'
];

const SIDEBAR_CATEGORIES = [
  { name: 'Điện thoại' },
  { name: 'Ví, bóp', value: 'Ví / Bóp' },
  { name: 'Thẻ sinh viên' },
  { name: 'Chìa khóa' },
  { name: 'Tai nghe' },
  { name: 'Laptop' },
  { name: 'Balo, túi xách', value: 'Balo / Túi xách' },
  { name: 'Đồng hồ, trang sức', value: 'Đồng hồ' },
  { name: 'Sách vở, giấy tờ', value: 'Sách / Tài liệu' },
  { name: 'Khác' },
];
const PAGE_SIZES = [12, 24, 48];
const ADVANCED_FILTERS = isFirebaseAuth;

function parseSearchPage(value) {
  const page = Number(value);
  return /^\d+$/.test(value ?? '') && Number.isSafeInteger(page) && page > 0
    ? Math.min(page, 1000000) : 1;
}

export default function SearchPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const route = useLocation();
  const navType = useNavigationType();
  const { user } = useAuth();
  const [snapshot] = useState(() => {
    if (navType !== 'POP') return null;
    const saved = scrollRestorationService.getSnapshot('/search');
    return saved?.fullPath === route.pathname + route.search ? saved : null;
  });
  const restoreRef = useRef(snapshot);
  const [viewMode, setViewMode] = useState(snapshot?.extra?.viewMode || 'grid');
  const [showMobileFilters, setShowMobileFilters] = useState(false);
  const [locations, setLocations] = useState(mockLocations);
  const [draft, setDraft] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState(null);

  const keyword = (searchParams.get('q') ?? searchParams.get('search') ?? '').trim();
  const search = draft?.routeKey === route.key ? draft.value : keyword;
  const typeParam = searchParams.get('type');
  const type = ['FOUND', 'LOST'].includes(typeParam) ? typeParam : 'all';
  const categoryParam = searchParams.get('category') || 'all';
  const category = SIDEBAR_CATEGORIES.find(cat => cat.name === categoryParam)?.value || categoryParam;
  const location = searchParams.get('location') || 'all';
  const mapKey = location === 'all' ? null : resolveLocationMapKey(location);
  const matchedLocation = locations.find(loc => loc.name === location)
    ?? (mapKey ? locations.find(loc => resolveLocationMapKey(loc) === mapKey) : null);
  const locationId = Number(matchedLocation?.id) || undefined;
  const timeParam = searchParams.get('time');
  const timeRange = ADVANCED_FILTERS && ['24h', '7d', '30d'].includes(timeParam) ? timeParam : 'all';
  const sortParam = searchParams.get('sort');
  const sort = ADVANCED_FILTERS && ['oldest', 'views'].includes(sortParam) ? sortParam : 'newest';
  const filters = { type, category, location, timeRange, sort, search };
  const page = parseSearchPage(searchParams.get('page'));
  const sizeParam = Number(searchParams.get('limit'));
  const perPage = PAGE_SIZES.includes(sizeParam) ? sizeParam : 12;
  const request = useMemo(() => ({
    query: { page, limit: perPage, type, category, location: locationId ? undefined : location, location_id: locationId,
      search: keyword, timeRange, sort: sort === 'newest' ? undefined : sort },
    attempt, actor: user?.id, role: user?.role,
  }), [page, perPage, type, category, location, locationId, keyword, timeRange, sort, attempt, user?.id, user?.role]);
  const current = result?.request === request ? result : null;
  const items = current?.data?.items || [];
  const total = current?.data?.total;
  const totalPages = Math.max(1, Math.min(1000000, Math.ceil((total ?? 0) / perPage)));
  const loading = !current || (total !== undefined && page > totalPages);
  const refreshing = Boolean(result && loading);
  const loadError = current?.error;

  useEffect(() => {
    let live = true;
    adminService.getLocations()
      .then(rows => { if (live) setLocations(rows); })
      .catch(() => {});
    return () => { live = false; };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    itemService.getItemsPage(request.query, { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setResult({ request, data }); })
      .catch(err => {
        if (!controller.signal.aborted) setResult({ request, error: err.message || 'Không thể tải kết quả tìm kiếm.' });
      });
    return () => controller.abort();
  }, [request]);

  useEffect(() => {
    if (total === undefined || page <= totalPages) return;
    const next = new URLSearchParams(searchParams);
    if (totalPages > 1) next.set('page', totalPages);
    else next.delete('page');
    setSearchParams(next, { replace: true });
  }, [page, totalPages, total, searchParams, setSearchParams]);

  useEffect(() => {
    if (search.trim() === keyword) return;
    const timer = setTimeout(() => {
      const next = new URLSearchParams(searchParams);
      next.delete('search');
      next.delete('page');
      if (search.trim()) next.set('q', search.trim());
      else next.delete('q');
      setSearchParams(next, { replace: true });
    }, 300);
    return () => clearTimeout(timer);
  }, [search, keyword, searchParams, setSearchParams]);

  useEffect(() => {
    if (!snapshot) scrollRestorationService.clearSnapshot();
  }, [snapshot]);

  useEffect(() => {
    if (loading || loadError || !restoreRef.current) return;
    const saved = restoreRef.current;
    restoreRef.current = null;
    scrollRestorationService.restorePosition({
      itemId: saved.itemId,
      cardTop: saved.cardTop,
      scrollY: saved.scrollY,
      onComplete: () => scrollRestorationService.consumeSnapshot(),
    });
  }, [loading, loadError]);

  // Lưu vị trí cuộn và ID bài viết trước khi mở trang chi tiết
  const handleItemClick = (item, e, navigationState = {}) => {
    const cardEl = document.getElementById(`item-card-${item.id}`) || e?.currentTarget;
    const cardTop = cardEl ? cardEl.getBoundingClientRect().top : null;
    scrollRestorationService.saveSnapshot({
      path: '/search',
      fullPath: window.location.pathname + window.location.search,
      scrollY: window.scrollY || document.documentElement.scrollTop || 0,
      itemId: item.id,
      cardTop,
      extra: { viewMode }
    });
    navigate(`/items/${item.id}`, {
      state: {
        from: window.location.pathname + window.location.search,
        itemId: item.id,
        scrollY: window.scrollY || document.documentElement.scrollTop || 0,
        ...navigationState,
      }
    });
  };

  const updateQuery = (key, value) => {
    const next = new URLSearchParams(searchParams);
    next.delete('search');
    if (search.trim()) next.set('q', search.trim());
    else next.delete('q');
    if ((key && key !== 'page') || search.trim() !== keyword) next.delete('page');
    if (key && !(key === 'page' && search.trim() !== keyword)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    if (next.toString() !== searchParams.toString()) setSearchParams(next, { replace: true });
    else if (!key) setAttempt(previous => previous + 1);
  };

  const updateFilter = (key, value) => {
    if (key === 'search') {
      setDraft({ routeKey: route.key, value });
    } else {
      updateQuery(key === 'timeRange' ? 'time' : key, value === 'all' || value === 'newest' ? null : value);
    }
  };
  const fetchItems = () => updateQuery();
  const clearFilters = () => {
    setDraft(null);
    setSearchParams(perPage === 12 ? {} : { limit: String(perPage) }, { replace: true });
  };
  const goToPage = next => {
    updateQuery('page', next === 1 ? null : next);
    window.scrollTo({ top: 400, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  };

  const pages = [...new Set([1, page - 1, page, page + 1, totalPages])].filter(p => p > 0 && p <= totalPages);
  const offset = (page - 1) * perPage;

  return (
    <div className="min-h-screen bg-[#F8F6F3] pb-16 font-sans">
      {/* Hero Banner Area according to mockup 04_search.png */}
      <section className="relative overflow-hidden bg-[#3F0A0D] text-white border-b border-[#E8E2DD]">
        {/* Background photo of DNTU campus entrance & monument */}
        <div 
          className="absolute inset-0 bg-cover bg-center opacity-45 mix-blend-luminosity scale-105"
          style={{ backgroundImage: `url('/DNTU_Web_Asset_Kit/asset/campus_colorful_building.jpg')` }}
        />
        {/* Gradient backdrop */}
        <div className="absolute inset-0 bg-gradient-to-r from-[#FAF8F5] via-[#FAF8F5]/90 to-transparent" />
        
        <div className="relative page-container py-10 md:py-14">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-center">
            <div className="lg:col-span-8 space-y-4">
              <span className="inline-block text-[11px] sm:text-xs font-bold uppercase tracking-widest text-[#741216]">
                CÙNG NHAU TẠO NÊN MỘT DNTU TỐT ĐẸP HƠN
              </span>
              
              <h1 className="text-3xl sm:text-4xl md:text-5xl font-serif font-black text-[#741216] tracking-tight leading-tight">
                Tìm kiếm đồ thất lạc tại DNTU
              </h1>
              
              <p className="text-sm sm:text-base text-gray-700 max-w-2xl leading-relaxed">
                Hàng nghìn đồ vật đang chờ được trả về. Hãy tìm và kết nối để lan tỏa những giá trị tốt đẹp!
              </p>

              {/* Big Pill Search Input */}
              <div className="pt-2">
                <form
                  onSubmit={e => { e.preventDefault(); fetchItems(); }}
                  className="bg-white rounded-full p-1.5 pl-4 sm:pl-6 shadow-md border border-gray-200/90 flex items-center max-w-2xl focus-within:ring-2 focus-within:ring-[#981B1E]/20 focus-within:border-[#981B1E] transition-all"
                >
                  <Search className="w-5 h-5 text-gray-400 mr-2.5 sm:mr-3 shrink-0" />
                  <input
                    type="text"
                    value={filters.search}
                    onChange={e => updateFilter('search', e.target.value)}
                    placeholder="Tìm kiếm đồ thất lạc (ví, thẻ SV, điện thoại...)"
                    className="flex-1 min-w-0 bg-transparent border-none text-sm sm:text-base text-gray-900 placeholder:text-gray-400 focus:outline-none"
                  />
                  {filters.search && (
                    <button
                      type="button"
                      onClick={() => updateFilter('search', '')}
                      className="p-1 text-gray-400 hover:text-gray-600 transition-colors mr-1 sm:mr-2"
                      aria-label="Xóa nội dung tìm kiếm"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={refreshing}
                    className="bg-[#741216] text-white px-4 sm:px-7 py-2 sm:py-2.5 rounded-full font-semibold text-xs sm:text-sm hover:bg-[#8e171c] transition-colors shadow-sm shrink-0"
                  >
                    {refreshing ? <span className="inline-flex items-center gap-2"><Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />Đang tìm</span> : 'Tìm kiếm'}
                  </button>
                </form>
              </div>

              {/* Popular tags row */}
              <div className="flex flex-wrap items-center gap-2 pt-2 text-xs text-gray-700">
                <span className="font-medium text-gray-800">Từ khóa phổ biến:</span>
                {POPULAR_SEARCH_TAGS.map(tag => (
                  <button
                    key={tag}
                    type="button"
                    onClick={() => updateFilter('search', tag)}
                    className="px-3 py-1 bg-white/90 hover:bg-white text-gray-700 hover:text-[#741216] rounded-full border border-gray-200 shadow-2xs transition-colors"
                  >
                    {tag}
                  </button>
                ))}
              </div>
            </div>

            {/* Right side handwritten slogan over campus background */}
            <div className="hidden lg:flex lg:col-span-4 flex-col items-end justify-center self-end pr-4 pb-2">
              <span className="font-['Caveat'] text-2xl xl:text-3xl text-white drop-shadow-md text-right leading-snug">
                Một cộng đồng tử tế<br />luôn tìm thấy nhau ♡
              </span>
            </div>
          </div>
        </div>
      </section>

      {/* Main Content Area: Sidebar + Results */}
      <div className="page-container py-8">
        {/* Mobile Filter Toggle */}
        <div className="lg:hidden mb-4 flex items-center justify-between">
          <button
            type="button"
            onClick={() => setShowMobileFilters(!showMobileFilters)}
            className="flex items-center gap-2 px-4 py-2 bg-white rounded-xl border border-gray-200 text-sm font-semibold text-gray-800 shadow-2xs"
          >
            <SlidersHorizontal className="w-4 h-4 text-[#741216]" />
            <span>Bộ lọc tìm kiếm</span>
          </button>
          <span className="text-xs text-gray-500 font-mono">
            {!loading && total !== undefined ? `${total} kết quả` : ''}
          </span>
        </div>

        <div className="flex flex-col lg:flex-row gap-6 xl:gap-8 items-start">
          {/* Left Sidebar: Filter Panel */}
          <aside className={`w-full lg:w-[260px] xl:w-[280px] shrink-0 bg-white rounded-2xl border border-[#E8E2DD] p-5 shadow-2xs space-y-6 ${showMobileFilters ? 'block' : 'hidden lg:block'}`}>
            {/* Header: Title & Reset */}
            <div className="flex items-center justify-between pb-3 border-b border-gray-100">
              <div className="flex items-center gap-2">
                <SlidersHorizontal className="w-4 h-4 text-[#741216]" />
                <h3 className="font-bold text-gray-900 text-[15px]">Bộ lọc tìm kiếm</h3>
              </div>
              <button
                type="button"
                onClick={clearFilters}
                className="text-xs font-semibold text-[#741216] hover:underline"
              >
                Đặt lại
              </button>
            </div>

            {/* Section 1: Danh mục */}
            <div>
              <h4 className="font-bold text-sm text-gray-800 mb-2.5">Danh mục</h4>
              <select
                value={filters.category}
                onChange={e => updateFilter('category', e.target.value)}
                className="w-full text-xs sm:text-sm bg-[#FAF8F5] border border-gray-200 rounded-xl px-3 py-2 text-gray-800 focus:outline-none focus:ring-1 focus:ring-[#741216] mb-3"
              >
                <option value="all">Tất cả danh mục</option>
                {category !== 'all' && !SIDEBAR_CATEGORIES.some(cat => (cat.value || cat.name) === category) && (
                  <option value={category}>{category}</option>
                )}
                {SIDEBAR_CATEGORIES.map(cat => (
                  <option key={cat.name} value={cat.value || cat.name}>{cat.name}</option>
                ))}
              </select>

              {/* Vertical Category clickable list with icons matching mockup */}
              <div className="space-y-1">
                {SIDEBAR_CATEGORIES.map(cat => {
                  const value = cat.value || cat.name;
                  const isActive = filters.category === value;
                  return (
                    <button
                      key={cat.name}
                      type="button"
                      onClick={() => updateFilter('category', isActive ? 'all' : value)}
                      aria-pressed={isActive}
                      className={`w-full flex items-center gap-2.5 px-2.5 py-1.5 rounded-lg text-xs transition-colors text-left ${
                        isActive 
                          ? 'bg-red-50 text-[#741216] font-bold border-l-2 border-[#741216]' 
                          : 'text-gray-600 hover:text-gray-900 hover:bg-gray-50'
                      }`}
                    >
                      <CategoryIcon category={cat.name} className={`w-4 h-4 shrink-0 ${isActive ? 'text-[#741216]' : 'text-gray-400'}`} />
                      <span className="truncate">{cat.name}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Section 2: Trạng thái */}
            <div className="pt-2 border-t border-gray-100">
              <h4 className="font-bold text-sm text-gray-800 mb-2.5">Trạng thái</h4>
              <div className="space-y-2">
                <label className="flex items-center justify-between text-xs text-gray-700 cursor-pointer hover:text-gray-900">
                  <div className="flex items-center gap-2">
                    <input
                      type="radio"
                      name="item_type"
                      checked={filters.type === 'all'}
                      onChange={() => updateFilter('type', 'all')}
                      className="accent-[#741216] rounded"
                    />
                    <span>Tất cả</span>
                  </div>
                </label>

                <label className="flex items-center justify-between text-xs text-gray-700 cursor-pointer hover:text-gray-900">
                  <div className="flex items-center gap-2">
                    <input
                      type="radio"
                      name="item_type"
                      checked={filters.type === 'FOUND'}
                      onChange={() => updateFilter('type', 'FOUND')}
                      className="accent-[#741216] rounded"
                    />
                    <span>Đã nhặt được</span>
                  </div>
                </label>

                <label className="flex items-center justify-between text-xs text-gray-700 cursor-pointer hover:text-gray-900">
                  <div className="flex items-center gap-2">
                    <input
                      type="radio"
                      name="item_type"
                      checked={filters.type === 'LOST'}
                      onChange={() => updateFilter('type', 'LOST')}
                      className="accent-[#741216] rounded"
                    />
                    <span>Đã đánh mất</span>
                  </div>
                </label>
              </div>
            </div>

            {/* Section 3: Địa điểm */}
            <div className="pt-2 border-t border-gray-100">
              <h4 className="font-bold text-sm text-gray-800 mb-2.5">Địa điểm</h4>
              <select
                aria-label="Địa điểm"
                value={matchedLocation?.name || location}
                onChange={e => updateFilter('location', e.target.value)}
                className="w-full text-xs sm:text-sm bg-[#FAF8F5] border border-gray-200 rounded-xl px-3 py-2 text-gray-800 focus:outline-none focus:ring-1 focus:ring-[#741216]"
              >
                <option value="all">Tất cả địa điểm</option>
                {location !== 'all' && !matchedLocation && <option value={location}>{location}</option>}
                {locations.map(loc => (
                  <option key={loc.id} value={loc.name}>{loc.name}</option>
                ))}
              </select>
            </div>

            {/* Time filtering is supported by the Worker item-read route. */}
            {ADVANCED_FILTERS && <div className="pt-2 border-t border-gray-100">
              <h4 className="font-bold text-sm text-gray-800 mb-2.5">Thời gian</h4>
              <select
                aria-label="Thời gian"
                value={filters.timeRange}
                onChange={e => updateFilter('timeRange', e.target.value)}
                className="w-full text-xs sm:text-sm bg-[#FAF8F5] border border-gray-200 rounded-xl px-3 py-2 text-gray-800 focus:outline-none focus:ring-1 focus:ring-[#741216]"
              >
                <option value="all">Tất cả thời gian</option>
                <option value="24h">24 giờ qua</option>
                <option value="7d">7 ngày qua</option>
                <option value="30d">30 ngày qua</option>
              </select>
            </div>}

            {/* Apply Button */}
            <button
              type="button"
              onClick={fetchItems}
              disabled={refreshing}
              aria-busy={refreshing || undefined}
              className="w-full bg-[#741216] text-white py-2.5 rounded-xl font-semibold text-xs sm:text-sm flex items-center justify-center gap-2 hover:bg-[#8b161b] transition shadow-xs"
            >
              {refreshing ? <Loader2 className="w-4 h-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Search className="w-4 h-4" />}
              <span>{refreshing ? 'Đang cập nhật…' : 'Áp dụng bộ lọc'}</span>
            </button>
          </aside>

          {/* Right Area: Results Grid */}
          <main className="flex-1 min-w-0 space-y-6 w-full">
            {/* Header: Title, count, sorting & layout toggle */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-gray-200">
              <div>
                <h2 className="text-xl font-bold text-gray-900 flex items-center gap-2">
                  Kết quả tìm kiếm
                  {refreshing && <Loader2 className="h-4 w-4 animate-spin text-[#741216] motion-reduce:animate-none" aria-label="Đang cập nhật kết quả" />}
                </h2>
                <p className="text-xs text-gray-500 mt-0.5" aria-live="polite">
                  {!loading && total !== undefined && `Hiển thị ${items.length ? offset + 1 : 0} - ${items.length ? offset + items.length : 0} trong ${total} kết quả`}
                </p>
              </div>

              <div className="flex items-center gap-3 self-end sm:self-auto">
                {ADVANCED_FILTERS && <div className="flex items-center gap-2 text-xs text-gray-600">
                  <span>Sắp xếp theo:</span>
                  <select
                    aria-label="Sắp xếp theo"
                    value={filters.sort}
                    onChange={e => updateFilter('sort', e.target.value)}
                    className="bg-white border border-gray-200 rounded-lg px-2.5 py-1.5 text-xs text-gray-800 focus:outline-none focus:ring-1 focus:ring-[#741216]"
                  >
                    <option value="newest">Mới nhất</option>
                    <option value="oldest">Cũ nhất</option>
                    <option value="views">Xem nhiều nhất</option>
                  </select>
                </div>}

                {/* View switcher buttons */}
                <div className="flex items-center border border-gray-200 rounded-lg p-0.5 bg-white">
                  <button
                    type="button"
                    onClick={() => setViewMode('grid')}
                    className={`p-1.5 rounded-md transition-colors ${
                      viewMode === 'grid' ? 'bg-[#741216] text-white' : 'text-gray-400 hover:text-gray-700'
                    }`}
                    aria-label="Lưới"
                  >
                    <LayoutGrid className="w-4 h-4" />
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode('list')}
                    className={`p-1.5 rounded-md transition-colors ${
                      viewMode === 'list' ? 'bg-[#741216] text-white' : 'text-gray-400 hover:text-gray-700'
                    }`}
                    aria-label="Danh sách"
                  >
                    <List className="w-4 h-4" />
                  </button>
                </div>
              </div>
            </div>

            {/* Results Grid / List */}
            {loadError && (
              <div role="alert" className="flex flex-col gap-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800 sm:flex-row sm:items-center sm:justify-between">
                <span>{loadError}</span>
                <button type="button" onClick={fetchItems} className="inline-flex min-h-10 items-center justify-center gap-2 rounded-lg border border-red-300 bg-white px-3 font-semibold hover:bg-red-100">
                  <RotateCcw className="h-4 w-4" aria-hidden="true" /> Thử lại
                </button>
              </div>
            )}
            {loading ? (
              <LoadingSkeleton
                type={viewMode === 'list' ? 'list' : 'card'}
                count={8}
                className={viewMode === 'list' ? '' : 'xl:grid-cols-3 2xl:grid-cols-4 gap-5'}
              />
            ) : loadError ? null : items.length === 0 ? (
              <EmptyState
                icon={PackageSearch}
                title="Không tìm thấy vật phẩm phù hợp"
                description="Hãy thử thay đổi từ khóa, chọn lại danh mục hoặc xóa bộ lọc để tìm lại."
                action="Xóa toàn bộ bộ lọc"
                onAction={clearFilters}
              />
            ) : (
              <div className={viewMode === 'list' ? 'space-y-4' : 'grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-5'}>
                {items.map(item => (
                  <ItemCard
                    key={item.id}
                    item={item}
                    onClick={handleItemClick}
                  />
                ))}
              </div>
            )}

            {/* Pagination Controls */}
            {!loading && total > 0 && (
              <div className="pt-6 border-t border-gray-200 flex flex-col sm:flex-row items-center justify-between gap-4">
                <nav aria-label="Phân trang kết quả" className="flex items-center gap-1.5 flex-wrap justify-center">
                  <button
                    type="button"
                    aria-label="Trang trước"
                    disabled={page <= 1}
                    onClick={() => goToPage(page - 1)}
                    className="min-w-8 h-9 rounded-lg border border-gray-200 bg-white text-gray-600 flex items-center justify-center hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed text-sm"
                  >
                    <ChevronLeft className="w-4 h-4" aria-hidden="true" />
                  </button>

                  {pages.map((p, index) => (
                    <span key={p} className="flex items-center gap-1.5">
                      {p - pages[index - 1] > 1 && <span aria-hidden="true">…</span>}
                      <button
                        type="button"
                        aria-label={`Trang ${p}`}
                        aria-current={p === page ? 'page' : undefined}
                        onClick={() => { if (p !== page) goToPage(p); }}
                        className={`min-w-8 px-1 h-9 rounded-lg text-xs font-semibold transition-colors ${
                          p === page
                            ? 'bg-[#741216] text-white shadow-xs'
                            : 'border border-gray-200 bg-white text-gray-700 hover:bg-gray-50'
                        }`}
                      >
                        {p}
                      </button>
                    </span>
                  ))}

                  <button
                    type="button"
                    aria-label="Trang tiếp theo"
                    disabled={page >= totalPages}
                    onClick={() => goToPage(page + 1)}
                    className="min-w-8 h-9 rounded-lg border border-gray-200 bg-white text-gray-600 flex items-center justify-center hover:bg-gray-50 disabled:opacity-40 disabled:cursor-not-allowed text-sm"
                  >
                    <ChevronRight className="w-4 h-4" aria-hidden="true" />
                  </button>
                </nav>

                {/* Per Page selector */}
                <div className="flex items-center gap-2 text-xs text-gray-600">
                  <span>Hiển thị</span>
                  <select
                    aria-label="Kết quả mỗi trang"
                    value={perPage}
                    onChange={e => updateQuery('limit', Number(e.target.value) === 12 ? null : e.target.value)}
                    className="bg-white border border-gray-200 rounded-lg px-2 py-1 text-xs text-gray-800 focus:outline-none"
                  >
                    <option value={12}>12</option>
                    <option value={24}>24</option>
                    <option value={48}>48</option>
                  </select>
                  <span>kết quả/trang</span>
                </div>
              </div>
            )}
          </main>
        </div>
      </div>
    </div>
  );
}
