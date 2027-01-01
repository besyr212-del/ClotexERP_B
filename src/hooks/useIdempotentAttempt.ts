import { useCallback, useEffect, useRef, useState } from 'react';
import { isUnknownOutcomeError } from '../lib/api/client';

export interface IdempotentAttemptSnapshot {
  clientRequestId: string;
  signature: string;
  createdDocId: string | null;
  createdDocNo: string | null;
  confirmDispatched: boolean;
  unknownOutcome: boolean;
}

export interface IdempotentAttemptController {
  getSnapshot: () => IdempotentAttemptSnapshot;
  isSubmitting: () => boolean;
  onSignatureChange: (nextSignature: string) => boolean;
  beginSubmit: (currentSignature: string) => IdempotentAttemptSnapshot | null;
  recordCreatedDoc: (docId: string, docNo?: string | null) => void;
  recordConfirmDispatched: () => void;
  finishSuccess: (nextSignature?: string) => void;
  finishError: (error: unknown) => { unknownOutcome: boolean };
  reset: (nextSignature?: string) => void;
}

function generateClientUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function createIdempotentAttemptController(
  initialSignature = '',
  uuidFn: () => string = generateClientUuid,
): IdempotentAttemptController {
  let inFlight = false;
  let state: IdempotentAttemptSnapshot = {
    clientRequestId: uuidFn(),
    signature: initialSignature,
    createdDocId: null,
    createdDocNo: null,
    confirmDispatched: false,
    unknownOutcome: false,
  };

  return {
    getSnapshot: () => ({ ...state }),
    isSubmitting: () => inFlight,
    onSignatureChange(nextSignature: string): boolean {
      if (inFlight || state.unknownOutcome) {
        return false;
      }
      if (nextSignature !== state.signature) {
        state = {
          clientRequestId: uuidFn(),
          signature: nextSignature,
          createdDocId: null,
          createdDocNo: null,
          confirmDispatched: false,
          unknownOutcome: false,
        };
        return true;
      }
      return false;
    },
    beginSubmit(currentSignature: string): IdempotentAttemptSnapshot | null {
      if (inFlight) return null;
      if (!state.unknownOutcome && currentSignature !== state.signature) {
        state = {
          clientRequestId: uuidFn(),
          signature: currentSignature,
          createdDocId: null,
          createdDocNo: null,
          confirmDispatched: false,
          unknownOutcome: false,
        };
      }
      inFlight = true;
      return { ...state };
    },
    recordCreatedDoc(docId: string, docNo?: string | null) {
      state = {
        ...state,
        createdDocId: docId,
        createdDocNo: docNo ?? state.createdDocNo,
      };
    },
    recordConfirmDispatched() {
      state = {
        ...state,
        confirmDispatched: true,
      };
    },
    finishSuccess(nextSignature = '') {
      inFlight = false;
      state = {
        clientRequestId: uuidFn(),
        signature: nextSignature,
        createdDocId: null,
        createdDocNo: null,
        confirmDispatched: false,
        unknownOutcome: false,
      };
    },
    finishError(error: unknown): { unknownOutcome: boolean } {
      inFlight = false;
      const unknown = isUnknownOutcomeError(error);
      state = {
        ...state,
        unknownOutcome: unknown,
      };
      return { unknownOutcome: unknown };
    },
    reset(nextSignature = '') {
      inFlight = false;
      state = {
        clientRequestId: uuidFn(),
        signature: nextSignature,
        createdDocId: null,
        createdDocNo: null,
        confirmDispatched: false,
        unknownOutcome: false,
      };
    },
  };
}

export function useIdempotentAttempt(signature: string) {
  const controllerRef = useRef<IdempotentAttemptController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createIdempotentAttemptController(signature);
  }
  const [submitting, setSubmitting] = useState(false);
  const [unknownOutcome, setUnknownOutcome] = useState(false);

  useEffect(() => {
    controllerRef.current!.onSignatureChange(signature);
  }, [signature]);

  const beginSubmit = useCallback((currentSignature: string) => {
    const snap = controllerRef.current!.beginSubmit(currentSignature);
    if (!snap) return null;
    setSubmitting(true);
    return snap;
  }, []);

  const recordCreatedDoc = useCallback((docId: string, docNo?: string | null) => {
    controllerRef.current!.recordCreatedDoc(docId, docNo);
  }, []);

  const recordConfirmDispatched = useCallback(() => {
    controllerRef.current!.recordConfirmDispatched();
  }, []);

  const finishSuccess = useCallback((nextSignature = '') => {
    controllerRef.current!.finishSuccess(nextSignature);
    setSubmitting(false);
    setUnknownOutcome(false);
  }, []);

  const finishError = useCallback((error: unknown) => {
    const res = controllerRef.current!.finishError(error);
    setSubmitting(false);
    setUnknownOutcome(res.unknownOutcome);
    return res;
  }, []);

  const resetAttempt = useCallback((nextSignature = '') => {
    controllerRef.current!.reset(nextSignature);
    setSubmitting(false);
    setUnknownOutcome(false);
  }, []);

  return {
    submitting,
    unknownOutcome,
    fieldsLocked: submitting || unknownOutcome,
    getSnapshot: () => controllerRef.current!.getSnapshot(),
    beginSubmit,
    recordCreatedDoc,
    recordConfirmDispatched,
    finishSuccess,
    finishError,
    resetAttempt,
    /** النتيجة مجهولة: النافذة لا تُغلق قبل «تحقق»، فإغلاقها يمحو المعرّف ويسمح بتسجيل ثانٍ. يُقرأ لحظة الضغط لا من آخر رسم. */
    closeBlocked: () => controllerRef.current!.getSnapshot().unknownOutcome,
  };
}
