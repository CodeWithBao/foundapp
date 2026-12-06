import { useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MoreHorizontal } from 'lucide-react';
import { Modal, ConfirmModal } from '../../components/common/Modal';

function DialogScope({ isOpen, onClose, busy, children }) {
  const root = useRef(null);
  const closeRef = useRef(onClose);
  useEffect(() => { closeRef.current = onClose; }, [onClose]);
  useEffect(() => {
    if (!isOpen) return;
    const previous = document.activeElement;
    const dialog = root.current?.querySelector('[role="dialog"]');
    if (!dialog) return;
    dialog.tabIndex = -1;
    const focusable = () => [...dialog.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex="0"]')].filter(node => node.getClientRects().length);
    const timer = setTimeout(() => (focusable().find(node => node.tagName !== 'BUTTON') || focusable()[0] || dialog).focus(), 0);
    const onKey = event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (!busy) closeRef.current?.();
      }
      if (event.key === 'Tab') {
        const nodes = focusable();
        const first = nodes[0];
        const last = nodes.at(-1);
        if (!first) { event.preventDefault(); dialog.focus(); }
        else if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) { event.preventDefault(); last.focus(); }
        else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('keydown', onKey, true);
      if (previous?.isConnected) previous.focus();
    };
  }, [isOpen, busy]);
  if (!isOpen) return null;
  return createPortal(<div ref={root} className="[&_button]:min-h-11 [&_button]:min-w-11">{children}</div>, document.body);
}

export function AdminModal(props) {
  return <DialogScope isOpen={props.isOpen} onClose={props.onClose} busy={props.closeDisabled}><Modal {...props} /></DialogScope>;
}

export function AdminConfirmModal(props) {
  return <DialogScope isOpen={props.isOpen} onClose={props.onClose} busy={props.loading}><ConfirmModal {...props} /></DialogScope>;
}

export function UserActionsMenu({ user, actions, disabled }) {
  const [position, setPosition] = useState(null);
  const trigger = useRef(null);
  const menu = useRef(null);
  const id = useId();
  const close = (restore = false) => {
    setPosition(null);
    if (restore) trigger.current?.focus();
  };
  useEffect(() => {
    if (!position) return;
    const nodes = [...menu.current.querySelectorAll('[role="menuitem"]:not(:disabled)')];
    nodes[0]?.focus();
    const outside = event => {
      if (!menu.current?.contains(event.target) && !trigger.current?.contains(event.target)) setPosition(null);
    };
    const reposition = event => { if (!menu.current?.contains(event.target)) setPosition(null); };
    document.addEventListener('pointerdown', outside);
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', reposition, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', reposition, true);
    };
  }, [position]);
  const open = () => {
    const rect = trigger.current.getBoundingClientRect();
    const viewport = window.visualViewport;
    const leftEdge = viewport?.offsetLeft || 0;
    const topEdge = viewport?.offsetTop || 0;
    const width = Math.min(256, (viewport?.width || window.innerWidth) - 16);
    const height = Math.min(actions.length * 46 + 12, (viewport?.height || window.innerHeight) - 16);
    const bottom = topEdge + (viewport?.height || window.innerHeight);
    setPosition({
      left: Math.max(leftEdge + 8, Math.min(rect.right - width, leftEdge + (viewport?.width || window.innerWidth) - width - 8)),
      top: Math.max(topEdge + 8, rect.bottom + height < bottom - 8 ? rect.bottom + 4 : Math.min(rect.top - height - 4, bottom - height - 8)),
      width,
      maxHeight: height,
    });
  };
  const onMenuKey = event => {
    const nodes = [...menu.current.querySelectorAll('[role="menuitem"]:not(:disabled)')];
    const current = nodes.indexOf(document.activeElement);
    if (event.key === 'Escape') { event.preventDefault(); close(true); }
    else if (event.key === 'Tab') close(true);
    else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault();
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? nodes.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + nodes.length) % nodes.length;
      nodes[index]?.focus();
    }
  };
  return <>
    <button ref={trigger} type="button" disabled={disabled} aria-label={`Thao tác với ${user.name || user.email}`} aria-haspopup="menu" aria-expanded={!!position} aria-controls={position ? id : undefined}
      className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-lg border border-cream-300 text-warm-gray-700 hover:bg-cream-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-burgundy-600 disabled:opacity-50"
      onClick={() => position ? close(true) : open()} onKeyDown={event => { if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); open(); } }}>
      <MoreHorizontal className="h-5 w-5" aria-hidden="true" />
    </button>
    {position && createPortal(<div ref={menu} id={id} role="menu" aria-label={`Thao tác tài khoản ${user.name || user.email}`} onKeyDown={onMenuKey}
      className="fixed overflow-y-auto overscroll-contain rounded-xl border border-cream-300 bg-white p-1 shadow-xl" style={{ ...position, zIndex: 'calc(var(--layer-modal, 90) + 1)' }}>
      {actions.map(action => <button key={action.label} type="button" role="menuitem" disabled={action.disabled} title={action.disabled ? action.disabledReason : undefined}
        className={`flex min-h-11 w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm hover:bg-cream-100 focus-visible:bg-cream-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-burgundy-600 disabled:cursor-not-allowed disabled:opacity-40 ${action.danger ? 'text-red-700' : 'text-text-dark'}`}
        onClick={() => { close(true); action.onClick(); }}>{action.label}</button>)}
    </div>, document.body)}
  </>;
}
