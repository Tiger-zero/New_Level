// Break only between grapheme clusters, preferring whole English words and
// keeping opening/closing punctuation with the text it belongs to.
const word = /[\p{Script=Latin}\d_'’]/u
const opening = /[（【「『《“‘(\[]/u
const closing = /[，。！？、：；）】」』》”’.,!?:;)\]]/u

export function fitPosterText(
  text: string, width: number, height: number, sizes: number[],
  measureAt: (size: number) => (line: string) => number,
) {
  if (text.length > 4096 || !text.trim()) return null
  const segmenter = new Intl.Segmenter('zh', { granularity: 'grapheme' })
  const paragraphs = text.split(/\r\n?|\n/).map(part =>
    Array.from(segmenter.segment(part), item => item.segment))

  let fallback = null
  trySize: for (const size of sizes) {
    const measure = measureAt(size)
    const spacing = Math.ceil(size * 1.55)
    const limit = Math.floor(height / spacing)
    if (paragraphs.length > limit) continue
    const lines: string[] = []
    let shortLastLine = false
    for (const chars of paragraphs) {
      if (lines.length >= limit) continue trySize
      if (!chars.length) lines.push('')
      let start = 0
      while (start < chars.length) {
        if (lines.length >= limit) continue trySize
        let line = '', end = start, boundary = start
        while (end < chars.length) {
          const next = line + chars[end]
          if (measure(next.trimEnd()) > width) break
          line = next
          end++
          const before = chars[end - 1], after = chars[end] || ''
          if (!opening.test(before) && !closing.test(after) && !(word.test(before) && word.test(after))) {
            boundary = end
          }
        }
        if (end === start) continue trySize
        if (end < chars.length && boundary > start) end = boundary
        if (start > 0 && end === chars.length && measure(line.trimEnd()) < width * .25) shortLastLine = true
        lines.push(chars.slice(start, end).join(''))
        start = end
      }
    }
    // Try one smaller size to keep a stray word with the preceding line.
    if (!shortLastLine) return { lines, size, spacing }
    if (fallback) return fallback
    fallback = { lines, size, spacing }
  }
  return fallback
}
