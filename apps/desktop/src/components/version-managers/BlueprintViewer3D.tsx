import { useEffect, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { blueprintColor } from "../../lib/blueprint";
import type { Blueprint } from "../../lib/types";

/**
 * 蓝图 3D 体素预览：把方块渲染成立方体，可旋转 / 缩放 / 平移。
 *
 * 全部方块用 `InstancedMesh` 一次画完（一个 draw call），几万方块也扛得住。
 * 颜色用方块分类色 + 定向光做明暗，够看出立体结构；真实方块纹理后续再上。
 *
 * three.js 单独为这个功能引入 —— 皮肤预览走的是 skinview3d 封装，不暴露
 * three 的 API，这里不能复用，所以直接上 three。
 */
export default function BlueprintViewer3D(props: {
  blueprint: Blueprint;
  height?: number;
}) {
  const { blueprint, height = 400 } = props;
  const boxRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const box = boxRef.current;
    if (!canvas || !box) return;

    const width = box.clientWidth || 500;
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setClearColor(0x000000, 0);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(50, width / height, 0.1, 4000);

    const blocks = blueprint.blocks;
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const material = new THREE.MeshLambertMaterial();
    const mesh = new THREE.InstancedMesh(geometry, material, blocks.length);

    // 先算包围盒中心，把蓝图居中，转起来才绕中心而不是绕一个角。
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (const b of blocks) {
      if (b.x < minX) minX = b.x;
      if (b.x > maxX) maxX = b.x;
      if (b.y < minY) minY = b.y;
      if (b.y > maxY) maxY = b.y;
      if (b.z < minZ) minZ = b.z;
      if (b.z > maxZ) maxZ = b.z;
    }
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const cz = (minZ + maxZ) / 2;

    const tmp = new THREE.Object3D();
    const color = new THREE.Color();
    blocks.forEach((b, i) => {
      tmp.position.set(b.x - cx, b.y - cy, b.z - cz);
      tmp.updateMatrix();
      mesh.setMatrixAt(i, tmp.matrix);
      mesh.setColorAt(i, color.set(blueprintColor(b.state)));
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    scene.add(mesh);

    // 环境光 + 定向光：Lambert 材质靠光照才有明暗面，看得出立体起伏。
    scene.add(new THREE.AmbientLight(0xffffff, 0.65));
    const dir = new THREE.DirectionalLight(0xffffff, 1.3);
    dir.position.set(1, 2, 1);
    scene.add(dir);

    // 相机拉远到能装下整个蓝图，稍微俯视。
    const span = Math.max(maxX - minX, maxY - minY, maxZ - minZ) || 1;
    camera.position.set(span * 0.9, span * 0.7, span * 1.2);
    camera.lookAt(0, 0, 0);

    const controls = new OrbitControls(camera, canvas);
    controls.target.set(0, 0, 0);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    controls.update();

    let raf = 0;
    const render = () => {
      raf = requestAnimationFrame(render);
      controls.update();
      renderer.render(scene, camera);
    };
    render();

    const observer = new ResizeObserver(() => {
      const w = box.clientWidth;
      if (w > 0) {
        renderer.setSize(w, height);
        camera.aspect = w / height;
        camera.updateProjectionMatrix();
      }
    });
    observer.observe(box);

    return () => {
      observer.disconnect();
      cancelAnimationFrame(raf);
      controls.dispose();
      geometry.dispose();
      material.dispose();
      mesh.dispose();
      renderer.dispose();
    };
  }, [blueprint, height]);

  return (
    <div
      ref={boxRef}
      style={{ width: "100%", height, lineHeight: 0 }}
      aria-hidden="true"
    >
      <canvas ref={canvasRef} style={{ width: "100%", height, display: "block" }} />
    </div>
  );
}
