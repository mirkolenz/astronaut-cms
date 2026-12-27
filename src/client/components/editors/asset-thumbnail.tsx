import { cn } from "cn";
import { useLoadableUrl } from "@/client/hooks/use-loadable-url";
import { previewUrls } from "@/client/lib/media";
import { useAsset } from "@/client/queries/use-media";

/** A thumbnail of an image the content refers to, left out while there is none or it fails to load. */
export function AssetThumbnail({
  src,
  className,
}: {
  src: string | undefined;
  className?: string;
}) {
  const asset = useAsset(src);
  const { url, onError } = useLoadableUrl(asset ? previewUrls(asset.library, asset.file) : []);

  if (!url) return null;

  return (
    <img src={url} alt="" className={cn("shrink-0 object-cover", className)} onError={onError} />
  );
}
