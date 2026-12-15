// ─── 引用内嵌图片映射 ───────────────────────────────────────────────
//
// 引用 HTML 里的内嵌图片保存为 cid: 占位，真实 data URL 只放在
// quoteImages 映射中。展示和编辑时需要临时换成 data URL，写回引用前
// 再还原成 cid，避免大段 data URL 进入节点的 data-quote-html。

export function applyQuoteImageSources(
  container: HTMLElement,
  images: Record<string, string>,
): void {
  if (!Object.keys(images).length) return
  for (const image of container.querySelectorAll('img')) {
    const src = image.getAttribute('src') ?? ''
    if (!/^cid:/i.test(src)) continue
    const cid = src.slice(4)
    const dataUrl = images[cid] ?? images[cid.toLowerCase()]
    if (dataUrl) image.setAttribute('src', dataUrl)
  }
}

export function restoreQuoteImageCids(
  container: HTMLElement,
  images: Record<string, string>,
): void {
  const cidByDataUrl = new Map<string, string>()
  for (const [cid, dataUrl] of Object.entries(images)) {
    if (dataUrl && !cidByDataUrl.has(dataUrl)) {
      cidByDataUrl.set(dataUrl, cid)
    }
  }
  if (cidByDataUrl.size === 0) return
  for (const image of container.querySelectorAll('img')) {
    const src = image.getAttribute('src') ?? ''
    const cid = cidByDataUrl.get(src)
    if (cid) image.setAttribute('src', `cid:${cid}`)
  }
}
