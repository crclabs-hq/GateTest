interface SparklineProps {
  /** Real samples only. Fewer than two finite points renders the empty state. */
  data?: ReadonlyArray<number> | null;
  label: string;
  width?: number;
  height?: number;
}

/** Inline SVG, no dependency, never a fake line. Server component. */
export function Sparkline({ data, label, width = 160, height = 40 }: SparklineProps) {
  const pts = (data ?? []).filter((n) => Number.isFinite(n));
  if (pts.length < 2) {
    return (
      <div className="mc-spark-empty" role="img" aria-label={`${label}: no data`}>
        No data
      </div>
    );
  }
  const min = Math.min(...pts);
  const span = Math.max(...pts) - min || 1;
  const step = width / (pts.length - 1);
  const d = pts
    .map((v, i) => {
      const y = height - 2 - ((v - min) / span) * (height - 4);
      return `${i === 0 ? "M" : "L"}${(i * step).toFixed(2)} ${y.toFixed(2)}`;
    })
    .join(" ");
  return (
    <svg
      className="mc-spark"
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      role="img"
      aria-label={`${label}: ${pts.length} samples, latest ${pts[pts.length - 1]}`}
    >
      <path d={d} />
    </svg>
  );
}
