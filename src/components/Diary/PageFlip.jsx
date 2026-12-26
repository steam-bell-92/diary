import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import HTMLFlipBook from 'react-pageflip';
import { Feather } from 'lucide-react';
import DiaryPage from './DiaryPage';
import './PageFlip.css';

const EndpaperPage = forwardRef(function EndpaperPage({ onNewEntry }, ref) {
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
            onNewEntry();
          }}
          onMouseDown={(e) => e.stopPropagation()}
          onTouchStart={(e) => e.stopPropagation()}
          onPointerDown={(e) => e.stopPropagation()}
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
    onBeforeFlip,
  },
  ref
) {
  const flipBookRef = useRef(null);
  const stageRef = useRef(null);
  const [dimensions, setDimensions] = useState({ width: 460, height: 600 });

  useEffect(() => {
    const updateSize = () => {
      const vw = window.innerWidth;
      const vh = window.innerHeight;

      if (vw <= 820) {
        const w = Math.max(280, Math.min(vw - 28, 460));
        const h = Math.max(400, Math.min(vh - 150, 660));
        setDimensions({ width: w, height: h });
      } else {
        const maxTotalW = Math.min(vw - 96, 1060);
        const w = Math.max(340, Math.floor(maxTotalW / 2));
        const h = Math.max(460, Math.min(vh - 165, 680));
        setDimensions({ width: w, height: h });
      }
    };

    updateSize();
    window.addEventListener('resize', updateSize);
    return () => window.removeEventListener('resize', updateSize);
  }, []);

  const flipPrev = () => {
    onBeforeFlip?.();
    flipBookRef.current?.pageFlip()?.flipPrev();
  };

  const flipNext = () => {
    onBeforeFlip?.();
    flipBookRef.current?.pageFlip()?.flipNext();
  };

  const turnToPage = (index) => {
    onBeforeFlip?.();
    const api = flipBookRef.current?.pageFlip();
    if (api && typeof api.turnToPage === 'function') {
      api.turnToPage(index);
    }
  };

  useImperativeHandle(ref, () => ({
    flipPrev,
    flipNext,
    turnToPage,
  }));

  // Keyboard navigation when not typing inside a page
  useEffect(() => {
    const handleKeyDown = (e) => {
      const tag = document.activeElement?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') {
        return;
      }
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
  });

  // Ensure an even number of pages on desktop so the spread is always balanced
  const needsEndpaper = !isMobile && entries.length % 2 === 1;
  const totalPages = entries.length + (needsEndpaper ? 1 : 0);
  const safeStartPage = Math.max(0, Math.min(currentPageIndex, totalPages - 1));

  return (
    <div ref={stageRef} className="qp-flipbook-stage">
      <HTMLFlipBook
        key={`${isMobile ? 'mobile' : 'desktop'}-${totalPages}-${dimensions.width}x${dimensions.height}`}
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
        clickEventForward={false}
        useMouseEvents={true}
        swipeDistance={35}
        showPageCorners={true}
        disableFlipByClick={true}
        startPage={safeStartPage}
        onFlip={(e) => onPageChange?.(e.data)}
        className="qp-html-flipbook"
      >
        {entries.map((entry, idx) => {
          const side = isMobile ? 'single' : idx % 2 === 0 ? 'left' : 'right';
          return (
            <DiaryPage
              key={entry.id}
              entry={entry}
              pageNumber={idx + 1}
              side={side}
              canFlipPrev={idx > 0}
              canFlipNext={idx < totalPages - 1}
              onUpdate={onUpdateEntry}
              onToggleBookmark={onToggleBookmark}
              onRequestDelete={onRequestDelete}
              onFlipPrev={flipPrev}
              onFlipNext={flipNext}
            />
          );
        })}

        {needsEndpaper && (
          <EndpaperPage key="endpaper" onNewEntry={onCreateEntry} />
        )}
      </HTMLFlipBook>
    </div>
  );
});

export default PageFlip;
