const MAX = 8 * 1024 * 1024;
export function imageTarget(image) {
  const bytes = Math.min(image.bytes || MAX, MAX);
  return { width: image.width, height: image.height, maxImageBytes: bytes, imageTargetBytes: bytes };
}

export async function readImages(blocks, attachments, signal) {
  if (!attachments?.readImageRequest) throw new Error('DSH 附件服务不可用，无法发送图片');
  if (blocks.length > 4) throw new Error('每轮最多发送 4 张图片');
  const images = [];
  let total = 0;
  for (const { attachment } of blocks) {
    signal?.throwIfAborted();
    if (!attachment) throw new Error('缺少 DSH 图片附件');
    const result = await attachments.readImageRequest(attachment, imageTarget(attachment), signal);
    signal?.throwIfAborted();
    const { mediaType, data } = result || {};
    if (!/^image\/(png|jpeg|gif|webp)$/.test(mediaType) || !(data instanceof Uint8Array) || !data.length)
      throw new Error('图片不可用，请使用 PNG、JPEG、GIF 或 WebP');
    total += data.length;
    if (data.length > MAX || total > 20 * 1024 * 1024) throw new Error('单张图片上限 8 MiB，每轮合计上限 20 MiB');
    images.push('data:' + mediaType + ';base64,' + Buffer.from(data).toString('base64'));
  }
  return images;
}
