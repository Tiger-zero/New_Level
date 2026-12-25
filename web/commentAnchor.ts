// Read the start of the selected range (even for a backwards selection).
// A reference panel, outline or modal must never supply a private quote.
export function commentSelection(scope: '.ws-document' | '.guest-sheet') {
  const root = document.querySelector(scope + ' .editor-prose')
  const selection = document.getSelection()
  if (!root || !selection?.rangeCount || selection.isCollapsed ||
      !root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) return {}
  const range = selection.getRangeAt(0)
  const start = range.startContainer
  const element = start instanceof Element ? start.children[range.startOffset] ?? start : start.parentElement
  const block = element?.closest<HTMLElement>('[data-id]')
  const query = Array.from(selection.toString().trim()).slice(0, 160).join('')
  return { query, blockId: query && block && root.contains(block) ? block.dataset.id : undefined }
}
