/**
 * A decorative still for the /for pages: a plain <img> with a two-size srcSet
 * and explicit width and height, so the browser reserves the space (no layout
 * shift). The stills are the approved home renders in public/images/home, and
 * are decorative, so alt is empty and the image is hidden from assistive tech.
 * next/image is not used: the stills are already compressed webp files and the
 * home page serves them the same way.
 */
export function FcImage({
  className,
  small,
  smallWidth,
  large,
  width,
  height,
  priority = false,
}: {
  className: string;
  small: string;
  smallWidth: number;
  large: string;
  width: number;
  height: number;
  priority?: boolean;
}) {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      className={className}
      src={large}
      srcSet={`${small} ${smallWidth}w, ${large} ${width}w`}
      sizes="100vw"
      width={width}
      height={height}
      alt=""
      aria-hidden="true"
      {...(priority ? { fetchPriority: "high" as const } : { loading: "lazy" as const })}
      decoding="async"
    />
  );
}
