// What answers put on GitHub's diff, and the tour through it.

import { useCallback, useEffect, useRef, useState } from "react";

import type { PresentationStep } from "../utils/chat";
import type { ChatSession } from "../utils/daemon/ws";
import { createPresentationManager } from "../utils/presentation";

export function usePresentation({ muted, open }: { muted: boolean; open: boolean }) {
  // Built once: creating a manager resets the page's caption visibility.
  const [manager] = useState(() => createPresentationManager());
  const [effects, setEffects] = useState({ highlights: 0, annotations: 0, steps: 0 });
  // Which answer owns what is on the diff right now. The page shows one
  // answer's effects at a time — the mechanics already guarantee it, since
  // every path clears before it paints — but the reviewer scrolling a diff
  // cannot see which answer they are looking at unless the panel says so.
  const [shownAnswer, setShownAnswer] = useState<string | null>(null);
  const [captions, setCaptions] = useState(true);
  /** Armed = opened by the assistant's presentation, waiting for the reviewer's
   *  first click: nothing scrolls until then. */
  const [tour, setTour] = useState<{ index: number; armed: boolean } | null>(null);
  const offeredTour = useRef(false);

  useEffect(() => {
    const off = manager.onChange((m) => {
      setEffects({
        highlights: m.highlightsCount,
        annotations: m.annotationsCount,
        steps: m.steps.length,
      });
      if (m.steps.length > 0 && !offeredTour.current) {
        offeredTour.current = true;
        setTour({ index: 0, armed: true });
      }
    });
    return () => {
      off();
      // Spec § Effect Lifecycle: clear all DOM effects and detach WS listeners
      // on unmount (Turbo nav, content-script tearDown).
      manager.clearAll();
      manager.detachAll();
    };
  }, [manager]);

  // Local mute gate (E1): `presentation_call` frames are answered with
  // `presentation_muted` instead of executed, even if the daemon doesn't honor
  // the `mute_presentations` flag.
  useEffect(() => manager.setMuted(muted), [manager, muted]);

  const clear = useCallback(() => {
    manager.clearAll();
    setShownAnswer(null);
    setTour(null);
  }, [manager]);

  // Marks on the diff without the panel that explains them are noise.
  useEffect(() => {
    if (!open) clear();
  }, [open, clear]);

  /** The answer `key` is about to own the diff. */
  const begin = useCallback(
    (key: string, session: ChatSession) => {
      clear();
      manager.resetSteps();
      offeredTour.current = false;
      setShownAnswer(key);
      manager.attach(session);
    },
    [clear, manager],
  );

  /** Put a past answer's effects back on the diff. Recorded calls, replayed —
   *  the manager's own steps only ever hold the current answer. */
  const show = useCallback(
    async (key: string, steps: PresentationStep[]) => {
      const result = await manager.replaySteps(steps);
      setShownAnswer(result.applied > 0 ? key : null);
      return result;
    },
    [manager],
  );

  const toggleCaptions = useCallback(() => {
    manager.setLabelsVisible(!captions);
    setCaptions(!captions);
  }, [captions, manager]);

  const showStep = useCallback(
    (index: number) => {
      setTour({ index, armed: false });
      void manager.showStep(index);
    },
    [manager],
  );

  return {
    effects,
    shownAnswer,
    captions,
    toggleCaptions,
    begin,
    show,
    clear,
    tour: tour && effects.steps > 0 ? { ...tour, steps: manager.steps } : null,
    showStep,
    showAllSteps: () => {
      setTour({ index: effects.steps - 1, armed: false });
      void manager.replayTo();
    },
    closeTour: () => setTour(null),
  };
}
