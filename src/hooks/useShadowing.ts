import { useCallback, useSyncExternalStore } from 'react';

import type { DualEarOptions, RecordingMicMode, TimeRangeMs } from '../lib/recording';
import { shadowingController, type ShadowReferenceOptions } from '../lib/shadowing';

export function useShadowing() {
  const snapshot = useSyncExternalStore(
    shadowingController.subscribe,
    shadowingController.getSnapshot,
  );
  const startRecording = useCallback(
    (
      micMode?: RecordingMicMode,
      shadowReference?: ShadowReferenceOptions,
      options?: { reuseStream?: boolean },
    ) => shadowingController.startRecording(micMode, shadowReference, options),
    [],
  );
  const startShadowLoop = useCallback(
    (
      blob: Blob,
      opts: {
        playbackRate?: number;
        range?: TimeRangeMs | null;
        gapMs?: number;
        leadInMs?: number;
        onRep: (take: { blob: Blob; durationMs: number }) => void;
      },
    ) => shadowingController.startShadowLoop(blob, opts),
    [],
  );
  const updateShadowLoop = useCallback(
    (opts: { playbackRate?: number; range?: TimeRangeMs | null; gapMs?: number; leadInMs?: number }) =>
      shadowingController.updateShadowLoop(opts),
    [],
  );
  const stopShadowLoop = useCallback(
    () => shadowingController.stopShadowLoop(),
    [],
  );
  const stopRecording = useCallback(
    () => shadowingController.stopRecording(),
    [],
  );
  const cancelRecording = useCallback(
    () => shadowingController.cancelRecording(),
    [],
  );
  const releaseRecordingStream = useCallback(
    () => shadowingController.releaseRecordingStream(),
    [],
  );
  const playAlternate = useCallback(
    (
      referenceEl: HTMLAudioElement,
      attemptEl: HTMLAudioElement,
      attemptId: string,
      playbackRate?: number,
      referenceRange?: TimeRangeMs,
    ) =>
      shadowingController.playAlternate(
        referenceEl,
        attemptEl,
        attemptId,
        playbackRate,
        referenceRange,
      ),
    [],
  );
  const playDualEar = useCallback(
    (
      referenceBlob: Blob,
      attemptBlob: Blob,
      attemptId: string,
      options?: DualEarOptions,
    ) =>
      shadowingController.playDualEar(referenceBlob, attemptBlob, attemptId, options),
    [],
  );
  const stopComparison = useCallback(
    () => shadowingController.stopComparison(),
    [],
  );
  const getShadowAnalyser = useCallback(
    () => shadowingController.getShadowAnalyser(),
    [],
  );
  const getShadowMediaTime = useCallback(
    () => shadowingController.getShadowMediaTime(),
    [],
  );
  const isShadowLoopInGap = useCallback(
    () => shadowingController.isShadowLoopInGap(),
    [],
  );
  const getShadowLeadInRemainingMs = useCallback(
    () => shadowingController.getShadowLeadInRemainingMs(),
    [],
  );
  const getShadowInputLabel = useCallback(
    () => shadowingController.getShadowInputLabel(),
    [],
  );
  const getShadowSampleRate = useCallback(
    () => shadowingController.getShadowSampleRate(),
    [],
  );
  return {
    ...snapshot,
    startRecording,
    stopRecording,
    cancelRecording,
    releaseRecordingStream,
    startShadowLoop,
    updateShadowLoop,
    stopShadowLoop,
    playAlternate,
    playDualEar,
    stopComparison,
    getShadowAnalyser,
    getShadowMediaTime,
    isShadowLoopInGap,
    getShadowLeadInRemainingMs,
    getShadowSampleRate,
    getShadowInputLabel,
  };
}
