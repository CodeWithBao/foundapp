import { lazy, Suspense, useState, useRef, useEffect } from 'react';
import { Link, NavLink, useNavigate, useLocation } from 'react-router-dom';
import { Bell, Menu, X, Search, User, Shield, FileText, CheckSquare, LogOut, CreditCard, Phone, Mail, Building2, ChevronDown, MessageCircle } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import DNTULogo from '../common/DNTULogo';
import Avatar from '../common/Avatar';
import Button from '../common/Button';
import { ROLES } from '../../constants';
import { useRealtime } from '../../context/RealtimeContext';

const ItemSearchInput = lazy(() => import('../common/ItemSearchInput'));

function DeferredSearchInput(props) {
  return (
    <Suspense fallback={<input
      type="text"
      value={props.value}
      onChange={event => props.onChange(event.target.value)}
      placeholder={props.placeholder}
      className={props.className}
      aria-label={props.placeholder}
    />}>
      <ItemSearchInput {...props} />
    </Suspense>
  );
}

export default function Navbar() {
  const { user, logout } = useAuth();
  const {
    unreadMessagesCount: unreadMessages,
    unreadNotificationsCount: unreadNotifications,
    unreadMessagesLabel,
    unreadNotificationsLabel,
  } = useRealtime();
  const navigate = useNavigate();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [userDropdownOpen, setUserDropdownOpen] = useState(false);
  const [mobileAccountOpen, setMobileAccountOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [navSearch, setNavSearch] = useState('');
  const [navCategory, setNavCategory] = useState('all');
  const dropdownRef = useRef(null);
  const mobileDropdownRef = useRef(null);
  const searchPanelRef = useRef(null);
  const location = useLocation();
  const accountName = user?.fullName || user?.name || 'Tài khoản';
  const accountRole = user?.role?.toUpperCase() === ROLES.ADMIN
    ? 'Quản trị viên'
    : user?.role?.toUpperCase() === ROLES.STAFF
      ? 'Nhân viên DNTU'
      : 'Sinh viên / Người dùng';
  useEffect(() => {
    setMobileMenuOpen(false);
    setUserDropdownOpen(false);
    setMobileAccountOpen(false);
    setSearchOpen(false);
  }, [location.key]);

  const handleNavSearch = (e) => {
    e.preventDefault();
    if (!navSearch.trim() && navCategory === 'all') return;
    const params = new URLSearchParams();
    if (navSearch.trim()) params.append('q', navSearch.trim());
    if (navCategory !== 'all') {
      if (navCategory === 'lost' || navCategory === 'found') {
        params.append('type', navCategory.toUpperCase());
      } else {
        params.append('category', navCategory);
      }
    }
    navigate(`/search?${params.toString()}`);
  };

  useEffect(() => {
    if (!userDropdownOpen && !mobileAccountOpen && !searchOpen) return;
    const handleClickOutside = (e) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target)) {
        setUserDropdownOpen(false);
      }
      if (mobileDropdownRef.current && !mobileDropdownRef.current.contains(e.target)) {
        setMobileAccountOpen(false);
      }
      if (searchPanelRef.current && !searchPanelRef.current.contains(e.target)) {
        setSearchOpen(false);
      }
    };
    const handleEscape = (e) => {
      if (e.key === 'Escape') {
        setUserDropdownOpen(false);
        setMobileAccountOpen(false);
        setSearchOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [mobileAccountOpen, searchOpen, userDropdownOpen]);

  const navLinks = [
    { to: '/', label: 'Trang chủ' },
    { to: '/search', label: 'Tìm kiếm vật phẩm' },
    { to: '/report-lost', label: 'Báo mất đồ' },
    { to: '/report-found', label: 'Báo nhặt được' },
    { to: '/guide', label: 'Hướng dẫn' },
  ];

  const handleLogout = () => {
    logout();
    setUserDropdownOpen(false);
    navigate('/');
  };

  return (
    <header data-sticky-header className="sticky top-0 z-40 bg-white/95 backdrop-blur-md border-b border-hairline shadow-navbar">
      {/* Top DNTU Branding Announcement Banner */}
      <div className="bg-[#8F1822] text-white py-1.5 px-4 text-[11px] font-medium border-b border-white/10">
        <div className="page-container flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2">
            <span className="inline-flex min-w-0 items-center gap-1.5 text-white/95 font-semibold">
              <Building2 className="h-3.5 w-3.5 shrink-0 text-champagne-300" />
              <span className="truncate">Đại học Công nghệ Đồng Nai (DNTU)</span>
            </span>
            <span className="hidden sm:inline text-white/40">|</span>
            <span className="hidden sm:inline text-white/80">Cổng tiếp nhận & hỗ trợ tìm kiếm đồ thất lạc</span>
          </div>
          <div className="ml-auto flex items-center gap-4 text-white/85">
            <span className="hidden md:inline-flex items-center gap-1"><Phone className="h-3 w-3 text-champagne-300" /> Hotline: 0251 3 999 888</span>
            <span className="hidden lg:inline-flex items-center gap-1"><Mail className="h-3 w-3 text-champagne-300" /> unifind@dntu.edu.vn</span>
            <span className="text-champagne-300 font-serif italic hidden sm:inline">Tri thức - Kiến tạo tương lai</span>
          </div>
        </div>
      </div>

      <div className="w-full max-w-[1760px] mx-auto px-[clamp(16px,3vw,40px)] h-[4.5rem] flex items-center justify-between gap-2 2xl:gap-4 min-w-0">
        {/* LEFT: Logo */}
        <Link to="/" className="flex items-center gap-2 group shrink-0">
          <DNTULogo size="md" compactOnMobile />
        </Link>

        {/* CENTER: Desktop Nav Links */}
        <nav className="hidden xl:flex items-center gap-0.5 2xl:gap-2 min-w-0">
          {navLinks.map((link) => (
            <NavLink
              key={link.to}
              to={link.to}
              className={({ isActive }) =>
                `px-2 2xl:px-3.5 py-2 text-[12px] 2xl:text-[13.5px] font-semibold whitespace-nowrap transition-all duration-200 rounded-lg ${
                  isActive
                    ? 'text-accent bg-accent-tint ring-1 ring-accent-border/80 font-bold'
                    : 'text-ink-slate hover:text-accent hover:bg-paper-panel'
                }`
              }
            >
              {link.label}
            </NavLink>
          ))}
        </nav>

        {/* RIGHT: Search + User / Auth actions */}
        <div className="hidden xl:flex items-center gap-2 2xl:ml-4 2xl:gap-3 shrink-0">
          <div className="relative" ref={searchPanelRef}>
            <button
              type="button"
              onClick={() => setSearchOpen(open => !open)}
              className={`inline-flex h-9 w-9 items-center justify-center rounded-full border transition-colors ${searchOpen ? 'border-accent bg-accent-tint text-accent' : 'border-[#E4DDD5] bg-[#F5F2EB] text-ink-slate hover:border-accent hover:text-accent'}`}
              aria-expanded={searchOpen}
              aria-controls="header-search-panel"
              aria-label={searchOpen ? 'Đóng tìm kiếm' : 'Mở tìm kiếm vật phẩm'}
              title="Tìm kiếm vật phẩm"
            >
              <Search className="w-4 h-4" />
            </button>

            {searchOpen && (
              <form
                id="header-search-panel"
                onSubmit={handleNavSearch}
                className="absolute right-0 top-full z-50 mt-2 flex w-[min(32rem,calc(100vw-2rem))] items-center gap-1 rounded-2xl border border-[#E4DDD5] bg-white p-2 shadow-landing-lg"
              >
                <div className="relative flex items-center shrink-0">
                  <select
                    value={navCategory}
                    onChange={(e) => setNavCategory(e.target.value)}
                    className="appearance-none bg-[#F5F2EB] rounded-xl text-[11.5px] leading-5 font-semibold text-ink-slate hover:text-ink focus:outline-none focus:ring-2 focus:ring-accent/15 pl-2 pr-6 py-2 cursor-pointer"
                    aria-label="Lọc danh mục"
                  >
                    <option value="all">Tất cả</option>
                    <option value="lost">Đồ mất</option>
                    <option value="found">Nhặt được</option>
                    <option value="Thẻ sinh viên">Thẻ SV</option>
                    <option value="Thiết bị điện tử">Điện tử</option>
                    <option value="Chìa khóa">Chìa khóa</option>
                    <option value="Ví / Bóp">Ví tiền</option>
                  </select>
                  <ChevronDown className="w-3 h-3 text-ink-muted pointer-events-none absolute right-2 top-1/2 -translate-y-1/2" />
                </div>

                <div className="relative flex min-w-0 flex-1 items-center rounded-xl bg-[#F5F2EB] px-2 focus-within:bg-white focus-within:ring-2 focus-within:ring-accent/15">
                  <DeferredSearchInput
                    value={navSearch}
                    onChange={setNavSearch}
                    onSelect={item => navigate('/items/' + item.id)}
                    category={['all','lost','found'].includes(navCategory) ? 'all' : navCategory}
                    type={['lost','found'].includes(navCategory) ? navCategory.toUpperCase() : 'all'}
                    placeholder="Tìm đồ thất lạc..."
                    className="w-full min-w-0 bg-transparent px-1 py-2 text-xs text-ink placeholder:text-ink-muted/80 focus:outline-none"
                  />
                  {navSearch && (
                    <button type="button" onClick={() => setNavSearch('')} className="p-1 text-ink-muted hover:text-ink" aria-label="Xóa từ khóa">
                      <X className="w-3 h-3" />
                    </button>
                  )}
                </div>

                <button type="submit" className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-accent text-white transition-colors hover:bg-burgundy-700 active:scale-95" aria-label="Tìm kiếm">
                  <Search className="w-4 h-4" />
                </button>
              </form>
            )}
          </div>

          {user ? (
            <>
              {/* Notification Bell */}
              <Link
                to="/messages"
                className="relative p-2.5 text-ink-slate hover:text-accent hover:bg-paper-panel rounded-full transition-all"
                aria-label={`Tin nhắn${unreadMessages ? `, ${unreadMessages} chưa đọc` : ''}`}
                title="Tin nhắn"
              >
                <MessageCircle className="w-5 h-5" />
                {unreadMessages > 0 && (
                  <span className="unifind-count-badge" aria-hidden="true">{unreadMessagesLabel}</span>
                )}
              </Link>
              <Link
                to="/notifications"
                className="relative p-2.5 text-ink-slate hover:text-accent hover:bg-paper-panel rounded-full transition-all"
                aria-label={`Thông báo${unreadNotifications ? `, ${unreadNotifications} chưa đọc` : ''}`}
              >
                <Bell className="w-5 h-5" />
                {unreadNotifications > 0 && (
                  <span className="unifind-count-badge" aria-hidden="true">{unreadNotificationsLabel}</span>
                )}
              </Link>

              {/* User Dropdown */}
              <div className="relative" ref={dropdownRef}>
                <button
                  type="button"
                  onClick={() => setUserDropdownOpen(!userDropdownOpen)}
                  className="unifind-account-trigger"
                  aria-expanded={userDropdownOpen}
                  aria-haspopup="menu"
                  aria-label={`Mở menu tài khoản của ${accountName}`}
                >
                  <Avatar name={accountName} src={user.avatar} size="md" />
                  <ChevronDown className={`unifind-account-chevron ${userDropdownOpen ? 'rotate-180' : ''}`} aria-hidden="true" />
                </button>

                {userDropdownOpen && (
                  <div className="unifind-account-dropdown absolute right-0 mt-2 w-[min(18rem,calc(100vw-1rem))] bg-white rounded-card shadow-landing-lg border border-hairline py-1.5 z-50 animate-scaleIn" role="menu">
                    <div className="flex items-center gap-3 px-4 py-3 border-b border-hairline/60 bg-paper-soft">
                      <Avatar name={accountName} src={user.avatar} size="md" />
                      <div className="min-w-0">
                        <p className="text-[11px] font-semibold uppercase text-ink-muted tracking-wider">Tài khoản</p>
                        <p className="text-sm font-bold text-ink truncate">{accountName}</p>
                        <p className="text-xs text-ink-muted truncate">{accountRole}</p>
                      </div>
                    </div>

                    <Link
                      to="/messages"
                      onClick={() => setUserDropdownOpen(false)}
                      className="flex items-center gap-2.5 px-4 py-2.5 text-sm text-ink-slate hover:text-accent hover:bg-paper-panel transition-colors"
                    >
                      <MessageCircle className="w-4 h-4 text-ink-muted" />
                      Tin nhắn
                      {unreadMessages > 0 && <span className="ml-auto unifind-inline-badge">{unreadMessagesLabel}</span>}
                    </Link>
                    <Link
                      to="/profile"
                      onClick={() => setUserDropdownOpen(false)}
                      className="flex items-center gap-2.5 px-4 py-2.5 text-sm text-ink-slate hover:text-accent hover:bg-paper-panel transition-colors"
                    >
                      <User className="w-4 h-4 text-ink-muted" />
                      Hồ sơ cá nhân
                    </Link>
                    <Link
                      to="/student-card"
                      onClick={() => setUserDropdownOpen(false)}
                      className="flex items-center gap-2.5 px-4 py-2.5 text-sm text-ink-slate hover:text-accent hover:bg-paper-panel transition-colors"
                    >
                      <CreditCard className="w-4 h-4 text-ink-muted" />
                      Thẻ sinh viên
                    </Link>
                    <Link
                      to="/my-posts"
                      onClick={() => setUserDropdownOpen(false)}
                      className="flex items-center gap-2.5 px-4 py-2.5 text-sm text-ink-slate hover:text-accent hover:bg-paper-panel transition-colors"
                    >
                      <FileText className="w-4 h-4 text-ink-muted" />
                      Bài đăng của tôi
                    </Link>
                    <Link
                      to="/my-claims"
                      onClick={() => setUserDropdownOpen(false)}
                      className="flex items-center gap-2.5 px-4 py-2.5 text-sm text-ink-slate hover:text-accent hover:bg-paper-panel transition-colors"
                    >
                      <CheckSquare className="w-4 h-4 text-ink-muted" />
                      Yêu cầu nhận lại
                    </Link>

                    {(user.role?.toUpperCase() === ROLES.STAFF || user.role?.toUpperCase() === ROLES.ADMIN) && (
                      <Link
                        to={user.role?.toUpperCase() === ROLES.ADMIN ? '/admin' : '/staff'}
                        onClick={() => setUserDropdownOpen(false)}
                        className="flex items-center gap-2.5 px-4 py-2.5 text-sm font-semibold text-accent hover:bg-accent-tint border-t border-hairline/60 transition-colors"
                      >
                        <Shield className="w-4 h-4 text-accent" />
                        {user.role?.toUpperCase() === ROLES.ADMIN ? 'Trang Quản trị' : 'Trang Quản lý Staff'}
                      </Link>
                    )}

                    <button
                      onClick={handleLogout}
                      className="w-full flex items-center gap-2.5 px-4 py-2.5 text-sm font-medium text-accent hover:bg-red-50 border-t border-hairline/60 transition-colors"
                    >
                      <LogOut className="w-4 h-4" />
                      Đăng xuất
                    </button>
                  </div>
                )}
              </div>
            </>
          ) : (
            <div className="flex items-center gap-2">
              <Link
                to="/login"
                className="flex items-center gap-2 pl-2 pr-3.5 py-1.5 rounded-full border border-hairline hover:border-accent hover:bg-accent-tint text-ink hover:text-accent transition-all duration-200 shadow-2xs bg-white group"
              >
                <div className="w-7 h-7 rounded-full bg-paper-soft border border-hairline flex items-center justify-center text-ink-muted group-hover:text-accent group-hover:bg-white transition-colors">
                  <User className="w-3.5 h-3.5" />
                </div>
                <span className="text-[13px] font-semibold">Đăng nhập</span>
              </Link>
            </div>
          )}
        </div>

        <div className="xl:hidden flex items-center gap-1 shrink-0">
          {user && (
            <div className="relative" ref={mobileDropdownRef}>
              <button
                type="button"
                onClick={() => setMobileAccountOpen(open => !open)}
                className="unifind-account-trigger"
                aria-expanded={mobileAccountOpen}
                aria-haspopup="menu"
                aria-label={`Mở menu tài khoản của ${accountName}`}
              >
                <Avatar name={accountName} src={user.avatar} size="md" />
                <ChevronDown className={`unifind-account-chevron ${mobileAccountOpen ? 'rotate-180' : ''}`} aria-hidden="true" />
              </button>
              {mobileAccountOpen && (
                <div className="unifind-account-dropdown absolute right-0 mt-2 w-[min(18rem,calc(100vw-1rem))] bg-white rounded-card shadow-landing-lg border border-hairline py-1.5 z-50 animate-scaleIn" role="menu">
                  <div className="flex items-center gap-3 px-4 py-3 border-b border-hairline/60 bg-paper-soft">
                    <Avatar name={accountName} src={user.avatar} size="md" />
                    <div className="min-w-0">
                      <p className="text-[11px] font-semibold uppercase text-ink-muted tracking-wider">Tài khoản</p>
                      <p className="text-sm font-bold text-ink truncate">{accountName}</p>
                      <p className="text-xs text-ink-muted truncate">{accountRole}</p>
                    </div>
                  </div>
                  <Link to="/messages" onClick={() => setMobileAccountOpen(false)} className="flex items-center gap-2.5 px-4 py-2.5 text-sm text-ink-slate hover:text-accent hover:bg-paper-panel">
                    <MessageCircle className="w-4 h-4 text-ink-muted" /> Tin nhắn
                    {unreadMessages > 0 && <span className="ml-auto unifind-inline-badge">{unreadMessagesLabel}</span>}
                  </Link>
                  <Link to="/notifications" onClick={() => setMobileAccountOpen(false)} className="flex items-center gap-2.5 px-4 py-2.5 text-sm text-ink-slate hover:text-accent hover:bg-paper-panel">
                    <Bell className="w-4 h-4 text-ink-muted" /> Thông báo
                    {unreadNotifications > 0 && <span className="ml-auto unifind-inline-badge">{unreadNotificationsLabel}</span>}
                  </Link>
                  <Link to="/profile" onClick={() => setMobileAccountOpen(false)} className="flex items-center gap-2.5 px-4 py-2.5 text-sm text-ink-slate hover:text-accent hover:bg-paper-panel"><User className="w-4 h-4 text-ink-muted" /> Hồ sơ cá nhân</Link>
                  <Link to="/student-card" onClick={() => setMobileAccountOpen(false)} className="flex items-center gap-2.5 px-4 py-2.5 text-sm text-ink-slate hover:text-accent hover:bg-paper-panel"><CreditCard className="w-4 h-4 text-ink-muted" /> Thẻ sinh viên</Link>
                  <Link to="/my-posts" onClick={() => setMobileAccountOpen(false)} className="flex items-center gap-2.5 px-4 py-2.5 text-sm text-ink-slate hover:text-accent hover:bg-paper-panel"><FileText className="w-4 h-4 text-ink-muted" /> Bài đăng của tôi</Link>
                  <Link to="/my-claims" onClick={() => setMobileAccountOpen(false)} className="flex items-center gap-2.5 px-4 py-2.5 text-sm text-ink-slate hover:text-accent hover:bg-paper-panel"><CheckSquare className="w-4 h-4 text-ink-muted" /> Yêu cầu nhận lại</Link>
                  {(user.role?.toUpperCase() === ROLES.STAFF || user.role?.toUpperCase() === ROLES.ADMIN) && (
                    <Link to={user.role?.toUpperCase() === ROLES.ADMIN ? '/admin' : '/staff'} onClick={() => setMobileAccountOpen(false)} className="flex items-center gap-2.5 px-4 py-2.5 text-sm font-semibold text-accent hover:bg-accent-tint border-t border-hairline/60"><Shield className="w-4 h-4" /> {user.role?.toUpperCase() === ROLES.ADMIN ? 'Trang Quản trị' : 'Trang Quản lý Staff'}</Link>
                  )}
                  <button type="button" onClick={() => { setMobileAccountOpen(false); handleLogout(); }} className="w-full flex items-center gap-2.5 px-4 py-2.5 text-sm font-medium text-accent hover:bg-red-50 border-t border-hairline/60"><LogOut className="w-4 h-4" /> Đăng xuất</button>
                </div>
              )}
            </div>
          )}
          <button
            type="button"
            onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
            className="p-2 rounded-xl text-ink-slate hover:bg-paper-panel transition-colors"
            aria-label={mobileMenuOpen ? 'Đóng menu' : 'Mở menu'}
          >
            {mobileMenuOpen ? <X className="w-6 h-6" /> : <Menu className="w-6 h-6" />}
          </button>
        </div>
      </div>

      {/* Mobile Menu Drawer */}
      {mobileMenuOpen && (
        <div className="absolute left-0 right-0 top-full xl:hidden bg-white border-b border-hairline px-4 pt-3 pb-[max(1.25rem,env(safe-area-inset-bottom))] space-y-2 animate-fadeIn shadow-lg max-h-[calc(100dvh-6.5rem)] overflow-y-auto overscroll-contain">
          {/* Mobile Search Bar */}
          <form
            onSubmit={(e) => {
              handleNavSearch(e);
              setMobileMenuOpen(false);
            }}
            className="flex items-center bg-[#F5F2EB] rounded-xl px-3 py-2 border border-[#E4DDD5] focus-within:border-accent focus-within:bg-white transition-all shadow-2xs mb-2"
          >
            <Search className="w-4 h-4 text-ink-muted mr-2 shrink-0" />
            <DeferredSearchInput
              value={navSearch}
              onChange={setNavSearch}
              onSelect={item => { setMobileMenuOpen(false); navigate('/items/' + item.id); }}
              category={['all','lost','found'].includes(navCategory) ? 'all' : navCategory}
              type={['lost','found'].includes(navCategory) ? navCategory.toUpperCase() : 'all'}
              placeholder="Tìm kiếm đồ thất lạc..."
              className="w-full min-w-0 bg-transparent text-sm text-ink placeholder:text-ink-muted/80 focus:outline-none"
            />
            {navSearch && (
              <button
                type="button"
                onClick={() => setNavSearch('')}
                className="p-1 text-ink-muted hover:text-ink mr-1"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
            <button
              type="submit"
              className="w-7 h-7 rounded-lg bg-accent text-white flex items-center justify-center shrink-0 shadow-2xs active:scale-95"
              aria-label="Tìm kiếm"
            >
              <Search className="w-3.5 h-3.5" />
            </button>
          </form>

          {navLinks.map((link) => (
            <NavLink
              key={link.to}
              to={link.to}
              onClick={() => setMobileMenuOpen(false)}
              className={({ isActive }) =>
                `block px-3.5 py-2.5 rounded-xl text-sm font-semibold transition-all ${
                  isActive ? 'bg-accent-tint text-accent ring-1 ring-accent-border/80' : 'text-ink-slate hover:bg-paper-panel'
                }`
              }
            >
              {link.label}
            </NavLink>
          ))}

          {user ? (
            <div className="pt-3 border-t border-hairline space-y-1">
              <Link
                to="/notifications"
                onClick={() => setMobileMenuOpen(false)}
                className="flex items-center justify-between px-3.5 py-2 rounded-lg text-sm font-medium text-ink-slate hover:bg-paper-panel"
              >
                <span>Thông báo hệ thống</span>
                {unreadNotifications > 0 && <span className="unifind-inline-badge">{unreadNotificationsLabel}</span>}
              </Link>
              <Link
                to="/messages"
                onClick={() => setMobileMenuOpen(false)}
                className="flex items-center justify-between gap-3 px-3.5 py-2 rounded-lg text-sm font-medium text-ink-slate hover:bg-paper-panel"
              >
                <span>Tin nhắn</span>
                {unreadMessages > 0 && <span className="unifind-inline-badge">{unreadMessagesLabel}</span>}
              </Link>
              <Link
                to="/profile"
                onClick={() => setMobileMenuOpen(false)}
                className="block px-3.5 py-2 rounded-lg text-sm font-medium text-ink-slate hover:bg-paper-panel"
              >
                Hồ sơ cá nhân
              </Link>
              <Link
                to="/student-card"
                onClick={() => setMobileMenuOpen(false)}
                className="block px-3.5 py-2 rounded-lg text-sm font-medium text-ink-slate hover:bg-paper-panel"
              >
                Thẻ sinh viên
              </Link>
              <Link
                to="/my-posts"
                onClick={() => setMobileMenuOpen(false)}
                className="block px-3.5 py-2 rounded-lg text-sm font-medium text-ink-slate hover:bg-paper-panel"
              >
                Bài đăng của tôi
              </Link>
              <Link
                to="/my-claims"
                onClick={() => setMobileMenuOpen(false)}
                className="block px-3.5 py-2 rounded-lg text-sm font-medium text-ink-slate hover:bg-paper-panel"
              >
                Yêu cầu nhận lại
              </Link>

              {(user.role?.toUpperCase() === ROLES.STAFF || user.role?.toUpperCase() === ROLES.ADMIN) && (
                <Link
                  to={user.role?.toUpperCase() === ROLES.ADMIN ? '/admin' : '/staff'}
                  onClick={() => setMobileMenuOpen(false)}
                  className="block px-3.5 py-2 rounded-lg text-sm font-semibold text-accent bg-accent-tint"
                >
                  {user.role?.toUpperCase() === ROLES.ADMIN ? 'Trang Quản trị' : 'Trang Quản lý Staff'}
                </Link>
              )}

              <button
                onClick={() => { setMobileMenuOpen(false); handleLogout(); }}
                className="w-full text-left px-3.5 py-2 rounded-lg text-sm font-semibold text-accent hover:bg-red-50"
              >
                Đăng xuất
              </button>
            </div>
          ) : (
            <div className="pt-3 border-t border-hairline">
              <Link to="/login" onClick={() => setMobileMenuOpen(false)}>
                <Button variant="primary" className="w-full">Đăng nhập</Button>
              </Link>
            </div>
          )}
        </div>
      )}
    </header>
  );
}
