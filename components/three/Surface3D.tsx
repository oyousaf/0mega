"use client";

import { Canvas, type ThreeEvent } from "@react-three/fiber";
import { Html, OrbitControls } from "@react-three/drei";
import { useMemo, useState } from "react";
import * as THREE from "three";
import type { SurfacePayload } from "@/types/api";

/**
 * Height = momentum (% return over the lookback), colour = annualised
 * volatility on a single-hue gold ramp (dim → bright = calm → volatile).
 */

const COL_SPACING = 1.5;
const DEPTH = 5.5;
const MAX_HEIGHT = 1.6;

// Sequential single-hue ramp in the brand gold, dark surface: low → high
const RAMP = ["#3a3016", "#5c4a1f", "#8a6d2a", "#b8913a", "#e0b955", "#f6dc93"].map(
  (c) => new THREE.Color(c),
);

export function rampColor(t: number) {
  const x = Math.min(1, Math.max(0, t)) * (RAMP.length - 1);
  const i = Math.floor(x);
  const j = Math.min(RAMP.length - 1, i + 1);
  return RAMP[i].clone().lerp(RAMP[j], x - i);
}

export const RAMP_CSS = "linear-gradient(90deg,#3a3016,#5c4a1f,#8a6d2a,#b8913a,#e0b955,#f6dc93)";

type Props = { data: SurfacePayload; windowLabels: string[] };

export default function Surface3D({ data, windowLabels }: Props) {
  const [hover, setHover] = useState<{ row: number; col: number } | null>(null);
  const rows = data.assets.length;
  const cols = data.windows.length;
  const ROW_SPACING = DEPTH / Math.max(1, rows - 1);

  const scale = useMemo(() => {
    const moms: number[] = [];
    const vols: number[] = [];
    for (const a of data.assets) {
      for (const c of a.cells) {
        if (c.momentum !== null) moms.push(Math.abs(c.momentum));
        if (c.volatility !== null) vols.push(c.volatility);
      }
    }
    const sorted = [...vols].sort((a, b) => a - b);
    return {
      mom: Math.max(1, ...moms),
      volLo: sorted[Math.floor(sorted.length * 0.05)] ?? 0,
      volHi: sorted[Math.floor(sorted.length * 0.95)] ?? 1,
    };
  }, [data]);

  const geometry = useMemo(() => {
    const g = new THREE.PlaneGeometry(
      (cols - 1) * COL_SPACING,
      Math.max(1, rows - 1) * ROW_SPACING,
      cols - 1,
      Math.max(1, rows - 1),
    );
    const pos = g.attributes.position;
    const colors: number[] = [];

    for (let i = 0; i < pos.count; i++) {
      const col = i % cols;
      const row = Math.min(rows - 1, Math.floor(i / cols));
      const cell = data.assets[row]?.cells[col];
      const m = cell?.momentum ?? 0;
      const v = cell?.volatility ?? scale.volLo;
      pos.setZ(i, (m / scale.mom) * MAX_HEIGHT);
      const c = rampColor((v - scale.volLo) / Math.max(1e-6, scale.volHi - scale.volLo));
      colors.push(c.r, c.g, c.b);
    }

    g.setAttribute("color", new THREE.Float32BufferAttribute(colors, 3));
    g.computeVertexNormals();
    return g;
  }, [data, rows, cols, scale, ROW_SPACING]);

  const onMove = (e: ThreeEvent<PointerEvent>) => {
    e.stopPropagation();
    const face = e.face;
    if (!face) return;
    // Nearest of the face's three vertices to the hit point
    const pos = geometry.attributes.position;
    const local = e.object.worldToLocal(e.point.clone());
    let best = face.a;
    let bestD = Infinity;
    for (const idx of [face.a, face.b, face.c]) {
      const d = (pos.getX(idx) - local.x) ** 2 + (pos.getY(idx) - local.y) ** 2;
      if (d < bestD) {
        bestD = d;
        best = idx;
      }
    }
    setHover({ row: Math.floor(best / cols), col: best % cols });
  };

  const h = hover ? data.assets[hover.row] : null;
  const hc = hover && h ? h.cells[hover.col] : null;
  const hPos = hover
    ? geometry.attributes.position
    : null;
  const hIndex = hover ? hover.row * cols + hover.col : 0;

  return (
    <Canvas frameloop="demand" dpr={[1, 2]} camera={{ position: [4.5, 5.2, 7], fov: 42 }} aria-hidden>
      <ambientLight intensity={0.7} />
      <directionalLight position={[5, 8, 4]} intensity={0.9} />
      <group rotation={[-Math.PI / 2, 0, 0]}>
        <mesh geometry={geometry} onPointerMove={onMove} onPointerOut={() => setHover(null)}>
          <meshStandardMaterial vertexColors side={THREE.DoubleSide} roughness={0.55} metalness={0.05} />
        </mesh>
        <mesh geometry={geometry}>
          <meshBasicMaterial color="#050807" wireframe transparent opacity={0.35} />
        </mesh>

        {/* Zero-momentum plane */}
        <mesh position={[0, 0, 0]}>
          <planeGeometry args={[(cols - 1) * COL_SPACING + 0.6, Math.max(1, rows - 1) * ROW_SPACING + 0.6]} />
          <meshBasicMaterial color="#9aa69f" transparent opacity={0.06} side={THREE.DoubleSide} depthWrite={false} />
        </mesh>

        {windowLabels.map((label, col) => (
          <Html
            key={label}
            position={[col * COL_SPACING - ((cols - 1) * COL_SPACING) / 2, (Math.max(1, rows - 1) * ROW_SPACING) / 2 + 0.45, 0]}
            center
            zIndexRange={[10, 0]}
          >
            <span className="pointer-events-none font-mono text-[0.65rem] text-muted">{label}</span>
          </Html>
        ))}

        {/* Kept mounted (see Equity3D): content toggles, the root doesn't */}
        <Html
          position={hPos ? [hPos.getX(hIndex), hPos.getY(hIndex), hPos.getZ(hIndex) + 0.25] : [0, 0, 0]}
          center
          zIndexRange={[20, 0]}
        >
          {hover && h && hc && (
            <div className="pointer-events-none whitespace-nowrap rounded-xl border border-line bg-ink/90 px-3 py-2 text-xs shadow-xl backdrop-blur">
              <div className="font-semibold text-fg">
                {h.symbol} <span className="font-normal text-muted">· {h.region} · {windowLabels[hover.col]}</span>
              </div>
              <div className="font-mono tabular-nums text-fg">
                Momentum {hc.momentum === null ? "—" : `${hc.momentum >= 0 ? "+" : ""}${hc.momentum.toFixed(2)}%`}
              </div>
              <div className="font-mono tabular-nums text-muted">
                Volatility {hc.volatility === null ? "—" : `${hc.volatility.toFixed(1)}% ann.`}
              </div>
            </div>
          )}
        </Html>
      </group>
      <OrbitControls enablePan={false} minDistance={6} maxDistance={18} maxPolarAngle={Math.PI / 2.1} />
    </Canvas>
  );
}
