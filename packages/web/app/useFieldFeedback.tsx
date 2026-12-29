import React from "react";

/** Associate a message with its input and keep both in view on short screens. */
export function useFieldFeedback<Field extends string>() {
  const invalidInput = React.useRef<HTMLInputElement>(null);
  const id = React.useId();
  const [error, setError] = React.useState<{ field: Field; message: string }>();
  const clear = React.useCallback(() => setError(undefined), []);

  React.useLayoutEffect(() => {
    if (!error) return;
    invalidInput.current?.focus?.({ preventScroll: true });
    invalidInput.current?.scrollIntoView?.({ block: "nearest" });
  }, [error]);

  const input = (name: Field, hintId?: string) => {
    const invalid = error?.field === name;
    return {
      name,
      ref: invalid ? invalidInput : undefined,
      "aria-invalid": invalid || undefined,
      "aria-describedby": invalid ? id : hintId,
      onInput: invalid ? clear : undefined,
    };
  };
  const feedback = (name: Field, hint?: React.ReactNode) =>
    error?.field === name ? (
      <small id={id} className="form-error" role="alert">
        {error.message}
      </small>
    ) : (
      hint
    );

  return {
    input,
    feedback,
    clear,
    report: (field: Field, message: string) => setError({ field, message }),
  };
}
