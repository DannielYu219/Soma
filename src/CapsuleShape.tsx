import { useRef } from 'react'
import { ShapePaint } from './ShapePaint'

export function CapsuleShape({ className, stroke = true, capsule = true }: { className: string; stroke?: boolean; capsule?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  return <div ref={ref} className={`capsule-shape ${className}`} aria-hidden="true">
    <ShapePaint containerRef={ref} capsule={capsule} stroke={stroke} fillClassName="capsule-shape-fill" strokeClassName="capsule-shape-stroke" />
  </div>
}
