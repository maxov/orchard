// Only template literals create markup. Interpolated strings, including logs,
// messages, URL attributes and controller errors, are always escaped.
class Markup {
  value: string
  constructor(value: string) {
    this.value = value
  }
}

type Content = string | number | Markup | undefined | null | false | Content[]
function escape(part: Content): string {
  if (part instanceof Markup) return part.value
  if (Array.isArray(part)) return part.map(escape).join('')
  if (part == null || part === false) return ''
  return String(part)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}
export function html(parts: TemplateStringsArray, ...values: Content[]) {
  return new Markup(parts.reduce((text, part, i) => text + escape(values[i - 1]) + part, ''))
}

// Keep focused controls, selections, scroll positions and running animations
// intact when polling. Key list items by identity as new items arrive.
function reconcile(parent: Element, next: Element | DocumentFragment) {
  let old = parent.firstChild
  for (const node of Array.from(next.childNodes)) {
    if (node instanceof Element && node.hasAttribute('data-key')) {
      const key = node.getAttribute('data-key')
      if (!(old instanceof Element) || old.getAttribute('data-key') !== key) {
        const match = Array.from(parent.children).find((el) => el.getAttribute('data-key') === key)
        old = parent.insertBefore(match ?? node, old)
      }
    }
    if (!old) {
      parent.append(node)
      continue
    }
    if (
      old.nodeName !== node.nodeName ||
      (old instanceof Element &&
        old.hasAttribute('data-key') &&
        node instanceof Element &&
        !node.hasAttribute('data-key'))
    ) {
      old.replaceWith(node)
      old = node
    } else if (old !== node && !old.isEqualNode(node)) {
      if (old instanceof Element && node instanceof Element) {
        for (const attr of Array.from(old.attributes)) {
          if (!node.hasAttribute(attr.name)) old.removeAttribute(attr.name)
        }
        for (const { name, value } of Array.from(node.attributes)) {
          if (old.getAttribute(name) !== value) old.setAttribute(name, value)
        }
        reconcile(old, node)
      } else old.nodeValue = node.nodeValue
    }
    old = old.nextSibling
  }
  while (old) {
    const nextOld = old.nextSibling
    old.remove()
    old = nextOld
  }
}

export function render(target: Element, content: Markup) {
  const template = document.createElement('template')
  template.innerHTML = content.value
  reconcile(target, template.content)
}
