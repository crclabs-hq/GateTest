"use client";

import { useEffect, useRef } from "react";

type HardwareLoopProps = {
  src: string;
  poster: string;
  caption: string;
  badge: string;
  priority?: boolean;
  hideBar?: boolean;
};

/**
 * Reusable glossy optical 3D hardware video viewport.
 * Auto-plays when visible, pauses offscreen, and honors prefers-reduced-motion
 * by leaving the crisp static poster visible without motion.
 */
export function HardwareLoop({ src, poster, caption, badge, priority = false, hideBar = false }: HardwareLoopProps) {
  const ref = useRef<HTMLVideoElement | null>(null);

  useEffect(() => {
    const video = ref.current;
    if (!video || typeof window === "undefined") return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      video.pause();
      return;
    }
    if (!("IntersectionObserver" in window)) {
      video.play().catch(() => {});
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            video.play().catch(() => {});
          } else {
            video.pause();
          }
        }
      },
      { threshold: 0.15 },
    );
    observer.observe(video);
    return () => observer.disconnect();
  }, []);

  return (
    <figure className="hm-plate hfl-cinema">
      <div className="hfl-cinema-media">
        <video
          ref={ref}
          className="hfl-cinema-video"
          poster={poster}
          muted
          loop
          playsInline
          autoPlay={priority}
          preload={priority ? "auto" : "metadata"}
          aria-label={caption}
        >
          <source src={src} type="video/mp4" />
        </video>
      </div>
      {!hideBar && (
        <figcaption className="hfl-cinema-bar">
          <span>{caption}</span>
          <em>{badge}</em>
        </figcaption>
      )}
    </figure>
  );
}
