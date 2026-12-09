import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { getSeoForPath } from '../../seo/siteSeo';

function setMeta(attribute, value, content) {
  let element = document.head.querySelector(`meta[${attribute}="${value}"]`);
  if (!element) {
    element = document.createElement('meta');
    element.setAttribute(attribute, value);
    element.dataset.seo = 'true';
    document.head.appendChild(element);
  }
  element.setAttribute('content', content);
}

function setLink(rel, href) {
  let element = document.head.querySelector(`link[rel="${rel}"]`);
  if (!element) {
    element = document.createElement('link');
    element.setAttribute('rel', rel);
    element.dataset.seo = 'true';
    document.head.appendChild(element);
  }
  element.setAttribute('href', href);
}

export default function SeoHead() {
  const location = useLocation();

  useEffect(() => {
    const seo = getSeoForPath(location.pathname, location.search, { hostname: window.location.hostname });
    document.title = seo.title;
    document.documentElement.lang = 'vi';

    setMeta('name', 'description', seo.description);
    setMeta('name', 'robots', seo.robots);
    setMeta('property', 'og:type', seo.ogType);
    setMeta('property', 'og:site_name', 'UniFind DNTU');
    setMeta('property', 'og:locale', 'vi_VN');
    setMeta('property', 'og:title', seo.title);
    setMeta('property', 'og:description', seo.description);
    setMeta('property', 'og:image', seo.image);
    setMeta('property', 'og:image:width', '1200');
    setMeta('property', 'og:image:height', '630');
    setMeta('property', 'og:image:alt', 'UniFind DNTU - Tìm đồ thất lạc tại DNTU');
    setMeta('name', 'twitter:card', 'summary_large_image');
    setMeta('name', 'twitter:title', seo.title);
    setMeta('name', 'twitter:description', seo.description);
    setMeta('name', 'twitter:image', seo.image);

    const canonical = document.head.querySelector('link[rel="canonical"][data-seo="true"]');
    if (seo.canonical) setLink('canonical', seo.canonical);
    else canonical?.remove();

    document.head.querySelectorAll('script[type="application/ld+json"]').forEach(script => script.remove());
    seo.jsonLd.forEach(value => {
      const script = document.createElement('script');
      script.type = 'application/ld+json';
      script.dataset.seoJsonld = 'true';
      script.textContent = JSON.stringify(value);
      document.head.appendChild(script);
    });
  }, [location.pathname, location.search]);

  return null;
}
