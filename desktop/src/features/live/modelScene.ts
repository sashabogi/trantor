import * as THREE from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
export type ModelScene = { turn: (angle: number) => void; dispose: () => void };
function release(root: THREE.Object3D) {
  const textures = new Set<THREE.Texture>();
  root.traverse(object => {
    if (!(object instanceof THREE.Mesh)) return;
    object.geometry.dispose();
    const materials: THREE.Material[] = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of materials) {
      for (const value of Object.values(material)) if (value instanceof THREE.Texture) textures.add(value);
      material.dispose();
    }
  });
  for (const texture of textures) {
    if ("ImageBitmap" in window && texture.image instanceof ImageBitmap) texture.image.close();
    texture.dispose();
  }
}
export async function mountModel(host: HTMLElement, blob: Blob, signal: AbortSignal, failed: () => void): Promise<ModelScene> {
  signal.throwIfAborted();
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(40, 1, .01, 1000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = false; controls.enablePan = false;
  let disposed = false;
  const draw = () => { if (!disposed && document.visibilityState !== "hidden" && host.isConnected) renderer.render(scene, camera); };
  const resize = () => {
    const width = Math.max(host.clientWidth, 1), height = Math.max(host.clientHeight, 1);
    renderer.setSize(width, height); camera.aspect = width / height; camera.updateProjectionMatrix(); draw();
  };
  const observer = new ResizeObserver(resize);
  const dispose = () => {
    if (disposed) return; disposed = true;
    signal.removeEventListener("abort", dispose);
    renderer.domElement.removeEventListener("webglcontextlost", lost);
    observer.disconnect(); controls.removeEventListener("change", draw); controls.dispose();
    document.removeEventListener("visibilitychange", draw);
    release(scene); renderer.dispose(); renderer.forceContextLoss(); renderer.domElement.remove();
  };
  const lost = (event: Event) => { if (disposed) return; event.preventDefault(); dispose(); failed(); };
  renderer.domElement.addEventListener("webglcontextlost", lost);
  signal.addEventListener("abort", dispose, { once: true });
  try {
    // All model bytes and textures stay local. A GLB may not cause network requests of its own.
    const manager = new THREE.LoadingManager();
    manager.setURLModifier(resource => {
      if (resource.startsWith("blob:") || resource.startsWith("data:")) return resource;
      throw new Error("This model refers to a separate file.");
    });
    const loader = new GLTFLoader(manager);
    // TextureLoader uses img-src blob:; ImageBitmapLoader fetches would need a broader connect-src.
    loader.register(parser => { parser.textureLoader = new THREE.TextureLoader(manager); return { name: "LiveLocalTextures" }; });
    const gltf = await loader.parseAsync(await blob.arrayBuffer(), "");
    if (signal.aborted) { release(gltf.scene); signal.throwIfAborted(); }
    scene.add(gltf.scene);
    const bounds = new THREE.Box3().setFromObject(gltf.scene);
    const center = bounds.getCenter(new THREE.Vector3());
    const size = bounds.getSize(new THREE.Vector3());
    const radius = Math.max(size.x, size.y, size.z, .01);
    gltf.scene.position.sub(center);
    camera.position.set(0, 0, radius * 1.8); camera.far = radius * 100; camera.near = radius / 100;
    camera.updateProjectionMatrix(); controls.target.set(0, 0, 0); controls.update();
    scene.add(new THREE.HemisphereLight(0xffffff, 0x444455, 3));
    const light = new THREE.DirectionalLight(0xffffff, 3); light.position.set(3, 4, 5); scene.add(light);
    host.append(renderer.domElement); observer.observe(host); controls.addEventListener("change", draw);
    document.addEventListener("visibilitychange", draw); resize();
    return { dispose, turn: degrees => { const angle = degrees * Math.PI / 180; camera.position.set(Math.sin(angle) * radius * 1.8, 0, Math.cos(angle) * radius * 1.8); controls.update(); draw(); } };
  } catch (error) { dispose(); throw error; }
}
