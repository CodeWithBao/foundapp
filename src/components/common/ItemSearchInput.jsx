import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation } from 'react-router-dom';
import { Package, Search } from 'lucide-react';
import itemService from '../../services/itemService';

export default function ItemSearchInput({ value, onChange, onSelect, className, placeholder, category = 'all', type = 'all', reuseResults = false, suppliedResults = null, suppliedError = false }) {
  const inputRef = useRef(null);
  const panelRef = useRef(null);
  const location = useLocation();
  const id = useId();
  const [focused, setFocused] = useState(false);
  const [composing, setComposing] = useState(false);
  const [result, setResult] = useState(null);
  const [failedKey, setFailedKey] = useState('');
  const [activeIndex, setActiveIndex] = useState(-1);
  const [box, setBox] = useState(null);
  const query = value.trim().slice(0, 200);
  const queryKey = JSON.stringify([query, category, type]);
  const open = focused && !composing && query.length >= 2;
  const data = reuseResults ? suppliedResults : result?.key === queryKey ? result.data : null;
  const failed = reuseResults ? suppliedError : failedKey === queryKey;
  const rows = (data?.items || []).slice(0, 6);

  useEffect(() => { setFocused(false); setActiveIndex(-1); }, [location.pathname]);
  useEffect(() => { setActiveIndex(-1); }, [queryKey]);
  useEffect(() => {
    if (!open || reuseResults) return;
    let live = true;
    const timer = setTimeout(async () => {
      try {
        const page = await itemService.getItemsPage({ search: query, category, type, page: 1, limit: 6 });
        if (live) { setResult({key:queryKey,data:page}); setFailedKey(''); }
      } catch {
        if (live) { setResult(null); setFailedKey(queryKey); }
      }
    }, 450);
    return () => { live = false; clearTimeout(timer); };
  }, [open, query, queryKey, category, type, reuseResults]);

  useEffect(() => {
    if (!open) return;
    const reposition = () => {
      const rect = inputRef.current?.getBoundingClientRect();
      if (!rect || !rect.width || rect.bottom < 0 || rect.top > window.innerHeight) { setBox(null); return; }
      const viewport = window.visualViewport;
      const bottom = viewport ? viewport.height + viewport.offsetTop : window.innerHeight;
      const width = Math.min(Math.max(rect.width, 310), window.innerWidth - 24, 560);
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
      const below = bottom - rect.bottom - 10;
      const above = rect.top - (viewport?.offsetTop || 0) - 10;
      const useAbove = below < 145 && above > below;
      setBox({ left, width, ...(useAbove ? {bottom:window.innerHeight - rect.top + 7} : {top:rect.bottom + 7}), maxHeight: Math.max(70, Math.min(360, useAbove ? above : below)) });
    };
    reposition();
    const outside = event => {
      if (!inputRef.current?.contains(event.target) && !panelRef.current?.contains(event.target)) setFocused(false);
    };
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    window.visualViewport?.addEventListener('resize', reposition);
    window.visualViewport?.addEventListener('scroll', reposition);
    document.addEventListener('pointerdown', outside);
    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
      window.visualViewport?.removeEventListener('resize', reposition);
      window.visualViewport?.removeEventListener('scroll', reposition);
      document.removeEventListener('pointerdown', outside);
    };
  }, [open]);

  function choose(item) {
    setFocused(false);
    setActiveIndex(-1);
    inputRef.current?.blur();
    onSelect(item);
  }
  function onKeyDown(event) {
    if (event.nativeEvent.isComposing || composing) return;
    if (event.key === 'Escape') { setFocused(false); return; }
    if (!open) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!rows.length) return;
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      setActiveIndex(i => i < 0 ? (delta === 1 ? 0 : rows.length - 1) : (i + delta + rows.length) % rows.length);
    } else if (event.key === 'Enter') {
      if (rows[activeIndex]) { event.preventDefault(); choose(rows[activeIndex]); }
      else setFocused(false);
    }
  }
  useEffect(() => {
    if (activeIndex >= 0) document.getElementById(id + '-' + activeIndex)?.scrollIntoView({block:'nearest'});
  }, [activeIndex,id]);

  return <div className="min-w-0 flex-1">
    <input ref={inputRef} type="text" maxLength={200} value={value} className={className} placeholder={placeholder}
      autoComplete="off" role="combobox" aria-label={placeholder} aria-autocomplete="list"
      aria-expanded={Boolean(open && box)} aria-controls={id} aria-activedescendant={open && rows[activeIndex] ? id+'-'+activeIndex : undefined}
      onFocus={() => setFocused(true)} onChange={e=>{onChange(e.target.value);setFocused(true);}}
      onBlur={e=>{if (!panelRef.current?.contains(e.relatedTarget)) setFocused(false);}}
      onCompositionStart={()=>setComposing(true)} onCompositionEnd={()=>setComposing(false)} onKeyDown={onKeyDown}/>
    {open && box && createPortal(<div ref={panelRef} style={box} className="fixed z-[110] overflow-y-auto overscroll-contain rounded-xl border border-[#E8E2DD] bg-white shadow-xl text-gray-900">
      <div className="px-3 py-2 text-xs font-semibold text-gray-500 border-b">Gợi ý vật phẩm trên UniFind</div>
      <div id={id} role="listbox" aria-label="Vật phẩm phù hợp">
        {rows.map((item,i)=><div key={item.id} id={id+'-'+i} role="option" aria-selected={i===activeIndex} onPointerDown={e=>e.preventDefault()} onClick={()=>choose(item)} className={'flex items-center gap-3 px-3 py-2 cursor-pointer border-b border-stone-100 '+(i===activeIndex?'bg-red-50':'hover:bg-stone-50')}>
          <div className="w-11 h-11 rounded-md overflow-hidden bg-stone-100 shrink-0 flex items-center justify-center">
            {item.images?.[0] ? <img src={item.images[0]} alt="" className="w-full h-full object-cover" loading="lazy" onError={e=>{e.currentTarget.style.visibility='hidden';}}/> : <Package className="w-5 h-5 text-stone-400"/>}
          </div>
          <div className="min-w-0 flex-1"><div className="text-sm font-semibold truncate">{item.title}</div><div className="text-xs text-gray-500 truncate">{item.categoryName || item.category} · {item.locationName || item.location}</div></div>
          <span className={'text-[10px] shrink-0 font-medium rounded-full px-2 py-1 '+(item.status==='RETURNED'?'bg-stone-100 text-stone-600':item.type==='FOUND'?'bg-green-50 text-green-700':'bg-red-50 text-red-700')}>{item.status==='RETURNED'?'Đã hoàn trả':item.type==='FOUND'?'Nhặt được':'Báo mất'}</span>
        </div>)}
      </div>
      {!data && <div role="status" className="px-3 py-4 text-sm text-gray-500">{failed?'Không tải được gợi ý. Hãy thử tìm kiếm.':'Đang tìm vật phẩm…'}</div>}
      {data && !rows.length && <div role="status" className="px-3 py-4 text-sm text-gray-500">Không tìm thấy vật phẩm phù hợp.</div>}
      {data && rows.length>0 && <div className="px-3 py-2 text-xs text-[#981B1E] flex gap-2 items-center"><Search className="w-3.5 h-3.5"/> Nhấn Tìm kiếm để xem toàn bộ {data.total} kết quả.</div>}
    </div>,document.body)}
  </div>;
}
