/**
 * 上传前的本地压缩 —— 只用于头像。
 *
 * 皮肤 / 披风不能压缩：它们是像素图，缩放会让边缘发糊，而且尺寸有硬
 * 要求（皮肤 64×64/128/…、披风 64×32），重编码还会改变像素。所以皮肤和
 * 披风是原图直传，只有头像在本地缩到 256 长边再重编码成 WebP。
 */

async function toWebpBytes(bitmap: ImageBitmap, w: number, h: number): Promise<Uint8Array> {
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("无法创建画布");
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, w, h);
  ctx.drawImage(bitmap, 0, 0, w, h);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp"));
  if (!blob) throw new Error("图片压缩失败");
  return new Uint8Array(await blob.arrayBuffer());
}

/** 头像：最长边缩到 256（不放大），重编码 WebP。 */
export async function compressAvatar(file: File): Promise<Uint8Array> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 256 / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    return await toWebpBytes(bitmap, w, h);
  } finally {
    bitmap.close();
  }
}

/**
 * 房间封面：最长边缩到 256，重编码 WebP。
 *
 * 和头像同一套做法，但不沿用函数名 —— 服务端对封面只认 WebP（头像还容许
 * PNG/JPEG），两件事的约束不同，将来改一个不该顺手改到另一个。
 */
export async function compressRoomCover(file: File): Promise<Uint8Array> {
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, 256 / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    return await toWebpBytes(bitmap, w, h);
  } finally {
    bitmap.close();
  }
}
