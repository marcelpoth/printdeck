import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';

export default function StlViewer({ url }: { url: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const el = ref.current!;
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(window.devicePixelRatio);
    renderer.setSize(el.clientWidth, el.clientHeight);
    el.appendChild(renderer.domElement);
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(40, el.clientWidth / el.clientHeight, 0.1, 10000);
    scene.add(new THREE.HemisphereLight(0xffffff, 0x555555, 2.2));
    const light = new THREE.DirectionalLight(0xffffff, 1.6);
    scene.add(light);
    const controls = new OrbitControls(camera, renderer.domElement);
    let frame = 0;
    let disposed = false;
    const render = () => {
      if (disposed) return;
      controls.update();
      light.position.copy(camera.position);
      renderer.render(scene, camera);
      frame = requestAnimationFrame(render);
    };
    new STLLoader().load(url, (geometry) => {
      if (disposed) return;
      geometry.computeVertexNormals();
      geometry.center();
      const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ color: 0x14b8a6, roughness: 0.6 }));
      mesh.rotation.x = -Math.PI / 2; // printers use Z up
      scene.add(mesh);
      geometry.computeBoundingSphere();
      const r = geometry.boundingSphere?.radius || 50;
      camera.position.set(r * 1.6, r * 1.2, r * 1.9);
      camera.near = r / 100;
      camera.far = r * 100;
      camera.updateProjectionMatrix();
      render();
    }, undefined, () => setError('This model could not be displayed.'));
    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      controls.dispose();
      renderer.dispose();
      el.replaceChildren();
    };
  }, [url]);
  return <div className="viewer" ref={ref}>{error && <span className="muted">{error}</span>}</div>;
}
