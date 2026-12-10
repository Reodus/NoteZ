const marks: Record<string, string> = { B: "**", STRONG: "**", I: "*", EM: "*", CODE: "`", S: "~~", STRIKE: "~~" };

export function cellMarkdown(cell: HTMLElement): string {
  function serialize(node: Node): string {
    if (node.nodeType === Node.TEXT_NODE) return (node.textContent ?? "").replace(/\u00a0/g, " ");
    if (!(node instanceof HTMLElement)) return "";
    if (node.dataset.cellSource !== undefined) return node.dataset.cellSource;
    if (node.tagName === "BR") return node.nextSibling ? "<br>" : "";
    const body = Array.from(node.childNodes, serialize).join("");
    if (!body) return "";
    const open = node.dataset.cellOpen ?? marks[node.tagName] ?? "";
    const close = node.dataset.cellClose ?? open;
    return open + body + close;
  }
  return Array.from(cell.childNodes, serialize).join("").replace(/\r?\n/g, " ");
}

export function formatCellText(cell: HTMLElement, tag: "b" | "i" | "code") {
  const selection = window.getSelection();
  if (!selection?.rangeCount || selection.isCollapsed) return false;
  const range = selection.getRangeAt(0);
  if (!cell.contains(range.commonAncestorContainer)) return false;
  const wrapper = document.createElement(tag);
  wrapper.append(range.extractContents());
  range.insertNode(wrapper);
  range.selectNodeContents(wrapper);
  selection.removeAllRanges();
  selection.addRange(range);
  return true;
}
