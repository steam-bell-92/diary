import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react';
import HTMLFlipBook from 'react-pageflip';
import { Feather } from 'lucide-react';
import DiaryPage from './DiaryPage';
import { DiaryBookContext, useDiaryBookPage } from './diaryBookContext';
import './PageFlip.css';

const EndpaperPage = forwardRef(function EndpaperPage(props, ref) {
  const { onCreateEntry } = useDiaryBookPage() || {};

  return (
    <div ref={ref} className="qp-page qp-endpaper">
      <div className="qp-page-paper-texture" aria-hidden="true" />
      <div className="qp-endpaper-inner">
        <Feather size={28} className="qp-endpaper-icon" aria-hidden="true" />
        <p className="qp-endpaper-quote">
          “Every quiet evening leaves a blank page waiting.”
        </p>
        <button
          type="button"
          className="qp-endpaper-btn"
          onClick={(e) => {
            e.stopPropagation();
            onCreateEntry?.();
          }}
          onMouseDownCapture={(e) => e.stopPropagation()}
          onTouchStartCapture={(e) => e.stopPropagation()}
          onPointerDownCapture={(e) => e.stopPropagation()}
        >
          Begin a New Entry
        </button>
      </div>
    </div>
  );
});

const PageFlip = forwardRef(function PageFlip(
  {
    entries,
    isMobile,
    currentPageIndex,
    onPageChange,
    onUpdateEntry,
    onToggleBookmark,
    onRequestDelete,
    onCreateEntry,
    focusEntryId,
    onFocusHandled,
    onBeforeFlip,
  },
  ref
) {
  const flipBookRef = useRef(null);
  const stageRef = useRef(null);
  const [dimensions, setDimensions] = useState({ width: 460, height: 600 });

  useEffect(() => {
    let pendingResize = false;

    const computeSize = () => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;

      if (vw <= 820) {
        return {
          width: Math.max(280, Math.min(vw - 28, 460)),
          height: Math.max(400, Math.min(vh - 150, 660)),
        };
      }

      const maxTotalW = Math.min(vw - 96, 1060);
      return {
        width: Math.max(340, Math.floor(maxTotalW / 2)),
        height: Math.max(460, Math.min(vh - 165, 680)),
      };
    };

    const isEditing = () => {
      const active = document.activeElement;
      if (!active) return false;
      return (
        active.tagName === 'INPUT' ||
        active.tagName === 'TEXTAREA' ||
        active.tagName === 'SELECT' ||
        active.isContentEditable
      );
    };

    // Changing dimensions remounts the flipbook, so never resize while the
    // user is typing (e.g. a mobile keyboard opening resizes the viewport).
    const applySize = () => {
      if (isEditing()) {
        pendingResize = true;
        return;
      }
      pendingResize = false;
      const next = computeSize();
      setDimensions((prev) =>
        prev.width === next.width && prev.height === next.height ? prev : next
      );
    };

    const handleFocusOut = () => {
      if (!pendingResize) return;
      window.setTimeout(() => {
        if (!isEditing()) applySize();
      }, 80);
    };

    applySize();
    window.addEventListener('resize', applySize);
    window.addEventListener('focusout', handleFocusOut);
    return () => {
      window.removeEventListener('resize', applySize);
      window.removeEventListener('focusout', handleFocusOut);
    };
  }, []);

  const flipPrev = useCallback(() => {
    onBeforeFlip?.();
    flipBookRef.current?.pageFlip()?.flipPrev();
  }, [onBeforeFlip]);

  const flipNext = useCallback(() => {
    onBeforeFlip?.();
    flipBookRef.current?.pageFlip()?.flipNext();
  }, [onBeforeFlip]);

  const turnToPage = useCallback(
    (index) => {
      onBeforeFlip?.();
      const api = flipBookRef.current?.pageFlip();
      if (api && typeof api.turnToPage === 'function') {
        api.turnToPage(index);
      }
    },
    [onBeforeFlip]
  );

  // Margin clicks must not double-flip when page-flip already started a flip
  // (for example when the click landed on a page corner).
  const flipFromMargin = useCallback(
    (direction) => {
      const api = flipBookRef.current?.pageFlip?.();
      if (api && typeof api.getState === 'function') {
        try {
          if (api.getState() !== 'read') return;
        } catch {
          // If the state cannot be read, fall through to the normal flip.
        }
      }
      if (direction === 'prev') {
        flipPrev();
      } else {
        flipNext();
      }
    },
    [flipPrev, flipNext]
  );

  useImperativeHandle(
    ref,
    () => ({
      flipPrev,
      flipNext,
      turnToPage,
    }),
    [flipPrev, flipNext, turnToPage]
  );

  // Keyboard navigation when not typing inside a page
  useEffect(() => {
    const handleKeyDown = (e) => {
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target;
      if (
        target instanceof Element &&
        target.closest(
          'input, textarea, select, button, a, [contenteditable="true"]'
        )
      ) {
        return;
      }
      const active = document.activeElement;
      if (
        active &&
        (active.tagName === 'INPUT' ||
          active.tagName === 'TEXTAREA' ||
          active.tagName === 'SELECT' ||
          active.isContentEditable)
      ) {
        return;
      }
      if (document.querySelector('dialog[open]')) return;

      if (e.key === 'ArrowRight') {
        e.preventDefault();
        flipNext();
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        flipPrev();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [flipPrev, flipNext]);

  // Ensure an even number of pages on desktop so the spread is always balanced
  const needsEndpaper = !isMobile && entries.length % 2 === 1;
  const totalPages = entries.length + (needsEndpaper ? 1 : 0);
  const safeStartPage = Math.max(0, Math.min(currentPageIndex, totalPages - 1));

  const entryIdsKey = entries.map((entry) => entry.id).join('|');

  // Structurally stable pages: only rebuilt when entries are added/removed,
  // reordered, or the layout mode changes. Text edits flow through context.
  const pageElements = useMemo(() => {
    const pages = entries.map((entry, idx) => {
      const side = isMobile ? 'single' : idx % 2 === 0 ? 'left' : 'right';
      return (
        <DiaryPage
          key={entry.id}
          entryId={entry.id}
          pageNumber={idx + 1}
          side={side}
          canFlipPrev={idx > 0}
          canFlipNext={idx < totalPages - 1}
        />
      );
    });

    if (needsEndpaper) {
      pages.push(<EndpaperPage key="endpaper" />);
    }
    return pages;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entryIdsKey, isMobile, needsEndpaper, totalPages]);

  const contextValue = useMemo(
    () => ({
      entries,
      onUpdateEntry,
      onToggleBookmark,
      onRequestDelete,
      onFlipPrev: flipPrev,
      onFlipNext: flipNext,
      onMarginFlip: flipFromMargin,
      onCreateEntry,
      focusEntryId,
      onFocusHandled,
    }),
    [
      entries,
      onUpdateEntry,
      onToggleBookmark,
      onRequestDelete,
      flipPrev,
      flipNext,
      flipFromMargin,
      onCreateEntry,
      focusEntryId,
      onFocusHandled,
    ]
  );

  // Keep the flipbook aligned with externally requested page changes
  // (initial jump to latest entry, index navigation, newly created page).
  const desiredPageRef = useRef(safeStartPage);
  desiredPageRef.current = safeStartPage;
  const syncToDesiredPage = useCallback(() => {
    const api = flipBookRef.current?.pageFlip?.();
    if (
      !api ||
      typeof api.turnToPage !== 'function' ||
      typeof api.getCurrentPageIndex !== 'function' ||
      typeof api.getPageCount !== 'function'
    ) {
      return;
    }
    const desired = desiredPageRef.current;
    const count = api.getPageCount();
    if (desired < 0 || desired >= count) return;
    if (api.getCurrentPageIndex() !== desired) {
      api.turnToPage(desired);
    }
  }, []);

  useEffect(() => {
    const frame = window.requestAnimationFrame(syncToDesiredPage);
    return () => window.cancelAnimationFrame(frame);
  }, [safeStartPage, syncToDesiredPage]);

  return (
    <div ref={stageRef} className="qp-flipbook-stage">
      <DiaryBookContext.Provider value={contextValue}>
        <HTMLFlipBook
          key={`${isMobile ? 'mobile' : 'desktop'}-${entryIdsKey}-${
            needsEndpaper ? 'endpaper' : 'plain'
          }-${dimensions.width}x${dimensions.height}`}
          ref={flipBookRef}
          width={dimensions.width}
          height={dimensions.height}
          size="fixed"
          minWidth={280}
          maxWidth={560}
          minHeight={380}
          maxHeight={720}
          drawShadow={true}
          flippingTime={680}
          usePortrait={isMobile}
          startZIndex={0}
          autoSize={false}
          maxShadowOpacity={0.48}
          showCover={false}
          mobileScrollSupport={false}
          clickEventForward={true}
          useMouseEvents={true}
          swipeDistance={35}
          showPageCorners={true}
          disableFlipByClick={true}
          startPage={safeStartPage}
          onFlip={(e) => onPageChange?.(e.data)}
          onInit={syncToDesiredPage}
          className="qp-html-flipbook"
        >
          {pageElements}
        </HTMLFlipBook>
      </DiaryBookContext.Provider>
    </div>
  );
});

export default PageFlip;
