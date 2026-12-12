import { cn } from "cn";
import { useLoadFailure } from "@/client/hooks/use-load-failure";
import { useAssetUrl } from "@/client/queries/use-media";

/** A thumbnail of an image the content refers to, left out while there is none or it fails to load. */
export function AssetThumbnail({
  src,
  className,
}: {
  src: string | undefined;
  className?: string;
}) {
  const url = useAssetUrl(src);
  const { failed, onError } = useLoadFailure(url);

  if (failed) return null;

  return (
    <img src={url} alt="" className={cn("shrink-0 object-cover", className)} onError={onError} />
  );
}
