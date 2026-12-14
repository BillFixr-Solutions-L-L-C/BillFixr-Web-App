"use client";

import { useEffect, useState } from "react";

export type ProgressStage = {
  label: string;
  /** Milliseconds from mount before advancing to this stage. */
  afterMs: number;
};

/**
 * Shows live step-by-step progress while a long AI operation runs (reading a
 * bill, scanning charges for errors, finding disputable claims, etc.).
 * Advances smoothly along the provided timeline until unmounted, so the user
 * sees clear movement instead of a static spinner.
 */
export default function LiveProgressSteps({
  steps,
  heading,
  compact = false,
}: {
  steps: readonly ProgressStage[];
  heading?: string;
  compact?: boolean;
}) {
  const [activeIndex, setActiveIndex] = useState(0);

  useEffect(() => {
    const timers = steps
      .map((step, index) =>
        index > 0
          ? setTimeout(() => {
              setActiveIndex((current) => (index > current ? index : current));
            }, step.afterMs)
          : null,
      )
      .filter((id): id is ReturnType<typeof setTimeout> => id !== null);

    return () => {
      timers.forEach((id) => clearTimeout(id));
    };
  }, [steps]);

  return (
    <div
      aria-live="polite"
      className={
        compact
          ? "mx-auto max-w-md rounded-2xl border border-primary-100 bg-primary-50/40 px-5 py-4 text-left"
          : "mt-6 w-full max-w-sm rounded-2xl border border-gray-100 bg-gray-50/80 px-5 py-4 text-left"
      }
    >
      {heading && (
        <p className="mb-3 flex items-center gap-2 text-sm font-semibold text-[#003322]">
          <span
            aria-hidden="true"
            className="h-3.5 w-3.5 shrink-0 animate-spin rounded-full border-2 border-primary-200 border-t-[#0f7545]"
          />
          {heading}
        </p>
      )}
      <ol className="space-y-2 text-xs sm:text-sm">
        {steps.map((step, idx) => {
          const done = idx < activeIndex;
          const active = idx === activeIndex;
          return (
            <li
              key={step.label}
              className={`flex items-center gap-2.5 transition-colors ${
                done
                  ? "text-[#0f7545]"
                  : active
                    ? "font-medium text-[#003322]"
                    : "text-gray-400"
              }`}
            >
              {done ? (
                <span
                  aria-hidden="true"
                  className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[#0f7545] text-[10px] font-bold text-white"
                >
                  ✓
                </span>
              ) : active ? (
                <span
                  aria-hidden="true"
                  className="relative flex h-4 w-4 shrink-0 items-center justify-center"
                >
                  <span className="absolute inline-flex h-3 w-3 animate-ping rounded-full bg-[#0f7545]/40" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-[#0f7545]" />
                </span>
              ) : (
                <span
                  aria-hidden="true"
                  className="mx-1 h-2 w-2 shrink-0 rounded-full bg-gray-300"
                />
              )}
              <span>{step.label}</span>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
