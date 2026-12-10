import { useLocation } from 'react-router-dom';

export default function DNTUOwlLauncher({ onOpen }) {
  const location = useLocation();
  const isMessagesPage = location.pathname === '/messages';
  const isCampusMap = location.pathname === '/campus' || location.pathname.startsWith('/campus/');
  const isCompactWorkRoute = ['/report-lost', '/report-found', '/my-posts'].includes(location.pathname);

  return (
    <aside
      className={`dntu-owl-widget dntu-owl-launcher dntu-owl-idle ${isCampusMap ? 'dntu-owl-widget--campus' : ''} ${isCompactWorkRoute ? 'dntu-owl-widget--work-route' : ''} ${isMessagesPage ? 'dntu-owl-widget--messages' : ''}`}
      aria-live="polite"
    >
      <button
        type="button"
        className="dntu-owl-mascot"
        onClick={onOpen}
        aria-label="Mở Trợ lý Cú DNTU"
        title="Mở Trợ lý Cú DNTU"
      >
        <svg viewBox="0 0 64 64" width="88" height="88" role="img" aria-label="Cú DNTU" className="dntu-owl-launcher-icon">
          <circle cx="22" cy="29" r="13" fill="#FFF8F4" stroke="#981B1E" strokeWidth="4" />
          <circle cx="42" cy="29" r="13" fill="#FFF8F4" stroke="#981B1E" strokeWidth="4" />
          <circle cx="22" cy="29" r="4" fill="#981B1E" />
          <circle cx="42" cy="29" r="4" fill="#981B1E" />
          <path d="M28 37l4 5 4-5M15 16l-5-9 12 6M49 16l5-9-12 6M17 49q15 10 30 0" fill="none" stroke="#981B1E" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
    </aside>
  );
}
