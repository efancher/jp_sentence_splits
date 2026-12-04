import { useEffect, useState } from 'react';

import type { TextDisplayMode } from '../domain/types';

/** The reader's text display choice (rail button), shared so the shadowing tool can follow it. */
export const READER_TEXT_MODE_KEY = 'satori-glossbook:reader-text-mode';
export type ReaderTextMode = TextDisplayMode | 'new';
export const TEXT_MODE_ORDER: ReaderTextMode[] = ['new', 'plain', 'furigana', 'reading'];
export const TEXT_MODE_LABELS: Record<ReaderTextMode, string> = {
  new: 'Furigana on new words',
  plain: 'Plain Japanese',
  furigana: 'Furigana',
  reading: 'Reading-only',
};
export const TEXT_MODE_GLYPHS: Record<ReaderTextMode, string> = { new: 'ふ新', plain: '文', furigana: 'ふ', reading: 'あ' };
const CHANGE_EVENT = 'satori-glossbook:reader-text-mode-change';

export function storedTextMode(): ReaderTextMode | undefined {
  try {
    const value = localStorage.getItem(READER_TEXT_MODE_KEY);
    return TEXT_MODE_ORDER.find((mode) => mode === value);
  } catch {
    return undefined;
  }
}

export function storeTextMode(mode: ReaderTextMode): void {
  try { localStorage.setItem(READER_TEXT_MODE_KEY, mode); } catch { /* storage unavailable */ }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

/** The stored reader text mode (default "new"), updating when the rail button or another tab changes it. */
export function useReaderTextMode(): ReaderTextMode {
  const [mode, setMode] = useState<ReaderTextMode>(() => storedTextMode() ?? 'new');
  useEffect(() => {
    const sync = () => setMode(storedTextMode() ?? 'new');
    window.addEventListener(CHANGE_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(CHANGE_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);
  return mode;
}
