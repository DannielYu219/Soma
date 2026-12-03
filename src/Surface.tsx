import { useRef } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { ShapePaint } from './ShapePaint'

/** Menu panels retain the composer's circular end radius, from the same painter. */
export function Surface({ children, className = '', style }: {
  children?: ReactNode
  className?: string
  style?: CSSProperties
}) {
  const ref = useRef<HTMLDivElement>(null)
  return <div ref={ref} className={`surface ${className}`} style={style}>
    <ShapePaint containerRef={ref} className="surface-paint" fillClassName="surface-paint-fill" strokeClassName="surface-paint-stroke" />
    {children}
  </div>
}
