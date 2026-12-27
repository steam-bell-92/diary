import { createContext, useContext } from 'react';

/**
 * Holds live entry data and handlers for pages rendered inside the flipbook.
 *
 * react-pageflip caches its children and re-runs `updateFromHtml` (which detaches
 * every page node) whenever `props.children` changes. By keeping the flipbook's
 * child elements structurally stable and delivering entry updates through this
 * context, typing updates page content in place without ever detaching the
 * focused textarea.
 */
export const DiaryBookContext = createContext(null);

export function useDiaryBookPage() {
  return useContext(DiaryBookContext);
}
