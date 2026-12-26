// The file card for an asset with no 3D view of its own (lighting, spec #149 D6).

import { Icon } from "../components/Icon";
import type { Artifact } from "./previewApi";

function size(bytes: number): string {
  return bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KiB` : `${(bytes / 1048576).toFixed(1)} MiB`;
}

export function AssetCard({ artifact }: { artifact: Artifact }) {
  return (
    <div className="aur-asset">
      <Icon name="uil:file" size={40} />
      <span className="aur-asset__name">
        {artifact.title}.{artifact.format}
      </span>
      {artifact.size !== undefined && <span>{size(artifact.size)}</span>}
    </div>
  );
}
