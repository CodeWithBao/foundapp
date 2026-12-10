import { useState, useEffect, useRef, lazy, Suspense } from 'react';
import { Link, useNavigate, useNavigationType, useLocation } from 'react-router-dom';
import {
  Search, Send, Package, Users, FileText, ShieldCheck, Heart,
  MapPin, ArrowRight, ChevronRight, CheckCircle2, AlertTriangle, HelpCircle, X, ChevronDown
} from 'lucide-react';
import CategoryIcon from '../../components/common/CategoryIcon';
import itemService from '../../services/itemService';
import scrollRestorationService from '../../services/scrollRestorationService';
import LivePublicStatistics from '../../components/common/LivePublicStatistics';
import DeferredRecentItems from '../../components/common/DeferredRecentItems';

const ItemSearchInput = lazy(() => import('../../components/common/ItemSearchInput'));

function DeferredImage({ src, srcSet, sizes, ...props }) {
  const imageRef = useRef(null);
  const [isNearViewport, setIsNearViewport] = useState(false);

  useEffect(() => {
    const image = imageRef.current;
    if (!image) return undefined;
    if (!('IntersectionObserver' in window)) {
      setIsNearViewport(true);
      return undefined;
    }

    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      setIsNearViewport(true);
      observer.disconnect();
    }, { rootMargin: '300px 0px' });
    observer.observe(image);
    return () => observer.disconnect();
  }, []);

  return (
    <img
      ref={imageRef}
      src={isNearViewport ? src : undefined}
      srcSet={isNearViewport ? srcSet : undefined}
      sizes={isNearViewport ? sizes : undefined}
      {...props}
    />
  );
}

