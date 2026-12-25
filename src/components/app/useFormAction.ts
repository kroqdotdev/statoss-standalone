"use client";

import { startTransition, useActionState, type FormEvent } from "react";

/**
 * useActionState for a form that must keep what was typed when the action
 * answers with an error. React resets a form it submitted through its
 * `action` prop, whatever the action returned; dispatched from onSubmit
 * inside a transition, the fields are left alone. The submitter's name
 * and value ride along as they would in a native submit.
 */
export function useFormAction<State extends object>(
  action: (prev: Awaited<State>, formData: FormData) => Promise<State>,
  initial: Awaited<State>,
): [Awaited<State>, (e: FormEvent<HTMLFormElement>) => void, boolean] {
  const [state, dispatch, pending] = useActionState<State, FormData>(
    action,
    initial,
  );
  const onSubmit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const submitter = (e.nativeEvent as SubmitEvent).submitter;
    const data = new FormData(
      e.currentTarget,
      submitter instanceof HTMLElement ? submitter : undefined,
    );
    startTransition(() => dispatch(data));
  };
  return [state, onSubmit, pending];
}
