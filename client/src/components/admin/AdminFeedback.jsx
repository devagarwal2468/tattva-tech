import React, { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AlertCircle, CheckCircle, RefreshCw, X } from 'lucide-react';

// Shared feedback pieces for the admin pages: a toast that stays visible above open
// dialogs (success or error), an inline "could not load" block with Retry, and the
// image checks done before an upload starts.

export function useAdminToast() {
  const [toast, setToast] = useState(null);
  const timer = useRef(null);

  const dismissToast = useCallback(() => {
    clearTimeout(timer.current);
    setToast(null);
  }, []);

  const show = useCallback((message, type) => {
    clearTimeout(timer.current);
    setToast({ message, type, id: Date.now() });
    // Errors stay longer so they can be read; both can be closed by hand.
    timer.current = setTimeout(() => setToast(null), type === 'error' ? 8000 : 3500);
  }, []);

  useEffect(() => () => clearTimeout(timer.current), []);

  const notify = useCallback((message) => show(message, 'success'), [show]);
  const notifyError = useCallback(
    (message) => show(message || 'Something went wrong. Please try again.', 'error'),
    [show]
  );

  return { toast, notify, notifyError, dismissToast };
}

export function AdminToast({ toast, onDismiss }) {
  if (!toast) return null;
  const isError = toast.type === 'error';
  // Rendered on <body> so it is never hidden behind a dialog or shifted by the page layout.
  // Phones: at the bottom, so it never covers a dialog's close button; desktop: top centre.
  return createPortal(
    <div className="fixed bottom-3 md:bottom-auto md:top-4 inset-x-4 z-[100] flex justify-center pointer-events-none">
      <div
        role={isError ? 'alert' : 'status'}
        data-testid="admin-toast"
        data-type={toast.type}
        className={`pointer-events-auto w-full max-w-sm p-3 rounded-xl border shadow-lg text-xs flex items-start gap-2 text-left ${
          isError
            ? 'bg-rose-50 border-rose-200 text-rose-800'
            : 'bg-emerald-50 border-emerald-200 text-emerald-800'
        }`}
      >
        {isError ? (
          <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
        ) : (
          <CheckCircle className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
        )}
        <span className="flex-1 break-words">{toast.message}</span>
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss message"
          className="shrink-0 rounded p-0.5 opacity-70 hover:opacity-100"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    </div>,
    document.body
  );
}

export function AdminLoadError({ message, onRetry }) {
  return (
    <div
      role="alert"
      data-testid="admin-load-error"
      className="p-5 bg-rose-50 border border-rose-200 rounded-2xl text-rose-700 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-left"
    >
      <div className="flex items-start gap-2">
        <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
        <span>{message}</span>
      </div>
      <button
        type="button"
        onClick={onRetry}
        className="self-start sm:self-auto px-4 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-lg text-xs font-semibold flex items-center gap-1.5"
      >
        <RefreshCw className="w-3.5 h-3.5" /> Retry
      </button>
    </div>
  );
}

// Same rules as the server (server/utils/fileUpload.js). Vercel rejects larger requests
// before they reach the API, so the check is done before uploading.
export const MAX_IMAGE_MB = 4;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

export const imageFileProblem = (file) => {
  if (!file) return null;
  if (!IMAGE_TYPES.includes(file.type) || !/\.(jpe?g|png|webp|gif)$/i.test(file.name)) {
    return 'Only image files (JPG, PNG, WEBP, GIF) are allowed.';
  }
  if (file.size > MAX_IMAGE_MB * 1024 * 1024) {
    return `Image is too large (${(file.size / (1024 * 1024)).toFixed(1)} MB). Maximum size is ${MAX_IMAGE_MB} MB.`;
  }
  return null;
};
