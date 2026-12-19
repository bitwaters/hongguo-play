// VideoFrame is restricted to secure contexts. Use the same decoded I420
// pictures and limited-range BT.709 matrix when only Canvas is available.
export function toRGBA(packed, width, height, rgba) {
  const stride = Math.ceil(width / 2);
  const u = width * height;
  const v = u + stride * Math.ceil(height / 2);
  let src = 0, dst = 0;
  for (let y = 0; y < height; y++) {
    let chroma = (y >> 1) * stride;
    for (let x = 0; x < width; x += 2, chroma++) {
      const cb = packed[u + chroma] - 128;
      const cr = packed[v + chroma] - 128;
      const r = 459 * cr, g = -55 * cb - 136 * cr, b = 541 * cb;
      for (let n = 0; n < 2 && x + n < width; n++) {
        const luma = 298 * (packed[src++] - 16) + 128;
        rgba[dst++] = (luma + r) >> 8;
        rgba[dst++] = (luma + g) >> 8;
        rgba[dst++] = (luma + b) >> 8;
        rgba[dst++] = 255;
      }
    }
  }
}

export function bitmapRenderer() {
  let surface, ctx, pixels;
  return (packed, width, height) => {
    if (!surface || surface.width !== width || surface.height !== height) {
      surface = new OffscreenCanvas(width, height);
      ctx = surface.getContext('2d', { alpha: false });
      if (!ctx) throw Error('浏览器不支持离屏绘制');
      pixels = new ImageData(width, height);
    }
    toRGBA(packed, width, height, pixels.data);
    ctx.putImageData(pixels, 0, 0);
    return surface.transferToImageBitmap();
  };
}
