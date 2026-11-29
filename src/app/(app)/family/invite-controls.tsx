"use client";

import { useState, useTransition } from "react";
import { rotateInviteCodeAction } from "./actions";

export function InviteControls({
  initialCode,
  canRotate,
}: {
  initialCode: string;
  canRotate: boolean;
}) {
  const [code, setCode] = useState(initialCode);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  async function handleCopy() {
    setError(null);
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(code);
        setStatus("Copied!");
        window.setTimeout(() => {
          setStatus((cur) => (cur === "Copied!" ? null : cur));
        }, 2000);
      } else {
        setError("Clipboard unavailable — copy manually");
      }
    } catch {
      setError("Could not copy automatically");
    }
  }

  function handleRotate() {
    setError(null);
    setStatus(null);
    startTransition(async () => {
      const res = await rotateInviteCodeAction();
      if (res.error) {
        setError(res.error);
        return;
      }
      if (res.code) {
        setCode(res.code);
        setStatus("Rotated — old code invalidated");
      }
    });
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <span>
        Members · invite code <span className="select-all font-mono">{code}</span>
      </span>
      <button
        type="button"
        onClick={handleCopy}
        className="inline-flex min-h-[36px] items-center rounded-none border-2 border-neutral-900 bg-white px-2.5 py-1 text-xs font-extrabold uppercase tracking-wide text-neutral-900 shadow-[2px_2px_0_#111] transition hover:bg-amber-50 active:translate-x-[1px] active:translate-y-[1px] active:shadow-none"
      >
        Copy code
      </button>
      {canRotate && (
        <button
          type="button"
          onClick={handleRotate}
          disabled={isPending}
          className="inline-flex min-h-[36px] items-center rounded-none border-2 border-neutral-900 bg-amber-100 px-2.5 py-1 text-xs font-extrabold uppercase tracking-wide text-neutral-900 shadow-[2px_2px_0_#111] transition hover:bg-amber-200 disabled:opacity-60 active:translate-x-[1px] active:translate-y-[1px] active:shadow-none"
        >
          {isPending ? "Rotating…" : "Rotate code"}
        </button>
      )}
      {status && (
        <span role="status" className="text-xs font-bold normal-case text-emerald-900">
          {status}
        </span>
      )}
      {error && (
        <span role="alert" className="text-xs font-bold normal-case text-red-700">
          {error}
        </span>
      )}
    </div>
  );
}
