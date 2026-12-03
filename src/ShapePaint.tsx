import { useLayoutEffect, useRef } from 'react'
import type { RefObject } from 'react'
import { getRoundedRectPath, getSurfaceRadius } from './lib/continuous'

/** Keep SVG size and paths in one synchronous paint update, including ResizeObserver frames. */
export function ShapePaint({ containerRef, className, fillClassName, strokeClassName, capsule = false, stroke = true }: {
  containerRef: RefObject<HTMLDivElement | null>
  className?: string
  fillClassName: string
  strokeClassName: string
  capsule?: boolean
  stroke?: boolean
}) {
  const svg = useRef<SVGSVGElement>(null)
  const fill = useRef<SVGPathElement>(null)
  const outline = useRef<SVGPathElement>(null)
  const options = useRef({ capsule })
  options.current = { capsule }
  const repaint = useRef<() => void>(() => {})

  useLayoutEffect(() => {
    const container = containerRef.current ?? svg.current?.parentElement
    if (!container) return
    const paint = () => {
      const element = svg.current, fillPath = fill.current
      if (!element || !fillPath) return
      const { width, height } = container.getBoundingClientRect()
      const composerHeight = Number.parseFloat(getComputedStyle(container).getPropertyValue('--composer-height')) || 50
      const requested = options.current.capsule ? Math.min(width, height) / 2 : getSurfaceRadius(composerHeight)
      const actual = Math.min(requested, width / 2, height / 2)
      const path = getRoundedRectPath(width, height, actual)
      // No React-state/DOM-size race: none of these attributes is CSS-stretched between frames.
      element.setAttribute('width', String(width))
      element.setAttribute('height', String(height))
      element.setAttribute('viewBox', `0 0 ${width} ${height}`)
      element.dataset.cornerRadius = String(actual)
      fillPath.setAttribute('d', path)
      if (outline.current) {
        const inner = getRoundedRectPath(width - 2, height - 2, Math.max(0, actual - 1))
        outline.current.setAttribute('d', inner)
      }
    }
    repaint.current = paint
    paint()
    const observer = new ResizeObserver(paint)
    observer.observe(container)
    return () => { observer.disconnect(); repaint.current = () => {} }
  }, [containerRef])
  useLayoutEffect(() => { repaint.current() })

  return <svg ref={svg} className={className} aria-hidden="true" data-geometry="circular-arc" width={0} height={0}>
    <path ref={fill} d="" className={fillClassName} />
    {stroke && <path ref={outline} d="" transform="translate(1 1)" className={strokeClassName} />}
  </svg>
}
