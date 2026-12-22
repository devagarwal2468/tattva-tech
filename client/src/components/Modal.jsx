import React, { useEffect, useRef } from 'react';
import { X } from 'lucide-react';

// How many modals are open: the page behind stays locked until the last one closes.
let openModals = 0;

/**
 * Shared modal shell for the public pages (service details, case study, article reader,
 * product details, job application). Same look as before; adds what every modal needs:
 * Esc closes, clicking the dark backdrop closes, the page behind does not scroll,
 * keyboard focus moves into the dialog, stays there, and returns to the opener on close.
 */
export default function Modal({ onClose, label, maxWidth = 'max-w-2xl', className = '', children }) {
  const panelRef = useRef(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const opener = document.activeElement;
    const panel = panelRef.current;
    panel?.focus({ preventScroll: true });

    openModals += 1;
    document.body.classList.add('modal-open');
    document.body.style.overflow = 'hidden';

    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !panel) return;
      const focusable = [...panel.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')].filter(
        (el) => el.getClientRects().length > 0
      );
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (event.shiftKey && (active === first || active === panel || !panel.contains(active))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !panel.contains(active))) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown);

    return () => {
      document.removeEventListener('keydown', onKeyDown);
      openModals -= 1;
      if (openModals <= 0) {
        openModals = 0;
        document.body.classList.remove('modal-open');
        document.body.style.overflow = '';
      }
      if (opener instanceof HTMLElement && document.contains(opener)) opener.focus({ preventScroll: true });
    };
  }, []);

  return (
    <div
      className="tilt-exempt-modal fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-sm animate-fadeIn text-left"
      onMouseDown={(event) => {
        // Only a press that starts on the backdrop closes (not a text selection dragged out of the dialog).
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        className={`bg-white rounded-3xl ${maxWidth} w-full p-6 sm:p-8 shadow-2xl border border-slate-200 relative max-h-[90vh] overflow-y-auto overscroll-contain focus:outline-none ${className}`}
      >
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="absolute top-5 right-5 p-2 rounded-full text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition-colors"
        >
          <X className="w-5 h-5" aria-hidden="true" />
        </button>
        {children}
      </div>
    </div>
  );
}
