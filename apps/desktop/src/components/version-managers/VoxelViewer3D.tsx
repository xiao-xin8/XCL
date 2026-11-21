import { useEffect, useRef } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { blueprintColor } from "../../lib/blueprint";
import type { Blueprint, BlockTexture, TerrainChunk } from "../../lib/types";

/**
 * 编辑地图右侧的 3D 预览：真实地形（地表壳）+ 蓝图方块。
 *
 * 和 `BlueprintViewer3D`（弹窗里的一次性预览）的区别：那个每次数据变化都整个
 * 重建场景，只适合静态展示。这里场景只建一次，之后：
 * - `terrain` 变化 → 只重建地形那一个 InstancedMesh（补拉 chunk 时发生，不是拖动时）；
 * - `apiRef.setAnchor()` → 只改蓝图 group 的 position，零矩阵重建，
 *   所以拖动时每帧调用也不会掉帧。
 *
 * 坐标系：整个场景以「首次挂载时的蓝图锚点」为原点，地形和蓝图都减掉这个
 * 原点（否则世界坐标上千，相机近远平面难调）。锚点一旦定下就不再变，所以
 * 地形补拉不会让画面跳。
 */

/** 命令式接口：拖动 / 改高度时用，避免每帧触发 React 重渲染。 */
export type VoxelViewerApi = {
  /** 蓝图最小角的世界坐标（含 Y）。 */
  setAnchor: (x: number, y: number, z: number) => void;
};

/** 地形编辑的「效果预览」：一个半透明体积标出会被改到的范围。 */
export type EditPreview = {
  min: [number, number, number];
  max: [number, number, number];
  /** 填充用目标方块的颜色；`null` = 铲除（红色半透明）。 */
  color: string | null;
};

type SceneRefs = {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  controls: OrbitControls;
  /** 蓝图层：拖动只改它的 position。 */
  blueprintGroup: THREE.Group;
  /** 地形层：世界坐标，不随拖动动。 */
  terrainGroup: THREE.Group;
};

/** 地形整体压暗一点，让蓝图从地形里跳出来。 */
const TERRAIN_DIM = 0.85;

