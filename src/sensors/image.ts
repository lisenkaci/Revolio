import sharp from "sharp";

/**
 * Downscale a JPEG to fit inside `maxEdge x maxEdge` and re-encode at the
 * given quality. Preserves aspect ratio. Returns a new JPEG buffer.
 */
export async function downscaleJpeg(
  buf: Buffer,
  maxEdge = 512,
  quality = 80,
): Promise<Buffer> {
  return sharp(buf, { failOn: "none" })
    .resize({
      width: maxEdge,
      height: maxEdge,
      fit: "inside",
      withoutEnlargement: true,
    })
    .jpeg({ quality, mozjpeg: true })
    .toBuffer();
}
