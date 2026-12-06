// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/sync/audioSync', () => ({ refreshSentenceAudioFromCloud: vi.fn() }));

import { ReloadSentenceAudioButton } from '../src/components/ReloadSentenceAudioButton';

describe('ReloadSentenceAudioButton', () => {
  it('flags a clip whose audio has not been downloaded', () => {
    render(<ReloadSentenceAudioButton sentenceId="s1" needed />);
    expect(screen.getByText(/Audio not downloaded/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reload audio' })).toBeTruthy();
  });

  it('shows no warning by default', () => {
    render(<ReloadSentenceAudioButton sentenceId="s1" />);
    expect(screen.queryByText(/Audio not downloaded/)).toBeNull();
  });
});
