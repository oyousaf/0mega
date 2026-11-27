"use client";

import { Canvas, type ThreeEvent } from "@react-three/fiber";
import { Html, OrbitControls } from "@react-three/drei";
import { useMemo, useState } from "react";
import * as THREE from "three";

export type EquityPoint = { t: string; equity: number; drawdown: number };

const WIDTH = 10;
const HEIGHT = 3.2;
const GOLD = "#f0cf74";
const DOWN = "#eb6263";

function layout(points: EquityPoint[]) {
  const values = points.map((p) => p.equity);
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || Math.max(1, Math.abs(max) * 0.01);
  const ddMax = Math.max(0.01, ...points.map((p) => Math.abs(p.drawdown)));

  return points.map((p, i) => ({
    ...p,
    x: points.length === 1 ? 0 : (i / (points.length - 1)) * WIDTH - WIDTH / 2,
    y: ((p.equity - min) / span) * HEIGHT + 0.15,
    dd: (Math.abs(p.drawdown) / ddMax) * 1.1,
  }));
}

function Ribbon({ pts }: { pts: ReturnType<typeof layout> }) {
  const { tube, curtain } = useMemo(() => {
    const vectors = pts.map((p) => new THREE.Vector3(p.x, p.y, 0));
    const curve = new THREE.CatmullRomCurve3(vectors, false, "centripetal");
    const tube = new THREE.TubeGeometry(curve, Math.max(64, pts.length * 6), 0.035, 8, false);

    // Translucent curtain from the baseline up to the curve.
    const samples = curve.getPoints(Math.max(64, pts.length * 6));
    const positions: number[] = [];
    const alphas: number[] = [];
    for (let i = 0; i < samples.length - 1; i++) {
      const a = samples[i];
      const b = samples[i + 1];
      positions.push(a.x, 0, 0, a.x, a.y, 0, b.x, b.y, 0, a.x, 0, 0, b.x, b.y, 0, b.x, 0, 0);
      alphas.push(0, 1, 1, 0, 1, 0);
    }
    const curtain = new THREE.BufferGeometry();
    curtain.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
    curtain.setAttribute("alpha", new THREE.Float32BufferAttribute(alphas, 1));
    return { tube, curtain };
  }, [pts]);

  const curtainMaterial = useMemo(
    () =>
      new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        uniforms: { color: { value: new THREE.Color(GOLD) } },
        vertexShader: `
          attribute float alpha;
          varying float vAlpha;
          void main() {
            vAlpha = alpha;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
          }`,
        fragmentShader: `
          uniform vec3 color;
          varying float vAlpha;
          void main() { gl_FragColor = vec4(color, vAlpha * 0.28); }`,
      }),
    [],
  );

  return (
    <group>
      <mesh geometry={curtain} material={curtainMaterial} />
      <mesh geometry={tube}>
        <meshStandardMaterial color={GOLD} emissive={GOLD} emissiveIntensity={0.55} roughness={0.35} />
      </mesh>
    </group>
  );
}

function DrawdownBars({ pts }: { pts: ReturnType<typeof layout> }) {
  const width = Math.max(0.03, Math.min(0.18, (WIDTH / Math.max(1, pts.length)) * 0.6));
  return (
    <group position={[0, 0, -0.9]}>
      {pts.map((p, i) =>
        p.dd > 0.001 ? (
          <mesh key={i} position={[p.x, -p.dd / 2, 0]}>
            <boxGeometry args={[width, p.dd, width]} />
            <meshStandardMaterial color={DOWN} transparent opacity={0.75} />
          </mesh>
        ) : null,
      )}
    </group>
  );
}

function Floor() {
  return (
    <group>
      <gridHelper args={[WIDTH + 1, 22, "#2a3a33", "#16211c"]} position={[0, 0, -0.45]} />
      <mesh position={[0, 0, 0]}>
        <boxGeometry args={[WIDTH + 0.4, 0.004, 0.004]} />
        <meshBasicMaterial color="#474747" />
      </mesh>
    </group>
  );
}

function HoverLayer({
  pts,
  onHover,
}: {
  pts: ReturnType<typeof layout>;
  onHover: (i: number | null) => void;
}) {
  const handle = (e: ThreeEvent<PointerEvent>) => {
    e.stopPropagation();
    const x = e.point.x;
    let best = 0;
    for (let i = 1; i < pts.length; i++) {
      if (Math.abs(pts[i].x - x) < Math.abs(pts[best].x - x)) best = i;
    }
    onHover(best);
  };

  // Hit target much larger than the line itself
  return (
    <mesh position={[0, HEIGHT / 2, 0]} onPointerMove={handle} onPointerOut={() => onHover(null)}>
      <planeGeometry args={[WIDTH + 0.6, HEIGHT + 1.6]} />
      <meshBasicMaterial transparent opacity={0} depthWrite={false} />
    </mesh>
  );
}

export default function Equity3D({
  points,
  currency = "£",
}: {
  points: EquityPoint[];
  currency?: string;
}) {
  const pts = useMemo(() => layout(points), [points]);
  const [hover, setHover] = useState<number | null>(null);
  const h = hover !== null ? pts[hover] : null;

  return (
    <Canvas
      frameloop="demand"
      dpr={[1, 2]}
      camera={{ position: [0, 3.4, 9.5], fov: 40 }}
      gl={{ antialias: true, alpha: true }}
      aria-hidden
    >
      <ambientLight intensity={0.55} />
      <directionalLight position={[4, 6, 5]} intensity={1.1} />
      <group position={[0, -1.4, 0]}>
        <Floor />
        <Ribbon pts={pts} />
        <DrawdownBars pts={pts} />
        <HoverLayer pts={pts} onHover={setHover} />
        {/* Kept mounted: drei's <Html> owns a React root, and mounting or
            unmounting it on every hover races React's render. */}
        <group position={[h?.x ?? 0, h?.y ?? 0, 0]} visible={Boolean(h)}>
          <mesh>
            <sphereGeometry args={[0.09, 24, 24]} />
            <meshBasicMaterial color={GOLD} />
          </mesh>
          <mesh position={[0, -(h?.y ?? 0) / 2, 0]} scale={[1, Math.max(h?.y ?? 0, 0.001), 1]}>
            <boxGeometry args={[0.008, 1, 0.008]} />
            <meshBasicMaterial color="#9aa69f" />
          </mesh>
          <Html position={[0, 0.35, 0]} center zIndexRange={[20, 0]}>
            {h && (
              <div className="pointer-events-none whitespace-nowrap rounded-xl border border-line bg-ink/90 px-3 py-2 text-xs shadow-xl backdrop-blur">
                <div className="text-muted">{new Date(h.t).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}</div>
                <div className="font-mono font-semibold tabular-nums text-fg">
                  {currency}
                  {h.equity.toLocaleString("en-GB", { maximumFractionDigits: 2 })}
                </div>
                <div className="font-mono tabular-nums text-down">DD {Math.abs(h.drawdown).toFixed(2)}%</div>
              </div>
            )}
          </Html>
        </group>
      </group>
      <OrbitControls
        enablePan={false}
        enableZoom={false}
        minPolarAngle={Math.PI / 3.2}
        maxPolarAngle={Math.PI / 2.05}
        minAzimuthAngle={-Math.PI / 4}
        maxAzimuthAngle={Math.PI / 4}
      />
    </Canvas>
  );
}
