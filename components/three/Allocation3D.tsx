"use client";

import { Canvas } from "@react-three/fiber";
import { Html, OrbitControls } from "@react-three/drei";
import { useMemo, useState } from "react";
import * as THREE from "three";

export const REGION_COLORS: Record<string, string> = {
  US: "#338ced",
  UK: "#e76624",
  EU: "#00a888",
  GOLD: "#d28e05",
  CRYPTO: "#e24d8b",
};

export const REGION_LABELS: Record<string, string> = {
  US: "US",
  UK: "UK",
  EU: "Europe",
  GOLD: "Gold",
  CRYPTO: "Crypto",
};

type Slice = { region: string; value: number };

const INNER = 1.25;
const OUTER = 2.2;
const GAP = 0.025; // radians of surface gap between segments

function segmentShape(start: number, end: number) {
  const shape = new THREE.Shape();
  shape.absarc(0, 0, OUTER, start, end, false);
  shape.absarc(0, 0, INNER, end, start, true);
  shape.closePath();
  return shape;
}

function Segment({
  slice,
  start,
  end,
  share,
  active,
  onHover,
  money,
}: {
  slice: Slice;
  start: number;
  end: number;
  share: number;
  active: boolean;
  onHover: (r: string | null) => void;
  money: (v: number) => string;
}) {
  const depth = 0.25 + share * 0.9;
  const geometry = useMemo(
    () =>
      new THREE.ExtrudeGeometry(segmentShape(start + GAP / 2, end - GAP / 2), {
        depth,
        bevelEnabled: true,
        bevelSize: 0.02,
        bevelThickness: 0.02,
        bevelSegments: 2,
        curveSegments: 48,
      }),
    [start, end, depth],
  );
  const mid = (start + end) / 2;
  const lift = active ? 0.16 : 0;
  const color = REGION_COLORS[slice.region] ?? "#9aa69f";

  return (
    <group position={[Math.cos(mid) * lift, Math.sin(mid) * lift, 0]}>
      <mesh
        geometry={geometry}
        onPointerOver={(e) => {
          e.stopPropagation();
          onHover(slice.region);
        }}
        onPointerOut={() => onHover(null)}
      >
        <meshStandardMaterial
          color={color}
          roughness={0.4}
          metalness={0.15}
          emissive={color}
          emissiveIntensity={active ? 0.35 : 0.08}
        />
      </mesh>
      <Html
        position={[Math.cos(mid) * (OUTER + 0.45), Math.sin(mid) * (OUTER + 0.45), depth]}
        center
        zIndexRange={[10, 0]}
      >
        <div className="pointer-events-none whitespace-nowrap text-center text-[0.7rem] leading-tight">
          <div className="font-semibold text-fg">{REGION_LABELS[slice.region] ?? slice.region}</div>
          <div className="font-mono tabular-nums text-muted">{(share * 100).toFixed(1)}%</div>
          {active && <div className="font-mono tabular-nums text-fg">{money(slice.value)}</div>}
        </div>
      </Html>
    </group>
  );
}

export default function Allocation3D({
  slices,
  money,
}: {
  slices: Slice[];
  money: (v: number) => string;
}) {
  const [active, setActive] = useState<string | null>(null);
  const live = slices.filter((s) => s.value > 0);
  const total = live.reduce((sum, s) => sum + s.value, 0);

  const segments = live.reduce<{ slice: Slice; start: number; end: number; share: number }[]>(
    (acc, s) => {
      const share = s.value / total;
      const start = acc.length ? acc[acc.length - 1].end : Math.PI / 2;
      acc.push({ slice: s, start, end: start + share * Math.PI * 2, share });
      return acc;
    },
    [],
  );

  return (
    <Canvas frameloop="demand" dpr={[1, 2]} camera={{ position: [0, 5.2, 5.4], fov: 42 }} aria-hidden>
      <ambientLight intensity={0.6} />
      <directionalLight position={[3, 6, 2]} intensity={1.2} />
      <group rotation={[-Math.PI / 2, 0, 0]}>
        {segments.map((seg) => (
          <Segment
            key={seg.slice.region}
            {...seg}
            active={active === seg.slice.region}
            onHover={setActive}
            money={money}
          />
        ))}
      </group>
      <OrbitControls
        enablePan={false}
        enableZoom={false}
        minPolarAngle={Math.PI / 6}
        maxPolarAngle={Math.PI / 2.2}
      />
    </Canvas>
  );
}