export default function HomePage() {
  const [items, setItems] = useState([]);
  const location = useLocation();
  const navType = useNavigationType();
  const [activeTab, setActiveTab] = useState(() => navType === 'POP' ? scrollRestorationService.getSnapshot(location)?.extra?.activeTab || 'ALL' : 'ALL');
  const [loading, setLoading] = useState(true);
  const [searchQuery, setSearchQuery] = useState(() => navType === 'POP' ? scrollRestorationService.getSnapshot(location)?.extra?.searchQuery || '' : '');
  const [searchScope, setSearchScope] = useState(() => navType === 'POP' ? scrollRestorationService.getSnapshot(location)?.extra?.searchScope || 'all' : 'all');
  const searchType = ['LOST', 'FOUND'].includes(searchScope) ? searchScope : 'all';
  const searchCategory = searchType === 'all' ? searchScope : 'all';
  const navigate = useNavigate();
  useEffect(() => {
    let active = true;
    itemService.getRecentItems(12).then(recent => {
      if (active) setItems(recent);
    }).catch(err => {
      if (active) console.error(err);
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, []);

  const handleSearch = (e) => {
    e.preventDefault();
    const params = new URLSearchParams();
    if (searchQuery.trim()) params.set('q', searchQuery.trim());
    if (searchType !== 'all') params.set('type', searchType);
    if (searchCategory !== 'all') params.set('category', searchCategory);
    const query = params.toString();
    navigate(query ? '/search?' + query : '/search');
  };

  const handleSearchSuggestion = item => {
    scrollRestorationService.saveSnapshot({
      key: location.key,
      path: '/',
      fullPath: location.pathname + location.search,
      scrollY: window.scrollY || 0,
      extra: { activeTab, searchQuery, searchScope },
    });
    navigate('/items/' + item.id, {
      state: { from: 'home', returnPath: location.pathname + location.search, returnIndex: window.history.state?.idx ?? 0 },
    });
  };

  const handleItemClick = (item, e, navigationState = {}) => {
    const cardEl = document.getElementById(`item-card-${item.id}`) || e?.currentTarget;
    const cardTop = cardEl ? cardEl.getBoundingClientRect().top : null;
    scrollRestorationService.saveSnapshot({
      key: location.key,
      path: '/',
      fullPath: '/',
      scrollY: window.scrollY || document.documentElement.scrollTop || 0,
      itemId: item.id,
      cardTop,
      extra: {
        activeTab,
      }
    });

    navigate(`/items/${item.id}`, {
      state: {
        from: 'home',
        returnPath: '/',
        returnIndex: window.history.state?.idx ?? 0,
        itemId: item.id,
        ...navigationState,
      }
    });
  };

  const handleCampusClick = () => {
    scrollRestorationService.saveSnapshot({
      key: location.key,
      path: '/',
      fullPath: '/',
      scrollY: window.scrollY || document.documentElement.scrollTop || 0,
      extra: {
        activeTab,
      },
    });
  };

  const featuredCategories = [
    { name: 'Điện thoại', query: 'Điện thoại' },
    { name: 'Ví, bóp', query: 'Ví / Bóp' },
    { name: 'Thẻ sinh viên', query: 'Thẻ sinh viên' },
    { name: 'Chìa khóa', query: 'Chìa khóa' },
    { name: 'Tai nghe', query: 'Tai nghe' },
    { name: 'Laptop', query: 'Laptop' },
    { name: 'Khác', query: 'Khác' },
  ];

  const filteredItems = items.filter(item => {
    if (activeTab === 'ALL') return true;
    return (item.status || item.type) === activeTab;
  });

  return (
    <div data-route-scroll-pending={loading ? "true" : undefined} className="bg-[#F8F6F3] min-h-screen">
      {/* Hero Section matching 01_home.png */}
      <section
        className="unifind-home-hero relative min-h-[520px] md:min-h-[580px] lg:min-h-[620px] flex items-center overflow-hidden"
      >
        {/* Responsive Gradient overlay for legibility */}
        <div 
          className="absolute inset-0 pointer-events-none"
          style={{
            background: 'linear-gradient(90deg, rgba(255,255,255,0.98) 0%, rgba(255,255,255,0.94) 45%, rgba(255,255,255,0.4) 70%, rgba(255,255,255,0.05) 100%)'
          }}
        />

        <div className="page-container relative z-10 py-12 md:py-16 w-full">
          <div className="max-w-2xl lg:max-w-3xl">


            {/* Editorial Serif Heading */}
            <h1 className="text-[clamp(2rem,3.4vw,2.875rem)] leading-[1.2] tracking-[-0.01em] font-serif font-extrabold text-[#741216] mb-3 break-words text-balance">
              Tìm kiếm đồ thất lạc tại DNTU
            </h1>
            
            <p className="text-ink-slate text-sm sm:text-base mb-7 max-w-xl leading-relaxed">
              UniFind DNTU là nền tảng hỗ trợ sinh viên, giảng viên và cán bộ trong việc tìm kiếm và trao trả đồ thất lạc tại Trường Đại học Công nghệ Đồng Nai.
            </p>
            
            {/* Single primary item search, with the compact filter style from the header. */}
            <form
              onSubmit={handleSearch}
              role="search"
              aria-label="Tìm kiếm vật phẩm"
              className="mb-6 flex min-h-[3rem] w-full max-w-xl min-w-0 items-center gap-1 rounded-full border border-hairline bg-white p-1.5 shadow-landing-md transition-colors focus-within:border-accent sm:min-h-[3.25rem]"
            >
              <div className="relative flex w-[6rem] shrink-0 items-center border-r border-hairline sm:w-[8.5rem]">
                <select
                  value={searchScope}
                  onChange={event => setSearchScope(event.target.value)}
                  aria-label="Lọc danh mục vật phẩm"
                  className="w-full cursor-pointer appearance-none truncate rounded-l-full bg-transparent py-2 pl-3 pr-6 text-sm font-semibold text-ink focus-visible:outline-accent sm:pl-4"
                >
                  <option value="all">Tất cả</option>
                  <option value="LOST">Đồ mất</option>
                  <option value="FOUND">Nhặt được</option>
                  {featuredCategories.map(category => (
                    <option key={category.query} value={category.query}>{category.name}</option>
                  ))}
                </select>
                <ChevronDown aria-hidden="true" className="pointer-events-none absolute right-2.5 h-3.5 w-3.5 text-ink-slate" />
              </div>
              <div className="flex min-w-0 flex-1 items-center pl-2 sm:pl-3">
                <Suspense fallback={<input
                  type="text"
                  value={searchQuery}
                  onChange={event => setSearchQuery(event.target.value)}
                  placeholder="Tìm đồ thất lạc..."
                  className="w-full min-w-0 bg-transparent py-2 pr-1 text-sm leading-6 text-ink placeholder:text-ink-muted focus:outline-none sm:text-base"
                  aria-label="Tìm đồ thất lạc..."
                />}>
                  <ItemSearchInput
                    value={searchQuery}
                    onChange={setSearchQuery}
                    onSelect={handleSearchSuggestion}
                    category={searchCategory}
                    type={searchType}
                    placeholder="Tìm đồ thất lạc..."
                    className="w-full min-w-0 bg-transparent py-2 pr-1 text-sm leading-6 text-ink placeholder:text-ink-muted focus:outline-none sm:text-base"
                  />
                </Suspense>
                {searchQuery && (
                  <button
                    type="button"
                    onClick={() => setSearchQuery('')}
                    className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full text-ink-muted hover:bg-paper-panel hover:text-ink"
                    aria-label="Xóa từ khóa"
                  >
                    <X className="h-4 w-4" />
                  </button>
                )}
              </div>
              <button
                type="submit"
                aria-label="Tìm kiếm"
                title="Tìm kiếm"
                className="flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-full bg-accent text-white shadow-sm transition-colors hover:bg-[#741216] active:scale-95"
              >
                <Search className="h-5 w-5" aria-hidden="true" />
              </button>
            </form>

            {/* 2 Big CTA Buttons */}
            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-4 max-w-xl">
              {/* Button 1: Báo mất đồ */}
              <Link
                to="/report-lost"
                className="flex-1 flex items-center gap-3.5 bg-[#981B1E] hover:bg-[#741216] text-white px-5 py-3.5 rounded-2xl shadow-landing-sm hover:shadow-card-hover transition-all duration-200 group"
              >
                <div className="w-10 h-10 rounded-xl bg-white/15 flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                  <Send className="w-5 h-5 text-white" />
                </div>
                <div className="min-w-0">
                  <h3 className="font-bold text-base leading-tight">Báo mất đồ</h3>
                  <p className="text-xs text-white/80 mt-0.5 truncate">Đăng thông tin đồ bị mất</p>
                </div>
              </Link>

              {/* Button 2: Báo nhặt được */}
              <Link
                to="/report-found"
                className="flex-1 flex items-center gap-3.5 bg-white hover:bg-paper-panel border-2 border-[#981B1E] text-[#981B1E] px-5 py-3.5 rounded-2xl shadow-landing-sm hover:shadow-card-hover transition-all duration-200 group"
              >
                <div className="w-10 h-10 rounded-xl bg-accent-tint flex items-center justify-center shrink-0 group-hover:scale-105 transition-transform">
                  <Package className="w-5 h-5 text-[#981B1E]" />
                </div>
                <div className="min-w-0">
                  <h3 className="font-bold text-base leading-tight">Báo nhặt được</h3>
                  <p className="text-xs text-ink-muted mt-0.5 truncate">Giúp trả lại người đánh mất</p>
                </div>
              </Link>
            </div>
          </div>
        </div>

      </section>

      <LivePublicStatistics />

      {/* Main 2-Column Content Section matching 01_home.png */}
      <section className="page-container py-10 md:py-14">
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-10">
          
          {/* LEFT COLUMN: Categories + Recent Items (8 cols) */}
          <div className="lg:col-span-8 space-y-10">
            {/* Section: Tìm kiếm theo danh mục */}
            <div>
              <h2 className="font-serif font-bold text-xl text-ink mb-4">Tìm kiếm theo danh mục</h2>
              <div className="grid grid-cols-2 min-[390px]:grid-cols-3 sm:grid-cols-4 md:grid-cols-[repeat(auto-fit,minmax(88px,1fr))] gap-3">
                {featuredCategories.map((cat) => (
                  <button
                    key={cat.name}
                    onClick={() => navigate(`/search?category=${encodeURIComponent(cat.query)}`)}
                    className="flex flex-col items-center justify-center p-3 rounded-2xl bg-white border border-hairline hover:border-accent hover:shadow-card hover:-translate-y-0.5 transition-all text-center group cursor-pointer"
                  >
                    <div className="w-10 h-10 rounded-xl bg-paper-panel flex items-center justify-center text-accent group-hover:bg-accent group-hover:text-white transition-colors mb-2">
                      <CategoryIcon category={cat.name} className="w-5 h-5" />
                    </div>
                    <span className="text-xs font-semibold text-ink group-hover:text-accent transition-colors leading-tight">
                      {cat.name}
                    </span>
                  </button>
                ))}
              </div>
            </div>

            {/* Section: Tin đăng mới nhất */}
            <div>
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-5">
                <div className="flex flex-wrap items-center gap-3">
                  <h2 className="font-serif font-bold text-xl text-ink">Tin đăng mới nhất</h2>
                  {/* Filter tabs */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {[
                      { key: 'ALL', label: 'Tất cả' },
                      { key: 'LOST', label: 'Đồ bị mất' },
                      { key: 'FOUND', label: 'Đồ nhặt được' },
                    ].map(tab => (
                      <button
                        key={tab.key}
                        onClick={() => setActiveTab(tab.key)}
                        aria-pressed={activeTab === tab.key}
                        className={`min-h-11 px-3.5 text-xs rounded-full font-semibold transition-all ${
                          activeTab === tab.key
                            ? 'bg-[#981B1E] text-white shadow-xs'
                            : 'bg-paper-panel text-ink-slate hover:text-ink'
                        }`}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>
                </div>

                <Link
                  to="/search"
                  className="inline-flex items-center gap-1 text-xs font-bold text-accent hover:text-burgundy-800 transition-colors"
                >
                  <span>Xem thêm</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </Link>
              </div>

              {/* Grid of items */}
              <DeferredRecentItems loading={loading} items={filteredItems.slice(0, 4)} onItemClick={handleItemClick} />
            </div>
          </div>

          {/* RIGHT COLUMN: Feature Promo Banners (4 cols) */}
          <div className="lg:col-span-4 space-y-6">
            {/* Banner 1: Thẻ sinh viên DNTU */}
            <div className="relative rounded-2xl overflow-hidden bg-white border border-hairline shadow-card group">
              <div className="relative h-44 overflow-hidden bg-paper-panel">
                <DeferredImage
                  src="/DNTU_Web_Asset_Kit/asset/students_group_study-480.webp"
                  srcSet="/DNTU_Web_Asset_Kit/asset/students_group_study-480.webp 480w, /DNTU_Web_Asset_Kit/asset/students_group_study-960.webp 960w"
                  sizes="(max-width: 640px) 90vw, 480px"
                  alt="Sinh viên DNTU"
                  loading="lazy"
                  decoding="async"
                  className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                />
                <div className="absolute inset-0 bg-gradient-to-t from-black/60 via-transparent to-transparent" />
                {/* Floating student card badge */}
                <div className="absolute bottom-3 right-3 bg-white/95 backdrop-blur-xs px-2.5 py-1 rounded-md shadow-sm border border-hairline text-[10px] font-bold text-accent">
                  DNTU THẺ SINH VIÊN
                </div>
              </div>
              <div className="p-5">
                <h3 className="font-bold text-lg text-accent leading-tight">Thẻ sinh viên DNTU</h3>
                <p className="text-xs text-ink-muted mt-1 mb-4">Đánh rơi thẻ? Hãy để UniFind giúp bạn!</p>
                <Link
                  to="/student-card"
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-[#981B1E] hover:bg-[#741216] text-white text-xs font-bold transition-colors shadow-xs"
                >
                  <span>Tìm hiểu thêm</span>
                  <ArrowRight className="w-3.5 h-3.5" />
                </Link>
              </div>
            </div>

            {/* Banner 2: Bản đồ campus DNTU */}
            <div className="relative rounded-2xl overflow-hidden bg-white border border-hairline shadow-card group">
              <div className="p-5 border-b border-hairline flex items-start gap-3">
                <div className="w-10 h-10 rounded-xl bg-accent-tint text-accent flex items-center justify-center shrink-0">
                  <MapPin className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="font-bold text-base text-ink leading-tight">Bản đồ campus DNTU</h3>
                  <p className="text-xs text-ink-muted mt-1">Xem vị trí các khu vực thường gặp đồ thất lạc</p>
                </div>
              </div>
              <div className="relative h-36 overflow-hidden">
                <DeferredImage
                  src="/DNTU_Web_Asset_Kit/asset/classroom-a-480.webp"
                  srcSet="/DNTU_Web_Asset_Kit/asset/classroom-a-480.webp 480w, /DNTU_Web_Asset_Kit/asset/classroom-a-960.webp 960w"
                  sizes="(max-width: 640px) 90vw, 480px"
                  alt="Khuôn viên DNTU Giảng đường A"
                  loading="lazy"
                  decoding="async"
                  className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
                />
                <div className="absolute inset-0 bg-black/20" />
                <div className="absolute inset-0 flex items-center justify-center">
                  <Link
                    to="/campus/"
                    onClick={handleCampusClick}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-full bg-[#981B1E] hover:bg-[#741216] text-white text-xs font-bold transition-colors shadow-md"
                  >
                    <span>Xem bản đồ</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </Link>
                </div>
              </div>
            </div>

            {/* Quick Link */}
            <div className="text-right">
              <Link
                to="/guide"
                className="inline-flex items-center gap-1 text-xs font-bold text-ink-muted hover:text-accent transition-colors"
              >
                <span>Tìm hiểu chi tiết</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </Link>
            </div>
          </div>

        </div>
      </section>

      {/* Section: Cách thức hoạt động matching 01_home.png */}
      <section className="bg-white border-t border-hairline py-12 md:py-16">
        <div className="page-container">
          <div className="flex items-center justify-between gap-4 mb-8">
            <h2 className="font-serif font-bold text-2xl text-ink">Cách thức hoạt động</h2>
            <Link
              to="/guide"
              className="inline-flex items-center gap-1 text-xs font-bold text-accent hover:text-burgundy-800 transition-colors"
            >
              <span>Tìm hiểu chi tiết</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </Link>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-4 gap-6 relative">
            {/* Step 1 */}
            <div className="flex items-start gap-4">
              <div className="w-12 h-12 rounded-2xl bg-accent-tint text-accent flex items-center justify-center shrink-0 shadow-2xs font-bold text-base">
                <FileText className="w-6 h-6" />
              </div>
              <div className="flex-1">
                <h3 className="font-bold text-sm text-ink mb-1">1. Đăng thông tin</h3>
                <p className="text-xs text-ink-muted leading-relaxed">
                  Báo mất đồ hoặc báo nhặt được với mô tả chi tiết và hình ảnh
                </p>
              </div>
            </div>

            {/* Step 2 */}
            <div className="flex items-start gap-4">
              <div className="w-12 h-12 rounded-2xl bg-accent-tint text-accent flex items-center justify-center shrink-0 shadow-2xs font-bold text-base">
                <Users className="w-6 h-6" />
              </div>
              <div className="flex-1">
                <h3 className="font-bold text-sm text-ink mb-1">2. Cộng đồng hỗ trợ</h3>
                <p className="text-xs text-ink-muted leading-relaxed">
                  Mọi người cùng tìm kiếm, chia sẻ thông tin
                </p>
              </div>
            </div>

            {/* Step 3 */}
            <div className="flex items-start gap-4">
              <div className="w-12 h-12 rounded-2xl bg-accent-tint text-accent flex items-center justify-center shrink-0 shadow-2xs font-bold text-base">
                <ShieldCheck className="w-6 h-6" />
              </div>
              <div className="flex-1">
                <h3 className="font-bold text-sm text-ink mb-1">3. Kết nối & xác minh</h3>
                <p className="text-xs text-ink-muted leading-relaxed">
                  Liên hệ, xác minh thông tin an toàn dưới sự hỗ trợ của DNTU
                </p>
              </div>
            </div>

            {/* Step 4 */}
            <div className="flex items-start gap-4">
              <div className="w-12 h-12 rounded-2xl bg-accent-tint text-accent flex items-center justify-center shrink-0 shadow-2xs font-bold text-base">
                <Heart className="w-6 h-6" />
              </div>
              <div className="flex-1">
                <h3 className="font-bold text-sm text-ink mb-1">4. Trao trả vật phẩm</h3>
                <p className="text-xs text-ink-muted leading-relaxed">
                  Xác nhận bàn giao tài sản cho người sở hữu.
                </p>
              </div>
            </div>
          </div>

        </div>
      </section>
    </div>
  );
}
