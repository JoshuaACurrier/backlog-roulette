import { useEffect, useState } from "react";

/**
 * A canvas turned into a shareable PNG: an object URL for the preview and download link,
 * freed when the next image replaces it or the component goes away.
 */
export function usePng(draw: () => Promise<HTMLCanvasElement> | null, deps: unknown[]): { url: string; blob: Blob } | null {
  const [png, setPng] = useState<{ url: string; blob: Blob } | null>(null);
  useEffect(() => {
    let cancelled = false;
    setPng(null);
    void draw()?.then((canvas) =>
      canvas.toBlob((blob) => {
        if (blob && !cancelled) setPng({ url: URL.createObjectURL(blob), blob });
      }, "image/png"),
    );
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
  useEffect(
    () => () => {
      if (png) URL.revokeObjectURL(png.url);
    },
    [png],
  );
  return png;
}

/** Download, Copy image (where the clipboard takes images) and Share… (where the system offers it). */
export function ShareActions({ png, filename, title }: { png: { url: string; blob: Blob } | null; filename: string; title: string }) {
  const [note, setNote] = useState<string | null>(null);
  const file = png ? new File([png.blob], filename, { type: "image/png" }) : null;
  const canShare = !!file && typeof navigator.canShare === "function" && navigator.canShare({ files: [file] });
  const copy = async () => {
    if (!png) return;
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png.blob })]);
      setNote("Copied. Paste it into a chat.");
    } catch {
      setNote("This browser won't copy images; use Download instead.");
    }
  };
  return (
    <div className="share-actions">
      <a className={`button${png ? "" : " disabled"}`} href={png?.url} download={filename} aria-disabled={!png}>
        Download PNG
      </a>
      {typeof ClipboardItem !== "undefined" && (
        <button className="secondary" onClick={() => void copy()} disabled={!png}>
          Copy image
        </button>
      )}
      {canShare && (
        <button className="secondary" onClick={() => void navigator.share({ files: [file!], title }).catch(() => {})}>
          Share…
        </button>
      )}
      {note && <span className="muted small">{note}</span>}
    </div>
  );
}
