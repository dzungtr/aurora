// The built-in model viewer (ADR-0015): a scene module that shows the one asset
// `assets.model`, whole and neutrally lit. It runs in the sandboxed scene page,
// like any scene, and has no timeline. modelViewerSource.ts adds the default
// export for one format and up axis.
import * as THREE from "three";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";
import { PLYLoader } from "three/addons/loaders/PLYLoader.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";

const GREY = 0x9a9a9a;
const BACKGROUND = 0x2b2d31;
const FOV = 40;
const MARGIN = 1.1;
/** Where the camera looks from: the front, a little to the right and above. */
const FROM = [0.7, 0.55, 1];

const surface = (vertexColors) =>
  new THREE.MeshStandardMaterial({
    color: vertexColors ? 0xffffff : GREY,
    vertexColors,
    metalness: 0.1,
    roughness: 0.65,
    side: THREE.DoubleSide,
  });

/** .stl and .ply hold bare geometry; a .ply without faces is a point cloud. */
function fromGeometry(geometry, hasFaces) {
  const colored = !!geometry.getAttribute("color");
  if (!hasFaces) {
    geometry.computeBoundingSphere();
    const size = geometry.boundingSphere.radius / 100 || 0.01;
    return new THREE.Points(geometry, new THREE.PointsMaterial({ size, color: colored ? 0xffffff : GREY, vertexColors: colored }));
  }
  if (!geometry.getAttribute("normal") || !geometry.index) geometry.computeVertexNormals();
  return new THREE.Mesh(geometry, surface(colored));
}

const LOADERS = {
  glb: async (url) => (await new GLTFLoader().loadAsync(url)).scene,
  stl: async (url) => fromGeometry(await new STLLoader().loadAsync(url), true),
  ply: async (url) => {
    const geometry = await new PLYLoader().loadAsync(url);
    return fromGeometry(geometry, !!geometry.index);
  },
  obj: async (url) => {
    const object = await new OBJLoader().loadAsync(url);
    // Material libraries are separate files, so no .obj arrives with materials.
    object.traverse((node) => {
      if (node.isMesh) node.material = surface(!!node.geometry.getAttribute("color"));
    });
    return object;
  },
};

export function viewer(format, up) {
  return async function ({ renderer, width, height, assets }) {
    const model = await LOADERS[format](assets.model);
    const turned = new THREE.Group();
    if (up === "z") turned.rotation.x = -Math.PI / 2;
    turned.add(model);

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(BACKGROUND);
    scene.add(turned);
    const key = new THREE.DirectionalLight(0xffffff, 1.2);
    key.position.set(2, 3, 4);
    scene.add(key, new THREE.HemisphereLight(0xffffff, 0x444444, 0.6));
    // Metals reflect their surroundings and are black without any.
    if (renderer.isWebGLRenderer) {
      scene.environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;
      scene.environmentIntensity = 0.6;
    }

    scene.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(scene);
    const centre = box.getCenter(new THREE.Vector3());
    const radius = box.getSize(new THREE.Vector3()).length() / 2 || 1;
    const camera = new THREE.PerspectiveCamera(FOV, width / height, radius / 100, radius * 100);
    const from = new THREE.Vector3(...FROM).normalize();

    /** Far enough back that a sphere around the model fits the narrower side of the picture. */
    const frame = () => {
      const tall = THREE.MathUtils.degToRad(camera.fov / 2);
      const wide = Math.atan(Math.tan(tall) * camera.aspect);
      const distance = (MARGIN * radius) / Math.sin(Math.min(tall, wide));
      camera.position.copy(centre).addScaledVector(from, distance);
      camera.far = distance + radius * 100;
      camera.updateProjectionMatrix();
      camera.lookAt(centre);
    };
    frame();
    // The picture can change shape after the build.
    return { scene, camera, update: frame };
  };
}