export default function VoxelViewer3D(props: {
  /** 蓝图可以为空：地形批量编辑时只看地形，没有蓝图。 */
  blueprint: Blueprint | null;
  terrain: TerrainChunk[];
  /** 初始锚点（世界坐标，蓝图最小角 + 高度）。之后用 apiRef.setAnchor 更新。 */
  anchor: [number, number, number];
  apiRef?: React.MutableRefObject<VoxelViewerApi | null>;
  /** 地形编辑的效果预览（半透明体积）。 */
  editPreview?: EditPreview | null;
  /** 方块贴图 + 中文名（方块名 → 三个面）。缺的方块回退成纯色。 */
  textures?: Record<string, BlockTexture>;
}) {
  const { blueprint, terrain, anchor, apiRef, editPreview = null, textures = {} } = props;
  const boxRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const sceneRef = useRef<SceneRefs | null>(null);
  /** 场景原点（首次锚点），之后固定不变。 */
  const baseRef = useRef<[number, number, number] | null>(null);
  const fittedRef = useRef(false);
  /** 最新的锚点 / 蓝图，给下面几个只依赖单一输入的 effect 读。 */
  const anchorRef = useRef(anchor);
  const blueprintRef = useRef(blueprint);
  anchorRef.current = anchor;
  blueprintRef.current = blueprint;
  /** 编辑预览的盒子（单独更新，不重建地形）。 */
  const previewRef = useRef<THREE.Mesh | null>(null);
  /** data URL → THREE.Texture，避免同一张贴图反复解码。 */
  const texCacheRef = useRef<Map<string, THREE.Texture>>(new Map());

  // ---------- 1. 建场景：只建一次 ----------
  useEffect(() => {
    const canvas = canvasRef.current;
    const box = boxRef.current;
    if (!canvas || !box) return;

    // 高度由父容器决定（右侧面板铺满），初始可能还没布局，用兜底值。
    const width = box.clientWidth || 500;
    const height = box.clientHeight || 400;
    const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
    renderer.setSize(width, height);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setClearColor(0x000000, 0);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(50, width / height, 0.1, 20000);

    const blueprintGroup = new THREE.Group();
    const terrainGroup = new THREE.Group();
    scene.add(terrainGroup);
    scene.add(blueprintGroup);

    scene.add(new THREE.AmbientLight(0xffffff, 0.7));
    const dir = new THREE.DirectionalLight(0xffffff, 1.25);
    dir.position.set(1, 2, 1);
    scene.add(dir);

    const controls = new OrbitControls(camera, canvas);
    controls.enableDamping = true;
    controls.dampingFactor = 0.08;
    // 相机必须能转：左键旋转、右键平移、滚轮缩放。
    controls.enableRotate = true;
    controls.enablePan = true;
    controls.enableZoom = true;
    controls.rotateSpeed = 0.9;
    controls.panSpeed = 0.9;
    controls.zoomSpeed = 0.9;
    // 右键平移沿屏幕平面走，不然上下拖动会往「里」钻，很反直觉。
    controls.screenSpacePanning = true;
    controls.minDistance = 4;
    controls.maxDistance = 2000;
    controls.mouseButtons = {
      LEFT: THREE.MOUSE.ROTATE,
      MIDDLE: THREE.MOUSE.DOLLY,
      RIGHT: THREE.MOUSE.PAN,
    };
    controls.update();

    sceneRef.current = { scene, camera, renderer, controls, blueprintGroup, terrainGroup };
    // 场景原点在这里定死：之后无论蓝图还是地形进来都不再改，画面才不会跳。
    if (!baseRef.current) baseRef.current = [...anchorRef.current];

    let raf = 0;
    // 面板收起时这一列宽度是 0：别继续跑渲染，省 GPU。
    let visible = box.clientWidth > 0 && box.clientHeight > 0;
    const render = () => {
      raf = requestAnimationFrame(render);
      if (!visible) return;
      controls.update();
      renderer.render(scene, camera);
    };
    render();

    const observer = new ResizeObserver(() => {
      const w = box.clientWidth;
      const h = box.clientHeight;
      if (w > 0 && h > 0) {
        visible = true;
        renderer.setSize(w, h);
        camera.aspect = w / h;
        camera.updateProjectionMatrix();
      } else {
        visible = false;
      }
    });
    observer.observe(box);

    return () => {
      observer.disconnect();
      cancelAnimationFrame(raf);
      controls.dispose();
      renderer.dispose();
      sceneRef.current = null;
    };
  }, []);

  // ---------- 2. 蓝图层：blueprint 变化时重建 mesh ----------
  useEffect(() => {
    const refs = sceneRef.current;
    if (!refs) return;

    // 先清掉上一份。
    for (const child of [...refs.blueprintGroup.children]) {
      refs.blueprintGroup.remove(child);
      disposeMesh(child);
    }

    const blocks = blueprint?.blocks ?? [];
    if (blocks.length === 0) return;

    const base = baseRef.current ?? [...anchorRef.current];

    // 蓝图解析出来的坐标是绝对坐标（可能不从 0 开始），先归一化到最小角，
    // 这样「group.position = 锚点 - 场景原点」就意味着最小角对齐锚点。
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    for (const b of blocks) {
      if (b.x < minX) minX = b.x;
      if (b.y < minY) minY = b.y;
      if (b.z < minZ) minZ = b.z;
    }

    refs.blueprintGroup.add(
      buildGroupedMesh(
        blocks.map((b) => ({
          x: b.x - minX,
          y: b.y - minY,
          z: b.z - minZ,
          state: b.state,
        })),
        [0, 0, 0],
        textures,
        texCacheRef.current,
        1,
      ),
    );

    refs.blueprintGroup.position.set(
      anchorRef.current[0] - base[0],
      anchorRef.current[1] - base[1],
      anchorRef.current[2] - base[2],
    );

    if (!fittedRef.current && blueprint) {
      fitCamera(
        refs,
        blueprintCenter(anchorRef.current, blueprint, base),
        blueprint.size,
      );
      fittedRef.current = true;
    }
  }, [blueprint, textures]);

  // ---------- 2b. 锚点变化：只挪 group，不重建 mesh ----------
  useEffect(() => {
    const refs = sceneRef.current;
    const base = baseRef.current;
    if (!refs || !base) return;
    refs.blueprintGroup.position.set(anchor[0] - base[0], anchor[1] - base[1], anchor[2] - base[2]);
  }, [anchor]);

  // ---------- 3. 地形层：terrain 变化时整体重建 ----------
  useEffect(() => {
    const refs = sceneRef.current;
    if (!refs) return;

    for (const child of [...refs.terrainGroup.children]) {
      // 编辑预览盒子是单独维护的，别被地形重建顺手清掉。
      if (child === previewRef.current) continue;
      refs.terrainGroup.remove(child);
      disposeMesh(child);
    }

    const base = baseRef.current;
    if (!base) return;
    const blocks = terrain.flatMap((chunk) => chunk.blocks);
    if (blocks.length === 0) return;

    // 先算包围盒（没有蓝图时用它定相机）。
    let minX = Infinity;
    let minY = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    let maxZ = -Infinity;
    for (const b of blocks) {
      const x = b.x - base[0];
      const y = b.y - base[1];
      const z = b.z - base[2];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }

    refs.terrainGroup.add(
      buildGroupedMesh(blocks, [base[0], base[1], base[2]], textures, texCacheRef.current, TERRAIN_DIM),
    );

    if (!fittedRef.current) {
      const bp = blueprintRef.current;
      if (bp && bp.blocks.length > 0) {
        fitCamera(
          refs,
          blueprintCenter(anchorRef.current, bp, base),
          bp.size,
        );
      } else {
        // 没有蓝图（纯地形编辑）：按地形包围盒定相机。
        fitCamera(
          refs,
          [(minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2],
          [maxX - minX + 1, maxY - minY + 1, maxZ - minZ + 1],
        );
      }
      fittedRef.current = true;
    }
  }, [terrain, textures]);

  // ---------- 3b. 编辑预览：半透明体积，标出会被改到的范围 ----------
  //
  // 不重建地形 mesh（那有十万个 instance，拖 Y 时必卡），只加一个盒子：
  // 填充 = 目标方块颜色的半透明实体，铲除 = 红色半透明（表示要挖掉）。
  useEffect(() => {
    const refs = sceneRef.current;
    const base = baseRef.current;
    if (!refs) return;

    if (previewRef.current) {
      refs.terrainGroup.remove(previewRef.current);
      disposeMesh(previewRef.current);
      previewRef.current = null;
    }
    if (!editPreview || !base) return;

    const [x0, y0, z0] = editPreview.min;
    const [x1, y1, z1] = editPreview.max;
    const sx = Math.max(1, x1 - x0 + 1);
    const sy = Math.max(1, y1 - y0 + 1);
    const sz = Math.max(1, z1 - z0 + 1);
    const color = editPreview.color ?? "#e53935";

    const geometry = new THREE.BoxGeometry(sx, sy, sz);
    const material = new THREE.MeshBasicMaterial({
      color,
      transparent: true,
      opacity: editPreview.color ? 0.32 : 0.14,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(
      (x0 + x1) / 2 - base[0],
      (y0 + y1) / 2 - base[1],
      (z0 + z1) / 2 - base[2],
    );
    // 描一圈边，范围才看得清（纯半透明面在复杂地形里容易糊）。
    const edges = new THREE.LineSegments(
      new THREE.EdgesGeometry(geometry),
      new THREE.LineBasicMaterial({ color, transparent: true, opacity: 0.9 }),
    );
    mesh.add(edges);
    refs.terrainGroup.add(mesh);
    previewRef.current = mesh;
  }, [editPreview]);

  // ---------- 4. 命令式锚点更新：拖动时每帧调用 ----------
  useEffect(() => {
    if (!apiRef) return;
    apiRef.current = {
      setAnchor: (x, y, z) => {
        const refs = sceneRef.current;
        const base = baseRef.current;
        if (!refs || !base) return;
        refs.blueprintGroup.position.set(x - base[0], y - base[1], z - base[2]);
      },
    };
    return () => {
      apiRef.current = null;
    };
  }, [apiRef]);

  return (
    <div
      ref={boxRef}
      style={{ width: "100%", height: "100%", lineHeight: 0 }}
    >
      <canvas ref={canvasRef} style={{ width: "100%", height: "100%", display: "block" }} />
    </div>
  );
}

/** `minecraft:oak_log[axis=y]` → `oak_log` */
function bareName(state: string): string {
  return state.replace(/^minecraft:/, "").split("[")[0];
}

/** 同一个 data URL 只解码一次。像素风要 Nearest，别让 GPU 抹平。 */
function textureFor(cache: Map<string, THREE.Texture>, url: string): THREE.Texture {
  const hit = cache.get(url);
  if (hit) return hit;
  const texture = new THREE.TextureLoader().load(url);
  texture.magFilter = THREE.NearestFilter;
  texture.minFilter = THREE.NearestFilter;
  texture.generateMipmaps = false;
  texture.colorSpace = THREE.SRGBColorSpace;
  cache.set(url, texture);
  return texture;
}

/**
 * 一个方块的 6 面材质。BoxGeometry 的面顺序是 +x -x +y -y +z -z，
 * 所以侧面两个、顶面、底面各一张。
 */
function materialsFor(
  name: string,
  texture: BlockTexture | undefined,
  cache: Map<string, THREE.Texture>,
  dim: number,
): THREE.Material | THREE.Material[] {
  const shade = new THREE.Color().setScalar(dim);
  if (!texture || (!texture.side && !texture.top && !texture.bottom)) {
    // 没有贴图（老版本 / 整合包没资源）：回退成分类色块，和以前一样。
    return new THREE.MeshLambertMaterial({
      color: new THREE.Color(blueprintColor(name)).multiplyScalar(dim),
    });
  }
  const sideUrl = texture.side ?? texture.top ?? texture.bottom!;
  const topUrl = texture.top ?? sideUrl;
  const bottomUrl = texture.bottom ?? topUrl;
  const side = new THREE.MeshLambertMaterial({ map: textureFor(cache, sideUrl), color: shade });
  const top = new THREE.MeshLambertMaterial({ map: textureFor(cache, topUrl), color: shade });
  const bottom = new THREE.MeshLambertMaterial({
    map: textureFor(cache, bottomUrl),
    color: shade,
  });
  return [side, side, top, bottom, side, side];
}

/**
 * 按方块名分组建 InstancedMesh：同一种方块只画一次 material，
 * 方块种类通常几十种，几十个 draw call 完全扛得住。
 */
function buildGroupedMesh(
  blocks: Array<{ x: number; y: number; z: number; state: string }>,
  offset: [number, number, number],
  textures: Record<string, BlockTexture>,
  cache: Map<string, THREE.Texture>,
  dim: number,
): THREE.Group {
  const group = new THREE.Group();
  const byName = new Map<string, Array<{ x: number; y: number; z: number }>>();
  for (const b of blocks) {
    const name = bareName(b.state);
    const list = byName.get(name);
    if (list) {
      list.push(b);
    } else {
      byName.set(name, [b]);
    }
  }

  const tmp = new THREE.Object3D();
  for (const [name, list] of byName) {
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const material = materialsFor(name, textures[name], cache, dim);
    const mesh = new THREE.InstancedMesh(geometry, material, list.length);
    list.forEach((b, i) => {
      tmp.position.set(b.x - offset[0], b.y - offset[1], b.z - offset[2]);
      tmp.updateMatrix();
      mesh.setMatrixAt(i, tmp.matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
    group.add(mesh);
  }
  return group;
}

/** 释放一个 InstancedMesh 的几何 / 材质。 */
function disposeMesh(object: THREE.Object3D) {
  object.traverse((child) => {
    if (child instanceof THREE.Mesh || child instanceof THREE.InstancedMesh) {
      child.geometry?.dispose();
      const material = child.material;
      if (Array.isArray(material)) {
        material.forEach((m) => m.dispose());
      } else {
        material?.dispose();
      }
      if (child instanceof THREE.InstancedMesh) child.dispose();
    }
  });
}

/** 蓝图在场景里的中心（已减掉场景原点）。 */
function blueprintCenter(
  anchor: [number, number, number],
  blueprint: Blueprint,
  base: [number, number, number],
): [number, number, number] {
  const [sx, sy, sz] = blueprint.size;
  return [
    anchor[0] - base[0] + sx / 2,
    anchor[1] - base[1] + sy / 2,
    anchor[2] - base[2] + sz / 2,
  ];
}

/** 相机拉远到能装下给定的中心 + 尺寸，稍微俯视。只在首次调用，之后交给操作者手动转。 */
function fitCamera(
  refs: SceneRefs,
  center: [number, number, number],
  size: [number, number, number],
) {
  const span = Math.max(size[0], size[1], size[2], 8);
  const target = new THREE.Vector3(center[0], center[1], center[2]);
  refs.camera.position.set(
    target.x + span * 0.9,
    target.y + span * 0.7,
    target.z + span * 1.2,
  );
  refs.camera.lookAt(target);
  refs.controls.target.copy(target);
  refs.controls.update();
}
