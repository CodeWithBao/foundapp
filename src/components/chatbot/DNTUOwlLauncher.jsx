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
        <img
          src="/DNTU_Chatbot_Asset_Kit/DNTU_Chatbot_Asset_Kit/icons/ui/avatar-owl.png"
          alt="Cú DNTU"
          width="132"
          height="132"
          decoding="async"
        />
      </button>
    </aside>
  );
}
