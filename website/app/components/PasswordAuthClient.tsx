"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

/**
 * The two interactive parts of the password sign-in forms. The forms stay
 * plain HTML posts (they work with JavaScript off); these add, when script is
 * running, a show-password toggle and a pending state on submit that disables
 * the button so a double click cannot post twice.
 */

const INPUT_CLASS =
  "w-full min-h-11 rounded-lg bg-background border border-border px-4 py-2.5 text-sm text-foreground placeholder:text-muted focus:outline-none focus-visible:border-accent focus-visible:ring-2 focus-visible:ring-accent";

export function Field({
  id,
  label,
  type,
  autoComplete,
  minLength,
  placeholder,
}: {
  id: string;
  label: string;
  type: "email" | "password";
  autoComplete: string;
  minLength?: number;
  placeholder?: string;
}) {
  const [shown, setShown] = useState(false);
  const isPassword = type === "password";
  return (
    <div className="text-left mb-4">
      <label htmlFor={id} className="block text-xs font-semibold text-muted mb-1.5">{label}</label>
      <div className="relative">
        <input
          id={id}
          name={id}
          type={isPassword && shown ? "text" : type}
          required
          autoComplete={autoComplete}
          minLength={minLength}
          placeholder={placeholder}
          className={isPassword ? `${INPUT_CLASS} pr-16` : INPUT_CLASS}
        />
        {isPassword && (
          <button
            type="button"
            onClick={() => setShown((s) => !s)}
            aria-pressed={shown}
            aria-controls={id}
            className="absolute inset-y-0 right-1 my-1 px-3 rounded-md text-xs font-semibold text-muted hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            {shown ? "Hide" : "Show"}
          </button>
        )}
      </div>
    </div>
  );
}

export function SubmitButton({ children, pendingLabel = "Working..." }: { children: ReactNode; pendingLabel?: string }) {
  const [pending, setPending] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    const form = ref.current?.form;
    if (!form) return;
    const onSubmit = () => setPending(true);
    // Back/forward cache restores the page with the button still disabled.
    const onShow = (e: PageTransitionEvent) => { if (e.persisted) setPending(false); };
    form.addEventListener("submit", onSubmit);
    window.addEventListener("pageshow", onShow);
    return () => { form.removeEventListener("submit", onSubmit); window.removeEventListener("pageshow", onShow); };
  }, []);
  return (
    <button
      ref={ref}
      type="submit"
      disabled={pending}
      aria-busy={pending}
      className="btn-cta w-full min-h-11 py-3.5 text-sm block text-center rounded-xl font-semibold disabled:opacity-70 disabled:cursor-wait"
    >
      {pending ? pendingLabel : children}
    </button>
  );
}
