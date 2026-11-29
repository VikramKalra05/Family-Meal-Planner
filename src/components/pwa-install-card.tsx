"use client";

import { useEffect, useState } from "react";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

/**
 * Non-intrusive PWA install helper shown in Settings: captures Chromium's
 * beforeinstallprompt when offered, detects standalone mode, and explains
 * iOS Safari Share → Add to Home Screen cleanly.
 */
export function PwaInstallCard() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [standalone, setStandalone] = useState(false);
  const [isIos, setIsIos] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  useEffect(() => {
    const id = window.setTimeout(() => {
      const displayStandalone =
        window.matchMedia("(display-mode: standalone)").matches ||
        (navigator as unknown as { standalone?: boolean }).standalone === true;
      setStandalone(displayStandalone);
      setIsIos(/iPad|iPhone|iPod/.test(navigator.userAgent));
    }, 0);

    const onPrompt = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    return () => {
      window.clearTimeout(id);
      window.removeEventListener("beforeinstallprompt", onPrompt);
    };
  }, []);

  async function install() {
    if (!deferredPrompt) return;
    await deferredPrompt.prompt();
    const res = await deferredPrompt.userChoice;
    setStatus(res.outcome === "accepted" ? "Installed — open from your home screen." : "Install dismissed.");
    setDeferredPrompt(null);
  }

  return (
    <section className="rounded-none border-2 border-neutral-900 bg-white p-6 shadow-[4px_4px_0_#111]">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-extrabold uppercase tracking-wide text-neutral-900">
            Install as an app
          </h2>
          {standalone ? (
            <p className="mt-1 text-xs font-semibold text-emerald-700">
              ✓ Running in installed app mode.
            </p>
          ) : isIos ? (
            <p className="mt-1 text-xs text-neutral-600">
              On iPhone/iPad Safari: tap the <span className="font-bold">Share</span> icon, then choose{" "}
              <span className="font-bold">Add to Home Screen</span> (required on iOS for background notifications).
            </p>
          ) : (
            <p className="mt-1 text-xs text-neutral-600">
              Add MealPlanner to your home screen for full-screen logging and reliable gym offline sync.
            </p>
          )}
        </div>
        {deferredPrompt && !standalone && (
          <button
            type="button"
            onClick={install}
            className="nb-press rounded-none border-2 border-neutral-900 bg-emerald-400 px-4 py-2 text-xs font-extrabold uppercase tracking-wide text-neutral-900 shadow-[3px_3px_0_#111]"
          >
            Install app
          </button>
        )}
      </div>
      {status && <p className="mt-2 text-xs font-semibold text-neutral-700">{status}</p>}
    </section>
  );
}
