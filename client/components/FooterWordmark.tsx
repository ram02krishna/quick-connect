"use client";

import { useEffect, useRef, useState } from "react";

export function FooterWordmark() {
  const textRef = useRef<SVGTextElement>(null);
  // Pre-sized for Bricolage Grotesque Variable at 160px; refined via getBBox on mount.
  const [viewBox, setViewBox] = useState("-4 -132 1030 166");

  useEffect(() => {
    const updateBox = () => {
      const el = textRef.current;
      if (!el) return;
      const box = el.getBBox();
      if (box.width > 0 && box.height > 0) {
        const padX = 4;
        const padTop = 4;
        const padBottom = 4;
        setViewBox(
          `${(box.x - padX).toFixed(1)} ${(box.y - padTop).toFixed(1)} ${(box.width + padX * 2).toFixed(1)} ${(box.height + padTop + padBottom).toFixed(1)}`
        );
      }
    };

    updateBox();
    if (typeof document !== "undefined" && document.fonts?.ready) {
      document.fonts.ready.then(updateBox);
    }
  }, []);

  return (
    <div
      aria-hidden="true"
      className="footer-wordmark-fade w-full select-none overflow-hidden"
    >
      <svg
        viewBox={viewBox}
        className="block h-auto w-full"
        preserveAspectRatio="xMidYMid meet"
      >
        <text
          ref={textRef}
          x="0"
          y="0"
          fill="var(--paper)"
          stroke="var(--accent)"
          strokeWidth="2.4"
          strokeLinejoin="round"
          paintOrder="stroke fill"
          vectorEffect="non-scaling-stroke"
          className="font-display"
          style={{
            fontSize: "160px",
            fontWeight: 650,
            letterSpacing: "-0.03em",
          }}
        >
          QuickConnect
        </text>
      </svg>
    </div>
  );
}
