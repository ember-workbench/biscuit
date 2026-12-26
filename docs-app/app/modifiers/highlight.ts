import { modifier } from 'ember-modifier'

/**
 * Colours one code block when it is on the page. The router colours the blocks that are there
 * after a route change, but an example that waits for its runtime renders its code later.
 */
export const highlight = modifier((element: Element) => {
  window.Prism?.highlightElement(element)
})
