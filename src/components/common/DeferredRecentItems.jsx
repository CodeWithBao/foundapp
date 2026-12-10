import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { Package } from 'lucide-react';
import LoadingSkeleton from './LoadingSkeleton';

const DeferredItemCard = lazy(() => import('./ItemCard'));

export default function DeferredRecentItems({ loading, items, onItemClick }) {
  const containerRef = useRef(null);
  const [isNearViewport, setIsNearViewport] = useState(false);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return undefined;
    if (!('IntersectionObserver' in window)) {
      setIsNearViewport(true);
      return undefined;
    }

    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      setIsNearViewport(true);
      observer.disconnect();
    }, { rootMargin: '300px 0px' });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);

  if (loading) {
    return (
      <div ref={containerRef}>
        <LoadingSkeleton type="card" count={4} className="lg:grid-cols-2" compactOnMobile />
      </div>
    );
  }
  if (!items.length) {
    return (
      <div className="bg-white rounded-2xl p-10 text-center border border-hairline">
        <Package className="w-10 h-10 text-ink-muted mx-auto mb-2" />
        <p className="text-ink-slate font-medium text-sm">Chưa có bài đăng nào trong mục này.</p>
      </div>
    );
  }

  if (!isNearViewport) {
    return (
      <div ref={containerRef}>
        <LoadingSkeleton type="card" count={4} className="lg:grid-cols-2" compactOnMobile />
      </div>
    );
  }

  return (
    <div className="grid grid-cols-2 gap-2.5 sm:gap-4">
      {items.map(item => (
        <Suspense key={item.id} fallback={<LoadingSkeleton type="card" compactOnMobile />}>
          <DeferredItemCard item={item} compactOnMobile onClick={onItemClick} />
        </Suspense>
      ))}
    </div>
  );
}
