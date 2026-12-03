import { useLayoutEffect, useRef } from 'react'
import type { KeyboardEvent, RefObject } from 'react'

/** Measure a copy, so changing the line count never changes its own threshold. */
export function ComposerInput({ inputRef, value, onChange, onKeyDown, onMultiline, placeholder }: {
  inputRef: RefObject<HTMLTextAreaElement | null>
  value: string
  onChange(value: string): void
  onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void
  onMultiline(value: boolean): void
  placeholder: string
}) {
  const current = useRef({ value, onMultiline })
  current.current = { value, onMultiline }
  const measureRef = useRef<() => void>(() => {})

  useLayoutEffect(() => {
    const element = inputRef.current
    const composer = element?.closest<HTMLElement>('.composer')
    const tool = composer?.querySelector<HTMLElement>('.composer-main > button')
    const toolbar = composer?.querySelector<HTMLElement>('.composer-toolbar')
    if (!element || !composer || !toolbar) return
    const probe = document.createElement('textarea')
    probe.tabIndex = -1
    probe.setAttribute('aria-hidden', 'true')
    probe.style.cssText = 'position:fixed;left:-10000px;top:0;height:0;min-height:0;max-height:none;visibility:hidden;pointer-events:none;box-sizing:border-box;overflow:hidden;resize:none;border:0;'
    document.body.append(probe)
    let lastMultiline: boolean | undefined
    const measure = () => {
      const styles = getComputedStyle(element)
      for (const property of ['font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing', 'padding', 'word-break', 'overflow-wrap', 'white-space']) {
        probe.style.setProperty(property, styles.getPropertyValue(property))
      }
      const lineHeight = Number.parseFloat(styles.lineHeight) || 28
      const padding = Number.parseFloat(styles.paddingTop) + Number.parseFloat(styles.paddingBottom)
      const controls = Array.from(toolbar.children).reduce((width, child) => width + child.getBoundingClientRect().width, 0)
      // Derive single-row padding from concentric end circles, independent of the expanded layout.
      const composerStyle = getComputedStyle(composer)
      const controlSize = Number.parseFloat(composerStyle.getPropertyValue('--composer-control-size')) || 34
      const singleHeight = Number.parseFloat(composerStyle.getPropertyValue('--composer-height')) || 50
      const sidePadding = Math.max(0, (singleHeight - controlSize) / 2 - 1)
      probe.style.padding = '0 12px'
      const available = Math.max(24, composer.clientWidth - sidePadding * 2 - 3 - 4 - (tool?.getBoundingClientRect().width || controlSize) - controls - 6)
      probe.value = current.current.value
      probe.style.width = `${available}px`
      const multiline = probe.value.includes('\n') || (probe.value.length > 0 && probe.scrollHeight > lineHeight + padding + 2)
      if (multiline !== lastMultiline) {
        lastMultiline = multiline
        current.current.onMultiline(multiline)
      }
      probe.style.padding = styles.padding
      // Once expanded, size to its actual content width; the decision above remains independent.
      probe.style.width = `${Math.max(24, element.clientWidth)}px`
      const height = multiline ? Math.min(132, Math.max(lineHeight, probe.scrollHeight - padding)) : lineHeight
      element.style.height = `${height}px`
      element.style.overflowY = multiline && probe.scrollHeight > 132 + padding ? 'auto' : 'hidden'
    }
    measureRef.current = measure
    const observer = new ResizeObserver(measure)
    observer.observe(composer)
    observer.observe(toolbar)
    for (const child of toolbar.children) observer.observe(child)
    measure()
    void document.fonts?.ready.then(() => { if (probe.isConnected) measure() })
    return () => { observer.disconnect(); probe.remove(); measureRef.current = () => {} }
  }, [inputRef])

  useLayoutEffect(() => { measureRef.current() }, [value, placeholder])

  return <textarea ref={inputRef} id="message-input" value={value} onChange={event => onChange(event.target.value)} onKeyDown={onKeyDown} rows={1} placeholder={placeholder} />
}
